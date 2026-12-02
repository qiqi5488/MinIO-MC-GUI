//! MinIO MC GUI backend. The page in ../src calls the commands below, which run the bundled mc.exe.
//! The app is portable: everything it writes lives next to the exe, in app-data\ (mc.exe and the WebView2 data)
//! and mc-config\ (mc's configuration, including the saved access keys).

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::window::{Effect, EffectsBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

mod media;

/// mc.exe, checked against resources/mc.exe.sha256 by build.rs.
static MC_EXE: &[u8] = include_bytes!("../resources/mc.exe");

/// Output lines kept from a transfer: enough for the error at the end, without every progress update
/// (mc redraws its progress line several times a second).
const TRANSFER_OUTPUT_LINES: usize = 200;

#[derive(Clone)]
struct Runtime {
    base: PathBuf,
    app_data: PathBuf,
    mc: PathBuf,
    config: PathBuf,
    /// Why mc.exe could not be written next to the app, if it could not.
    mc_error: Option<String>,
}

impl Runtime {
    fn new() -> Self {
        let base = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."));
        let app_data = base.join("app-data");
        let mc = app_data.join("mc.exe");
        let config = base.join("mc-config");
        let mc_error = write_mc(&app_data, &mc).err();
        Runtime { base, app_data, mc, config, mc_error }
    }

    /// An mc command with the app's config folder and no console window.
    fn mc(&self) -> Command {
        let mut cmd = Command::new(&self.mc);
        cmd.arg("--config-dir").arg(&self.config).current_dir(&self.base);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        cmd
    }
}

/// Writes the bundled mc.exe to app-data\ unless an identical copy is already there.
fn write_mc(app_data: &Path, mc: &Path) -> Result<(), String> {
    if std::fs::read(mc).is_ok_and(|current| current == MC_EXE) {
        return Ok(());
    }
    std::fs::create_dir_all(app_data).map_err(|e| format!("无法创建 {}：{e}", app_data.display()))?;
    let tmp = mc.with_extension("exe.new");
    std::fs::write(&tmp, MC_EXE).map_err(|e| format!("无法写入 {}：{e}", tmp.display()))?;
    std::fs::rename(&tmp, mc).map_err(|e| format!("无法更新 {}（是否还有 mc 在运行？）：{e}", mc.display()))
}

/// mc processes started for a transfer, so the page can pause, resume or cancel them.
#[derive(Default)]
struct Transfers(Mutex<HashMap<String, Arc<Running>>>);

struct Running {
    child: Mutex<Child>,
    /// Threads of the mc process that a pause suspended, so that resuming touches exactly those.
    paused_threads: Mutex<HashSet<u32>>,
}

#[derive(Serialize)]
struct McResult {
    code: i32,
    output: String,
}

#[derive(Serialize, Clone)]
struct McOutput {
    line: String,
    /// The transfer the line belongs to, so the page shows its progress on the right row when several run at once.
    transfer_id: Option<String>,
}

/// Collected mc output. Transfers keep only their last lines.
struct Output {
    lines: VecDeque<String>,
    limit: Option<usize>,
}

impl Output {
    fn push(&mut self, line: &str) {
        self.lines.push_back(line.to_owned());
        if let Some(limit) = self.limit {
            while self.lines.len() > limit {
                self.lines.pop_front();
            }
        }
    }
}

/// Runs mc with `args` and returns its exit code and output. `input` goes to mc's stdin (alias set reads the
/// keys from there). With `emit_output`, each output line is also sent to the page as an `mc-output` event.
#[tauri::command]
async fn run_mc(
    app: AppHandle,
    args: Vec<String>,
    input: Option<String>,
    emit_output: bool,
    transfer_id: Option<String>,
) -> Result<McResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_mc_blocking(&app, args, input, emit_output, transfer_id))
        .await
        .map_err(|e| e.to_string())?
}

