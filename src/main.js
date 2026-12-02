// MinIO MC GUI: the page logic. Every storage operation runs mc through the Rust side (src-tauri/src/lib.rs),
// reached with Tauri's global API (withGlobalTauri in tauri.conf.json).
import { createMediaDialog, IMAGE_PATTERN } from './media.js';
import { fileType, fileTypeIcon, fileTypeLabel } from './file-types.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { getCurrentWebview } = window.__TAURI__.webview;

const $ = id => document.getElementById(id);
const state = {
  view: 'objects', connected: false,
  /** mc commands running that are not transfers (listing, alias, share…). While one runs, refresh and 选择文件 wait. */
  pending: 0,
  /** Bumped whenever the connection changes, so a listing that comes back late for the previous one is dropped. */
  session: 0,
  connections: [], activeConnectionId: null, editingConnectionId: null, objects: [],
  connectionResolver: null, confirmResolver: null,
  transfers: [],
  /** Keys of objects that the last upload added or changed; their rows light up once (08-objects.css). */
  freshKeys: new Set(),
};

/** Windows' "Animation effects" switch. CSS motion is turned off for it in 12-responsive.css; script animations check this. */
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/** Plays a short Web Animations effect unless motion is reduced. */
function play(element, keyframes, options) {
  if (!reducedMotion.matches && element) element.animate(keyframes, options);
}

function log(text) {
  const line = String(text || '').replace(/\r/g, '').trim();
  if (!line) return;
  const box = $('logBox');
  box.textContent += '[' + new Date().toLocaleTimeString() + '] ' + line + '\n';
  box.scrollTop = box.scrollHeight;
}

function setStatus(text, kind) {
  $('statusPill').textContent = text;
  $('statusPill').title = text;
  $('statusPill').className = 'status-pill ' + (kind || 'idle');
  $('statusDot').className = 'status-dot ' + (kind || 'idle');
}

const VIEWS = { objects: 'view-objects', transfers: 'view-transfers', logs: 'view-logs' };

function showView(view) {
  if (!VIEWS[view]) return;
  state.view = view;
  for (const [name, id] of Object.entries(VIEWS)) $(id).classList.toggle('hidden', name !== view);
  for (const button of document.querySelectorAll('[data-view]')) {
    const current = button.dataset.view === view;
    button.classList.toggle('active', current);
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

let shownTransferCount = 0;
/**
 * The count on the 传输 nav item: transfers not finished yet (waiting, running or paused, as in the queue summary).
 * It pops in when it appears (07-sidebar.css) and bumps when it goes up.
 */
function updateTransferCount() {
  const active = state.transfers.filter(t => ['queued', 'running', 'paused'].includes(t.status)).length;
  const badge = $('navTransferCount');
  badge.textContent = String(active);
  badge.classList.toggle('hidden', active === 0);
  if (active > shownTransferCount && shownTransferCount > 0) {
    play(badge, [{ scale: 1 }, { scale: 1.32 }, { scale: 1 }], { duration: 380, easing: 'cubic-bezier(.3, .7, .4, 1)' });
  }
  shownTransferCount = active;
}
function updateButtons() {
  const busy = state.pending > 0;
  $('disconnectButton').disabled = !state.connected && !busy;
  $('refreshButton').disabled = !state.connected || busy;
  $('chooseFilesButton').disabled = !state.connected || busy;
  $('clearCompletedButton').disabled = !state.transfers.some(t => t.status === 'done');
  updateTransferCount();
}

/**
 * Counts the mc commands of the current connection that are not transfers; while one runs, the status line says
 * so and 刷新 and 选择文件 wait. A new session (connect or disconnect) starts the count again, so a command still
 * running for the previous connection holds nothing up.
 */
function setBusy(busy, session) {
  if (busy) state.pending += 1;
  else if (session === state.session) state.pending = Math.max(0, state.pending - 1);
  if (busy) setStatus('正在处理', 'working');
  updateButtons();
}

/** Starts a new connection session: whatever the previous connection still has running reports nowhere. */
function newSession() {
  state.session += 1;
  state.pending = 0;
  return state.session;
}

/**
 * While transfers run, the status line says so, with the pulsing dot; once they are all paused it says that
 * instead, without the pulse. Another command that is running owns the status line until it ends.
 */
function showTransferActivity() {
  if (state.pending) return;
  const running = state.transfers.filter(t => t.status === 'running').length;
  const paused = state.transfers.filter(t => t.status === 'paused').length;
  if (running) setStatus('正在传输 · ' + running + ' 个任务', 'working');
  else if (paused) setStatus('已暂停 · ' + paused + ' 个任务', 'idle');
}

function showError(title, message) {
  $('errorTitle').textContent = String(title) + '：';
  $('errorMessage').textContent = String(message);
  $('errorBanner').classList.remove('hidden');
}

function hideError() {
  $('errorBanner').classList.add('hidden');
  $('errorTitle').textContent = '';
  $('errorMessage').textContent = '';
}

/** Title and advice for a failed mc command, from its output. */
function explainMcError(output) {
  const text = String(output || '');
  if (/certificate signed by unknown authority|x509:/i.test(text)) return ['TLS 证书不受信任', 'S3 地址返回的证书链无法被本机验证。请检查服务商证书链或公司代理证书。'];
  if (/alias does not exist|no such alias|alias not found/i.test(text)) return ['连接配置缺失', 'mc 里找不到这个连接的凭据。请点击侧栏「更新凭据」重新填写 Access Key 与 Secret Key。'];
  if (/SignatureDoesNotMatch|InvalidAccessKeyId|Access\s*Denied|InvalidAccessKey/i.test(text)) return ['凭据或权限失败', '请检查 Access Key、Secret Key，以及该桶的访问权限。'];
  if (/NoSuchBucket|bucket does not exist/i.test(text)) return ['桶不存在', '请检查桶名称和当前 S3 地址是否匹配。'];
  if (/dial tcp|timeout|connection refused|no such host|network is unreachable/i.test(text)) return ['网络连接失败', '请检查当前电脑到 S3 API 地址的网络、代理和 DNS。'];
  return ['mc 操作失败', '请展开运行日志查看原始错误。'];
}

const UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };

function formatSize(bytes) {
  let value = Number(bytes) || 0;
  if (value === 0) return '0 B';
  const names = Object.keys(UNITS);
  let i = 0;
  while (value >= 1024 && i < names.length - 1) { value /= 1024; i += 1; }
  const digits = i === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits) + ' ' + names[i];
}
function formatSpeed(bytesPerSecond) {
  return Number(bytesPerSecond) > 0 ? formatSize(bytesPerSecond) + '/s' : '等待速度';
}

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
}

function toBytes(value, unit) {
  return Number(value) * (UNITS[unit] || 1);
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = n => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
    pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}

function escapeHtml(text) {
  return String(text).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c]);
}

