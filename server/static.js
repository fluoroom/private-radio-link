import { constants, createReadStream } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
]);

const SPA_PREFIXES = ['/station', '/c/', '/client'];

function isSpaRoute(pathname) {
  if (pathname === '/' || pathname === '/index.html') return true;
  if (SPA_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix))) return true;
  // Any extension-less path is treated as a client-side route.
  return !path.posix.extname(pathname);
}

function safeResolve(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const resolved = path.resolve(root, `.${path.posix.normalize(decoded)}`);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  if (path.basename(resolved).startsWith('.')) return null;
  return resolved;
}

function streamFile(file, res) {
  const stream = createReadStream(file);
  stream.on('error', (error) => {
    console.error(`[http] failed to stream ${file}: ${error.message}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.destroy();
  });
  stream.pipe(res);
}

async function isReadable(file) {
  try {
    await access(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function sendIndex(res, root, method) {
  const file = path.join(root, 'index.html');
  let info;
  try {
    info = await stat(file);
    if (!(await isReadable(file))) throw new Error('index.html is not readable');
  } catch {
    res.writeHead(503, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('App not built yet. Run `npm run build` first.\n');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': info.size,
    'Cache-Control': 'no-cache',
    'Last-Modified': info.mtime.toUTCString(),
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  streamFile(file, res);
}

/**
 * Serve the built SPA. Returns true when the request was handled.
 * Hashed Vite assets are immutable; the HTML shell is never cached.
 */
export async function serveStatic(req, res, root) {
  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method not allowed\n');
    return true;
  }

  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://placeholder').pathname;
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request\n');
    return true;
  }

  const candidate = safeResolve(root, pathname);
  if (!candidate) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad path\n');
    return true;
  }

  let info = null;
  try {
    info = await stat(candidate);
  } catch {
    info = null;
  }

  if (info?.isFile() && (await isReadable(candidate))) {
    const ext = path.extname(candidate).toLowerCase();
    const immutable = pathname.startsWith('/assets/');
    const headers = {
      'Content-Type': MIME.get(ext) || 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Last-Modified': info.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
    };
    res.writeHead(200, headers);
    if (method === 'HEAD') {
      res.end();
      return true;
    }
    streamFile(candidate, res);
    return true;
  }

  if (!isSpaRoute(pathname)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Not found\n');
    return true;
  }

  await sendIndex(res, root, method);
  return true;
}
