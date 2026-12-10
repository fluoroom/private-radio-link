import { loadSetting, saveSetting } from './storage';

export type ThemePreference = 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

const THEME_COLORS: Record<ResolvedTheme, string> = {
  dark: '#070b0d',
  light: '#f2f6f3',
};

let initialized = false;

export function getThemePreference(): ThemePreference {
  const value = loadSetting<unknown>('theme', 'system');
  return value === 'dark' || value === 'light' ? value : 'system';
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === 'dark' || preference === 'light') return preference;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function applyTheme(preference = getThemePreference()): void {
  const theme = resolveTheme(preference);
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.style.colorScheme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[theme]);
  window.dispatchEvent(new Event('prl-themechange'));
}

/** Call once at boot; the public/theme-init.js script does the pre-paint pass. */
export function initTheme(): void {
  applyTheme();

  if (initialized) return;
  initialized = true;

  const query = window.matchMedia('(prefers-color-scheme: light)');
  const onSystemChange = () => {
    if (getThemePreference() === 'system') applyTheme('system');
  };
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', onSystemChange);
  } else {
    query.addListener(onSystemChange);
  }

  window.addEventListener('storage', (event) => {
    if (event.key === 'prl:theme') applyTheme();
  });
}

export function setThemePreference(preference: ThemePreference): void {
  saveSetting('theme', preference);
  applyTheme(preference);
}
