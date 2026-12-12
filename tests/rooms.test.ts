import { describe, expect, it } from 'vitest';
import { RoomRegistry, cleanStationName, isValidRoomId } from '../server/rooms.js';

const ROOM = 'a'.repeat(22);
const ROOM_B = 'b'.repeat(22);

interface Sent {
  t: string;
  [key: string]: unknown;
}

class FakeSocket {
  readyState = 1;
  messages: Sent[] = [];

  send(raw: string): void {
    this.messages.push(JSON.parse(raw) as Sent);
  }

  get last(): Sent | undefined {
    return this.messages.at(-1);
  }

  find(type: string): Sent | undefined {
    return this.messages.find((message) => message.t === type);
  }
}

function pair() {
  const registry = new RoomRegistry();
  const host = new FakeSocket();
  const guest = new FakeSocket();
  return { registry, host, guest };
}

describe('room validation', () => {
  it('accepts 16–64 char base64url tokens and rejects the rest', () => {
    expect(isValidRoomId('a'.repeat(16))).toBe(true);
    expect(isValidRoomId('a'.repeat(64))).toBe(true);
    expect(isValidRoomId('a'.repeat(15))).toBe(false);
    expect(isValidRoomId('a'.repeat(65))).toBe(false);
    expect(isValidRoomId('has spaces and slashes/')).toBe(false);
    expect(isValidRoomId(undefined)).toBe(false);
  });

  it('sanitizes station names', () => {
    expect(cleanStationName('  My Station  ')).toBe('My Station');
    expect(cleanStationName('LU1ABC\u0000\n')).toBe('LU1ABC');
    expect(cleanStationName('')).toBe('My Station');
    expect(cleanStationName(undefined)).toBe('My Station');
    expect(cleanStationName('x'.repeat(80)).length).toBe(48);
  });
});

describe('RoomRegistry', () => {
  it('hosts a room and joins multiple guests with distinct ids', () => {
    const { registry, host, guest } = pair();
    expect(registry.host(host, ROOM, 'LU1ABC')).toBe(true);
    expect(host.find('hosted')).toMatchObject({ t: 'hosted', room: ROOM });
    expect(registry.roomCount).toBe(1);

    expect(registry.join(guest, ROOM)).toBe(true);
    const firstId = guest.find('joined')?.id as string;
    expect(guest.find('joined')).toMatchObject({ t: 'joined', name: 'LU1ABC' });
    expect(typeof firstId).toBe('string');
    expect(host.find('peer-joined')).toMatchObject({ t: 'peer-joined', id: firstId });

    const extra = new FakeSocket();
    expect(registry.join(extra, ROOM)).toBe(true);
    const secondId = extra.find('joined')?.id as string;
    expect(secondId).not.toBe(firstId);
    expect(registry.clientCount).toBe(3);
  });

  it('rejects unknown rooms and malformed tokens', () => {
    const { registry, guest } = pair();
    expect(registry.join(guest, ROOM)).toBe(false);
    expect(guest.find('error')).toMatchObject({ code: 'room-not-found' });

    const invalid = new FakeSocket();
    expect(registry.host(invalid, 'nope', 'x')).toBe(false);
    expect(invalid.find('error')).toMatchObject({ code: 'bad-room' });
  });

  it('prevents a second host from taking a live room', () => {
    const { registry, host } = pair();
    registry.host(host, ROOM, 'One');
    const other = new FakeSocket();
    expect(registry.host(other, ROOM, 'Two')).toBe(false);
    expect(other.find('error')).toMatchObject({ code: 'room-taken' });
    expect(registry.roomCount).toBe(1);
  });

  it('relays signaling only to the counterpart', () => {
    const { registry, host, guest } = pair();
    registry.host(host, ROOM, 'Station');
    registry.join(guest, ROOM);

    const guestId = guest.find('joined')?.id as string;
    const offer = { kind: 'offer', sdp: 'v=0...' };
    expect(registry.signal(host, offer, guestId)).toBe(true);
    expect(guest.last).toEqual({ t: 'signal', data: offer });

    const answer = { kind: 'answer', sdp: 'v=0...' };
    expect(registry.signal(guest, answer)).toBe(true);
    expect(host.last).toEqual({ t: 'signal', data: answer, from: guestId });

    // Host signaling must name a guest.
    expect(registry.signal(host, offer)).toBe(false);
    expect(host.last).toMatchObject({ code: 'peer-gone' });
  });

  it('notifies the host with the peer id when a client leaves', () => {
    const { registry, host, guest } = pair();
    registry.host(host, ROOM, 'Station');
    registry.join(guest, ROOM);
    const guestId = guest.find('joined')?.id as string;
    registry.leave(guest);

    expect(host.find('peer-left')).toMatchObject({ t: 'peer-left', id: guestId });
    const nextGuest = new FakeSocket();
    expect(registry.join(nextGuest, ROOM)).toBe(true);
    expect(registry.roomCount).toBe(1);
  });

  it('deletes the room and notifies the guest when the host leaves', () => {
    const { registry, host, guest } = pair();
    registry.host(host, ROOM, 'Station');
    registry.join(guest, ROOM);
    registry.leave(host);

    expect(guest.find('host-left')).toBeTruthy();
    expect(registry.roomCount).toBe(0);
    expect(registry.clientCount).toBe(0);
  });

  it('allows the same host to re-register a room with a new socket', () => {
    const { registry, host, guest } = pair();
    registry.host(host, ROOM, 'Station');
    registry.join(guest, ROOM);
    registry.leave(host);
    const replacement = new FakeSocket();
    expect(registry.host(replacement, ROOM, 'Station')).toBe(true);
    const newGuest = new FakeSocket();
    expect(registry.join(newGuest, ROOM)).toBe(true);
    expect(registry.roomCount).toBe(1);
  });

  it('cleans up stale guest sockets when the room is joined again', () => {
    const { registry, host, guest } = pair();
    registry.host(host, ROOM, 'Station');
    registry.join(guest, ROOM);
    guest.readyState = 3;
    const newGuest = new FakeSocket();
    expect(registry.join(newGuest, ROOM)).toBe(true);
    expect(registry.roomCount).toBe(1);
  });

  it('supports two independent rooms', () => {
    const { registry, host, guest } = pair();
    const hostB = new FakeSocket();
    registry.host(host, ROOM, 'A');
    registry.host(hostB, ROOM_B, 'B');
    registry.join(guest, ROOM_B);
    expect(registry.roomCount).toBe(2);
    expect(hostB.find('peer-joined')).toBeTruthy();
    expect(host.find('peer-joined')).toBeUndefined();
  });
});