fn run_mc_blocking(
    app: &AppHandle,
    args: Vec<String>,
    input: Option<String>,
    emit_output: bool,
    transfer_id: Option<String>,
) -> Result<McResult, String> {
    let runtime = app.state::<Runtime>();
    if let Some(error) = &runtime.mc_error {
        return Err(error.clone());
    }
    let mut child = runtime
        .mc()
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 mc：{e}"))?;

    let output = Arc::new(Mutex::new(Output { lines: VecDeque::new(), limit: emit_output.then_some(TRANSFER_OUTPUT_LINES) }));
    let streams: [Option<Box<dyn Read + Send>>; 2] = [
        child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
        child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
    ];
    let readers: Vec<_> = streams
        .into_iter()
        .flatten()
        .map(|stream| {
            let (app, output, transfer_id) = (app.clone(), output.clone(), transfer_id.clone());
            std::thread::spawn(move || {
                for_each_line(stream, |line| {
                    output.lock().unwrap().push(line);
                    if emit_output {
                        let _ = app.emit("mc-output", McOutput { line: line.to_owned(), transfer_id: transfer_id.clone() });
                    }
                })
            })
        })
        .collect();
    if let Some(mut stdin) = child.stdin.take() {
        if let Some(text) = input {
            let _ = stdin.write_all(text.as_bytes());
        }
    } // stdin is dropped (closed) here, so mc never waits for more input

    let running = Arc::new(Running { child: Mutex::new(child), paused_threads: Mutex::default() });
    let transfers = app.state::<Transfers>();
    if let Some(id) = &transfer_id {
        transfers.0.lock().unwrap().insert(id.clone(), running.clone());
    }
    // Poll rather than wait(), so control_transfer can take the lock in the meantime.
    let status = loop {
        match running.child.lock().unwrap().try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {}
            Err(e) => break Err(e.to_string()),
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    if let Some(id) = &transfer_id {
        transfers.0.lock().unwrap().remove(id);
    }
    for reader in readers {
        let _ = reader.join();
    }
    let status = status?;
    let output = output.lock().unwrap().lines.iter().map(String::as_str).collect::<Vec<_>>().join("\n");
    Ok(McResult { code: status.code().unwrap_or(-1), output })
}

/// Calls `on_line` for each line of `stream`. mc redraws its progress line with \r, so \r ends a line too.
fn for_each_line(mut stream: impl Read, mut on_line: impl FnMut(&str)) {
    let (mut buf, mut line) = ([0u8; 8192], Vec::new());
    loop {
        let n = match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        for &byte in &buf[..n] {
            if byte == b'\n' || byte == b'\r' {
                if !line.is_empty() {
                    on_line(&String::from_utf8_lossy(&line));
                    line.clear();
                }
            } else {
                line.push(byte);
            }
        }
    }
    if !line.is_empty() {
        on_line(&String::from_utf8_lossy(&line));
    }
}

/// Pauses (`suspend`), resumes (`resume`) or cancels (`kill`) the mc process of a running transfer.
#[tauri::command]
fn control_transfer(transfers: State<'_, Transfers>, transfer_id: String, action: String) -> Result<(), String> {
    let running = transfers
        .0
        .lock()
        .unwrap()
        .get(&transfer_id)
        .cloned()
        .ok_or_else(|| "这个传输已经结束".to_string())?;
    match action.as_str() {
        "kill" => running.child.lock().unwrap().kill().map_err(|e| format!("无法结束 mc：{e}")),
        "suspend" => pause(&running, true),
        "resume" => pause(&running, false),
        other => Err(format!("未知操作：{other}")),
    }
}
/// Pauses or resumes the mc process by suspending or resuming its threads. mc is a Go program that can start
/// threads on its own, so a pause repeats until a pass finds no thread left running.
#[cfg(windows)]
fn pause(running: &Running, suspend: bool) -> Result<(), String> {
    let pid = running.child.lock().unwrap().id();
    let mut paused = running.paused_threads.lock().unwrap();
    if suspend {
        for _ in 0..8 {
            let fresh: Vec<u32> = threads_of(pid)?.into_iter().filter(|t| !paused.contains(t)).collect();
            if fresh.is_empty() {
                break;
            }
            for thread in fresh {
                if suspend_thread(thread, true) {
                    paused.insert(thread);
                }
            }
        }
        if paused.is_empty() {
            return Err("无法暂停 mc".into());
        }
    } else {
        for thread in paused.drain() {
            suspend_thread(thread, false);
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn pause(_running: &Running, _suspend: bool) -> Result<(), String> {
    Err("暂停只支持 Windows".into())
}

/// IDs of the threads that belong to process `pid`.
#[cfg(windows)]
fn threads_of(pid: u32) -> Result<Vec<u32>, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    let mut threads = Vec::new();
    // SAFETY: plain Win32 calls; the snapshot handle is closed before returning.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err("无法读取 mc 的线程".into());
        }
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut more = Thread32First(snapshot, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                threads.push(entry.th32ThreadID);
            }
            more = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    Ok(threads)
}

/// Suspends or resumes one thread; returns whether it worked.
#[cfg(windows)]
fn suspend_thread(thread_id: u32, suspend: bool) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, SuspendThread, THREAD_SUSPEND_RESUME};
    // SAFETY: plain Win32 calls; the thread handle is closed before returning.
    unsafe {
        let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, thread_id);
        if thread.is_null() {
            return false;
        }
        let previous = if suspend { SuspendThread(thread) } else { ResumeThread(thread) };
        CloseHandle(thread);
        previous != u32::MAX
    }
}