function baseName(path) {
  const trimmed = String(path).replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

// ---- connections (names and addresses in localStorage; mc keeps the keys in mc-config) ----

const CONNECTIONS_KEY = 'minio-mc-connections';
const ACTIVE_KEY = 'minio-mc-active';
const OLD_KEYS = ['minio-mc-endpoint', 'minio-mc-bucket'];

function loadConnections() {
  for (const key of OLD_KEYS) localStorage.removeItem(key);
  try {
    const raw = localStorage.getItem(CONNECTIONS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    state.connections = Array.isArray(list) ? list.filter(c => c && c.id && c.alias && c.endpoint) : [];
  } catch (e) {
    state.connections = [];
    log('读取连接列表失败：' + e);
  }
  const savedId = localStorage.getItem(ACTIVE_KEY);
  const saved = state.connections.find(c => c.id === savedId);
  state.activeConnectionId = saved ? saved.id : state.connections.length ? state.connections[0].id : null;
}

function saveConnections() {
  localStorage.setItem(CONNECTIONS_KEY, JSON.stringify(state.connections));
  if (state.activeConnectionId) localStorage.setItem(ACTIVE_KEY, state.activeConnectionId);
  else localStorage.removeItem(ACTIVE_KEY);
}

function activeConnection() {
  return state.connections.find(c => c.id === state.activeConnectionId) || null;
}

function describeServer(connection) {
  if (!connection) return '点击左侧「连接 MinIO」创建第一个连接';
  return connection.endpoint + (connection.bucket ? ' · ' + connection.bucket : ' · 全部桶');
}

/** mc path of the active connection's root: its bucket, or all buckets. */
function rootTarget() {
  const c = activeConnection();
  if (!c) return '';
  return c.bucket ? c.alias + '/' + c.bucket : c.alias + '/';
}

function uploadTarget() {
  const target = rootTarget();
  return target ? (target.endsWith('/') ? target : target + '/') : '';
}

function objectTarget(key) {
  const c = activeConnection();
  if (!c) return '';
  const path = String(key || '').trim().replaceAll('\\', '/').replace(/^\/+/, '');
  if (!path) return '';
  return c.bucket ? c.alias + '/' + c.bucket + '/' + path : c.alias + '/' + path;
}

/** A new mc alias derived from the connection name, unique among the saved connections. */
function newAlias(name) {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);
  const base = slug ? 'c-' + slug : 'c-conn';
  const used = new Set(state.connections.map(c => c.alias));
  let alias = base;
  for (let n = 2; used.has(alias); n += 1) alias = base + '-' + n;
  return alias;
}
function renderConnections() {
  const current = activeConnection();
  $('connectionHint').classList.toggle('hidden', state.connections.length > 0);
  $('connectionList').innerHTML = state.connections.map(c => {
    const id = escapeHtml(c.id);
    return '<article class="connection-tab' + (c.id === state.activeConnectionId ? ' active' : '') + '">' +
      '<button class="connection-tab-main" type="button" data-connect="' + id + '">' +
      '<span class="connection-tab-name">' + escapeHtml(c.name) + '</span>' +
      '<span class="connection-tab-meta">' + escapeHtml(c.bucket || '全部桶') + ' · ' + escapeHtml(String(c.endpoint).replace(/^https?:\/\//, '')) + '</span>' +
      '</button>' +
      '<button class="connection-tab-remove" type="button" data-delete="' + id + '" aria-label="删除连接">×</button>' +
      '</article>';
  }).join('');
  $('reauthButton').disabled = !current;
  $('disconnectButton').disabled = !state.connected;
  $('workspaceName').textContent = current ? current.name : '未创建连接';
  $('workspaceServer').textContent = describeServer(current);
  $('workspaceServer').title = current ? describeServer(current) : '';
}

// ---- running mc ----

/**
 * Reads progress ("12.3 MiB / 45.6 MiB ... 21.4 MiB/s") from an mc output line into the transfer it came from.
 * Each line carries its transfer's id (lib.rs), so a download started during an upload gets its own numbers.
 */
function applyProgress(line, transferId) {
  const t = transferId ? state.transfers.find(x => x.id === transferId) : null;
  if (!t) return false;
  const text = String(line).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ' ').replace(/\s+/g, ' ').trim();
  const sizes = text.match(/([0-9]+(?:\.[0-9]+)?)\s*(B|KiB|MiB|GiB|TiB)\s*\/\s*(?:([0-9]+(?:\.[0-9]+)?)\s*(B|KiB|MiB|GiB|TiB)|\?)/i);
  if (!sizes) return false;
  t.transferred = toBytes(sizes[1], sizes[2]);
  if (sizes[3] && sizes[4]) t.total = Math.max(t.total, toBytes(sizes[3], sizes[4]));
  const percent = text.match(/([0-9]{1,3})%/);
  if (percent) t.progress = Math.min(100, Number(percent[1]));
  else if (t.total) t.progress = Math.min(100, t.transferred * 100 / t.total);
  const speed = text.match(/([0-9]+(?:\.[0-9]+)?)\s*(B|KiB|MiB|GiB|TiB)\/s/i);
  if (speed) t.speed = toBytes(speed[1], speed[2]);
  t.message = (t.kind === 'download' ? '正在下载' : '正在上传') + (t.speed > 0 ? ' · ' + formatSpeed(t.speed) : '');
  updateTransferRow(t);
  return true;
}

function onMcOutput(line, transferId) {
  try {
    if (applyProgress(line, transferId)) return;
  } catch (e) {
    console.warn('进度解析失败：', e);
  }
  log(line);
}
/**
 * Runs mc and reports failures in the status line and error banner. With emitOutput (the default), mc's output
 * arrives line by line as mc-output events while it runs; otherwise only the final output is returned.
 */
async function runMc(args, input, emitOutput, transferId) {
  const emit = emitOutput !== false;
  // A transfer has its own row and buttons, so it does not hold up refreshing or picking more files.
  const transfer = !!transferId;
  const session = state.session;
  if (!transfer) setBusy(true);
  log('> mc ' + args.join(' '));
  try {
    const result = await invoke('run_mc', { args, input: input ?? null, emitOutput: emit, transferId: transferId || null });
    // A listing that ends after the connection changed belongs to the previous one: it only goes to the log.
    // (A transfer still reports: its row and its failure matter wherever the user is now.)
    if (!transfer && session !== state.session) {
      if (result.code !== 0 && !emit && result.output) log(result.output);
      return result;
    }
    if (result.code === 0) {
      setStatus(state.connected ? '已连接' : '已完成', 'ok');
    } else if (transfer && state.transfers.some(t => t.id === transferId && t.cancelled)) {
      hideError();
      setStatus(state.connected ? '已取消任务' : '已取消', 'idle');
    } else {
      const [title, advice] = explainMcError(result.output);
      setStatus(title, 'error');
      showError(title, advice);
      if (!emit && result.output) log(result.output);
    }
    return result;
  } catch (e) {
    log(e);
    if (transfer || session === state.session) {
      setStatus('程序执行失败', 'error');
      showError('程序执行失败', e);
    }
    throw e;
  } finally {
    if (!transfer) {
      setBusy(false, session);
      showTransferActivity();
    }
  }
}

// ---- dialogs ----

function openConnectionForm(existing) {
  $('connectionForm').reset();
  $('connectionFormError').classList.add('hidden');
  $('connectionTitle').textContent = existing ? '更新凭据' : '新建连接';
  $('connectionNameInput').value = existing ? existing.name : '';
  $('connectionEndpointInput').value = existing ? existing.endpoint : '';
  $('connectionBucketInput').value = (existing && existing.bucket) || '';
  $('connectionModal').classList.remove('hidden');
  state.editingConnectionId = existing ? existing.id : null;
  $(existing ? 'connectionKeyInput' : 'connectionNameInput').focus();
  return new Promise(resolve => { state.connectionResolver = resolve; });
}

function closeConnectionForm(values) {
  $('connectionModal').classList.add('hidden');
  const resolve = state.connectionResolver;
  state.connectionResolver = null;
  if (resolve) resolve(values || null);
}
function confirmAction(title, message, okLabel) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  $('confirmOkButton').textContent = okLabel || '确定';
  $('confirmModal').classList.remove('hidden');
  $('confirmCancelButton').focus();
  return new Promise(resolve => { state.confirmResolver = resolve; });
}

function closeConfirm(ok) {
  $('confirmModal').classList.add('hidden');
  const resolve = state.confirmResolver;
  state.confirmResolver = null;
  if (resolve) resolve(!!ok);
}

// ---- connecting ----

async function editConnection(existing) {
  const values = await openConnectionForm(existing);
  if (values) await saveConnection(values);
}

async function saveConnection(values) {
  hideError();
  const editing = state.editingConnectionId ? state.connections.find(c => c.id === state.editingConnectionId) : null;
  const alias = editing ? editing.alias : newAlias(values.name);
  // The keys go to mc through stdin, so they never appear in the log or a command line.
  const result = await runMc(['alias', 'set', alias, values.endpoint, '--api', 'S3v4'], values.accessKey + '\n' + values.secretKey + '\n', true);
  if (result.code !== 0) return;
  const connection = {
    id: editing ? editing.id : 'conn-' + Date.now().toString(36),
    name: values.name, endpoint: values.endpoint, bucket: values.bucket, alias,
  };
  const server = endpoint => String(endpoint || '').trim().replace(/\/+$/, '').toLowerCase();
  // Like picking another connection in the sidebar: leaving the current one, or pointing it at another server (its
  // mc alias now leads there), drops the uploads that have not started, since they were meant for the old place.
  const leaving = state.connected && (connection.id !== state.activeConnectionId || (editing && server(editing.endpoint) !== server(connection.endpoint)));
  if (editing) Object.assign(editing, connection);
  else state.connections.push(connection);
  if (leaving) disconnect();
  state.activeConnectionId = connection.id;
  state.editingConnectionId = null;
  saveConnections();
  renderConnections();
  log('连接已保存：' + connection.name + ' → ' + alias);
  await connect();
}

async function connect() {
  if (!activeConnection()) {
    await editConnection(null);
    return;
  }
  hideError();
  const session = newSession();
  state.connected = true;
  state.freshKeys.clear();
  uploadedTo.clear();
  // The rows on screen may belong to the old settings (another bucket, say): clear them, so that no row action can
  // reach an object of the same name in the new place while its list loads.
  clearObjectList('正在读取对象');
  setStatus('正在读取对象', 'working');
  let ok = false;
  try {
    ok = await refreshObjects();
  } catch (e) {
    log(e);
  }
  if (session !== state.session) return; // another connection was picked meanwhile
  if (!ok) {
    state.connected = false;
    // Uploads still waiting would sit there for good; they fail instead, and a failed file can be added again.
    for (const t of state.transfers) {
      if (t.kind === 'upload' && t.status === 'queued') {
        t.status = 'failed';
        t.error = '连接失败，未上传';
      }
    }
    setStatus('连接失败', 'error');
    renderConnections();
    renderTransfers();
    updateButtons();
    return;
  }
  setStatus('已连接 · ' + state.objects.length + ' 个对象', 'ok');
  showView('objects');
  // the list of the new connection fades in instead of replacing the empty message in one frame
  play($('objectBody'), [{ opacity: 0, translate: '0 6px' }, { opacity: 1, translate: '0 0' }], { duration: 320, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  updateButtons();
}

async function switchConnection(id) {
  const connection = state.connections.find(c => c.id === id);
  if (!connection) return;
  if (connection.id === state.activeConnectionId && state.connected) {
    showView('objects');
    return;
  }
  if (state.connected) disconnect();
  state.activeConnectionId = connection.id;
  saveConnections();
  renderConnections();
  await connect();
}

async function deleteConnection(id) {
  const connection = state.connections.find(c => c.id === id);
  if (!connection) return;
  if (!await confirmAction('删除连接', '删除连接「' + connection.name + '」？\n\nmc 配置中该连接的凭据也会一并移除。', '删除连接')) return;
  if ((await runMc(['alias', 'remove', connection.alias], null, true)).code !== 0) log('mc alias remove 失败，仅从列表删除：' + connection.alias);
  state.connections = state.connections.filter(c => c.id !== id);
  if (state.activeConnectionId === id) {
    state.activeConnectionId = state.connections.length ? state.connections[0].id : null;
    disconnect();
  }
  saveConnections();
  renderConnections();
}

/** Empties the object list and its counts; label is what the hidden count label says meanwhile. */
function clearObjectList(label) {
  state.objects = [];
  $('objectBody').innerHTML = '';
  $('emptyState').classList.remove('hidden');
  $('objectCount').textContent = '0';
  $('objectCountLabel').textContent = label;
  $('visibleCount').textContent = '0 个';
  $('rootPath').textContent = '—';
}

function disconnect() {
  newSession();
  state.connected = false;
  state.freshKeys.clear();
  const dropped = state.transfers.filter(t => t.status === 'queued').length;
  if (dropped) log('已移除 ' + dropped + ' 个还没开始的上传（连接已断开或已切换）');
  // Paused transfers stay too: their mc process is still there, waiting to be resumed or cancelled.
  state.transfers = state.transfers.filter(t => t.status === 'running' || t.status === 'paused');
  clearObjectList('未连接');
  hideError();
  setStatus('未连接', 'idle');
  renderTransfers();
  updateButtons();
}

// ---- objects ----

function parseObjects(output) {
  const objects = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item.status === 'error' || !item.key) continue;
      objects.push({ key: item.key, size: Number(item.size || 0), lastModified: item.lastModified || '', type: item.type || 'file', etag: item.etag || '' });
    } catch {
      // not a JSON line (mc prints a few plain messages on first use of a config folder)
    }
  }
  return objects;
}

