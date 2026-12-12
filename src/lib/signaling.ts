import { t } from './i18n';

export type ServerMessage =
  | { t: 'hosted'; room: string }
  | { t: 'joined'; name?: string; id?: string }
  | { t: 'peer-joined'; id: string }
  | { t: 'peer-left'; id: string }
  | { t: 'host-left' }
  | { t: 'signal'; data: unknown; from?: string }
  | { t: 'error'; code: string; message: string };

export interface SignalHandlers {
  onOpen?: () => void;
  onClose?: (event: CloseEvent) => void;
  onMessage: (message: ServerMessage) => void;
  onError?: (event: Event) => void;
}

export function signalingUrl(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}/ws`;
}

/**
 * Thin typed WebSocket wrapper. Reconnection policy belongs to the page so each
 * mode can decide whether re-registering or re-joining is safe.
 */
export class SignalClient {
  private ws: WebSocket | null = null;
  private opened = false;
  private closedByUs = false;

  constructor(
    private readonly url: string,
    private readonly handlers: SignalHandlers,
  ) {}

  get isOpen(): boolean {
    return this.opened && this.ws?.readyState === WebSocket.OPEN;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch (error) {
        reject(error);
        return;
      }
      this.ws = ws;
      this.closedByUs = false;

      ws.addEventListener('open', () => {
        this.opened = true;
        if (!settled) {
          settled = true;
          resolve();
        }
        this.handlers.onOpen?.();
      });

      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return;
        let message: unknown;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!message || typeof message !== 'object' || typeof (message as { t?: unknown }).t !== 'string') {
          return;
        }
        this.handlers.onMessage(message as ServerMessage);
      });

      ws.addEventListener('error', (event) => {
        if (!settled) {
          settled = true;
          reject(new Error(t('Could not reach the signaling server.')));
        }
        this.handlers.onError?.(event);
      });

      ws.addEventListener('close', (event) => {
        this.opened = false;
        this.ws = null;
        if (!settled) {
          settled = true;
          reject(new Error(t('Signaling connection closed.')));
        } else if (!this.closedByUs) {
          this.handlers.onClose?.(event);
        }
      });
    });
  }

  sendHost(room: string, name: string): void {
    this.send({ t: 'host', room, name });
  }

  sendJoin(room: string): void {
    this.send({ t: 'join', room });
  }

  /** Station side must name the guest with `to`; client side omits it. */
  sendSignal(data: unknown, to?: string): void {
    this.send(to ? { t: 'signal', data, to } : { t: 'signal', data });
  }

  sendLeave(): void {
    this.send({ t: 'leave' });
  }

  private send(message: unknown): void {
    if (!this.isOpen) throw new Error(t('Signaling is not connected.'));
    this.ws?.send(JSON.stringify(message));
  }

  close(): void {
    this.closedByUs = true;
    this.opened = false;
    if (this.ws) {
      try {
        this.ws.close(1000, 'bye');
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}