#[derive(Serialize)]
struct PathInfo {
    name: String,
    is_dir: bool,
    /// Bytes; for a folder, the total of all files inside it.
    size: u64,
}

#[tauri::command]
async fn path_info(path: String) -> Result<PathInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let meta = std::fs::metadata(p).map_err(|e| format!("读取不到 {path}：{e}"))?;
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.clone());
        let size = if meta.is_dir() { folder_size(p) } else { meta.len() };
        Ok(PathInfo { name, is_dir: meta.is_dir(), size })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Total size of the files under `dir`. Symbolic links are not followed.
fn folder_size(dir: &Path) -> u64 {
    let (mut total, mut pending) = (0, vec![dir.to_path_buf()]);
    while let Some(folder) = pending.pop() {
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => pending.push(entry.path()),
                Ok(kind) if kind.is_file() => total += entry.metadata().map(|m| m.len()).unwrap_or(0),
                _ => {}
            }
        }
    }
    total
}

/// The file dialogs block until the user closes them, so they run off the async runtime's threads.
async fn dialog<T: Send + 'static>(window: WebviewWindow, show: impl FnOnce(WebviewWindow) -> Option<T> + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(move || show(window)).await.ok().flatten()
}

#[tauri::command]
async fn pick_files(window: WebviewWindow) -> Option<Vec<String>> {
    dialog(window, |w| {
        let files = w.dialog().file().set_parent(&w).blocking_pick_files()?;
        Some(files.into_iter().filter_map(|f| f.into_path().ok()).map(|p| p.display().to_string()).collect())
    })
    .await
}

#[tauri::command]
async fn pick_folder(window: WebviewWindow) -> Option<String> {
    dialog(window, |w| {
        let folder = w.dialog().file().set_parent(&w).blocking_pick_folder()?;
        folder.into_path().ok().map(|p| p.display().to_string())
    })
    .await
}

#[tauri::command]
async fn pick_save_path(window: WebviewWindow, default_name: String) -> Option<String> {
    dialog(window, move |w| {
        let file = w.dialog().file().set_parent(&w).set_file_name(default_name).blocking_save_file()?;
        file.into_path().ok().map(|p| p.display().to_string())
    })
    .await
}

#[derive(Serialize)]
struct RuntimeInfo {
    version: String,
    mc_path: String,
    config_dir: String,
}