/**
 * Reloads the object list. With markChanges (after uploads), objects that are new or changed light up once.
 * Returns true when the list was shown, false when listing failed, and null when the connection changed while it
 * was loading (the late list belongs to the previous connection and is dropped).
 */
async function refreshObjects({ markChanges = false } = {}) {
  if (!state.connected) return false;
  const session = state.session;
  hideError();
  const result = await runMc(['--json', 'ls', '--recursive', rootTarget()], null, false);
  if (session !== state.session) return null;
  if (result.code !== 0) return false;
  const c = activeConnection();
  const version = o => o.size + '|' + o.lastModified + '|' + o.etag;
  const before = new Map(state.objects.map(o => [o.key, version(o)]));
  state.objects = parseObjects(result.output);
  if (markChanges && !reducedMotion.matches) {
    for (const o of state.objects) if (before.get(o.key) !== version(o)) state.freshKeys.add(o.key);
  }
  renderObjects();
  $('objectCount').textContent = String(state.objects.length);
  $('objectCountLabel').textContent = state.objects.length + ' 个对象';
  $('rootPath').textContent = c ? c.endpoint + (c.bucket ? '/' + c.bucket : '') : '—';
  updateTransferCount();
  return true;
}

const svg = paths => '<svg viewBox="0 0 24 24" aria-hidden="true">' + paths.map(d => '<path d="' + d + '"/>').join('') + '</svg>';
const SHARE_ICON = svg(['M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1', 'M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1']);
const DOWNLOAD_ICON = svg(['M12 4v10M8 10l4 4 4-4M5 19h14']);
const DELETE_ICON = svg(['M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13', 'M10 11v6M14 11v6']);
const MEDIA_ICON = svg(['M4 7h9M17 7h3M4 17h3M11 17h9', 'M13 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M7 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0']);

