import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Minimal .env loader: does not overwrite variables already set by the shell. */
function loadEnvFile(file) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rest] = match;
    if (key in process.env) continue;
    let value = rest.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile(path.join(ROOT, '.env'));

const DEFAULT_STUN = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];

function normalizeIceServers() {
  const explicit = process.env.ICE_SERVERS?.trim();
  let servers = [];

  if (explicit) {
    try {
      const parsed = JSON.parse(explicit);
      if (!Array.isArray(parsed)) throw new Error('ICE_SERVERS must be a JSON array');
      servers = parsed.filter((item) => item && (typeof item.urls === 'string' || Array.isArray(item.urls)));
    } catch (error) {
      console.warn(`[config] Ignoring invalid ICE_SERVERS: ${error.message}`);
    }
  } else if (process.env.DISABLE_STUN !== '1') {
    servers = DEFAULT_STUN.map((urls) => ({ urls }));
  }

  if (process.env.TURN_URL) {
    const url = process.env.TURN_URL.trim();
    const urls = [url];
    if (url.startsWith('turn:')) urls.push(`turns:${url.slice('turn:'.length)}`);
    if (url.startsWith('turns:')) urls.push(`turn:${url.slice('turns:'.length)}`);
    servers.push({
      urls,
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined,
    });
  }

  return servers;
}

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export const config = {
  port: numberFromEnv('PORT', 8787),
  host: process.env.HOST || '0.0.0.0',
  tlsCert: process.env.TLS_CERT || '',
  tlsKey: process.env.TLS_KEY || '',
  iceServers: normalizeIceServers(),
  appVersion: '1.1.0',
  roomTokenMin: 16,
  roomTokenMax: 64,
  maxWsPayload: 64 * 1024,
  stationNameMax: 48,
};
