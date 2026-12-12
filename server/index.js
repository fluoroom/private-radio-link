import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { config, ROOT } from './config.js';
import { RoomRegistry, sendError } from './rooms.js';
import { serveStatic } from './static.js';

const DIST = path.join(ROOT, 'dist');
const registry = new RoomRegistry();

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'microphone=(self), camera=(self), geolocation=(), serial=(self)',
  'Content-Security-Policy': [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
  ].join('; '),
};

function setSecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return hostHeader.split(':')[0].toLowerCase();
  }
}

function isLoopback(name) {
  return name === 'localhost' || name === '127.0.0.1' || name === '::1' || name === '[::1]';
}

/** Reject cross-site WebSocket upgrades while allowing loopback dev proxying. */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const originHost = parsed.host.toLowerCase();
  const originHostname = parsed.hostname.toLowerCase();
  const candidates = [req.headers.host, req.headers['x-forwarded-host']]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .flatMap((value) => value.toLowerCase().split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  if (candidates.length === 0) return false;

  for (const candidate of candidates) {
    const requestHostname = hostnameOf(candidate);
    if (originHost === candidate || originHostname === requestHostname) return true;
    if (isLoopback(originHostname) && isLoopback(requestHostname)) return true;
  }
  return false;
}

function remoteLabel(req) {
  const forwarded = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function createRequestHandler() {
  return (req, res) => {
    setSecurityHeaders(res);

    let url;
    try {
      url = new URL(req.url || '/', 'http://placeholder');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request\n');
      return;
    }

    if (url.pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      const payload = {
        ok: true,
        version: config.appVersion,
        uptimeSeconds: Math.round(process.uptime()),
        rooms: registry.roomCount,
        clients: registry.clientCount,
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      json(res, 200, payload);
      return;
    }

    if (url.pathname === '/api/rtc') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      const payload = {
        iceServers: config.iceServers,
        version: config.appVersion,
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      json(res, 200, payload);
      return;
    }

    serveStatic(req, res, DIST).catch((error) => {
      console.error('[http] static handler failed:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Internal server error\n');
    });
  };
}

let server;
if (config.tlsCert && config.tlsKey) {
  server = https.createServer(
    {
      cert: readFileSync(config.tlsCert),
      key: readFileSync(config.tlsKey),
    },
    createRequestHandler(),
  );
} else {
  server = http.createServer(createRequestHandler());
}

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: config.maxWsPayload,
  perMessageDeflate: false,
});

const MAX_TOKENS = 120;
const TOKENS_PER_SECOND = 12;

function newBucket() {
  return { tokens: MAX_TOKENS, updated: Date.now() };
}

function consumeToken(bucket) {
  const now = Date.now();
  bucket.tokens = Math.min(MAX_TOKENS, bucket.tokens + ((now - bucket.updated) / 1000) * TOKENS_PER_SECOND);
  bucket.updated = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.bucket = newBucket();
  const peer = remoteLabel(req);

  console.log(`[ws] client connected from ${peer}`);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      ws.close(1003, 'Text frames only');
      return;
    }
    if (!consumeToken(ws.bucket)) {
      ws.close(1008, 'Rate limit exceeded');
      return;
    }

    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      sendError(ws, 'bad-json', 'Messages must be JSON.');
      return;
    }
    if (!message || typeof message !== 'object' || typeof message.t !== 'string') {
      sendError(ws, 'bad-message', 'Unknown message.');
      return;
    }

    switch (message.t) {
      case 'host': {
        const ok = registry.host(ws, message.room, message.name);
        if (ok) console.log(`[ws] station hosted room ${String(message.room).slice(0, 6)}… from ${peer}`);
        break;
      }
      case 'join': {
        const ok = registry.join(ws, message.room);
        if (ok) console.log(`[ws] guest joined room ${String(message.room).slice(0, 6)}… from ${peer}`);
        else console.log(`[ws] guest join rejected from ${peer}`);
        break;
      }
      case 'signal':
        registry.signal(ws, message.data, message.to);
        break;
      case 'leave':
        registry.leave(ws);
        break;
      default:
        sendError(ws, 'bad-message', `Unknown message type: ${message.t}`);
    }
  });

  ws.on('close', () => {
    registry.leave(ws);
    console.log(`[ws] client disconnected (${peer})`);
  });

  ws.on('error', (error) => {
    console.warn(`[ws] socket error: ${error.message}`);
  });
});

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://placeholder').pathname;
  } catch {
    socket.destroy();
    return;
  }

  if (pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!originAllowed(req)) {
    console.warn(`[ws] rejected cross-origin upgrade from ${remoteLabel(req)} (${req.headers.origin || 'no origin'})`);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
heartbeat.unref?.();

const scheme = config.tlsCert && config.tlsKey ? 'https' : 'http';

server.listen(config.port, config.host, () => {
  console.log('');
  console.log(`  Private Radio Link v${config.appVersion}`);
  console.log(`  listening on ${scheme}://${config.host}:${config.port}`);
  console.log(`  station: ${scheme}://localhost:${config.port}/station`);
  if (config.host === '0.0.0.0' || config.host === '::') {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries || []) {
        if (entry.family === 'IPv4' && !entry.internal) {
          console.log(`  LAN:     ${scheme}://${entry.address}:${config.port}/station`);
        }
      }
    }
  }
  console.log(`  ICE:     ${config.iceServers.length} server(s), audio stays peer-to-peer`);
  console.log('  no audio is proxied by this process');
  console.log('');
});

function shutdown(signal) {
  console.log(`\n[prl] ${signal} — shutting down`);
  clearInterval(heartbeat);
  registry.close();
  for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (error) => {
  console.error('[prl] unhandled rejection:', error);
});