/** The image processing dialog (media.js); created once the page is wired up. */
let media = null;
function renderObjects() {
  const query = $('searchBox').value.trim().toLowerCase();
  const visible = state.objects.filter(o => o.key.toLowerCase().includes(query));
  $('visibleCount').textContent = visible.length + ' 个';
  $('objectBody').innerHTML = visible.map(o => {
    const key = escapeHtml(o.key);
    const type = fileType(o.key, o.type === 'folder');
    return '<tr data-key="' + key + '"' + (state.freshKeys.has(o.key) ? ' class="is-fresh"' : '') + '>' +
      '<td class="object-name"><span class="file-icon" data-type="' + type + '" title="' + fileTypeLabel(type) + '">' + fileTypeIcon(type) + '</span>' +
      '<span class="object-key">' + key + '</span></td>' +
      '<td class="numeric">' + formatSize(o.size) + '</td>' +
      '<td class="date-cell">' + escapeHtml(formatDate(o.lastModified)) + '</td>' +
      '<td><span class="row-actions">' +
      (IMAGE_PATTERN.test(o.key) ? '<button class="row-action" type="button" data-media="' + key + '" title="缩放、裁剪、转格式、加水印">' + MEDIA_ICON + '处理</button>' : '') +
      '<button class="row-action" type="button" data-share="' + key + '" title="分享链接">' + SHARE_ICON + '分享</button>' +
      '<button class="row-action" type="button" data-download="' + key + '" title="下载到本机">' + DOWNLOAD_ICON + '下载</button>' +
      '<button class="row-action danger" type="button" data-delete-object="' + key + '" title="删除对象">' + DELETE_ICON + '删除</button>' +
      '</span></td></tr>';
  }).join('');
  $('emptyState').classList.toggle('hidden', visible.length > 0);
}

async function deleteObject(o) {
  if (!state.connected || !activeConnection()) return showError('尚未连接', '请先在左侧点一个连接，再删除对象。');
  const folder = o.type === 'folder';
  const message = folder
    ? '删除目录「' + o.key + '」及其下所有对象？\n\n该操作不可恢复。'
    : '删除对象「' + o.key + '」？\n\n该操作不可恢复。';
  if (!await confirmAction(folder ? '删除目录' : '删除对象', message, '删除')) return;
  const args = folder ? ['rm', '--recursive', '--force', objectTarget(o.key)] : ['rm', objectTarget(o.key)];
  if ((await runMc(args, null, true)).code !== 0) return;
  // without a fresh list of this connection there is nothing to check the deletion against
  if (!(await refreshObjects())) return;
  if (state.objects.some(x => x.key === o.key)) {
    log('删除未生效：' + o.key);
    return showError('删除未生效', 'mc 返回成功但对象仍然存在。请检查该 Access Key 是否有删除权限，或路径是否被服务端拒绝。');
  }
  log('已删除：' + o.key);
  setStatus('已删除 · ' + baseName(o.key), 'ok');
}

// ---- transfers ----

function newTransferId() {
  return 'transfer-' + Date.now() + '-' + Math.random().toString(16).slice(2);
}

function queueSummary() {
  if (!state.transfers.length) return '暂无任务';
  const done = state.transfers.filter(t => t.status === 'done').length;
  const failed = state.transfers.filter(t => t.status === 'failed').length;
  const active = state.transfers.filter(t => ['running', 'paused', 'queued'].includes(t.status)).length;
  return (active ? active + ' 进行中 · ' : '') + done + '/' + state.transfers.length + ' 已完成' + (failed ? ' · ' + failed + ' 个失败' : '');
}
function transferDetail(t) {
  switch (t.status) {
    case 'queued': return '等待开始';
    case 'paused': return '已暂停 · ' + (t.total ? formatSize(t.transferred) + ' / ' + formatSize(t.total) : '等待继续');
    case 'cancelled': return '已取消';
    case 'done': return '已完成 · ' + formatSize(t.transferred || t.total);
    case 'failed': return t.error || '传输失败';
    case 'running': {
      const amount = t.total ? formatSize(t.transferred) + ' / ' + formatSize(t.total) : t.transferred ? formatSize(t.transferred) : '正在开始';
      return amount + (t.speed > 0 ? ' · ' + formatSpeed(t.speed) : '');
    }
    default: return t.message || '等待中';
  }
}

/** What a row says about the file: its kind and size, or that the size is still being read. */
function transferMeta(t) {
  if (t.sizing) return '正在读取大小';
  const kind = t.isDir ? '文件夹' : '文件';
  if (t.sizeUnknown) return kind + ' · 大小未知';
  if (t.isDir && !t.total) return kind; // a folder download learns its size from mc as it goes
  return kind + ' · ' + formatSize(t.total);
}

/** The buttons of a transfer's row. They depend only on its status. */
function transferActions(t) {
  const id = escapeHtml(t.id);
  let html = '';
  if (t.status === 'running') html += '<button class="queue-action" type="button" data-pause="' + id + '" title="暂停" aria-label="暂停">❚❚</button>';
  if (t.status === 'paused') html += '<button class="queue-action" type="button" data-resume="' + id + '" title="继续" aria-label="继续">▶</button>';
  if (['running', 'paused', 'queued'].includes(t.status)) html += '<button class="queue-action danger" type="button" data-cancel="' + id + '" title="取消任务" aria-label="取消任务">■</button>';
  else html += '<button class="queue-remove" type="button" data-remove-id="' + id + '" aria-label="移除任务">×</button>';
  return html;
}

const TRANSFER_STATUSES = ['queued', 'running', 'paused', 'done', 'failed', 'cancelled'];
const MOVE_ICONS = { upload: svg(['M12 18V6.5M7.5 11 12 6.5l4.5 4.5']), download: svg(['M12 5.5V17M7.5 12.5 12 17l4.5-4.5']) };
// pathLength="1" lets CSS draw the check stroke from 0 to 1 (09-transfers.css)
const DONE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path pathLength="1" d="m6.5 12.5 3.6 3.6 7.4-8.2"/></svg>';
const FAIL_ICON = svg(['M12 7v6.2M12 16.8v.01']);

