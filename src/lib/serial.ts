import { t } from './i18n';
import { loadSetting, saveSetting } from './storage';

export interface SerialSettings {
  baudRate: number;
  rts: boolean;
  dtr: boolean;
  invert: boolean;
}

export const DEFAULT_SERIAL_SETTINGS: SerialSettings = {
  baudRate: 9600,
  rts: true,
  dtr: true,
  invert: false,
};

export type SerialState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface SerialStatus {
  state: SerialState;
  keyed: boolean;
  portLabel?: string;
  error?: string;
}

interface SerialPortInfoLike {
  usbVendorId?: number;
  usbProductId?: number;
}

interface SerialPortLike {
  open(options: {
    baudRate: number;
    dataBits?: number;
    stopBits?: number;
    parity?: string;
    flowControl?: string;
  }): Promise<void>;
  close(): Promise<void>;
  setSignals(signals: { requestToSend?: boolean; dataTerminalReady?: boolean }): Promise<void>;
  getInfo(): SerialPortInfoLike;
}

interface SerialApi {
  requestPort(options?: { filters?: SerialPortInfoLike[] }): Promise<SerialPortLike>;
  getPorts(): Promise<SerialPortLike[]>;
  addEventListener?(type: 'disconnect', listener: (event: Event) => void): void;
}

interface SavedPortInfo {
  vendorId?: number;
  productId?: number;
}

/** Thrown after the failure has already been delivered through the status callback. */
export class SerialReportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SerialReportedError';
  }
}

function isPickerCancel(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'AbortError');
}

function openErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NetworkError':
        return t('The serial port is busy or was unplugged. Close other programs using it and try again.');
      case 'InvalidStateError':
        return t('That serial port is already open. Disconnect it or reload the page.');
      case 'SecurityError':
        return t('Web Serial is blocked on this page. Use desktop Chrome or Edge over HTTPS (or localhost).');
      default:
        return t('Could not open serial port: {detail}', { detail: error.message || error.name });
    }
  }
  return error instanceof Error && error.message ? error.message : t('Could not open serial port.');
}

function serialApi(): SerialApi | null {
  return (navigator as unknown as { serial?: SerialApi }).serial ?? null;
}

function portLabel(port: SerialPortLike): string {
  try {
    const info = port.getInfo();
    if (info.usbVendorId !== undefined) {
      const vendor = info.usbVendorId.toString(16).padStart(4, '0');
      const product = (info.usbProductId ?? 0).toString(16).padStart(4, '0');
      return `USB ${vendor}:${product}`;
    }
  } catch {
    /* ignore */
  }
  return t('Serial port');
}

function matchesSaved(port: SerialPortLike, saved: SavedPortInfo): boolean {
  if (saved.vendorId === undefined) return false;
  try {
    const info = port.getInfo();
    return info.usbVendorId === saved.vendorId && info.usbProductId === saved.productId;
  } catch {
    return false;
  }
}

/**
 * Web Serial PTT: DTR/RTS control lines only. No CAT, no data writes.
 * Operations are serialized so rapid PTT transitions cannot reorder on the wire.
 */
export class SerialPtt {
  static get supported(): boolean {
    return serialApi() !== null;
  }

  private port: SerialPortLike | null = null;
  private opened = false;
  private keyed = false;
  private settings: SerialSettings;
  private queue: Promise<void> = Promise.resolve();
  private onStatus: (status: SerialStatus) => void;

  constructor(settings: SerialSettings, onStatus: (status: SerialStatus) => void) {
    this.settings = { ...settings };
    this.onStatus = onStatus;
    const api = serialApi();
    if (api?.addEventListener) {
      api.addEventListener('disconnect', this.handlePortDisconnect);
    }
  }

  private readonly handlePortDisconnect = (event: Event): void => {
    const removed = (event as unknown as { port?: SerialPortLike; target?: SerialPortLike }).port ??
      (event as unknown as { target?: SerialPortLike }).target;
    if (!this.port || (removed && removed !== this.port)) return;
    this.port = null;
    this.opened = false;
    this.keyed = false;
    this.onStatus({
      state: 'error',
      keyed: false,
      error: t('The serial PTT interface was disconnected. Reconnect it to key the radio.'),
    });
  };

  get isOpen(): boolean {
    return this.opened;
  }

  get isKeyed(): boolean {
    return this.keyed;
  }

  get label(): string {
    return this.port ? portLabel(this.port) : t('No serial port');
  }

  get currentSettings(): SerialSettings {
    return { ...this.settings };
  }

