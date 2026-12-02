// Mock of the Tauri backend for the browser preview (server.cjs): the global API the page uses (window.__TAURI__)
// and the app's commands, answered with demo data. Dev only.
// Query options: ?state=empty|error  ?view=transfers|logs  ?dialog=connection|share|confirm|media
//   ?preset=0..3 (with dialog=media)  ?tab=size|look|text|mark  ?theme=light|dark  ?mica=1  ?drag=1
(() => {
  'use strict';
  const params = new URLSearchParams(location.search);
  const state = params.get('state') || 'connected';
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const KiB = 1024, MiB = 1024 ** 2, GiB = 1024 ** 3;
  if (params.get('mica')) window.__MINIO_GUI_MICA__ = true;

  // ---- events ----
  const listeners = new Map();
  let nextId = 1;
  function emit(event, payload) {
    for (const handler of listeners.get(event)?.values() || []) handler({ event, id: 0, payload });
  }
  function listen(event, handler) {
    const id = nextId++;
    if (!listeners.has(event)) listeners.set(event, new Map());
    listeners.get(event).set(id, handler);
    return Promise.resolve(() => listeners.get(event)?.delete(id));
  }

  // ---- demo data ----
  const connections = [
    { id: 'conn-demo-1', name: '公司 MinIO', endpoint: 'https://minio.example.com:9000', bucket: 'design-assets', alias: 'c-minio' },
    { id: 'conn-demo-2', name: '素材库备份', endpoint: 'https://backup.example.com', bucket: '', alias: 'c-backup' },
    { id: 'conn-demo-3', name: '测试环境', endpoint: 'http://192.168.31.20:9000', bucket: 'staging', alias: 'c-staging' },
  ];
  const objects = [
    ['品牌规范/MinIO-品牌手册-2026.pdf', 18.4 * MiB, '2026-10-28T10:12:44+08:00'],
    ['品牌规范/logo/logo-mark@2x.png', 186 * KiB, '2026-10-28T10:13:05+08:00'],
    ['活动/2026秋季发布会/主视觉-横版-3840x2160.jpg', 9.6 * MiB, '2026-11-03T21:48:17+08:00'],
    ['活动/2026秋季发布会/主视觉-竖版-1080x1920.png', 6.8 * MiB, '2026-11-03T22:05:31+08:00'],
    ['活动/2026秋季发布会/直播封面.webp', 2.1 * MiB, '2026-11-04T09:31:10+08:00'],
    ['活动/2026秋季发布会/现场照片/', 0, '2026-11-05T18:02:00+08:00', 'folder'],
    ['视频/产品介绍-4K-v3.mp4', 2.84 * GiB, '2026-10-30T16:44:51+08:00'],
    ['文档/2026Q4-素材需求清单.xlsx', 264 * KiB, '2026-11-01T11:20:36+08:00'],
    ['备份/figma-导出-20261102.zip', 412 * MiB, '2026-11-02T23:59:58+08:00'],
    // ?types=1 adds one object of each other file type, to see all the type icons (file-types.js)
    ...(params.get('types') ? [
      ['备份/素材归档-2025.7z', 1.2 * GiB, '2026-11-06T08:15:02+08:00'],
      ['音频/发布会-开场音乐.mp3', 7.4 * MiB, '2026-11-02T14:20:11+08:00'],
      ['文档/新品发布-演讲稿.docx', 86 * KiB, '2026-11-01T16:03:45+08:00'],
      ['文档/发布会议程.pptx', 12.6 * MiB, '2026-11-01T17:40:09+08:00'],
      ['安装包/MinIO-MC-GUI-v0.3.0.exe', 34.8 * MiB, '2026-12-01T22:56:30+08:00'],
      ['系统镜像/win11-24h2.iso', 5.4 * GiB, '2026-10-12T10:00:00+08:00'],
      ['字体/HarmonyOS-Sans-SC-Regular.ttf', 8.1 * MiB, '2026-09-30T12:00:00+08:00'],
      ['设计稿/主视觉-终稿.psd', 486 * MiB, '2026-11-03T20:11:52+08:00'],
      ['日志/上传记录-20261201.txt', 12 * KiB, '2026-12-01T23:59:00+08:00'],
      ['配置/bucket-policy.json', 2 * KiB, '2026-11-20T09:30:00+08:00'],
      ['其他/readme', 1 * KiB, '2026-11-20T09:31:00+08:00'],
    ] : []),
  ].map(([key, size, date, type = 'file']) => ({ key, size: Math.round(size), date, type }));
  const localFiles = {
    'D:\\设计稿\\秋季发布会\\物料清单.xlsx': { size: 92 * KiB },
    'D:\\设计稿\\秋季发布会\\海报-横版.png': { size: 8.4 * MiB, fail: true },
    'D:\\设计稿\\秋季发布会\\海报-终稿.psd': { size: 186 * MiB },
  };
  const size = b => (b >= GiB ? (b / GiB).toFixed(2) + ' GiB' : (b / MiB).toFixed(2) + ' MiB');
  // ---- the app's commands ----
  const running = new Map();
  function copy(rest, emitOutput, transferId) {
    const [src] = rest.filter(a => !a.startsWith('--'));
    const upload = /^[A-Za-z]:\\/.test(src);
    const file = upload ? localFiles[src] || { size: 24 * MiB } : { size: objects.find(o => src.endsWith(o.key))?.size ?? 8 * MiB };
    const speed = upload ? 21.4 * MiB : 14.2 * MiB;
    const t = { paused: false, killed: false, done: 0 };
    running.set(transferId, t);
    return new Promise(resolve => {
      const finish = r => { running.delete(transferId); resolve(r); };
      (function tick() {
        if (t.killed) return finish({ code: 1, output: 'mc: <ERROR> Session safely terminated.' });
        if (!t.paused) {
          t.done = Math.min(file.size, t.done + speed * 0.25);
          if (emitOutput) emit('mc-output', { line: src + ': ' + size(t.done) + ' / ' + size(file.size) + '  ' + (speed / MiB).toFixed(2) + ' MiB/s', transfer_id: transferId });
          if (file.fail && t.done > file.size * 0.4) return finish({ code: 1, output: 'mc: <ERROR> dial tcp 203.0.113.8:9000: i/o timeout' });
          if (t.done >= file.size) {
            // an uploaded file shows up in the next listing, so the "fresh row" highlight can be seen
            if (upload) {
              const entry = { key: src.split('\\').pop(), size: Math.round(file.size), date: new Date().toISOString(), type: 'file' };
              const existing = objects.find(o => o.key === entry.key);
              if (existing) Object.assign(existing, entry); else objects.push(entry);
            }
            return finish({ code: 0, output: '' });
          }
        }
        setTimeout(tick, 250);
      })();
    });
  }
  /** Stands in for `mc share download`: a "presigned" link to the preview server's sample image. */
  function shareUrl(target, expire) {
    const key = target.split('/').slice(2).map(encodeURIComponent).join('/');
    const seconds = { '1h': 3600, '24h': 86400, '168h': 604800 }[expire] || 86400;
    return location.origin + '/__dev/sample/' + key + '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=MOCKKEY%2F20261201%2Fus-east-1%2Fs3%2Faws4_request' +
      '&X-Amz-Date=20261201T080000Z&X-Amz-Expires=' + seconds + '&X-Amz-SignedHeaders=host&X-Amz-Signature=mock';
  }
  async function runMc({ args, emitOutput, transferId }) {
    await sleep(160);
    const [verb, ...rest] = args[0] === '--json' ? args.slice(1) : args;
    const target = rest[rest.length - 1] || '';
    if (verb === 'alias') return { code: 0, output: 'Added `' + rest[1] + '` successfully.' };
    if (verb === 'ls') {
      if (target.startsWith('c-staging')) return { code: 1, output: 'mc: <ERROR> Unable to list folder. dial tcp 192.168.31.20:9000: i/o timeout' };
      if (target.startsWith('c-backup')) return { code: 0, output: '' };
      return { code: 0, output: objects.map(o => JSON.stringify({ status: 'success', type: o.type, lastModified: o.date, size: o.size, key: o.key })).join('\n') };
    }
    if (verb === 'share') return { code: 0, output: JSON.stringify({ status: 'success', share: shareUrl(target, rest[2]) }) };
    if (verb === 'rm') { const i = objects.findIndex(o => target.endsWith(o.key)); if (i >= 0) objects.splice(i, 1); return { code: 0, output: '' }; }
    if (verb === 'cp') return copy(rest, emitOutput, transferId);
    return { code: 0, output: '' };
  }
  const commands = {
    run_mc: runMc,
    control_transfer: ({ transferId, action }) => {
      const t = running.get(transferId);
      if (!t) throw '这个传输已经结束';
      if (action === 'suspend') t.paused = true;
      if (action === 'resume') t.paused = false;
      if (action === 'kill') t.killed = true;
      return null;
    },
    path_info: ({ path }) => ({ name: path.split('\\').pop(), is_dir: false, size: Math.round(localFiles[path]?.size || 0) }),
    pick_files: () => Object.keys(localFiles),
    pick_folder: () => 'D:\\下载',
    pick_save_path: ({ defaultName }) => 'D:\\下载\\' + defaultName,
    runtime_info: () => ({ version: 'mc version RELEASE.2025-08-13T08-35-41Z (commit-id=7394ce0dd2a80935aded936b09fa12cbb3cb8096)', mc_path: 'D:\\RJ\\OSS\\app-data\\mc.exe', config_dir: 'D:\\RJ\\OSS\\mc-config' }),
    // The real command re-signs with the alias's secret key (src-tauri/src/media.rs); here it only marks the link.
    sign_media_url: ({ url, params: pairs }) => url.replace(/&X-Amz-Signature=[^&]*/, '') + '&' +
      pairs.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&') + '&X-Amz-Signature=mock-resigned',
    open_in_browser: ({ url }) => { console.info('open_in_browser', url); return null; },
    'plugin:window|set_theme': () => null,
  };
  async function invoke(cmd, args = {}) {
    const fn = commands[cmd];
    if (!fn) throw new Error('mock: unknown command ' + cmd);
    return fn(args);
  }
  window.__TAURI__ = {
    core: { invoke },
    event: { listen },
    webview: { getCurrentWebview: () => ({ onDragDropEvent: handler => listen('drag-drop', e => handler({ payload: e.payload })) }) },
  };
  window.__TAURI_INTERNALS__ = { invoke, metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } } };

  // ---- seed storage, then drive the UI to the requested screen ----
  if (params.get('theme')) localStorage.setItem('minio-mc-theme', params.get('theme')); else localStorage.removeItem('minio-mc-theme');
  const seeded = state === 'error' ? [connections[2], connections[0], connections[1]] : connections;
  if (state === 'empty') { localStorage.removeItem('minio-mc-connections'); localStorage.removeItem('minio-mc-active'); }
  else { localStorage.setItem('minio-mc-connections', JSON.stringify(seeded)); localStorage.setItem('minio-mc-active', seeded[0].id); }
  const $ = s => document.querySelector(s);
  const until = async (fn, ms = 5000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(40)) { const v = fn(); if (v) return v; } return null; };
  addEventListener('DOMContentLoaded', async () => {
    await until(() => $('#transferQueue .queue-empty'));
    if (state === 'empty') return void (params.get('dialog') === 'connection' && $('#newConnectionButton').click());
    if (state === 'error') return;
    await until(() => $('#objectBody tr'));
    const view = params.get('view'), dialog = params.get('dialog');
    if (view === 'transfers') { $('#chooseFilesButton').click(); }
    if (view === 'logs') $('[data-view="logs"]').click();
    if (dialog === 'connection') $('#newConnectionButton').click();
    if (dialog === 'share') { $('[data-share]').click(); $('[data-expire="24h"]').click(); }
    if (dialog === 'confirm') $('[data-delete-object]').click();
    if (dialog === 'media') {
      $('[data-media]').click();
      if (params.get('preset')) (await until(() => $('[data-preset="' + params.get('preset') + '"]')))?.click();
      if (params.get('tab')) $('[data-tab="' + params.get('tab') + '"]')?.click();
      if (params.get('link')) { const s = $('#mediaLinkKind'); s.value = params.get('link'); s.dispatchEvent(new Event('input', { bubbles: true })); }
    }
    if (params.get('drag')) emit('drag-drop', { type: 'over', position: { x: 640, y: 420 } });
  });
})();
