(function () {
  try {
    var stored = 'system';
    try {
      var raw = localStorage.getItem('prl:theme');
      if (raw) stored = JSON.parse(raw);
    } catch (error) {
      stored = 'system';
    }
    var preference = stored === 'dark' || stored === 'light' ? stored : 'system';
    var prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches;
    var theme = preference === 'system' ? (prefersLight ? 'light' : 'dark') : preference;
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f2f6f3' : '#070b0d');
  } catch (error) {
    /* A dark default is still usable if storage or matchMedia are unavailable. */
  }
})();
