import { getLocale } from './i18n';

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function dbToPercent(db: number, min = -80, max = 0): number {
  return clamp(((db - min) / (max - min)) * 100, 0, 100);
}

export function formatDb(db: number | null | undefined): string {
  if (db === null || db === undefined || !Number.isFinite(db)) return '—';
  return `${db.toFixed(0)} dBFS`;
}

/** Locale-aware decimal (Spanish uses a comma). */
export function formatDecimal(value: number, digits = 1): string {
  return new Intl.NumberFormat(getLocale() === 'es' ? 'es-AR' : 'en-US', {
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatDelta(db: number | null | undefined): string {
  if (db === null || db === undefined || !Number.isFinite(db)) return '—';
  return `${db > 0 ? '+' : ''}${db.toFixed(0)} dB`;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function normalizeBaseUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function isLocalHostname(hostname = window.location.hostname): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    hostname.endsWith('.local')
  );
}

export function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  return `${minutes}m ago`;
}
