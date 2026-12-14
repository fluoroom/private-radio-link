/**
 * Tiny, dependency-free localization layer.
 *
 * English source strings are the keys, so a missing Spanish entry falls back to
 * readable English instead of a token name. Spanish is selected automatically
 * from the browser languages; `?lang=es|en` is only an explicit override (useful
 * for testing and for sharing a fixed-language link).
 */
import { ES } from './i18n-es';

export type Locale = 'en' | 'es';

let current: Locale = 'en';

function detectLocale(): Locale {
  try {
    const override = new URLSearchParams(window.location.search).get('lang');
    if (override === 'es' || override === 'en') return override;
  } catch {
    /* fall through to the browser languages */
  }
  const languages =
    navigator.languages && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language ?? ''];
  return languages.some((language) => /^es\b/i.test(language)) ? 'es' : 'en';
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
