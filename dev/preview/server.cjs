// Browser preview of the UI in ../../src with a mocked Tauri backend (tauri-mock.js), for working on the UI
// without building the app. Dev only: nothing here is bundled into the app.
// Usage: node dev/preview/server.cjs [port]   then open http://localhost:<port>/  (query options: see tauri-mock.js)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..', 'src');
const port = Number(process.argv[2] || process.env.PORT || 5179);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const send = (res, status, type, body) => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
};
const xml = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** Stand-in for the storage server's processed image: an SVG sized by w / h / dpr that lists the parameters it got. */
function sampleImage(url) {
  const q = url.searchParams;
  const dpr = Number(q.get('dpr')) || 1;
  const w = Number(q.get('w')) || 0, h = Number(q.get('h')) || 0;
  const width = Math.round((w || (h ? h * 1.5 : 1200)) * dpr);
  const height = Math.round((h || (w ? w / 1.5 : 800)) * dpr);
  const params = [...q].filter(([k]) => !k.startsWith('X-Amz-'));
  const signed = q.get('X-Amz-Signature') === 'mock-resigned' ? '（参数已计入签名）' : '';
  const lines = params.length ? params.map(([k, v]) => k + '=' + v) : ['原图，没有处理参数'];
  const size = Math.max(12, Math.round(Math.min(width, height) / 16));
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2a83a5"/><stop offset=".55" stop-color="#7c6fd6"/><stop offset="1" stop-color="#f2b9a4"/></linearGradient></defs>' +
    '<rect width="100%" height="100%" fill="url(#g)"/>' +
    '<text x="' + size + '" y="' + size * 1.8 + '" fill="#fff" font-family="Segoe UI, sans-serif" font-size="' + size * 1.1 + '" font-weight="600">' + xml(decodeURIComponent(url.pathname.slice('/__dev/sample/'.length))) + '</text>' +
    lines.map((line, i) => '<text x="' + size + '" y="' + (size * 3.4 + i * size * 1.35) + '" fill="#fff" fill-opacity=".9" font-family="Consolas, monospace" font-size="' + size + '">' + xml(line) + '</text>').join('') +
    '<text x="' + size + '" y="' + (height - size) + '" fill="#fff" fill-opacity=".8" font-family="Segoe UI, sans-serif" font-size="' + size * .8 + '">' + width + ' × ' + height + ' ' + signed + '</text></svg>';
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/favicon.ico') return send(res, 204, 'image/x-icon', '');
    if (url.pathname === '/__dev/tauri-mock.js') return send(res, 200, types['.js'], fs.readFileSync(path.join(__dirname, 'tauri-mock.js')));
    if (url.pathname.startsWith('/__dev/sample/')) return send(res, 200, types['.svg'], sampleImage(url));
    const file = path.normalize(path.join(root, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'text/plain; charset=utf-8', 'not found: ' + url.pathname);
    let body = fs.readFileSync(file);
    if (file.endsWith('index.html')) body = body.toString('utf8').replace('<head>', '<head>\n    <script src="/__dev/tauri-mock.js"></script>');
    send(res, 200, types[path.extname(file)] || 'application/octet-stream', body);
  } catch (err) {
    send(res, 500, 'text/plain; charset=utf-8', String((err && err.stack) || err));
  }
}).listen(port, '127.0.0.1', () => console.log('preview: http://localhost:' + port + '/'));
