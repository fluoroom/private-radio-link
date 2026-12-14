/**
 * Tiny, dependency-free localization layer.
 *
 * English source strings are the keys, so a missing Spanish entry falls back to
 * readable English instead of a token name. Spanish is selected automatically
 * from the browser languages unless the user picked one with the language
 * selector, which persists in localStorage. `?lang=es|en` is an explicit
 * override for links and tests.
 */
import { ES } from './i18n-es';
import { loadSetting, saveSetting } from './storage';

export type Locale = 'en' | 'es';

let current: Locale = 'en';

function browserLocale(): Locale {
  const languages =
    navigator.languages && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language ?? ''];
  return languages.some((language) => /^es\b/i.test(language)) ? 'es' : 'en';
}

function detectLocale(): Locale {
  try {
    const override = new URLSearchParams(window.location.search).get('lang');
    if (override === 'es' || override === 'en') return override;
  } catch {
    /* fall through to the stored choice and browser languages */
  }
  const stored = loadSetting<unknown>('lang', null);
  if (stored === 'es' || stored === 'en') return stored;
  return browserLocale();
}

/** Call once before mounting a page or building any translated UI. */
export function initI18n(): Locale {
  current = detectLocale();
  document.documentElement.lang = current;
  const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
  if (description) {
    description.content = t(
      'Private peer-to-peer radio link. Push-to-talk from your phone to your own radio; audio never passes through the server.',
    );
  }
  return current;
}

export function getLocale(): Locale {
  return current;
}

/**
 * Persist an explicit language choice and reload so every screen is rebuilt in
 * that locale. A `?lang=` override in the current URL would win over storage,
 * so it is dropped before reloading.
 */
export function setLocale(locale: Locale): void {
  saveSetting('lang', locale);
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has('lang')) {
      url.searchParams.delete('lang');
      window.history.replaceState(window.history.state, '', url);
    }
  } catch {
    /* keep going even if history is unavailable */
  }
  if (current !== locale) {
    window.location.reload();
    return;
  }
  document.documentElement.lang = locale;
}

/** Translate a source string, replacing `{name}` placeholders. */
export function t(key: string, vars?: Record<string, string | number>): string {
  const template = current === 'es' && ES[key] !== undefined ? ES[key] : key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    vars[name] === undefined ? match : String(vars[name]),
  );
}

/**
 * Returns the English source string unchanged, for text sent to another browser
 * that translates it with `t()` in its own locale.
 */
export function untranslated(key: string): string {
  return key;
}

/** Spanish and English share the same one/other plural split. */
export function plural(count: number, one: string, many: string): string {
  return t(count === 1 ? one : many, { n: count });
}

/** Locale-aware number formatting for UI readouts. */
export function formatNumber(value: number): string {
  return new Intl.NumberFormat(current === 'es' ? 'es-AR' : 'en-US').format(value);
}

/** Exposed for the translation-coverage test only. */
export const SPANISH_STRINGS = ES;
