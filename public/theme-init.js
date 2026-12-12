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

    // Set the document language before first paint so screen readers and font
    // fallback do not start in the wrong language. initI18n() repeats this.
    var override = null;
    try {
      override = new URLSearchParams(window.location.search).get('lang');
    } catch (error) {
      override = null;
    }
    var languages = navigator.languages && navigator.languages.length
      ? navigator.languages
      : [navigator.language || ''];
    var spanish = override
      ? override === 'es'
      : languages.some(function (language) { return /^es\b/i.test(language); });
    document.documentElement.lang = spanish ? 'es' : 'en';
  } catch (error) {
    /* A dark default is still usable if storage or matchMedia are unavailable. */
  }
})();
