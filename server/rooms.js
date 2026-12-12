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
    /** @type {Map<string, {host: any, guests: Map<string, any>, name: string, createdAt: number, nextGuest: number}>} */
    this.rooms = new Map();
    /** @type {Map<any, {role: 'host'|'guest', room: string, id?: string}>} */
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
      guests: new Map(),
      name: cleanStationName(name),
      createdAt: Date.now(),
      nextGuest: 1,
    });
    this.clients.set(ws, { role: 'host', room });
    send(ws, { t: 'hosted', room });
    return true;
  }

  /** Join a hosted room. Every guest gets its own id and peer connection. */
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

    // Drop sockets that died without a close event before assigning a new id.
    for (const [staleId, staleWs] of entry.guests) {
      if (!isOpen(staleWs)) entry.guests.delete(staleId);
    }

    const id = `g${entry.nextGuest}`;
    entry.nextGuest += 1;
    entry.guests.set(id, ws);
    this.clients.set(ws, { role: 'guest', room, id });
    send(ws, { t: 'joined', name: entry.name, id });
    send(entry.host, { t: 'peer-joined', id });
    return true;
  }

  /**
   * Relay an opaque SDP/ICE payload. Host messages must name the guest with
   * `to`; guest messages are addressed to the host and tagged with `from`.
   */
  signal(ws, data, to) {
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

    if (membership.role === 'host') {
      const target = entry.guests.get(typeof to === 'string' ? to : '');
      if (!target || !isOpen(target)) {
        sendError(ws, 'peer-gone', 'That client is not connected.');
        return false;
      }
      send(target, { t: 'signal', data });
      return true;
    }

    if (!isOpen(entry.host)) {
      sendError(ws, 'peer-gone', 'The station is not connected.');
      return false;
    }
    send(entry.host, { t: 'signal', data, from: membership.id });
    return true;
  }

  /** Remove a socket's membership, notify the host and clean up the room. */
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
      if (!membership.id || entry.guests.get(membership.id) !== ws) return;
      entry.guests.delete(membership.id);
      send(entry.host, { t: 'peer-left', id: membership.id });
    }
  }

  destroyRoom(room, reason) {
    const entry = this.rooms.get(room);
    if (!entry) return;
    this.rooms.delete(room);
    for (const guest of entry.guests.values()) {
      this.clients.delete(guest);
      send(guest, { t: reason });
    }
    if (entry.host) this.clients.delete(entry.host);
  }

  close() {
    for (const entry of this.rooms.values()) {
      for (const guest of entry.guests.values()) send(guest, { t: 'host-left' });
    }
    this.rooms.clear();
    this.clients.clear();
  }
}
