export type Route =
  | { name: 'home' }
  | { name: 'station' }
  | { name: 'client'; room: string | null }
  | { name: 'not-found'; path: string };

export function parseRoute(pathname = window.location.pathname, search = window.location.search): Route {
  const path = pathname.replace(/\/+$/, '') || '/';

  if (path === '/') return { name: 'home' };
  if (path === '/station') return { name: 'station' };

  if (path === '/client') {
    const room = new URLSearchParams(search).get('room');
    return { name: 'client', room: room && room.trim() ? room.trim() : null };
  }

  const match = /^\/(?:c|client)\/([A-Za-z0-9_-]+)$/.exec(path);
  if (match) return { name: 'client', room: match[1] };

  return { name: 'not-found', path };
}

export function clientPath(room: string): string {
  return `/c/${room}`;
}

export function go(path: string): void {
  window.location.href = path;
}
