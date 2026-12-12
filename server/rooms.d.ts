export interface FakeSocket {
  readyState?: number;
  send(data: string): void;
}

export declare const ROOM_RE: RegExp;
export declare const WS_OPEN: number;

export declare function isValidRoomId(room: unknown): boolean;
export declare function cleanStationName(name: unknown): string;

export declare class RoomRegistry {
  constructor();
  readonly roomCount: number;
  readonly clientCount: number;
  host(ws: FakeSocket, room: string, name?: string): boolean;
  join(ws: FakeSocket, room: string): boolean;
  signal(ws: FakeSocket, data: unknown, to?: string): boolean;
  leave(ws: FakeSocket): void;
  destroyRoom(room: string, reason: string): void;
  close(): void;
}
