// Image processing (the storage vendor's "媒体处理"): the server resizes, crops, converts and watermarks an image
// when query parameters are added to its URL. This dialog builds those parameters, previews the result and gives
// the link. Parameters (w, h, dpr, mode, pos, rect, q, sharp, blur, fmt, txt*, mark*) follow the vendor's docs.

// Formats the app's WebView2 can show; TIFF is left out because its preview could never load.
export const IMAGE_PATTERN = /\.(jpe?g|png|webp|avif|gif|bmp)$/i;

const POSITIONS = [['nw', '左上'], ['n', '上'], ['ne', '右上'], ['w', '左'], ['center', '中间'], ['e', '右'], ['sw', '左下'], ['s', '下'], ['se', '右下']];

/**
 * In link order. `def` is the server's default: a value equal to it is left out of the link. Number fields without a
 * `step` take whole numbers only; a number that is not whole or lies outside min/max is marked in the dialog and
 * left out of the link.
 */
const FIELDS = [
  { tab: 'size', key: 'w', label: '宽度', type: 'number', min: 1, unit: 'px', placeholder: '原宽' },
  { tab: 'size', key: 'h', label: '高度', type: 'number', min: 1, unit: 'px', placeholder: '原高' },
  { tab: 'size', key: 'mode', label: '缩放方式', type: 'choice', def: 'crop', wide: true, options: [['crop', '铺满后裁切'], ['clip', '等比装入框内']] },
  { tab: 'size', key: 'pos', label: '裁切时保留', type: 'position', def: 'center', when: v => v.mode !== 'clip' },
  { tab: 'size', key: 'dpr', label: '倍率', type: 'choice', def: '1', options: [['1', '1×'], ['1.5', '1.5×'], ['2', '2×'], ['3', '3×']], hint: '最终尺寸约为宽高乘以倍率' },
  { tab: 'size', key: 'rect', label: '先裁原图区域', type: 'rect', wide: true, hint: '左上角 x、y 和宽、高（像素），缩放前先裁剪，四项都填才生效' },
  { tab: 'look', key: 'fmt', label: '输出格式', type: 'choice', def: '', wide: true, options: [['', '原格式'], ['jpg', 'JPG'], ['png', 'PNG'], ['webp', 'WebP'], ['avif', 'AVIF'], ['gif', 'GIF']] },
  { tab: 'look', key: 'q', label: '质量', type: 'number', min: 1, max: 100, placeholder: '默认', hint: '1–100，对 JPG、WebP、AVIF 有效' },
  { tab: 'look', key: 'sharp', label: '锐化', type: 'number', min: 0, max: 10, step: 0.5, placeholder: '不锐化', hint: '0–10' },
  { tab: 'look', key: 'blur', label: '模糊', type: 'number', min: 0, max: 50, step: 0.5, placeholder: '不模糊', hint: '高斯模糊强度，0–50' },
  { tab: 'text', key: 'txt', label: '水印文字', type: 'text', wide: true, placeholder: '留空则不加文字水印' },
  { tab: 'text', key: 'txtsize', label: '字号', type: 'number', min: 1, def: '24', placeholder: '24' },
  { tab: 'text', key: 'txtfont', label: '字体', type: 'text', def: 'sans', placeholder: 'sans' },
  { tab: 'text', key: 'txtcolor', label: '颜色', type: 'color', def: 'FFFFFF' },
  { tab: 'text', key: 'txtdissolve', label: '不透明度', type: 'number', min: 0, max: 100, def: '100', unit: '%', placeholder: '100' },
  { tab: 'text', key: 'txtpos', label: '位置', type: 'position', def: 'se' },
  { tab: 'text', key: 'txtdx', label: '水平偏移', type: 'number', def: '0', unit: 'px', placeholder: '0' },
  { tab: 'text', key: 'txtdy', label: '垂直偏移', type: 'number', def: '0', unit: 'px', placeholder: '0' },
  { tab: 'mark', key: 'mark', label: '水印图', type: 'text', wide: true, list: 'mediaMarkOptions', placeholder: '/桶名/路径/logo.png，或相对当前对象的目录', hint: '可以直接选列表里的图片' },
  { tab: 'mark', key: 'markw', label: '水印宽度', type: 'number', min: 1, unit: 'px', placeholder: '原尺寸' },
  { tab: 'mark', key: 'markh', label: '水印高度', type: 'number', min: 1, unit: 'px', placeholder: '原尺寸' },
  { tab: 'mark', key: 'markdissolve', label: '不透明度', type: 'number', min: 0, max: 100, def: '100', unit: '%', placeholder: '100' },
  { tab: 'mark', key: 'markpos', label: '位置', type: 'position', def: 'se' },
  { tab: 'mark', key: 'markdx', label: '水平偏移', type: 'number', def: '0', unit: 'px', placeholder: '0' },
  { tab: 'mark', key: 'markdy', label: '垂直偏移', type: 'number', def: '0', unit: 'px', placeholder: '0' },
];

