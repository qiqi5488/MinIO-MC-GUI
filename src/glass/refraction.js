// Refraction for [data-glass] surfaces. For each surface this draws a displacement map that follows its own
// outline (radius and corner shape read from CSS), and points the bevel layer's backdrop-filter at it.
// Near the edge each pixel samples the scene a little further inside the outline, like light passing through a
// rounded glass rim, so lines behind the rim bend and compress. The interior of the map is neutral.
const SVG_NS = 'http://www.w3.org/2000/svg';
const supported = CSS.supports('backdrop-filter', 'url(#a) blur(1px)') && !matchMedia('(prefers-reduced-transparency: reduce)').matches;
let defs = null, nextId = 1;

function ensureDefs() {
  if (defs) return defs;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  defs = document.createElementNS(SVG_NS, 'defs');
  svg.append(defs);
  document.body.append(svg);
  return defs;
}

// Exponent of the corner curve: corner-shape superellipse(K) is |x|^n + |y|^n = 1 with n = 2^K (squircle: K = 2).
function cornerExponent(style) {
  const shape = style.getPropertyValue('corner-shape').trim();
  const m = shape.match(/superellipse\(\s*(-?[\d.]+)\s*\)/);
  const k = m ? Number(m[1]) : shape === 'squircle' ? 2 : 1;
  return Math.min(16, Math.max(2, 2 ** k));
}

// Signed-in distance from the outline and the inward normal at (x, y), for a w*h box with corner radius r.
function edgeField(x, y, w, h, r, n) {
  const cx = x < r ? r - x : x > w - r ? x - (w - r) : 0;
  const cy = y < r ? r - y : y > h - r ? y - (h - r) : 0;
  if (cx > 0 && cy > 0) {
    const u = cx / r, v = cy / r;
    const f = Math.pow(u, n) + Math.pow(v, n);
    const gx = Math.pow(u, n - 1), gy = Math.pow(v, n - 1), g = Math.hypot(gx, gy) || 1;
    const d = (r * (1 - Math.pow(f, 1 / n))) / (g / Math.pow(f, (n - 1) / n) || 1);
    return { d, nx: (x < r ? 1 : -1) * (gx / g), ny: (y < r ? 1 : -1) * (gy / g) };
  }
  const left = x, right = w - x, top = y, bottom = h - y;
  const d = Math.min(left, right, top, bottom);
  if (d === left) return { d, nx: 1, ny: 0 };
  if (d === right) return { d, nx: -1, ny: 0 };
  if (d === top) return { d, nx: 0, ny: 1 };
  return { d, nx: 0, ny: -1 };
}

function drawMap(w, h, r, n, bezel) {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h), px = img.data;
  px.fill(128);
  for (let i = 3; i < px.length; i += 4) px[i] = 255;
  const band = Math.max(bezel, r) + 1;
  for (let y = 0; y < h; y++) {
    const nearY = y < band || y >= h - band;
    for (let x = 0; x < w; x++) {
      if (!nearY && x >= band && x < w - band) { x = w - band - 1; continue; }
      const { d, nx, ny } = edgeField(x + .5, y + .5, w, h, r, n);
      if (d < 0 || d >= bezel) continue;
      const t = (1 - d / bezel) ** 2; // strongest right at the rim, fading to nothing across the bevel
      const i = (y * w + x) * 4;
      px[i] = Math.round(128 + 127 * nx * t);
      px[i + 1] = Math.round(128 + 127 * ny * t);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function update(el) {
  const w = Math.round(el.clientWidth), h = Math.round(el.clientHeight);
  if (w < 24 || h < 24) return;
  const style = getComputedStyle(el);
  const bezel = parseFloat(style.getPropertyValue('--bezel')) || 10;
  const depth = parseFloat(style.getPropertyValue('--depth')) || 8;
  const r = Math.min(parseFloat(style.borderTopLeftRadius) || 0, w / 2, h / 2);
  const n = cornerExponent(style);
  const key = [w, h, r, n, bezel, depth].join();
  if (el.dataset.glassKey === key) return;
  el.dataset.glassKey = key;
  let filter = el._glassFilter;
  if (!filter) {
    filter = document.createElementNS(SVG_NS, 'filter');
    filter.id = 'glass-refract-' + nextId++;
    filter.setAttribute('color-interpolation-filters', 'sRGB');
    filter.innerHTML = '<feImage result="map" preserveAspectRatio="none"/>' +
      '<feDisplacementMap in="SourceGraphic" in2="map" xChannelSelector="R" yChannelSelector="G"/>';
    ensureDefs().append(filter);
    el._glassFilter = filter;
  }
  for (const [a, v] of [['x', 0], ['y', 0], ['width', w], ['height', h], ['filterUnits', 'userSpaceOnUse']]) filter.setAttribute(a, v);
  const image = filter.querySelector('feImage');
  for (const [a, v] of [['x', 0], ['y', 0], ['width', w], ['height', h]]) image.setAttribute(a, v);
  image.setAttribute('href', drawMap(w, h, r, n, bezel));
  filter.querySelector('feDisplacementMap').setAttribute('scale', String(depth * 2));
  el.style.setProperty('--refract', `url(#${filter.id})`);
  el.classList.add('is-refracting');
}

if (supported) {
  const pending = new Map();
  const observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (!target.dataset.glassKey) { update(target); continue; } // first sight: draw now, no frosted flash
      clearTimeout(pending.get(target));
      pending.set(target, setTimeout(() => update(target), 140));
    }
  });
  // Over Mica (data-mica) the sidebar and panels have no backdrop to bend; only dialogs keep their refraction.
  const selector = 'mica' in document.documentElement.dataset ? '[data-glass="sheet"]' : '[data-glass]';
  for (const el of document.querySelectorAll(selector)) observer.observe(el);
}