/** Which button keeps keyboard focus when a row's buttons are replaced: the one doing the same or the opposite. */
const FOCUS_NEXT = { pause: '[data-resume]', resume: '[data-pause]', cancel: '[data-cancel]', removeId: '[data-remove-id]' };

/** A new row for a transfer. Its icon tile holds one glyph per state; CSS shows the one that fits. */
function createTransferRow(t) {
  const kind = t.kind === 'download' ? 'download' : 'upload';
  const row = document.createElement('article');
  row.className = 'transfer-item';
  row.dataset.itemId = t.id;
  row.dataset.kind = kind;
  row.innerHTML = '<div class="transfer-item-head"><span class="transfer-file-icon">' +
    '<span class="glyph glyph-file"></span><span class="glyph glyph-move">' + MOVE_ICONS[kind] + '</span>' +
    '<span class="glyph glyph-done">' + DONE_ICON + '</span><span class="glyph glyph-fail">' + FAIL_ICON + '</span></span>' +
    '<div class="transfer-file-copy"><strong></strong><span><span class="kind-chip ' + kind + '">' + (kind === 'download' ? '下载' : '上传') + '</span>' +
    '<span class="transfer-meta"></span></span></div><span class="queue-actions"></span></div>' +
    '<div class="progress-track"><span class="progress-fill"></span></div>' +
    '<div class="transfer-item-foot"><span class="transfer-detail"></span><span class="transfer-percent"></span></div>';
  syncTransferRow(row, t);
  return row;
}

/**
 * Brings a transfer's row up to date in place and writes only what changed. The row stays, so CSS transitions run
 * from one state to the next, and its buttons stay put while progress comes in.
 */
function syncTransferRow(row, t) {
  const status = TRANSFER_STATUSES.includes(t.status) ? t.status : 'queued';
  const before = row.dataset.status;
  const progress = Math.max(0, Math.min(100, Number(t.progress) || 0));
  if (before !== status) {
    if (before) row.classList.remove(before);
    row.classList.add(status);
    row.dataset.status = status;
    const actions = row.querySelector('.queue-actions');
    const focused = actions.contains(document.activeElement) ? Object.keys(FOCUS_NEXT).find(k => k in document.activeElement.dataset) : null;
    actions.innerHTML = transferActions(t);
    // a keyboard user keeps their place: pause becomes resume and back, cancel becomes remove
    if (focused) (actions.querySelector(FOCUS_NEXT[focused]) || actions.querySelector('button'))?.focus();
    // One-shot effects only play where they can be seen; a row that changed while the view was hidden doesn't
    // replay them later, when nothing is happening any more.
    if (before && !reducedMotion.matches && row.getClientRects().length) {
      for (const button of actions.children) button.classList.add('is-new');
      if (status === 'done' || status === 'failed') row.classList.add('just-' + status);
    }
  }
  // running, but mc has not reported a byte yet
  row.classList.toggle('is-waiting', status === 'running' && progress === 0);
  // the tile shows the file's type (and its colour while the transfer waits); a folder is known once it is sized
  const type = fileType(t.name, t.isDir);
  const tile = row.querySelector('.transfer-file-icon');
  if (tile.dataset.type !== type) {
    tile.dataset.type = type;
    tile.title = fileTypeLabel(type);
    row.querySelector('.glyph-file').innerHTML = fileTypeIcon(type);
  }
  const name = row.querySelector('.transfer-file-copy strong');
  if (name.textContent !== t.name) name.textContent = t.name;
  const tip = t.destination ? t.path + '\n→ ' + t.destination : t.path;
  if (name.title !== tip) name.title = tip;
  const text = (selector, value) => {
    const element = row.querySelector(selector);
    if (element.textContent !== value) element.textContent = value;
  };
  text('.transfer-meta', transferMeta(t));
  text('.transfer-detail', transferDetail(t));
  text('.transfer-percent', status === 'running' || status === 'paused' ? Math.round(progress) + '%' : status === 'done' ? '100%' : '');
  const fill = row.querySelector('.progress-fill');
  if (fill.style.width !== progress + '%') fill.style.width = progress + '%';
}

/** Rows still sliding out. The empty message waits until they are gone. */
const leavingRows = new Set();

/**
 * Shows state.transfers in the queue. Rows are matched to transfers by id: existing rows are updated, new ones rise
 * in (a batch one after another), and the rows of removed transfers slide out before they go.
 */
function renderTransfers() {
  $('queueSummary').textContent = queueSummary();
  const queue = $('transferQueue');
  const ids = new Set(state.transfers.map(t => t.id));
  const rows = new Map();
  const gone = [];
  for (const row of queue.querySelectorAll('.transfer-item:not([data-leaving])')) {
    if (ids.has(row.dataset.itemId)) rows.set(row.dataset.itemId, row);
    else gone.push(row);
  }
  // Rows of removed transfers start leaving first, so the placing below steps over them and never moves a row
  // that stays (moving an element restarts its animations).
  removeTransferRows(gone);
  if (state.transfers.length) queue.querySelector('.queue-empty')?.remove();
  // new rows rise in only where they can be seen (a hidden view would play it later, out of context)
  const animate = !reducedMotion.matches && queue.getClientRects().length > 0;
  let previous = null;
  let entering = 0;
  for (const t of state.transfers) {
    let row = rows.get(t.id);
    if (row) {
      syncTransferRow(row, t);
    } else {
      row = createTransferRow(t);
      if (animate) {
        row.classList.add('is-entering');
        row.style.setProperty('--enter-delay', Math.min(entering, 8) * 45 + 'ms');
      }
      entering += 1;
    }
    let next = previous ? previous.nextElementSibling : queue.firstElementChild;
    while (next && next.hasAttribute('data-leaving')) next = next.nextElementSibling;
    if (next !== row) queue.insertBefore(row, next);
    previous = row;
  }
  if (!state.transfers.length) {
    if (leavingRows.size) Promise.all([...leavingRows]).then(showEmptyQueue);
    else showEmptyQueue();
  }
  updateButtons();
}

function showEmptyQueue() {
  const queue = $('transferQueue');
  if (state.transfers.length || queue.querySelector('.queue-empty, .transfer-item')) return;
  queue.innerHTML = '<div class="queue-empty"><span class="queue-empty-icon">' + svg(['M12 4v12M7 9l5-5 5 5M5 19h14']) + '</span>' +
    '<strong>还没有传输任务</strong><span>把文件拖进对象列表或点「选择文件」即可上传；点对象的「下载」会先选择保存位置。</span></div>';
}

/**
 * Slides rows out to the right, closes the gaps they leave, then removes them. Every size is read before anything
 * is written, so a batch costs one layout. A big batch (clearing a long queue) goes at once instead: animating the
 * height of dozens of rows would re-lay out the whole list on every frame.
 */
