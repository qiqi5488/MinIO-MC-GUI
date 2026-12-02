// Light/dark theme button. The choice is saved in localStorage; until the user picks one, the theme follows
// Windows. The theme is applied by setting data-theme on <html> (see the color-scheme rules in 01-tokens.css).
const KEY = 'minio-mc-theme';
const system = matchMedia('(prefers-color-scheme: dark)');
const button = document.getElementById('themeToggle');
const saved = () => { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : null; };

function apply(theme) {
  document.documentElement.dataset.theme = theme;
  const label = theme === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  if (button) { button.setAttribute('aria-label', label); button.title = label; }
  // Ask the app to match the native title bar too. It needs the window set-theme permission; without it the
  // call is rejected and only the page changes.
  const tauri = window.__TAURI_INTERNALS__;
  if (tauri && saved()) {
    tauri.invoke('plugin:window|set_theme', { label: tauri.metadata.currentWindow.label, value: theme }).catch(() => {});
  }
}

apply(saved() || (system.matches ? 'dark' : 'light'));
system.addEventListener('change', e => { if (!saved()) apply(e.matches ? 'dark' : 'light'); });
button?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem(KEY, next);
  const swap = () => apply(next);
  if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(swap);
  else swap();
});