const PRESETS = [
  { name: '缩略图 2× · WebP', values: () => ({ w: '200', h: '200', mode: 'crop', dpr: '2', fmt: 'webp', q: '75' }) },
  { name: '裁一块再缩放', values: () => ({ rect: '100,50,800,600', w: '400', mode: 'clip' }) },
  { name: '锐化 + 文字水印', tab: 'text', values: c => ({ w: '800', sharp: '1', txt: c ? c.name : '水印', txtsize: '28', txtcolor: 'FFFFFFCC', txtdx: '-16', txtdy: '-16' }) },
  { name: '图片水印', tab: 'mark', focus: 'mark', values: (c, v) => ({ w: '800', mark: v.mark || '', markw: '120', markdissolve: '70' }) },
];

const LINK_KIND_KEY = 'minio-mc-media-link:';
/** Watermark text: plain when it is simple ASCII, otherwise `b64:` + Base64 of its UTF-8, as the server accepts. */
function encodeText(text) {
  if (/^[A-Za-z0-9 ._~()-]*$/.test(text)) return text;
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return 'b64:' + btoa(binary);
}

/** Whether a non-empty `value` is acceptable for `field`. */
function isValid(field, value) {
  if (field.type === 'number') {
    const n = Number(value);
    return Number.isFinite(n) && (field.step != null || Number.isInteger(n)) &&
      (field.min == null || n >= field.min) && (field.max == null || n <= field.max);
  }
  if (field.type === 'rect') return /^\d+,\d+,[1-9]\d*,[1-9]\d*$/.test(value);
  return true;
}

/** The processing parameters for `values`, as [name, value] pairs, leaving out empty, default and invalid values. */
export function buildParams(values) {
  const pairs = [];
  for (const field of FIELDS) {
    let value = String(values[field.key] ?? '').trim();
    if (field.type === 'color') value = value.toUpperCase();
    if (value === '' || value === field.def) continue;
    if (field.tab === 'text' && field.key !== 'txt' && !String(values.txt || '').trim()) continue;
    if (field.tab === 'mark' && field.key !== 'mark' && !String(values.mark || '').trim()) continue;
    if (field.when && !field.when(values)) continue;
    if (!isValid(field, value)) continue;
    if (field.type === 'number') value = String(Number(value)); // "007" -> "7", "1.50" -> "1.5"
    if (field.key === 'txt') value = encodeText(value);
    if (field.type === 'color') value = value.toUpperCase();
    pairs.push([field.key, value]);
  }
  return pairs;
}

export function queryString(pairs) {
  return pairs.map(([name, value]) => name + '=' + encodeURIComponent(value)).join('&');
}

function fieldHtml(field, esc) {
  const id = 'media-' + field.key;
  const hint = field.hint ? '<small class="field-hint">' + esc(field.hint) + '</small>' : '';
  const attrs = (field.min != null ? ' min="' + field.min + '"' : '') + (field.max != null ? ' max="' + field.max + '"' : '') +
    (field.step != null ? ' step="' + field.step + '"' : '') + (field.placeholder ? ' placeholder="' + esc(field.placeholder) + '"' : '');
  let control = '';
  if (field.type === 'number' || field.type === 'text') {
    control = '<div class="input-unit"><input id="' + id + '" data-key="' + field.key + '" type="' + field.type + '" autocomplete="off"' + attrs +
      (field.list ? ' list="' + field.list + '"' : '') + ' />' + (field.unit ? '<span>' + field.unit + '</span>' : '') + '</div>';
  } else if (field.type === 'choice') {
    control = '<div class="segmented" role="radiogroup" id="' + id + '" aria-label="' + esc(field.label) + '">' + field.options.map(([value, text]) =>
      '<button type="button" role="radio" data-key="' + field.key + '" data-value="' + value + '">' + esc(text) + '</button>').join('') + '</div>';
  } else if (field.type === 'position') {
    control = '<div class="position-grid" role="radiogroup" id="' + id + '" aria-label="' + esc(field.label) + '">' + POSITIONS.map(([value, text]) =>
      '<button type="button" role="radio" data-key="' + field.key + '" data-value="' + value + '" title="' + text + '" aria-label="' + text + '"></button>').join('') + '</div>';
  } else if (field.type === 'rect') {
    control = '<div class="rect-inputs" id="' + id + '">' + ['x', 'y', '宽', '高'].map((name, i) =>
      '<label><span>' + name + '</span><input type="number" min="' + (i < 2 ? 0 : 1) + '" data-rect="' + i + '" autocomplete="off" /></label>').join('') + '</div>';
  } else if (field.type === 'color') {
    control = '<div class="color-input" id="' + id + '"><input type="color" data-color="rgb" aria-label="颜色" />' +
      '<div class="input-unit"><input type="number" min="0" max="100" data-color="alpha" aria-label="颜色不透明度" placeholder="100" /><span>%</span></div></div>';
  }
  const label = field.type === 'number' || field.type === 'text' ? '<label for="' + id + '">' + esc(field.label) + '</label>' : '<span class="field-label">' + esc(field.label) + '</span>';
  return '<div class="field' + (field.wide ? ' wide' : '') + '" data-field="' + field.key + '">' + label + control + hint + '</div>';
}
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timeout = setTimeout(() => { img.src = ''; reject(new Error('timeout')); }, 20000);
    img.onload = () => { clearTimeout(timeout); resolve({ width: img.naturalWidth, height: img.naturalHeight }); };
    img.onerror = () => { clearTimeout(timeout); reject(new Error('not an image')); };
    img.src = url;
  });
}