function removeTransferRows(rows) {
  if (!rows.length) return;
  for (const row of rows) row.setAttribute('data-leaving', '');
  if (reducedMotion.matches || rows.length > 12 || !$('transferQueue').getClientRects().length) {
    for (const row of rows) row.remove();
    return;
  }
  const sizes = rows.map(row => {
    const style = getComputedStyle(row);
    return { height: row.offsetHeight + 'px', paddingTop: style.paddingTop, paddingBottom: style.paddingBottom, borderBottomWidth: style.borderBottomWidth };
  });
  const shut = { height: '0px', paddingTop: '0px', paddingBottom: '0px', borderBottomWidth: '0px' };
  rows.forEach((row, i) => {
    row.style.overflow = 'hidden';
    row.style.pointerEvents = 'none';
    const open = sizes[i];
    const animation = row.animate([
      { ...open, opacity: 1, transform: 'none' },
      { ...open, opacity: 0, transform: 'translateX(28px)', offset: 0.45 },
      { ...shut, opacity: 0, transform: 'translateX(28px)' },
    ], { duration: 440, delay: Math.min(i, 8) * 35, easing: 'cubic-bezier(.4, 0, .2, 1)', fill: 'forwards' });
    const done = animation.finished.catch(() => {}).then(() => {
      row.remove();
      leavingRows.delete(done);
    });
    leavingRows.add(done);
  });
}

/** Updates one transfer's row as progress comes in. */
function updateTransferRow(t) {
  const row = $('transferQueue').querySelector('.transfer-item[data-item-id="' + CSS.escape(t.id) + '"]:not([data-leaving])');
  if (!row) {
    renderTransfers();
    return;
  }
  syncTransferRow(row, t);
  $('queueSummary').textContent = queueSummary();
}

/**
 * Sends suspend, resume or kill to a transfer's mc process. In the first moments of a transfer its process may not
 * be registered yet (lib.rs adds it once mc is up), so during the first 3 seconds this keeps trying.
 */
async function controlTransfer(t, action) {
  for (;;) {
    try {
      return await invoke('control_transfer', { transferId: t.id, action });
    } catch (e) {
      const starting = t.status === 'running' && Date.now() < (t.startedAt || 0) + 3000;
      if (!starting) throw e;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
}

async function pauseTransfer(t) {
  try {
    await controlTransfer(t, 'suspend');
    if (t.status === 'running') {
      t.status = 'paused';
      t.message = '已暂停';
      log('已暂停：' + t.name);
    }
  } catch (e) {
    log('暂停失败：' + e);
    if (t.status === 'running') showError('暂停失败', String(e)); // a transfer that just ended needs no banner
  }
  renderTransfers();
  showTransferActivity();
  runQueue(); // a paused upload doesn't hold up the ones waiting behind it
}

async function resumeTransfer(t) {
  try {
    await controlTransfer(t, 'resume');
    if (t.status === 'paused') {
      t.status = 'running';
      t.message = '正在' + (t.kind === 'download' ? '下载' : '上传');
      log('已继续：' + t.name);
    }
  } catch (e) {
    log('继续失败：' + e);
    if (t.status === 'paused') showError('继续失败', String(e));
  }
  renderTransfers();
  showTransferActivity();
}

async function cancelTransfer(t) {
  if (t.status === 'queued') {
    t.cancelled = true;
    t.status = 'cancelled';
    t.message = '已取消';
    renderTransfers();
    return;
  }
  // runTransfer shows 已取消 only if mc then stops without finishing; a file that was already done stays done
  t.cancelled = true;
  try {
    await controlTransfer(t, 'kill');
    log('已取消：' + t.name);
  } catch (e) {
    log('取消失败：' + e);
    if (t.status === 'running' || t.status === 'paused') {
      t.cancelled = false; // it keeps going, so it wasn't cancelled
      showError('取消失败', t.name + ' 仍在传输：' + e);
    }
  }
  renderTransfers();
}

/**
 * Queues local files or folders for upload to the active connection's root. Their rows show up at once. Each one
 * starts once its own size is read (a big folder takes a while, and a folder needs --recursive), so a slow folder
 * does not hold up the files dropped with it.
 */
async function addUploads(paths) {
  const c = activeConnection();
  if (!state.connected || !c) return showError('尚未连接', '请先在左侧点一个连接，再把文件拖进来上传。');
  const added = [];
  const target = uploadTarget();
  for (const path of [...new Set((paths || []).filter(Boolean))]) {
    // A file already waiting or on its way to this place isn't queued twice; one that finished, failed or was
    // cancelled can go again, and so can one that is going to another connection.
    if (state.transfers.some(t => t.kind === 'upload' && t.path === path && t.target === target && ['queued', 'running', 'paused'].includes(t.status))) {
      log('已在上传队列中：' + baseName(path));
      continue;
    }
    const t = {
      id: newTransferId(), kind: 'upload', path, name: baseName(path), isDir: false, total: 0, sizing: true,
      // Where it goes is fixed now: switching to another bucket later can't send it somewhere else.
      target, connectionId: c.id, destination: c.name + (c.bucket ? ' / ' + c.bucket : ''),
      transferred: 0, speed: 0, progress: 0, status: 'queued', message: '等待上传', error: '',
    };
    state.transfers.push(t);
    added.push(t);
  }
  showView('transfers'); // first, so the new rows rise in where they can be seen
  renderTransfers();
  await Promise.all(added.map(async t => {
    try {
      const info = await invoke('path_info', { path: t.path });
      if (info && info.name) t.name = info.name;
      t.isDir = !!(info && info.is_dir);
      t.total = Number(info && info.size) || 0;
    } catch (e) {
      t.sizeUnknown = true;
      log('读取文件信息失败：' + e);
    }
    t.sizing = false;
    updateTransferRow(t);
    runQueue();
  }));
}

async function runTransfer(t, args) {
  t.status = 'running';
  t.startedAt = Date.now();
  t.message = t.kind === 'download' ? '正在下载' : '正在准备上传';
  renderTransfers();
  showTransferActivity();
  let result;
  try {
    result = await runMc(args, null, true, t.id);
  } catch (e) {
    // mc could not be started at all (runMc already showed why); the row must not keep looking busy
    result = { code: -1, output: String(e) };
  }
  if (t.cancelled && result.code !== 0) {
    t.status = 'cancelled';
    t.message = '已取消';
    hideError();
  } else if (result.code === 0) {
    t.status = 'done';
    t.transferred = t.total || t.transferred;
    t.progress = 100;
    t.speed = t.speed || (t.startedAt ? t.transferred * 1000 / Math.max(1, Date.now() - t.startedAt) : 0);
    t.message = '已完成 · ' + formatDuration(Date.now() - t.startedAt);
  } else {
    t.status = 'failed';
    t.error = explainMcError(result.output)[0];
  }
  renderTransfers();
  showTransferActivity();
  return result.code === 0;
}
/** Connections that got a finished upload since their list was last reloaded. */
const uploadedTo = new Set();

/**
 * Starts the next waiting upload unless one is running: uploads go one at a time, and a paused one doesn't count,
 * so it doesn't hold up the rest. Called whenever an upload becomes ready, ends or is paused. Once nothing is
 * left to upload, the object list is reloaded if uploads went to it.
 */
function runQueue() {
  if (!state.connected) return;
  const uploads = state.transfers.filter(t => t.kind === 'upload');
  if (uploads.some(t => t.status === 'running')) return;
  const next = uploads.find(t => t.status === 'queued' && !t.sizing);
  if (next) {
    startUpload(next).catch(log);
    return;
  }
  if (uploadedTo.has(state.activeConnectionId) && !uploads.some(t => t.status === 'queued')) {
    uploadedTo.clear();
    refreshObjects({ markChanges: true }).catch(log);
  }
}

async function startUpload(t) {
  const args = ['cp'];
  if (t.isDir) args.push('--recursive');
  args.push(t.path, t.target);
  if (await runTransfer(t, args)) uploadedTo.add(t.connectionId);
  runQueue();
}

function clearCompleted() {
  state.transfers = state.transfers.filter(t => t.status !== 'done');
  renderTransfers();
}

async function chooseFiles() {
  const files = await invoke('pick_files');
  if (Array.isArray(files)) await addUploads(files);
}

async function downloadObject(o) {
  if (!state.connected || !activeConnection()) return showError('尚未连接', '请先在左侧点一个连接，再下载对象。');
  const folder = o.type === 'folder';
  let target = null;
  try {
    target = folder ? await invoke('pick_folder') : await invoke('pick_save_path', { defaultName: baseName(o.key) });
  } catch (e) {
    log('选择保存位置失败：' + e);
    return showError('选择保存位置失败', e);
  }
  if (!target) return;
  const t = {
    id: newTransferId(), kind: 'download', path: o.key, name: baseName(o.key), isDir: folder, destination: target,
    total: Number(o.size) || 0, transferred: 0, speed: 0, progress: 0, status: 'running', message: '正在下载', error: '',
  };
  state.transfers.push(t);
  showView('transfers');
  await runTransfer(t, folder ? ['cp', '--recursive', objectTarget(o.key), target] : ['cp', objectTarget(o.key), target]);
}

// ---- sharing ----

let shareTarget = null;
/** Plain URL of an object; it only opens if the bucket or object allows anonymous reads. */
function directUrl(o) {
  const c = activeConnection();
  if (!c) return '';
  const endpoint = String(c.endpoint).replace(/\/+$/, '');
  const key = String(o.key).replace(/^\/+/, '');
  const path = c.bucket ? c.bucket + '/' + key : key;
  return endpoint + '/' + path.split('/').map(part => encodeURIComponent(part)).join('/');
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext && await Promise.race([
      navigator.clipboard.writeText(text).then(() => true).catch(() => false),
      new Promise(resolve => setTimeout(() => resolve(false), 1200)),
    ])) return true;
  } catch (e) {
    console.warn('clipboard API 不可用：', e);
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(area);
    return copied;
  } catch (e) {
    console.warn('复制失败：', e);
    return false;
  }
}

