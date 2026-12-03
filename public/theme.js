// Light or dark, as picked in Settings → Appearance (this device only), applied
// before the page is drawn so it never flashes the other one. "system" follows the device.
(() => {
  const COLOURS = { light: '#efebe3', dark: '#12110f' };
  const apply = (theme) => {
    const root = document.documentElement;
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
    else delete root.dataset.theme;
    // The browser bar's colour: fixed when a theme is picked, else one per device setting.
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
      const own = meta.getAttribute('media')?.includes('dark') ? 'dark' : 'light';
      meta.setAttribute('content', COLOURS[theme === 'light' || theme === 'dark' ? theme : own]);
    });
  };
  let saved = 'system';
  try {
    saved = JSON.parse(localStorage.getItem('laterbase.theme')) ?? 'system';
  } catch {}
  window.laterbaseTheme = apply;
  apply(saved);
})();