  updateSettings(settings: SerialSettings): void {
    if (this.opened) throw new Error(t('Disconnect serial PTT before changing its settings.'));
    this.settings = { ...settings };
  }

  async listAuthorizedPorts(): Promise<number> {
    const api = serialApi();
    if (!api) return 0;
    try {
      return (await api.getPorts()).length;
    } catch {
      return 0;
    }
  }

  async connect(preferPicker = false): Promise<void> {
    if (this.opened) return;
    this.emit('connecting');

    try {
      const api = serialApi();
      if (!api) throw new Error(t('Web Serial is not available in this browser.'));
      if (!this.settings.rts && !this.settings.dtr) {
        throw new Error(t('Select at least one control line (RTS or DTR).'));
      }
      const port = await this.findPort(api, preferPicker);
      await this.openPort(port);
      this.port = port;
      this.opened = true;
      this.keyed = false;

      const inactive = this.settings.invert;
      await port.setSignals({ requestToSend: inactive, dataTerminalReady: inactive });
      await this.apply(this.keyed);

      try {
        const info = port.getInfo();
        saveSetting('serial.port', {
          vendorId: info.usbVendorId,
          productId: info.usbProductId,
        });
      } catch {
        /* ignore */
      }

      this.emit('connected', portLabel(port));
    } catch (error) {
      const stuckPort = this.port;
      this.port = null;
      this.opened = false;
      this.keyed = false;
      if (stuckPort) {
        try {
          await stuckPort.close();
        } catch {
          /* ignore cleanup failure */
        }
      }
      if (isPickerCancel(error)) {
        this.emit('disconnected');
        throw new SerialReportedError(t('No serial port was selected.'));
      }
      const message = openErrorMessage(error);
      this.onStatus({ state: 'error', keyed: false, error: message });
      throw new SerialReportedError(message);
    }
  }

  /** Key/unkey the radio. Serializes all control-line operations. */
  key(on: boolean): Promise<void> {
    const run = this.queue.then(async () => {
      if (!this.opened || !this.port) throw new Error(t('Serial PTT is not connected.'));
      if (this.keyed === on) return;
      await this.apply(on);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Best-effort synchronous-ish unkey for pagehide; do not await. */
  release(): void {
    if (!this.opened || !this.port) return;
    try {
      const inactive = this.settings.invert;
      void this.port.setSignals({ requestToSend: inactive, dataTerminalReady: inactive });
    } catch {
      /* ignore */
    }
    this.keyed = false;
  }

  async disconnect(): Promise<void> {
    if (!this.port) {
      this.emit('disconnected');
      return;
    }
    try {
      if (this.opened) await this.key(false);
    } catch {
      /* keep closing */
    }
    try {
      if (this.opened) await this.port.close();
    } catch {
      /* ignore */
    }
    this.port = null;
    this.opened = false;
    this.keyed = false;
    this.emit('disconnected');
  }

  private async findPort(api: SerialApi, preferPicker: boolean): Promise<SerialPortLike> {
    if (!preferPicker) {
      const saved = loadSetting<SavedPortInfo>('serial.port', {});
      try {
        const ports = await api.getPorts();
        const matching = ports.find((port) => matchesSaved(port, saved));
        if (matching) return matching;
        if (ports[0]) return ports[0];
      } catch {
        /* fall through to picker */
      }
    }
    return api.requestPort();
  }

  private async openPort(port: SerialPortLike): Promise<void> {
    await port.open({
      baudRate: this.settings.baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none',
    });
  }

  private async apply(on: boolean): Promise<void> {
    if (!this.port) throw new Error(t('Serial PTT is not connected.'));
    if (!this.settings.rts && !this.settings.dtr) {
      throw new Error(t('Select at least one control line (RTS or DTR).'));
    }
    const active = this.settings.invert ? !on : on;
    const signals: { requestToSend?: boolean; dataTerminalReady?: boolean } = {};
    if (this.settings.rts) signals.requestToSend = active;
    if (this.settings.dtr) signals.dataTerminalReady = active;

    try {
      await this.port.setSignals(signals);
      this.keyed = on;
      this.emit(this.opened ? 'connected' : 'connecting');
    } catch (error) {
      this.keyed = false;
      const detail = error instanceof Error ? error.message : t('Could not set serial control lines.');
      const message = t('PTT line change failed: {detail}', { detail });
      this.onStatus({ state: 'error', keyed: false, error: message, portLabel: this.label });
      throw new SerialReportedError(message);
    }
  }

  private emit(state: SerialState, label?: string): void {
    this.onStatus({
      state,
      keyed: this.keyed,
      portLabel: label ?? (this.port ? portLabel(this.port) : undefined),
    });
  }
}