const KIND_NOTES = {
  signed: '处理参数已计入链接签名',
  append: '处理参数追加在链接后',
  plain: '没有处理参数，显示的是原图',
  direct: '永久有效期链接：需要对象允许匿名读取',
};

/**
 * The image processing dialog. `deps` gives it what it needs from the page: invoke, runMc, activeConnection,
 * objectTarget, directUrl, copyText, log, escapeHtml and objects (the current object list).
 */
export function createMediaDialog(deps) {
  const $ = id => document.getElementById(id);
  const modal = $('mediaModal');
  let object = null;
  let values = {};
  let run = 0;
  let timer = 0;
  let link = '';
  /** The link kind and query of the preview on screen or being made, so an edit that keeps them is a no-op. */
  let current = '';
  const presigned = new Map();

  $('mediaPresets').innerHTML = PRESETS.map((p, i) => '<button type="button" class="chip" data-preset="' + i + '">' + deps.escapeHtml(p.name) + '</button>').join('') +
    '<button type="button" class="chip quiet" data-preset="clear">清空参数</button>';
  for (const tab of ['size', 'look', 'text', 'mark']) {
    $('mediaPanel-' + tab).innerHTML = FIELDS.filter(f => f.tab === tab).map(f => fieldHtml(f, deps.escapeHtml)).join('');
  }

  const isOff = field => (field.tab === 'text' && field.key !== 'txt' && !String(values.txt || '').trim()) ||
    (field.tab === 'mark' && field.key !== 'mark' && !String(values.mark || '').trim()) || (field.when ? !field.when(values) : false);

  /** Shows `values` in the controls, and dims the ones that would not change the link. */
  function syncControls() {
    for (const field of FIELDS) {
      const box = modal.querySelector('[data-field="' + field.key + '"]');
      const value = String(values[field.key] ?? '');
      if (field.type === 'number' || field.type === 'text') {
        const input = $('media-' + field.key);
        if (input.value !== value) input.value = value;
      } else if (field.type === 'choice' || field.type === 'position') {
        const selected = value || field.def || '';
        for (const option of box.querySelectorAll('[data-value]')) option.setAttribute('aria-checked', String(option.dataset.value === selected));
      } else if (field.type === 'rect') {
        const parts = value ? value.split(',') : [];
        box.querySelectorAll('[data-rect]').forEach((input, i) => { if (input.value !== (parts[i] ?? '')) input.value = parts[i] ?? ''; });
      } else if (field.type === 'color') {
        const hex = (value || field.def).toUpperCase();
        box.querySelector('[data-color="rgb"]').value = '#' + hex.slice(0, 6).toLowerCase();
        const alpha = hex.length === 8 ? String(Math.round(parseInt(hex.slice(6), 16) / 2.55)) : '';
        const alphaInput = box.querySelector('[data-color="alpha"]');
        if (alphaInput.value !== alpha && document.activeElement !== alphaInput) alphaInput.value = alpha;
      }
      box.classList.toggle('is-off', isOff(field));
      // a half-filled rect is still being typed, so it is only marked once all four boxes have something
      const filled = field.type === 'rect' ? value.split(',').filter(Boolean).length === 4 : value.trim() !== '';
      box.classList.toggle('is-invalid', filled && !isValid(field, value.trim()));
    }
  }

  function showTab(name) {
    for (const button of modal.querySelectorAll('[data-tab]')) button.setAttribute('aria-selected', String(button.dataset.tab === name));
    for (const panel of modal.querySelectorAll('.media-panel')) panel.classList.toggle('hidden', panel.id !== 'mediaPanel-' + name);
  }
  function changed() {
    syncControls();
    const query = queryString(buildParams(values));
    $('mediaQuery').textContent = query ? '?' + query : '没有处理参数，链接返回原图';
    $('mediaQuery').title = query ? '?' + query : '';
    const state = $('mediaStage').dataset.state;
    // An edit that leaves the link as it is (a field that is off, the option already chosen) changes nothing: no
    // new signature, no new request for the server to process.
    if ($('mediaLinkKind').value + '?' + query === current && state !== 'error') return;
    setLink(''); // the old link no longer matches the parameters, so it cannot be copied until the new one is ready
    run += 1; // and a preview still loading for the old parameters is dropped instead of shown as current
    if (state === 'ok' || (state === 'error' && $('mediaPreview').getAttribute('src'))) setState('stale', '正在更新预览…');
    else if (state === 'error') setState('loading', '正在生成预览…');
    clearTimeout(timer);
    timer = setTimeout(refreshPreview, 600);
  }

  /** A presigned link from mc, reused for a few minutes so the chosen expiry still counts from about now. */
  async function presign(expire) {
    const cacheKey = object.key + '|' + expire;
    const cached = presigned.get(cacheKey);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.url;
    const result = await deps.runMc(['share', 'download', '--expire', expire, '--json', deps.objectTarget(object.key)], null, false);
    const line = String(result.output || '').split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith('{'));
    let url = '';
    try { url = JSON.parse(line).share || ''; } catch { /* reported below */ }
    if (result.code !== 0 || !url) throw new Error('mc 没有生成预签名链接，请看运行日志');
    presigned.set(cacheKey, { url, at: Date.now() });
    return url;
  }

  /** The links to try, best first. A presigned link with parameters is tried both re-signed and appended. */
  async function candidates(kind, pairs) {
    const query = queryString(pairs);
    if (kind === 'direct') {
      const base = deps.directUrl(object);
      return [{ url: query ? base + '?' + query : base, kind: 'direct' }];
    }
    const base = await presign(kind);
    if (!pairs.length) return [{ url: base, kind: 'plain' }];
    const connection = deps.activeConnection();
    const appended = { url: base + '&' + query, kind: 'append' };
    let signed = null;
    try {
      signed = { url: await deps.invoke('sign_media_url', { alias: connection.alias, url: base, params: pairs }), kind: 'signed' };
    } catch (e) {
      deps.log('图片处理链接重新签名失败：' + e);
    }
    if (!signed) return [appended];
    return localStorage.getItem(LINK_KIND_KEY + connection.id) === 'append' ? [appended, signed] : [signed, appended];
  }

  /** Shows the link to copy; without one, the box says why (by default that a new one is on its way). */
  function setLink(url, placeholder = '正在生成链接…') {
    link = url;
    $('mediaUrl').value = url;
    $('mediaUrl').placeholder = url ? '' : placeholder;
    $('mediaCopyButton').disabled = !url;
    $('mediaOpenButton').disabled = !url;
    $('mediaHint').textContent = '预览也计入服务器处理请求数';
  }

  function setState(kind, text) {
    $('mediaStage').dataset.state = kind;
    $('mediaState').textContent = text;
  }

  async function refreshPreview() {
    const mine = ++run;
    const pairs = buildParams(values);
    current = $('mediaLinkKind').value + '?' + queryString(pairs);
    // the last preview stays on screen, dimmed, until the new one arrives (14-media.css)
    if ($('mediaPreview').getAttribute('src')) setState('stale', '正在更新预览…');
    else setState('loading', '正在生成预览…');
    let list;
    try {
      list = await candidates($('mediaLinkKind').value, pairs);
    } catch (e) {
      if (mine === run) { setState('error', '生成链接失败：' + (e.message || e)); setLink('', '没有生成链接，请看运行日志'); }
      return;
    }
    if (mine === run) setLink(list[0].url); // usable right away; replaced below if another form of the link works
    for (const candidate of list) {
      if (mine !== run) return;
      try {
        const size = await loadImage(candidate.url);
        if (mine !== run) return;
        $('mediaPreview').src = candidate.url;
        setState('ok', size.width + ' × ' + size.height + ' 像素 · ' + KIND_NOTES[candidate.kind]);
        setLink(candidate.url);
        if (candidate.kind === 'signed' || candidate.kind === 'append') localStorage.setItem(LINK_KIND_KEY + deps.activeConnection().id, candidate.kind);
        return;
      } catch {
        // try the next way of passing the parameters
      }
    }
    if (mine !== run) return;
    $('mediaPreview').removeAttribute('src');
    setState('error', '预览失败：服务器没有返回图片。请确认这个桶已开启媒体处理、参数有效；私有对象请用预签名链接。');
    setLink(list[0].url);
  }
  function applyPreset(id) {
    if (id === 'clear') {
      values = {};
    } else {
      const preset = PRESETS[Number(id)];
      values = preset.values(deps.activeConnection(), values);
      if (preset.tab) showTab(preset.tab);
      if (preset.focus && !values[preset.focus]) $('media-' + preset.focus).focus();
    }
    changed();
  }

  // While an input method is composing (e.g. pinyin before a character is picked), wait for the finished text,
  // so the preview does not send half-typed watermarks to the server.
  modal.addEventListener('compositionend', e => onInput(e));
  modal.addEventListener('input', e => { if (!e.isComposing) onInput(e); });
  function onInput(e) {
    const target = e.target;
    if (target.dataset.key) {
      values[target.dataset.key] = target.value;
    } else if (target.dataset.rect) {
      const inputs = [...modal.querySelectorAll('[data-rect]')];
      values.rect = inputs.some(i => i.value !== '') ? inputs.map(i => i.value).join(',') : '';
    } else if (target.dataset.color) {
      const box = target.closest('.color-input');
      const rgb = box.querySelector('[data-color="rgb"]').value.replace('#', '').toUpperCase();
      const alpha = box.querySelector('[data-color="alpha"]').value;
      const field = box.closest('[data-field]').dataset.field;
      const a = alpha === '' ? 100 : Math.max(0, Math.min(100, Number(alpha)));
      values[field] = rgb + (a >= 100 ? '' : Math.round(a * 2.55).toString(16).padStart(2, '0').toUpperCase());
    } else if (target.id === 'mediaLinkKind') {
      setLink('');
      clearTimeout(timer);
      refreshPreview();
      return;
    } else {
      return;
    }
    changed();
  }

  modal.addEventListener('click', e => {
    const option = e.target.closest('[data-value]');
    if (option) { values[option.dataset.key] = option.dataset.value; changed(); return; }
    const preset = e.target.closest('[data-preset]');
    if (preset) { applyPreset(preset.dataset.preset); return; }
    const tab = e.target.closest('[data-tab]');
    if (tab) showTab(tab.dataset.tab);
  });

  $('mediaCopyButton').addEventListener('click', async () => {
    if (!link) return;
    $('mediaHint').textContent = (await deps.copyText(link)) ? '已复制链接' : '复制失败，请手动选中链接复制';
  });
  $('mediaOpenButton').addEventListener('click', () => {
    if (link) deps.invoke('open_in_browser', { url: link }).catch(e => { $('mediaHint').textContent = String(e); });
  });
  for (const id of ['mediaCloseButton', 'mediaDoneButton']) $(id).addEventListener('click', close);

  let opener = null;

  function open(o) {
    opener = document.activeElement;
    object = o;
    values = {};
    presigned.clear();
    link = '';
    current = '';
    const connection = deps.activeConnection();
    const absolute = key => '/' + (connection && connection.bucket ? connection.bucket + '/' : '') + key;
    $('mediaMarkOptions').innerHTML = deps.objects().filter(x => IMAGE_PATTERN.test(x.key) && x.key !== o.key)
      .map(x => '<option value="' + deps.escapeHtml(absolute(x.key)) + '"></option>').join('');
    $('mediaTarget').textContent = o.key;
    $('mediaLinkKind').value = '24h';
    $('mediaPreview').removeAttribute('src');
    setLink('');
    showTab('size');
    modal.classList.remove('hidden');
    modal.scrollTop = 0; // a dialog taller than the window opens at its top, not where it was last scrolled to
    // Keyboard focus moves into the dialog, and the page behind it can't be reached until it closes.
    document.querySelector('.app-shell').inert = true;
    modal.querySelector('[data-tab="size"]').focus();
    changed();
    clearTimeout(timer);
    refreshPreview();
  }

  function close() {
    modal.classList.add('hidden');
    document.querySelector('.app-shell').inert = false;
    run += 1;
    clearTimeout(timer);
    $('mediaPreview').removeAttribute('src');
    object = null;
    if (opener && opener.isConnected) opener.focus();
    opener = null;
  }

  return { open, close, isOpen: () => !modal.classList.contains('hidden') };
}
