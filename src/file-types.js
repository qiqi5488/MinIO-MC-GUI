// File types for the icons of the object list and the transfer queue. The type comes from the name's extension;
// each type has a glyph (24 × 24, stroked like the app's other icons) and a colour (data-type in 08-objects.css).

const PAGE = 'M6.5 3.5h7l4 4v13h-11v-17Z';
const FOLD = 'M13.5 3.5v4h4';

/** Type → its label (shown as the icon's tooltip) and the paths of its glyph. */
const TYPES = {
  folder: { label: '文件夹', paths: ['M3.5 6.5h6l1.6 2h9.4v9.8a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V6.5Z', 'M3.5 9h17'] },
  // a page with a zip: a dotted line down from the top edge, ending in the pull tab
  archive: { label: '压缩包', paths: [PAGE, FOLD, 'M11 4.6v.01M11 7.3v.01M11 10v.01', 'M9.5 12.8h3v4.2h-3z'] },
  image: { label: '图片', paths: ['M4.5 5.5h15v13h-15z', 'm4.5 16 4.5-4.5 4 4 2.5-2.5 4 4', 'M14.25 9a1.25 1.25 0 1 0 2.5 0a1.25 1.25 0 1 0-2.5 0'] },
  video: { label: '视频', paths: ['M4.5 6h15v12h-15z', 'M10.5 9.5v5l4.2-2.5z'] },
  audio: { label: '音频', paths: ['M9 17.5V6l10-2v11.5', 'M4.5 17.5a2.25 2.25 0 1 0 4.5 0a2.25 2.25 0 1 0-4.5 0', 'M14.5 15.5a2.25 2.25 0 1 0 4.5 0a2.25 2.25 0 1 0-4.5 0'] },
  // a page with a "P"
  pdf: { label: 'PDF 文档', paths: [PAGE, FOLD, 'M9.75 18v-6.5h2.3a1.9 1.9 0 0 1 0 3.8h-2.3'] },
  doc: { label: '文档', paths: [PAGE, FOLD, 'M9 11.5h6M9 14.5h6M9 17.5h3.5'] },
  sheet: { label: '表格', paths: [PAGE, FOLD, 'M9 11h6v7H9z', 'M9 14.5h6M12 11v7'] },
  slide: { label: '演示文稿', paths: ['M3.5 4.5h17v11h-17z', 'M12 15.5v4M9 19.5h6', 'M8.5 12.5v-2M12 12.5v-4M15.5 12.5v-3'] },
  code: { label: '代码', paths: [PAGE, FOLD, 'm10 12-2 2.25 2 2.25', 'm14 12 2 2.25-2 2.25'] },
  text: { label: '文本', paths: [PAGE, FOLD, 'M9 12h6M9 16h6'] },
  // a program window: a title bar with two dots
  app: { label: '程序或安装包', paths: ['M4 5h16v14H4z', 'M4 8.75h16', 'M6.75 6.9h.01M9.25 6.9h.01'] },
  disc: { label: '磁盘映像', paths: ['M3.5 12a8.5 8.5 0 1 0 17 0a8.5 8.5 0 1 0-17 0', 'M10 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0'] },
  font: { label: '字体', paths: ['M5.5 19 11.2 5h1.6l5.7 14', 'M8 13.5h8'] },
  // stacked layers, as design tools show them
  design: { label: '设计稿', paths: ['M12 4 3.5 8.5 12 13l8.5-4.5L12 4Z', 'm3.5 12.5 8.5 4.5 8.5-4.5', 'm3.5 16.5 8.5 4.5 8.5-4.5'] },
  file: { label: '文件', paths: [PAGE, FOLD] },
};

const EXTENSIONS = {
  archive: 'zip rar 7z tar gz tgz bz2 tbz2 xz txz zst lz lzma cab arj z jar war',
  image: 'jpg jpeg png gif webp avif bmp tif tiff svg heic heif ico raw cr2 cr3 nef arw dng',
  video: 'mp4 m4v mov mkv avi webm flv wmv mpg mpeg ts mts m2ts 3gp rmvb vob',
  audio: 'mp3 wav flac aac ogg oga m4a wma opus ape aif aiff mid midi amr',
  pdf: 'pdf',
  doc: 'doc docx docm dot dotx rtf odt pages wps',
  sheet: 'xls xlsx xlsm xlsb xlt xltx csv tsv ods numbers et',
  slide: 'ppt pptx pptm pps ppsx pot potx odp key dps',
  code: 'js mjs cjs ts tsx jsx json jsonc xml html htm css scss sass less vue svelte py rb php java kt kts go rs c h cpp hpp cc cs swift m sh bash zsh fish bat cmd ps1 psm1 sql yaml yml toml ini cfg conf env lua pl r dart gradle make cmake dockerfile proto',
  text: 'txt md markdown log nfo rst srt ass vtt',
  app: 'exe msi msix appx apk aab ipa dmg pkg deb rpm appimage com scr',
  disc: 'iso img vhd vhdx vmdk qcow2 vdi wim esd',
  font: 'ttf otf ttc woff woff2 eot',
  design: 'psd psb ai sketch fig xd indd cdr eps afdesign afphoto',
};
const BY_EXTENSION = new Map();
for (const [type, list] of Object.entries(EXTENSIONS)) for (const ext of list.split(' ')) BY_EXTENSION.set(ext, type);

/** The type of a file or folder from its name (an object key or a local path both work). */
export function fileType(name, isFolder) {
  if (isFolder) return 'folder';
  const base = String(name || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop().toLowerCase();
  if (base === 'dockerfile' || base === 'makefile') return 'code';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? BY_EXTENSION.get(base.slice(dot + 1)) || 'file' : 'file';
}

export function fileTypeLabel(type) {
  return (TYPES[type] || TYPES.file).label;
}

/** The glyph of a type, as SVG markup. */
export function fileTypeIcon(type) {
  const paths = (TYPES[type] || TYPES.file).paths;
  return '<svg viewBox="0 0 24 24" aria-hidden="true">' + paths.map(d => '<path d="' + d + '"/>').join('') + '</svg>';
}