function openShare(o) {
  shareTarget = o;
  $('shareTarget').textContent = o.key;
  $('shareUrl').value = '';
  $('shareHint').textContent = '预签名链接：到期自动失效；永久有效期链接：不会过期，但需要对象允许匿名读取。';
  $('shareModal').classList.remove('hidden');
}

function closeShare() {
  $('shareModal').classList.add('hidden');
  shareTarget = null;
}
async function createShareLink(expire) {
  const target = shareTarget;
  if (!target) return;
  const result = await runMc(['share', 'download', '--expire', expire, '--json', objectTarget(target.key)], null, false);
  if (result.code !== 0) return;
  const line = String(result.output || '').split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith('{'));
  let url = '';
  try {
    url = JSON.parse(line).share || '';
  } catch (e) {
    console.warn('解析 share 输出失败：', e);
  }
  if (!url) {
    $('shareHint').textContent = '生成失败：未能从 mc 输出中解析出链接，请看运行日志。';
    return;
  }
  $('shareUrl').value = url;
  const copied = await copyText(url);
  $('shareHint').textContent = (copied ? '已复制到剪贴板 · ' : '') + '有效期 ' + expire + '（到期后链接自动失效）';
  log('已生成预签名链接（有效期 ' + expire + '）：' + target.key);
}

async function copyDirectLink() {
  const target = shareTarget;
  if (!target) return;
  const url = directUrl(target);
  if (!url) return;
  $('shareUrl').value = url;
  const copied = await copyText(url);
  $('shareHint').textContent = (copied ? '已复制永久有效期链接 · ' : '永久有效期链接：') + '不会过期，但要求对象允许匿名读取（桶公开）。';
  log('已复制永久有效期链接：' + target.key);
}

// ---- wiring ----

async function watchFileDrops() {
  try {
    await getCurrentWebview().onDragDropEvent(event => {
      const drop = event.payload;
      const panel = document.querySelector('.objects-panel');
      // A file dropped while a dialog is open (e.g. onto the watermark field) must not be uploaded behind it.
      if (document.querySelector('.modal:not(.hidden)')) {
        panel.classList.remove('is-dragover');
        return;
      }
      if (drop.type === 'over') panel.classList.add('is-dragover');
      if (drop.type === 'leave') panel.classList.remove('is-dragover');
      if (drop.type === 'drop') {
        panel.classList.remove('is-dragover');
        if (!state.connected) {
          showError('尚未连接', '请先在左侧点一个连接，再把文件拖进来上传。');
          return;
        }
        addUploads(drop.paths).catch(log);
      }
    });
  } catch (e) {
    log('拖拽监听初始化失败：' + e);
  }
}
function bindEvents() {
  for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => showView(button.dataset.view));
  $('newConnectionButton').addEventListener('click', () => editConnection(null).catch(log));
  $('reauthButton').addEventListener('click', () => editConnection(activeConnection()).catch(log));
  $('connectionList').addEventListener('click', e => {
    const remove = e.target.closest('[data-delete]');
    if (remove) {
      deleteConnection(remove.dataset.delete).catch(log);
      return;
    }
    const pick = e.target.closest('[data-connect]');
    if (pick) switchConnection(pick.dataset.connect).catch(log);
  });
  $('disconnectButton').addEventListener('click', disconnect);
  $('refreshButton').addEventListener('click', () => refreshObjects().catch(log));
  $('searchBox').addEventListener('input', () => {
    // searching re-renders the rows, which would restart the highlight of just-uploaded objects on every key
    state.freshKeys.clear();
    renderObjects();
  });
  $('chooseFilesButton').addEventListener('click', () => chooseFiles().catch(log));
  $('clearCompletedButton').addEventListener('click', clearCompleted);
  media = createMediaDialog({ invoke, runMc, activeConnection, objectTarget, directUrl, copyText, log, escapeHtml, objects: () => state.objects });
  $('objectBody').addEventListener('click', e => {
    const find = key => state.objects.find(o => o.key === key);
    const process = e.target.closest('[data-media]');
    if (process) {
      const o = find(process.dataset.media);
      if (o) media.open(o);
      return;
    }
    const share = e.target.closest('[data-share]');
    if (share) {
      const o = find(share.dataset.share);
      if (o) openShare(o);
      return;
    }
    const download = e.target.closest('[data-download]');
    if (download) {
      const o = find(download.dataset.download);
      if (o) downloadObject(o).catch(log);
      return;
    }
    const remove = e.target.closest('[data-delete-object]');
    if (remove) {
      const o = find(remove.dataset.deleteObject);
      if (o) deleteObject(o).catch(log);
    }
  });
  // A just-uploaded object lights up once: when the highlight ends, or is cut short by leaving the view, it is done.
  const settleFresh = e => {
    const row = e.target.closest('tr.is-fresh');
    if (row && e.animationName === 'fresh-row') {
      state.freshKeys.delete(row.dataset.key);
      row.classList.remove('is-fresh');
    }
  };
  $('objectBody').addEventListener('animationend', settleFresh);
  $('objectBody').addEventListener('animationcancel', settleFresh);
  $('clearLogButton').addEventListener('click', () => { $('logBox').textContent = ''; });
  $('dismissError').addEventListener('click', hideError);
  bindQueueButtons();
  bindDialogs();
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (media && media.isOpen()) media.close();
    else if (!$('shareModal').classList.contains('hidden')) closeShare();
    else if (!$('confirmModal').classList.contains('hidden')) closeConfirm(false);
    else if (!$('connectionModal').classList.contains('hidden')) closeConnectionForm();
  });
}
/**
 * With a mouse, the queue's buttons act on pointerdown, so a press answers at once. A row's buttons are replaced
 * when its transfer changes state, and a click can land on a button that was just replaced, so a click within
 * 700 ms after a pointerdown is ignored and nothing runs twice. Touch and pen wait for the click: a finger that
 * lands on a button may be starting to scroll the list.
 */
