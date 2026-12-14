import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SPANISH_STRINGS } from '../src/lib/i18n';

const ROOT = join(process.cwd(), 'src');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

/** Every literal passed to t(...) or untranslated(...), plus the two plural() forms. */
function translationKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  const quoted = String.raw`(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")`;
  const call = new RegExp(String.raw`(?<![\w.$])(?:t|untranslated)\(\s*${quoted}`, 'g');
  const pluralCall = new RegExp(String.raw`(?<![\w.$])plural\(\s*[^,()]+,\s*${quoted}\s*,\s*${quoted}`, 'g');
  const unescape = (value: string) => value.replace(/\\'/g, "'").replace(/\\"/g, '"');

  for (const file of sourceFiles(ROOT)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(call)) {
      keys.set(unescape(match[1] ?? match[2] ?? ''), relative(ROOT, file));
    }
    for (const match of source.matchAll(pluralCall)) {
      keys.set(unescape(match[1] ?? match[2] ?? ''), relative(ROOT, file));
      keys.set(unescape(match[3] ?? match[4] ?? ''), relative(ROOT, file));
    }
  }
  return keys;
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

describe('Spanish localization', () => {
  const keys = translationKeys();

  it('finds the translation calls', () => {
    expect(keys.size).toBeGreaterThan(300);
  });

  it('has a Spanish string for every t() literal', () => {
    const missing = [...keys.entries()].filter(([key]) => !(key in SPANISH_STRINGS));
    expect(
      missing.map(([key, file]) => `${file}: ${key}`),
      'Missing Spanish translations',
    ).toEqual([]);
  });

  it('keeps every placeholder in the translation', () => {
    const broken: string[] = [];
    for (const [key, file] of keys) {
      const translation = SPANISH_STRINGS[key];
      if (!translation) continue;
      const expected = placeholders(key).join(',');
      const actual = placeholders(translation).join(',');
      if (expected !== actual) broken.push(`${file}: ${key} → ${translation}`);
    }
    expect(broken, 'Placeholder mismatch').toEqual([]);
  });

  it('does not leave English copy in the Spanish table', () => {
    const allowed = new Set([
      'Private Radio Link',
      'Web Serial DTR/RTS',
      'PTT',
      'SNR',
      'AUDIO',
      'THEME',
      'STATION',
      'PRIVATE RADIO LINK',
      'QR link',
      'SQUELCH',
      'Error',
    ]);
    const untranslated = Object.entries(SPANISH_STRINGS)
      .filter(([key, value]) => key === value && !allowed.has(key))
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });
});