#[tauri::command]
async fn runtime_info(app: AppHandle) -> Result<RuntimeInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = app.state::<Runtime>();
        if let Some(error) = &runtime.mc_error {
            return Err(error.clone());
        }
        let out = runtime
            .mc()
            .arg("--version")
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("无法运行 mc：{e}"))?;
        let text = String::from_utf8_lossy(&out.stdout);
        let version = text.lines().next().unwrap_or_default().trim().to_owned();
        if !out.status.success() || version.is_empty() {
            return Err("mc 没有正常返回版本号".into());
        }
        Ok(RuntimeInfo {
            version,
            mc_path: runtime.mc.display().to_string(),
            config_dir: runtime.config.display().to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Re-signs a presigned link from `mc share download` with image processing parameters included (see media.rs).
/// The keys are read from mc's config for `alias` and never leave this process.
#[tauri::command]
fn sign_media_url(app: AppHandle, alias: String, url: String, params: Vec<(String, String)>) -> Result<String, String> {
    let runtime = app.state::<Runtime>();
    let path = runtime.config.join("config.json");
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读取不到 mc 配置 {}：{e}", path.display()))?;
    let config: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("mc 配置格式不对：{e}"))?;
    let entry = &config["aliases"][&alias];
    let (Some(access_key), Some(secret_key)) = (entry["accessKey"].as_str(), entry["secretKey"].as_str()) else {
        return Err(format!("mc 配置里找不到连接 {alias} 的密钥"));
    };
    media::resign(&url, &params, access_key, secret_key, Some(&media::amz_now()))
}

/// Opens an http(s) link in the default browser.
#[tauri::command]
fn open_in_browser(app: AppHandle, url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("只能打开 http 或 https 链接".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| format!("无法打开浏览器：{e}"))
}

/// Mica needs Windows 11 (build 22000 or later). MINIO_GUI_NO_MICA=1 forces the plain background, e.g. to test it.
fn use_mica() -> bool {
    std::env::var_os("MINIO_GUI_NO_MICA").is_none() && windows_build() >= 22000
}

#[cfg(windows)]
fn windows_build() -> u32 {
    use windows_sys::Wdk::System::SystemServices::RtlGetVersion;
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;
    // SAFETY: RtlGetVersion fills the struct we pass; it reports the real version even without an OS manifest.
    unsafe {
        let mut info: OSVERSIONINFOW = std::mem::zeroed();
        info.dwOSVersionInfoSize = size_of::<OSVERSIONINFOW>() as u32;
        if RtlGetVersion(&mut info) == 0 { info.dwBuildNumber } else { 0 }
    }
}

#[cfg(not(windows))]
fn windows_build() -> u32 {
    0
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Launching the app again only brings the open window to the front. Must be the first plugin.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            run_mc,
            control_transfer,
            path_info,
            pick_files,
            pick_folder,
            pick_save_path,
            runtime_info,
            sign_media_url,
            open_in_browser
        ])
        .setup(|app| {
            let runtime = Runtime::new();
            let app_data = runtime.app_data.clone();
            app.manage(runtime);
            app.manage(Transfers::default());
            let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("MinIO MC GUI")
                .inner_size(1100.0, 760.0)
                .min_inner_size(720.0, 520.0)
                .data_directory(app_data);
            if use_mica() {
                // The window background is the system's Mica material; the page then draws no background of its
                // own (see :root[data-mica] in src/styles).
                window = window
                    .transparent(true)
                    .effects(EffectsBuilder::new().effect(Effect::Mica).build())
                    .initialization_script("window.__MINIO_GUI_MICA__ = true;");
            }
            window.build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building MinIO MC GUI")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                // Don't leave an mc process running, or paused, after the window is gone.
                if let Some(transfers) = app.try_state::<Transfers>() {
                    for (_, running) in transfers.0.lock().unwrap().drain() {
                        let _ = running.child.lock().unwrap().kill();
                    }
                }
            }
        });
}