function bindQueueButtons() {
  let lastPointerDown = 0;
  const act = target => {
    const find = id => state.transfers.find(t => t.id === id);
    const pause = target.closest('[data-pause]');
    if (pause) { const t = find(pause.dataset.pause); if (t) pauseTransfer(t); return; }
    const resume = target.closest('[data-resume]');
    if (resume) { const t = find(resume.dataset.resume); if (t) resumeTransfer(t); return; }
    const cancel = target.closest('[data-cancel]');
    if (cancel) { const t = find(cancel.dataset.cancel); if (t) cancelTransfer(t); return; }
    const remove = target.closest('[data-remove-id]');
    if (remove) {
      const t = find(remove.dataset.removeId);
      if (t && t.status !== 'running' && t.status !== 'paused') {
        const row = remove.closest('.transfer-item');
        const focused = row && row.contains(document.activeElement);
        state.transfers = state.transfers.filter(x => x.id !== t.id);
        renderTransfers();
        if (focused) focusAfterRemoving(row);
      }
    }
  };
  // A keyboard user who removed a row lands on the same button of the next row (or the previous one), and on the
  // queue itself when it is empty, instead of on nothing.
  const focusAfterRemoving = row => {
    const live = el => el && el.matches('.transfer-item:not([data-leaving])');
    let other = row.nextElementSibling;
    while (other && !live(other)) other = other.nextElementSibling;
    if (!other) {
      other = row.previousElementSibling;
      while (other && !live(other)) other = other.previousElementSibling;
    }
    const button = other && other.querySelector('.queue-actions button:last-child');
    if (button) return button.focus();
    $('transferQueue').tabIndex = -1;
    $('transferQueue').focus();
  };
  $('transferQueue').addEventListener('pointerdown', e => {
    const touch = e.pointerType === 'touch' || e.pointerType === 'pen';
    if (!touch && e.button === 0 && e.target.closest('[data-pause],[data-resume],[data-cancel],[data-remove-id]')) {
      lastPointerDown = Date.now();
      act(e.target);
    }
  });
  $('transferQueue').addEventListener('click', e => {
    if (Date.now() - lastPointerDown >= 700) act(e.target);
  });
  // One-shot effects (09-transfers.css) drop their class when they end, or when hiding the view cuts them short,
  // so they never play again when the view is shown.
  const settle = e => {
    const row = e.target.closest('.transfer-item');
    if (!row) return;
    if (e.animationName === 'row-enter' && e.target === row) row.classList.remove('is-entering');
    if (e.animationName === 'row-flash') row.classList.remove('just-done', 'just-failed');
    if (e.animationName === 'action-in') e.target.classList.remove('is-new');
  };
  $('transferQueue').addEventListener('animationend', settle);
  $('transferQueue').addEventListener('animationcancel', settle);
}

function bindDialogs() {
  $('connectionForm').addEventListener('submit', e => {
    e.preventDefault();
    const values = {
      name: $('connectionNameInput').value.trim(),
      endpoint: $('connectionEndpointInput').value.trim(),
      bucket: $('connectionBucketInput').value.trim(),
      accessKey: $('connectionKeyInput').value.trim(),
      secretKey: $('connectionSecretInput').value,
    };
    if (!values.name || !values.endpoint || !values.accessKey || !values.secretKey) {
      $('connectionFormError').textContent = '连接名称、服务地址、Access Key、Secret Key 都不能为空。';
      $('connectionFormError').classList.remove('hidden');
      return;
    }
    closeConnectionForm(values);
  });
  $('cancelConnectionButton').addEventListener('click', () => closeConnectionForm());
  $('cancelConnectionButton2').addEventListener('click', () => closeConnectionForm());
  $('confirmOkButton').addEventListener('click', () => closeConfirm(true));
  $('confirmCancelButton').addEventListener('click', () => closeConfirm(false));
  $('confirmCloseButton').addEventListener('click', () => closeConfirm(false));
  $('shareCloseButton').addEventListener('click', closeShare);
  $('shareDoneButton').addEventListener('click', closeShare);
  $('shareCopyButton').addEventListener('click', () => {
    const url = $('shareUrl').value.trim();
    if (!url) {
      $('shareHint').textContent = '还没有链接：先点上面的有效期生成预签名链接，或点「永久有效期链接」。';
      return;
    }
    copyText(url).then(copied => {
      $('shareHint').textContent = copied ? '已复制到剪贴板' : '复制失败，请手动选中链接复制';
    });
  });
  $('shareDirectButton').addEventListener('click', () => copyDirectLink().catch(log));
  for (const button of document.querySelectorAll('[data-expire]')) {
    button.addEventListener('click', () => createShareLink(button.dataset.expire).catch(log));
  }
}

/** Connects to the first connection in the list when the app starts, as if the user had clicked it. */
async function connectFirst() {
  const first = state.connections[0];
  if (!first || state.connected || state.pending || document.querySelector('.modal:not(.hidden)')) return;
  await switchConnection(first.id);
}

async function init() {
  try {
    await listen('mc-output', event => onMcOutput(event.payload.line, event.payload.transfer_id));
  } catch (e) {
    console.warn('mc-output 事件监听不可用：', e);
    log('进度事件通道不可用：' + e + '（进度可能不会实时刷新）');
  }
  bindEvents();
  showView('objects');
  await watchFileDrops();
  loadConnections();
  renderConnections();
  renderObjects();
  renderTransfers();
  updateButtons();
  try {
    const info = await invoke('runtime_info');
    log(info.version);
    log('mc 路径：' + info.mc_path);
    log('配置目录：' + info.config_dir);
  } catch (e) {
    setStatus('mc 初始化失败', 'error');
    showError('mc 初始化失败', e);
    log(e);
    return;
  }
  await connectFirst();
}

init();
