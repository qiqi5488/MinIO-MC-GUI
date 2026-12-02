# Builds the 1024 px app icon (../app-icon.png) from logo.png with Edge's canvas, so no image library is needed.
# Crops the logo's symbol (the part above the wordmark), centres it on a white squircle tile, and saves a PNG
# with transparent corners, plus a preview of the small sizes. Needs Python with Playwright and Microsoft Edge.
# Usage: python -I make-icon.py logo.png ../app-icon.png preview.png
# then:  npx tauri icon src-tauri/icons/app-icon.png   (and delete the generated android/ and ios/ folders)
import base64
import json
import sys

from playwright.sync_api import sync_playwright

src, out, preview = sys.argv[1:4]
logo = "data:image/png;base64," + base64.b64encode(open(src, "rb").read()).decode()

BUILD = r"""async (logo) => {
  const img = new Image(); img.src = logo; await img.decode();
  const w = img.naturalWidth, h = img.naturalHeight;
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = c.getContext('2d'); g.drawImage(img, 0, 0);
  const px = g.getImageData(0, 0, w, h).data;
  const ink = (x, y) => { const i = (y * w + x) * 4; return px[i + 3] > 0 && (px[i] < 230 || px[i + 1] < 230 || px[i + 2] < 230); };
  const rowHas = y => { for (let x = 0; x < w; x++) if (ink(x, y)) return true; return false; };
  // Rows with ink form blocks; the first block is the symbol, the second the wordmark.
  const blocks = []; let start = -1;
  for (let y = 0; y < h; y++) { const on = rowHas(y); if (on && start < 0) start = y; if (!on && start >= 0) { blocks.push([start, y - 1]); start = -1; } }
  if (start >= 0) blocks.push([start, h - 1]);
  const merged = []; for (const b of blocks) { const last = merged[merged.length - 1]; if (last && b[0] - last[1] < 12) last[1] = b[1]; else merged.push([...b]); }
  const [top, bottom] = merged[0];
  let left = w, right = 0;
  for (let y = top; y <= bottom; y++) for (let x = 0; x < w; x++) if (ink(x, y)) { if (x < left) left = x; if (x > right) right = x; }
  const box = { left, top, width: right - left + 1, height: bottom - top + 1 };
  // The logo's background is a slightly grey white; make it transparent so no box shows on the white tile.
  const keyed = g.getImageData(0, 0, w, h), d = keyed.data, bg = [d[20], d[21], d[22]];
  for (let i = 0; i < d.length; i += 4) {
    const dist = Math.max(Math.abs(d[i] - bg[0]), Math.abs(d[i + 1] - bg[1]), Math.abs(d[i + 2] - bg[2]));
    if (dist < 12) d[i + 3] = 0;
  }
  g.putImageData(keyed, 0, 0);

  // White squircle tile (superellipse, n = 5) with transparent corners, then the symbol centred on it.
  const S = 1024, tile = 944, pad = (S - tile) / 2, n = 5;
  const icon = Object.assign(document.createElement('canvas'), { width: S, height: S });
  const k = icon.getContext('2d');
  k.beginPath();
  for (let i = 0; i <= 720; i++) {
    const t = (i / 720) * 2 * Math.PI, ct = Math.cos(t), st = Math.sin(t);
    const x = S / 2 + (tile / 2) * Math.sign(ct) * Math.abs(ct) ** (2 / n);
    const y = S / 2 + (tile / 2) * Math.sign(st) * Math.abs(st) ** (2 / n);
    i ? k.lineTo(x, y) : k.moveTo(x, y);
  }
  k.closePath();
  k.fillStyle = '#ffffff'; k.fill();
  k.lineWidth = 6; k.strokeStyle = 'rgba(15, 23, 42, 0.10)'; k.stroke();
  const scale = Math.min((tile * 0.72) / box.width, (tile * 0.72) / box.height);
  const dw = box.width * scale, dh = box.height * scale;
  k.imageSmoothingEnabled = true; k.imageSmoothingQuality = 'high';
  k.drawImage(c, box.left, box.top, box.width, box.height, (S - dw) / 2, (S - dh) / 2, dw, dh);

  // Preview: the icon at the sizes Windows shows it, on a dark and a light strip.
  const sizes = [256, 64, 48, 32, 24, 16], pw = sizes.reduce((a, b) => a + b + 24, 24), ph = 256 + 48;
  const p = Object.assign(document.createElement('canvas'), { width: pw, height: ph * 2 });
  const q = p.getContext('2d'); q.imageSmoothingQuality = 'high';
  q.fillStyle = '#1f1f1f'; q.fillRect(0, 0, pw, ph); q.fillStyle = '#f3f3f3'; q.fillRect(0, ph, pw, ph);
  for (const row of [0, ph]) { let x = 24; for (const s of sizes) { q.drawImage(icon, x, row + (ph - s) / 2, s, s); x += s + 24; } }
  return { box, size: [w, h], blocks: merged, icon: icon.toDataURL('image/png'), preview: p.toDataURL('image/png') };
}"""

with sync_playwright() as p:
    browser = p.chromium.launch(channel="msedge")
    page = browser.new_page()
    page.set_content("<!doctype html><title>icon</title>")
    r = page.evaluate(BUILD, logo)
    browser.close()
for path, data in ((out, r["icon"]), (preview, r["preview"])):
    open(path, "wb").write(base64.b64decode(data.split(",", 1)[1]))
print(json.dumps({"logo": r["size"], "ink blocks (rows)": r["blocks"], "symbol box": r["box"]}))
