(function () {
  try {
    var stored = 'light';
    try {
      var raw = localStorage.getItem('prl:theme');
      if (raw) stored = JSON.parse(raw);
    } catch (error) {
      stored = 'light';
    }
    var preference = stored === 'dark' || stored === 'light' ? stored : 'system';
    var prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches;
    var theme = preference === 'system' ? (prefersLight ? 'light' : 'dark') : preference;
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f8fafc' : '#0f1419');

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
    /* Without a data-theme attribute the stylesheet falls back to the light tokens. */
  }
})();
