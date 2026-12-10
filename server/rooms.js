/**
 * In-memory room registry for station/client signaling.
 *
 * A socket is mutated only through this class; tests can pass a fake socket with
 * `send`, `readyState` and `close`. No audio ever flows through here.
 */

export const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const WS_OPEN = 1;

export function isValidRoomId(room) {
  return typeof room === 'string' && ROOM_RE.test(room);
}

export function cleanStationName(name) {
  if (typeof name !== 'string') return 'My Station';
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 48);
  return cleaned || 'My Station';
}

function isOpen(ws) {
  return ws && (ws.readyState === undefined || ws.readyState === WS_OPEN);
}

function send(ws, message) {
  if (!isOpen(ws)) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

export function sendError(ws, code, message) {
  send(ws, { t: 'error', code, message });
}

export class RoomRegistry {
  constructor() {
    /** @type {Map<string, {host: any, guest: any, name: string, createdAt: number}>} */
    this.rooms = new Map();
    /** @type {Map<any, {role: 'host'|'guest', room: string}>} */
    this.clients = new Map();
  }

  get roomCount() {
    return this.rooms.size;
  }

  get clientCount() {
    return this.clients.size;
  }

  /** Register (or re-register) a station socket for a room. */
  host(ws, room, name) {
    if (!isValidRoomId(room)) {
      sendError(ws, 'bad-room', 'Invalid room token.');
      return false;
    }

    this.leave(ws);

    const existing = this.rooms.get(room);
    if (existing && existing.host !== ws && isOpen(existing.host)) {
      sendError(ws, 'room-taken', 'That room is already hosted.');
      return false;
    }
    if (existing) this.rooms.delete(room);

    this.rooms.set(room, {
      host: ws,
      guest: null,
      name: cleanStationName(name),
      createdAt: Date.now(),
    });
    this.clients.set(ws, { role: 'host', room });
    send(ws, { t: 'hosted', room });
    return true;
  }

  /** Join the single guest slot of a hosted room. */
  join(ws, room) {
    if (!isValidRoomId(room)) {
      sendError(ws, 'bad-room', 'Invalid room token.');
      return false;
    }

    this.leave(ws);

    const entry = this.rooms.get(room);
    if (!entry || !isOpen(entry.host)) {
      if (entry) this.destroyRoom(room, 'host-left');
      sendError(ws, 'room-not-found', 'This station link is offline or has expired.');
      return false;
    }
    if (entry.guest && isOpen(entry.guest)) {
      sendError(ws, 'room-busy', 'Someone else is already connected to this station.');
      return false;
    }
    if (entry.guest) {
      this.clients.delete(entry.guest);
      entry.guest = null;
    }

    entry.guest = ws;
    this.clients.set(ws, { role: 'guest', room });
    send(ws, { t: 'joined', name: entry.name });
    send(entry.host, { t: 'peer-joined' });
    return true;
  }

  /** Relay an opaque SDP/ICE payload to the other member of the room. */
  signal(ws, data) {
    const membership = this.clients.get(ws);
    if (!membership) {
      sendError(ws, 'not-in-room', 'Join a room before signaling.');
      return false;
    }
    if (!data || typeof data !== 'object') {
      sendError(ws, 'bad-signal', 'Malformed signaling payload.');
      return false;
    }
    const entry = this.rooms.get(membership.room);
    if (!entry) {
      sendError(ws, 'room-gone', 'This room no longer exists.');
      return false;
    }
    const target = membership.role === 'host' ? entry.guest : entry.host;
    if (!target || !isOpen(target)) {
      sendError(ws, 'peer-gone', 'The other side is not connected.');
      return false;
    }
    send(target, { t: 'signal', data });
    return true;
  }

  /** Remove a socket's membership, notify the peer and clean up the room. */
  leave(ws) {
    const membership = this.clients.get(ws);
    if (!membership) return;
    this.clients.delete(ws);
    const entry = this.rooms.get(membership.room);
    if (!entry) return;

    if (membership.role === 'host') {
      if (entry.host !== ws) return;
      this.destroyRoom(membership.room, 'host-left');
    } else {
      if (entry.guest !== ws) return;
      entry.guest = null;
      send(entry.host, { t: 'peer-left' });
    }
  }

  destroyRoom(room, reason) {
    const entry = this.rooms.get(room);
    if (!entry) return;
    this.rooms.delete(room);
    if (entry.guest) {
      this.clients.delete(entry.guest);
      send(entry.guest, { t: reason });
    }
    if (entry.host) this.clients.delete(entry.host);
  }

  close() {
    for (const entry of this.rooms.values()) {
      send(entry.guest, { t: 'host-left' });
    }
    this.rooms.clear();
    this.clients.clear();
  }
}
