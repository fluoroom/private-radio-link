import { el, must, randomRoomId } from '../lib/dom';
import { dbToPercent, formatDb, formatDelta, isLocalHostname, normalizeBaseUrl } from '../lib/format';
import { icon } from '../lib/icons';
import { renderQr } from '../lib/qr';
import { loadSetting, saveSetting } from '../lib/storage';
import { toast } from '../lib/toast';
import { clientPath } from '../lib/router';
import { brand, setBadge } from '../ui/chrome';
import { themeSwitch } from '../ui/theme-switch';
import {
  SerialPtt,
  type SerialSettings,
  type SerialStatus,
} from '../lib/serial';
import {
  StationInput,
  StationPlayback,
  friendlyMediaError,
  listAudioDevices,
  type StationMeter,
} from '../lib/audio/station-audio';
import {
  ATTACK_MS_MAX,
  ATTACK_MS_MIN,
  DEFAULT_SQUELCH,
  RELEASE_MS_MAX,
  RELEASE_MS_MIN,
  type SquelchMode,
  type SquelchSettings,
} from '../lib/audio/squelch';
import { SignalClient, signalingUrl, type ServerMessage } from '../lib/signaling';
import { PeerLink, loadIceServers, type PeerCallbacks, type PeerSignal } from '../lib/peer';

const MAX_TX_MS = 180_000;
const STATUS_THROTTLE_MS = 120;

interface StationStatusPayload {
  t: 'status';
  name: string;
  serialReady: boolean;
  serialState: string;
  keyed: boolean;
  squelchOpen: boolean;
  squelchEnabled: boolean;
  txTimeoutMs: number;
}

function loadSquelchSettings(): SquelchSettings {
  const saved = loadSetting<Partial<SquelchSettings>>('station.squelch', {});
  const mode: SquelchMode = saved.mode === 'manual' ? 'manual' : 'auto';
  return {
    enabled: typeof saved.enabled === 'boolean' ? saved.enabled : DEFAULT_SQUELCH.enabled,
    mode,
    autoThresholdDb: clampSetting(saved.autoThresholdDb, 0, 18, 6),
    manualThresholdDb: clampSetting(saved.manualThresholdDb, -80, -20, -50),
    attackMs: clampSetting(saved.attackMs, ATTACK_MS_MIN, ATTACK_MS_MAX, DEFAULT_SQUELCH.attackMs),
    releaseMs: clampSetting(
      saved.releaseMs,
      RELEASE_MS_MIN,
      RELEASE_MS_MAX,
      DEFAULT_SQUELCH.releaseMs,
    ),
  };
}

function clampSetting(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function loadSerialSettings(): SerialSettings {
  const saved = loadSetting<Partial<SerialSettings>>('station.serial', {});
  let rts = typeof saved.rts === 'boolean' ? saved.rts : true;
  let dtr = typeof saved.dtr === 'boolean' ? saved.dtr : true;
  if (!rts && !dtr) {
    rts = true;
    dtr = true;
  }
  return {
    baudRate: clampSetting(saved.baudRate, 300, 921_600, 9600),
    rts,
    dtr,
    invert: saved.invert === true,
  };
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast('Client link copied.', 'success');
    return;
  } catch {
    /* fall back below */
  }
  try {
    const area = el('textarea', { class: 'clipboard-helper', attrs: { readonly: true } });
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
    toast('Client link copied.', 'success');
  } catch {
    toast('Could not copy the link. Select it manually.', 'error');
  }
}

export function mountStation(root: HTMLElement): () => void {
  document.title = 'Station — Private Radio Link';
  document.body.className = 'page-station';

  const storedName = loadSetting<string>('station.name', 'My Station');
  let storedBase = loadSetting<string>('station.baseUrl', '');
  let storedInput = loadSetting<string>('station.inputId', '');
  let storedOutput = loadSetting<string>('station.outputId', '');
  const storedMonitor = loadSetting<boolean>('station.monitor', false);
  let squelchSettings = loadSquelchSettings();
  let serialSettings = loadSerialSettings();

  let sessionActive = false;
  let ending = false;
  let room: string | null = null;
  let signaling: SignalClient | null = null;
  let peer: PeerLink | null = null;
  let dataChannel: RTCDataChannel | null = null;
  let remotePtt = false;
  let testPtt = false;
  let serialReady = false;
  let lastMeter: StationMeter | null = null;
  let lastSquelchOpen = false;
  let reconnectTimer: number | null = null;
  let reconnectDelay = 1000;
  let statusTimer: number | null = null;
  let txWatchdog: number | null = null;
  let peerLossTimer: number | null = null;
  let keyingChain: Promise<void> = Promise.resolve();
  let peerGeneration = 0;
  let qrGeneration = 0;
  let cleaned = false;

  const page = el('div', { class: 'site-shell station-shell' }, [
    el('header', { class: 'topbar station-topbar' }, [
      brand(),
      el('div', { class: 'topbar-right' }, [
        themeSwitch(),
        el('span', { class: 'mode-tag' }, ['STATION']),
        el('a', { class: 'topbar-link', href: '/' }, ['Exit']),
      ]),
    ]),
    el('main', { class: 'station-grid' }, [
      buildSessionPanel(),
      buildRadioPanel(),
      buildPttPanel(),
    ]),
    el('footer', { class: 'site-footer' }, [
      el('span', { text: 'Media is peer-to-peer.' }),
      el('span', { class: 'footer-sep', text: '·' }),
      el('span', { text: 'This server only serves files and relays signaling.' }),
      el('span', { class: 'footer-sep', text: '·' }),
      el('span', { text: 'Audio is never proxied here.' }),
    ]),
  ]);

  root.append(page);

  const $ = <T extends Element>(selector: string): T => must<T>(page, selector);
  const ui = {
    sessionBadge: $<HTMLElement>('#session-badge'),
    sessionIdle: $<HTMLDivElement>('#session-idle'),
    sessionLive: $<HTMLDivElement>('#session-live'),
    stationName: $<HTMLInputElement>('#station-name'),
    startButton: $<HTMLButtonElement>('#btn-start'),
    startError: $<HTMLParagraphElement>('#start-error'),
    qrCanvas: $<HTMLCanvasElement>('#qr-canvas'),
    clientUrl: $<HTMLElement>('#client-url'),
    copyButton: $<HTMLButtonElement>('#btn-copy'),
    openClient: $<HTMLAnchorElement>('#open-client'),
    endButton: $<HTMLButtonElement>('#btn-end'),
    linkBase: $<HTMLInputElement>('#link-base'),
    saveBase: $<HTMLButtonElement>('#btn-save-base'),
    linkWarning: $<HTMLParagraphElement>('#link-warning'),
    sessionState: $<HTMLElement>('#session-state'),
    sessionDetail: $<HTMLElement>('#session-detail'),
    sessionDot: $<HTMLElement>('#session-dot'),
    audioBadge: $<HTMLElement>('#audio-badge'),
    inputSelect: $<HTMLSelectElement>('#input-select'),
    outputSelect: $<HTMLSelectElement>('#output-select'),
    inputFill: $<HTMLElement>('#input-fill'),
    inputDb: $<HTMLElement>('#input-db'),
    squelchEnabled: $<HTMLInputElement>('#squelch-enabled'),
    squelchMode: $<HTMLSelectElement>('#squelch-mode'),
    threshold: $<HTMLInputElement>('#threshold'),
    thresholdLabel: $<HTMLElement>('#threshold-label'),
    thresholdOut: $<HTMLOutputElement>('#threshold-out'),
    attack: $<HTMLInputElement>('#gate-attack'),
    attackOut: $<HTMLOutputElement>('#attack-out'),
    release: $<HTMLInputElement>('#gate-release'),
    releaseOut: $<HTMLOutputElement>('#release-out'),
    squelchPill: $<HTMLElement>('#squelch-pill'),
    squelchFill: $<HTMLElement>('#squelch-fill'),
    floorMarker: $<HTMLElement>('#floor-marker'),
    thresholdMarker: $<HTMLElement>('#threshold-marker'),
    floorDb: $<HTMLElement>('#floor-db'),
    snrDb: $<HTMLElement>('#snr-db'),
    flatness: $<HTMLElement>('#flatness'),
    relearnButton: $<HTMLButtonElement>('#btn-relearn'),
    txFill: $<HTMLElement>('#tx-fill'),
    txDb: $<HTMLElement>('#tx-db'),
    monitor: $<HTMLInputElement>('#monitor'),
    serialBadge: $<HTMLElement>('#serial-badge'),
    serialButton: $<HTMLButtonElement>('#btn-serial'),
    changePort: $<HTMLButtonElement>('#btn-change-port'),
    serialInfo: $<HTMLElement>('#serial-info'),
    baud: $<HTMLInputElement>('#baud'),
    lineRts: $<HTMLInputElement>('#line-rts'),
    lineDtr: $<HTMLInputElement>('#line-dtr'),
    invert: $<HTMLInputElement>('#invert'),
    testButton: $<HTMLButtonElement>('#btn-test-ptt'),
    pttLed: $<HTMLElement>('#ptt-led'),
    pttTitle: $<HTMLElement>('#ptt-title'),
    pttSub: $<HTMLElement>('#ptt-sub'),
  };


  const audio = new StationInput(squelchSettings, {
    onMeter: handleMeter,
    onError: (message) => toast(message, 'error'),
  });

  const playback = new StationPlayback(handleTxLevel, (message) => toast(message, 'error'));

  const serial = new SerialPtt(serialSettings, handleSerialStatus);

  ui.stationName.value = storedName || 'My Station';
  ui.linkBase.value = storedBase;
  ui.monitor.checked = storedMonitor;
  ui.baud.value = String(serialSettings.baudRate);
  ui.lineRts.checked = serialSettings.rts;
  ui.lineDtr.checked = serialSettings.dtr;
  ui.invert.checked = serialSettings.invert;
  applySquelchControls();
  updateLinkWarning();
  updatePttUi();
  updateSerialUi();
  updateTestButton();

  if (!SerialPtt.supported) {
    ui.serialButton.disabled = true;
    ui.serialButton.textContent = 'Web Serial unavailable';
    ui.serialInfo.textContent =
      'Serial PTT needs desktop Chrome or Edge over HTTPS (or localhost). Firefox/Safari cannot key the radio.';
  } else {
    void serial.listAuthorizedPorts().then((count) => {
      if (serial.isOpen) return;
      ui.serialInfo.textContent = count
        ? `${count} authorized port${count === 1 ? '' : 's'} remembered. Connect to reuse it.`
        : 'Pick the USB serial PTT interface. RTS and DTR are used as control lines only.';
    });
  }

  if (!window.isSecureContext) {
    showStartError('This page is not a secure context. Microphone and Web Serial need HTTPS (or localhost).');
  }


  function buildSessionPanel(): HTMLElement {
    return el('section', { class: 'panel session-panel' }, [
      el('div', { class: 'panel-head' }, [
        el('div', {}, [
          el('p', { class: 'panel-kicker', text: 'SHARE' }),
          el('h2', {}, ['Session']),
        ]),
        el('span', { id: 'session-badge', class: 'badge badge-neutral' }, [
          el('span', { class: 'badge-dot' }),
          el('span', { class: 'badge-text', text: 'Off air' }),
        ]),
      ]),
      el('div', { id: 'session-idle', class: 'session-idle' }, [
        el('label', { class: 'field' }, [
          el('span', { text: 'Station name / callsign' }),
          el('input', {
            id: 'station-name',
            type: 'text',
            maxlength: '48',
            autocomplete: 'off',
            spellcheck: 'false',
            placeholder: 'e.g. LU1ABC',
          }),
        ]),
        el('p', { class: 'panel-copy' }, [
          'Start the radio audio and publish a fresh one-time client link. The room secret is discarded when you end the session.',
        ]),
        el('button', { id: 'btn-start', class: 'btn btn-primary btn-block btn-lg', type: 'button' }, [
          'Start station',
        ]),
        el('p', { id: 'start-error', class: 'form-error', hidden: true }),
        el('ul', { class: 'check-list' }, [
          el('li', {}, ['Chrome / Edge on desktop for Web Serial and device selection.']),
          el('li', {}, ['Radio audio in/out through a USB sound interface.']),
          el('li', {}, ['Open this page over your public HTTPS address before sharing.']),
        ]),
      ]),
      el('div', { id: 'session-live', class: 'session-live', hidden: true }, [
        el('div', { class: 'qr-card' }, [
          el('canvas', { id: 'qr-canvas', attrs: { role: 'img' } }),
          el('span', { class: 'qr-label', text: 'SCAN TO CONNECT' }),
        ]),
        el('p', { id: 'link-warning', class: 'inline-warning', hidden: true }),
        el('div', { class: 'link-row' }, [
          el('code', { id: 'client-url' }),
          el('button', {
            id: 'btn-copy',
            class: 'icon-btn',
            type: 'button',
            attrs: { title: 'Copy client link', 'aria-label': 'Copy client link' },
          }, [icon('copy')]),
        ]),
        el('div', { class: 'session-actions' }, [
          el('a', {
            id: 'open-client',
            class: 'btn btn-ghost btn-sm',
            href: '#',
            target: '_blank',
            rel: 'noopener',
          }, ['Test client']),
          el('button', { id: 'btn-end', class: 'btn btn-danger btn-sm', type: 'button' }, ['End session']),
        ]),
        el('details', { class: 'link-settings' }, [
          el('summary', {}, ['Link settings']),
          el('label', { class: 'field' }, [
            el('span', { text: 'Public base URL' }),
            el('input', {
              id: 'link-base',
              type: 'url',
              placeholder: 'https://radio.example.com',
              autocomplete: 'off',
              spellcheck: 'false',
            }),
          ]),
          el('p', { class: 'hint' }, [
            'Leave empty to use this page’s origin. Set it if you are configuring the station from localhost but phones use your Cloudflare hostname.',
          ]),
          el('button', { id: 'btn-save-base', class: 'btn btn-ghost btn-sm', type: 'button' }, ['Apply base URL']),
        ]),
        el('div', { class: 'session-state-box' }, [
          el('span', { id: 'session-dot', class: 'dot dot-amber' }),
          el('div', {}, [
            el('strong', { id: 'session-state' }, ['Connecting…']),
            el('span', { id: 'session-detail' }, ['Preparing the signaling room.']),
          ]),
        ]),
      ]),
    ]);
  }

  function buildRadioPanel(): HTMLElement {
    return el('section', { class: 'panel radio-panel' }, [
      el('div', { class: 'panel-head' }, [
        el('div', {}, [
          el('p', { class: 'panel-kicker', text: 'INPUT / OUTPUT' }),
          el('h2', {}, ['Radio audio']),
        ]),
        el('span', { id: 'audio-badge', class: 'badge badge-neutral' }, [
          el('span', { class: 'badge-dot' }),
          el('span', { class: 'badge-text', text: 'Stopped' }),
        ]),
      ]),
      el('div', { class: 'field-stack' }, [
        el('label', { class: 'field' }, [
          el('span', {}, ['Radio input (RX)']),
          el('select', { id: 'input-select', disabled: true }, [
            el('option', { value: '' }, ['Start station to list devices']),
          ]),
        ]),
        el('label', { class: 'field' }, [
          el('span', {}, ['Radio output (TX)']),
          el('select', { id: 'output-select', disabled: true }, [
            el('option', { value: '' }, ['Start station to list devices']),
          ]),
        ]),
      ]),
      el('div', { class: 'meter-block' }, [
        el('div', { class: 'meter-head' }, [
          el('span', {}, ['Receiver input']),
          el('span', { id: 'input-db', class: 'mono' }, ['—']),
        ]),
        el('div', { class: 'meter' }, [el('div', { id: 'input-fill', class: 'meter-fill fill-teal' })]),
      ]),
      el('div', { class: 'squelch-box' }, [
        el('div', { class: 'row-between' }, [
          el('label', { class: 'switch' }, [
            el('input', { id: 'squelch-enabled', type: 'checkbox', checked: true }),
            el('span', { class: 'switch-track' }),
            el('span', {}, ['Noise squelch']),
          ]),
          el('span', { id: 'squelch-pill', class: 'badge badge-neutral' }, [
            el('span', { class: 'badge-dot' }),
            el('span', { class: 'badge-text', text: '—' }),
          ]),
        ]),
        el('div', { class: 'squelch-grid' }, [
          el('label', { class: 'field' }, [
            el('span', {}, ['Mode']),
            el('select', { id: 'squelch-mode' }, [
              el('option', { value: 'auto' }, ['Auto — track noise']),
              el('option', { value: 'manual' }, ['Manual — fixed level']),
            ]),
          ]),
          el('label', { class: 'field threshold-field' }, [
            el('span', { id: 'threshold-label' }, ['Open above noise']),
            el('div', { class: 'range-row' }, [
              el('input', { id: 'threshold', type: 'range', min: '0', max: '18', step: '0.5', value: '6' }),
              el('output', { id: 'threshold-out' }, ['+6 dB']),
            ]),
          ]),
        ]),
        el('div', { class: 'squelch-grid timing-grid' }, [
          el('label', { class: 'field threshold-field' }, [
            el('span', {}, ['Gate attack']),
            el('div', { class: 'range-row' }, [
              el('input', {
                id: 'gate-attack',
                type: 'range',
                min: String(ATTACK_MS_MIN),
                max: String(ATTACK_MS_MAX),
                step: '1',
                value: String(DEFAULT_SQUELCH.attackMs),
              }),
              el('output', { id: 'attack-out' }, [`${DEFAULT_SQUELCH.attackMs} ms`]),
            ]),
          ]),
          el('label', { class: 'field threshold-field' }, [
            el('span', {}, ['Gate release']),
            el('div', { class: 'range-row' }, [
              el('input', {
                id: 'gate-release',
                type: 'range',
                min: String(RELEASE_MS_MIN),
                max: String(RELEASE_MS_MAX),
                step: '5',
                value: String(DEFAULT_SQUELCH.releaseMs),
              }),
              el('output', { id: 'release-out' }, [`${DEFAULT_SQUELCH.releaseMs} ms`]),
            ]),
          ]),
        ]),
        el('div', { class: 'meter meter-squelch' }, [
          el('div', { id: 'squelch-fill', class: 'meter-fill fill-green' }),
          el('span', { id: 'floor-marker', class: 'meter-marker marker-floor', attrs: { title: 'Learned noise floor' } }),
          el('span', { id: 'threshold-marker', class: 'meter-marker marker-threshold', attrs: { title: 'Squelch threshold' } }),
        ]),
        el('div', { class: 'meter-stats' }, [
          el('span', {}, ['floor ', el('b', { id: 'floor-db' }, ['—'])]),
          el('span', {}, ['SNR ', el('b', { id: 'snr-db' }, ['—'])]),
          el('span', {}, ['flatness ', el('b', { id: 'flatness' }, ['—'])]),
          el('button', { id: 'btn-relearn', class: 'text-btn', type: 'button' }, ['Relearn floor']),
        ]),
        el('p', { class: 'hint' }, [
          'Auto learns the unsquelched discriminator noise while muted, then opens on speech above the threshold. Attack and release set the gate ramp — no look-ahead delay. Disable it to pass raw audio.',
        ]),
      ]),
      el('div', { class: 'meter-block tx-meter' }, [
        el('div', { class: 'meter-head' }, [
          el('span', {}, ['Client → radio TX']),
          el('span', { id: 'tx-db', class: 'mono' }, ['—']),
        ]),
        el('div', { class: 'meter' }, [el('div', { id: 'tx-fill', class: 'meter-fill fill-amber' })]),
      ]),
      el('label', { class: 'switch monitor-switch' }, [
        el('input', { id: 'monitor', type: 'checkbox' }),
        el('span', { class: 'switch-track' }),
        el('span', {}, ['Monitor receiver on local speakers']),
      ]),
      el('p', { class: 'hint' }, ['Use headphones when monitoring; speakers near the radio can feed back.']),
    ]);
  }

  function buildPttPanel(): HTMLElement {
    return el('section', { class: 'panel ptt-panel' }, [
      el('div', { class: 'panel-head' }, [
        el('div', {}, [
          el('p', { class: 'panel-kicker', text: 'SERIAL CONTROL' }),
          el('h2', {}, ['PTT']),
        ]),
        el('span', { id: 'serial-badge', class: 'badge badge-neutral' }, [
          el('span', { class: 'badge-dot' }),
          el('span', { class: 'badge-text', text: 'Off' }),
        ]),
      ]),
      el('button', { id: 'btn-serial', class: 'btn btn-primary btn-block', type: 'button' }, [
        'Connect serial PTT',
      ]),
      el('button', { id: 'btn-change-port', class: 'text-btn center', type: 'button' }, ['Choose another port']),
      el('p', { id: 'serial-info', class: 'hint' }, [
        'RTS/DTR keying only — no CAT, no Hamlib, no data commands.',
      ]),
      el('details', { class: 'serial-settings' }, [
        el('summary', {}, ['Serial settings']),
        el('div', { class: 'field-stack' }, [
          el('label', { class: 'field' }, [
            el('span', {}, ['Baud rate']),
            el('input', { id: 'baud', type: 'number', min: '300', max: '921600', step: '300', value: '9600' }),
          ]),
          el('div', { class: 'field' }, [
            el('span', {}, ['Control lines']),
            el('div', { class: 'check-row' }, [
              el('label', { class: 'check' }, [
                el('input', { id: 'line-rts', type: 'checkbox', checked: true }),
                el('span', {}, ['RTS']),
              ]),
              el('label', { class: 'check' }, [
                el('input', { id: 'line-dtr', type: 'checkbox', checked: true }),
                el('span', {}, ['DTR']),
              ]),
              el('label', { class: 'check' }, [
                el('input', { id: 'invert', type: 'checkbox' }),
                el('span', {}, ['Active low (invert)']),
              ]),
            ]),
            el('p', { class: 'hint' }, ['Disconnect serial PTT to change these settings.']),
          ]),
        ]),
      ]),
      el('div', { class: 'ptt-status-box' }, [
        el('span', { id: 'ptt-led', class: 'ptt-led' }),
        el('div', { class: 'ptt-copy' }, [
          el('strong', { id: 'ptt-title' }, ['PTT unavailable']),
          el('span', { id: 'ptt-sub' }, ['Connect serial PTT to enable the radio key.']),
        ]),
      ]),
      el('button', { id: 'btn-test-ptt', class: 'btn btn-hold', type: 'button', disabled: true }, [
        'Hold to test PTT',
      ]),
      el('p', { class: 'hint' }, [
        'Keys the selected control lines only while held. Disabled while a client is connected; the 3-minute TX watchdog protects the radio.',
      ]),
      el('div', { class: 'safety-note' }, [
        icon('alert'),
        el('p', {}, [
          'Use a proper PTT interface or opto-isolation. Do not wire a radio PTT line directly to a USB serial adapter.',
        ]),
      ]),
    ]);
  }

  function stationName(): string {
    return ui.stationName.value.trim() || 'My Station';
  }

  function publicBase(): string {
    return storedBase || window.location.origin;
  }

  function saveName(): void {
    saveSetting('station.name', stationName());
  }

  function updateLinkWarning(): void {
    const local = isLocalHostname() && !storedBase;
    ui.linkWarning.hidden = !local;
    ui.linkWarning.textContent = local
      ? 'This link points to a local address. Set a public base URL below or open the station via your HTTPS hostname so phones can reach it.'
      : '';
  }

  async function updateLink(): Promise<void> {
    if (!room) return;
    let url: string;
    try {
      url = new URL(clientPath(room), publicBase()).href;
    } catch {
      url = `${window.location.origin}${clientPath(room)}`;
    }
    ui.clientUrl.textContent = url;
    ui.clientUrl.title = url;
    ui.openClient.href = url;
    updateLinkWarning();

    const generation = ++qrGeneration;
    try {
      await renderQr(ui.qrCanvas, url);
      if (generation !== qrGeneration) return;
    } catch {
      toast('Could not render the QR code. Use the link instead.', 'error');
    }
  }

  function applySquelchControls(): void {
    ui.squelchEnabled.checked = squelchSettings.enabled;
    ui.squelchMode.value = squelchSettings.mode;
    const isAuto = squelchSettings.mode === 'auto';
    const value = isAuto ? squelchSettings.autoThresholdDb : squelchSettings.manualThresholdDb;

    ui.threshold.min = isAuto ? '0' : '-80';
    ui.threshold.max = isAuto ? '18' : '-20';
    ui.threshold.step = isAuto ? '0.5' : '1';
    ui.threshold.value = String(value);
    ui.threshold.disabled = !squelchSettings.enabled;
    ui.squelchMode.disabled = !squelchSettings.enabled;
    ui.thresholdLabel.textContent = isAuto ? 'Open above noise' : 'Open above level';
    ui.thresholdOut.textContent = isAuto ? `+${value} dB` : `${value} dBFS`;

    ui.attack.value = String(squelchSettings.attackMs);
    ui.attackOut.textContent = `${squelchSettings.attackMs} ms`;
    ui.attack.disabled = !squelchSettings.enabled;
    ui.release.value = String(squelchSettings.releaseMs);
    ui.releaseOut.textContent = `${squelchSettings.releaseMs} ms`;
    ui.release.disabled = !squelchSettings.enabled;
    updateThresholdMarker();
  }

  function updateThresholdMarker(): void {
    const threshold =
      squelchSettings.mode === 'auto'
        ? (lastMeter?.thresholdDb ?? -60)
        : squelchSettings.manualThresholdDb;
    ui.thresholdMarker.style.left = `${dbToPercent(threshold)}%`;
    if (lastMeter) ui.floorMarker.style.left = `${dbToPercent(lastMeter.floorDb)}%`;
  }

  function saveSquelch(): void {
    saveSetting('station.squelch', squelchSettings);
  }

  function handleSquelchChanged(): void {
    saveSquelch();
    audio.updateSquelch(squelchSettings);
    updateThresholdMarker();
    queueStatus();
  }

  function handleMeter(meter: StationMeter): void {
    lastMeter = meter;
    const levelPercent = dbToPercent(meter.levelDb);
    ui.inputFill.style.width = `${levelPercent}%`;
    ui.inputDb.textContent = formatDb(meter.levelDb);
    ui.squelchFill.style.width = `${levelPercent}%`;
    ui.floorDb.textContent = formatDb(meter.floorDb);
    ui.snrDb.textContent = formatDelta(meter.snrDb);
    ui.flatness.textContent = `${Math.round(meter.flatness * 100)}%`;
    ui.floorMarker.style.left = `${dbToPercent(meter.floorDb)}%`;
    ui.thresholdMarker.style.left = `${dbToPercent(meter.thresholdDb)}%`;

    const label = !meter.enabled ? 'OFF' : meter.open ? 'OPEN' : 'MUTED';
    setBadge(ui.squelchPill, label, !meter.enabled ? 'neutral' : meter.open ? 'live' : 'warn');

    if (meter.open !== lastSquelchOpen) {
      lastSquelchOpen = meter.open;
      queueStatus();
    }
  }

  function handleTxLevel(db: number): void {
    ui.txFill.style.width = `${dbToPercent(db)}%`;
    ui.txDb.textContent = db <= -99 ? '—' : formatDb(db);
  }

  function setSessionState(title: string, tone: 'idle' | 'live' | 'linking' | 'warn', detail?: string): void {
    ui.sessionState.textContent = title;
    if (detail !== undefined) ui.sessionDetail.textContent = detail;
    ui.sessionDot.className = `dot ${
      tone === 'live' ? 'dot-green' : tone === 'warn' ? 'dot-red' : tone === 'linking' ? 'dot-amber' : 'dot-muted'
    }`;
  }

  function showStartError(message: string): void {
    ui.startError.textContent = message;
    ui.startError.hidden = !message;
  }

  function updateAudioUi(): void {
    setBadge(ui.audioBadge, audio.isRunning ? 'Live' : 'Stopped', audio.isRunning ? 'live' : 'neutral');
    ui.inputSelect.disabled = !audio.isRunning;
    ui.outputSelect.disabled = !playback.isReady;
  }

  async function refreshDevices(): Promise<void> {
    const { inputs, outputs } = await listAudioDevices();

    const fill = (
      select: HTMLSelectElement,
      devices: MediaDeviceInfo[],
      saved: string,
      fallbackLabel: string,
    ): string => {
      const current = saved || select.value;
      select.replaceChildren(el('option', { value: '' }, [fallbackLabel]));
      devices.forEach((device, index) => {
        const option = el('option', { value: device.deviceId }, [
          device.label || `Device ${index + 1}`,
        ]);
        select.append(option);
      });
      const exists = devices.some((device) => device.deviceId === current);
      select.value = exists ? current : '';
      return select.value;
    };

    const inputValue = fill(ui.inputSelect, inputs, storedInput || audio.inputId, 'System default input');
    const outputValue = fill(ui.outputSelect, outputs, storedOutput, 'System default output');

    if (inputValue && inputValue !== storedInput) {
      storedInput = inputValue;
      saveSetting('station.inputId', storedInput);
    }
    if (outputValue && outputValue !== storedOutput) {
      storedOutput = outputValue;
      saveSetting('station.outputId', storedOutput);
    }

    updateAudioUi();
  }

  async function startSession(): Promise<void> {
    if (sessionActive) return;
    showStartError('');
    saveName();
    saveSquelch();

    if (!window.isSecureContext) {
      showStartError('Audio and Web Serial require HTTPS (or localhost). Open the station through your Cloudflare hostname.');
      return;
    }

    ui.startButton.disabled = true;
    ui.startButton.textContent = 'Starting…';

    let inputId = ui.inputSelect.value || storedInput;
    let outputId = ui.outputSelect.value || storedOutput;

    // A previously selected USB interface may be unplugged. Fall back to the
    // system default instead of making the station impossible to start.
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (inputId && !devices.some((device) => device.kind === 'audioinput' && device.deviceId === inputId)) {
        toast('Saved radio input is unavailable; using the system default.', 'info');
        inputId = '';
        storedInput = '';
        saveSetting('station.inputId', '');
        ui.inputSelect.value = '';
      }
      if (outputId && !devices.some((device) => device.kind === 'audiooutput' && device.deviceId === outputId)) {
        toast('Saved radio output is unavailable; using the system default.', 'info');
        outputId = '';
        storedOutput = '';
        saveSetting('station.outputId', '');
        ui.outputSelect.value = '';
      }
    } catch {
      /* enumeration is best-effort */
    }

    try {
      saveSetting('station.inputId', inputId);
      saveSetting('station.outputId', outputId);

      const [track] = await Promise.all([
        audio.start(inputId, squelchSettings),
        playback.prepare(outputId),
      ]);
      if (!track) throw new Error('No outbound radio audio track was created.');

      sessionActive = true;
      ending = false;
      room = randomRoomId();
      lastSquelchOpen = false;
      reconnectDelay = 1000;

      ui.sessionIdle.hidden = true;
      ui.sessionLive.hidden = false;
      ui.stationName.disabled = true;
      setBadge(ui.sessionBadge, 'Live', 'live');
      ui.startButton.textContent = 'Start station';
      updateAudioUi();
      void refreshDevices();
      await updateLink();
      setSessionState('Connecting…', 'linking', 'Registering the room with the signaling server.');
      openSignaling();
    } catch (error) {
      audio.stop();
      playback.stop();
      sessionActive = false;
      room = null;
      ui.startButton.disabled = false;
      ui.startButton.textContent = 'Start station';
      showStartError(friendlyMediaError(error, 'radio audio devices'));
      updateAudioUi();
    }
  }

  function openSignaling(): void {
    if (!sessionActive || !room) return;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    signaling?.close();

    const client = new SignalClient(signalingUrl(), {
      onMessage: (message) => handleServerMessage(client, message),
      onClose: () => {
        if (!sessionActive || signaling !== client) return;
        handleSignalingLost();
      },
      onError: () => {
        if (!sessionActive || signaling !== client) return;
        setSessionState('Signaling error', 'warn', 'Retrying the connection to the room.');
      },
    });
    signaling = client;

    client
      .connect()
      .then(() => {
        if (!sessionActive || !room || signaling !== client) return;
        client.sendHost(room, stationName());
      })
      .catch(() => {
        if (!sessionActive || signaling !== client) return;
        setSessionState('Signaling unavailable', 'warn', 'Retrying in a moment.');
        scheduleReconnect();
      });
  }

  function handleSignalingLost(): void {
    if (!sessionActive) return;
    closePeer(true);
    remotePtt = false;
    testPtt = false;
    void syncKeying();
    setSessionState('Signaling lost', 'warn', 'Reconnecting the room; the client will retry automatically.');
    scheduleReconnect();
  }

  function scheduleReconnect(): void {
    if (!sessionActive || reconnectTimer !== null) return;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      openSignaling();
    }, reconnectDelay);
    reconnectDelay = Math.min(5000, Math.round(reconnectDelay * 1.6));
  }

  function handleServerMessage(client: SignalClient, message: ServerMessage): void {
    if (signaling !== client) return;
    switch (message.t) {
      case 'hosted':
        reconnectDelay = 1000;
        if (dataChannel?.readyState !== 'open') {
          setSessionState('Waiting for a client', 'idle', 'Share the QR or link. The room is live.');
        }
        break;
      case 'peer-joined':
        void startHostPeer();
        break;
      case 'signal':
        void handlePeerSignal(message.data);
        break;
      case 'peer-left':
        onGuestLeft('Client disconnected.');
        break;
      case 'error':
        toast(message.message, 'error');
        if (message.code === 'room-taken') {
          scheduleReconnect();
        }
        break;
      case 'host-left':
        break;
      default:
        break;
    }
  }

  function sendSignal(data: PeerSignal): void {
    try {
      signaling?.sendSignal(data);
    } catch {
      /* signaling will reconnect */
    }
  }

  async function startHostPeer(): Promise<void> {
    if (!sessionActive) return;
    const track = audio.track;
    if (!track) {
      toast('Radio audio is not running.', 'error');
      return;
    }

    closePeer(true);
    const generation = ++peerGeneration;
    setSessionState('Client connecting…', 'linking', 'Negotiating peer-to-peer audio.');
    updateTestButton();

    let iceServers: RTCIceServer[] = [];
    try {
      iceServers = await loadIceServers();
    } catch {
      iceServers = [];
    }
    if (generation !== peerGeneration || !sessionActive) return;

    let link: PeerLink;
    const callbacks: PeerCallbacks = {
      onSignal: sendSignal,
      onRemoteStream: (stream) => {
        if (peer !== link) return;
        try {
          playback.attach(stream);
        } catch (error) {
          toast(error instanceof Error ? error.message : 'Could not play the client audio.', 'error');
        }
      },
      onDataChannel: (channel) => {
        if (peer !== link) return;
        wireDataChannel(channel);
      },
      onState: (state) => handlePeerState(link, state),
    };
    link = new PeerLink(iceServers, callbacks);
    peer = link;

    try {
      await link.startAsHost(track);
    } catch (error) {
      if (peer === link) {
        closePeer(true);
        setSessionState('Waiting for a client', 'idle', 'The client connection attempt failed. Ask them to reconnect.');
        updateTestButton();
      }
      toast(error instanceof Error ? error.message : 'WebRTC setup failed.', 'error');
    }
  }

  async function handlePeerSignal(data: unknown): Promise<void> {
    if (!peer || !data || typeof data !== 'object') return;
    const signal = data as { kind?: unknown; sdp?: unknown; candidate?: unknown };
    if (signal.kind === 'answer' && typeof signal.sdp === 'string') {
      await peer.acceptAnswer(signal.sdp);
    } else if (signal.kind === 'candidate') {
      await peer.addRemoteCandidate(
        signal.candidate && typeof signal.candidate === 'object'
          ? (signal.candidate as RTCIceCandidateInit)
          : null,
      );
    }
  }

  function handlePeerState(link: PeerLink, state: RTCPeerConnectionState): void {
    if (peer !== link || !sessionActive) return;
    if (state === 'connected') {
      clearPeerLoss();
      updateTestButton();
      queueStatus();
      return;
    }
    if (state === 'failed' || state === 'disconnected' || state === 'closed') {
      schedulePeerLoss(link, state === 'disconnected' ? 2200 : 500);
    }
  }

  function schedulePeerLoss(link: PeerLink, delay: number): void {
    clearPeerLoss();
    peerLossTimer = window.setTimeout(() => {
      peerLossTimer = null;
      if (peer !== link || !sessionActive) return;
      if (link.connectionState === 'connected') return;
      onGuestLeft('Client connection lost.');
    }, delay);
  }

  function clearPeerLoss(): void {
    if (peerLossTimer !== null) {
      window.clearTimeout(peerLossTimer);
      peerLossTimer = null;
    }
  }

  function closePeer(stopPlayback: boolean): void {
    const current = peer;
    peer = null;
    dataChannel = null;
    peerGeneration += 1;
    updateTestButton();
    if (current) current.close();
    if (stopPlayback) {
      playback.setKeyed(false);
      playback.detach(true);
    }
  }

  function onGuestLeft(detail: string): void {
    if (!sessionActive || ending) return;
    clearPeerLoss();
    closePeer(true);
    remotePtt = false;
    testPtt = false;
    void syncKeying();
    updateTestButton();
    updatePttUi();
    setSessionState('Waiting for a client', 'idle', detail);
  }

  function wireDataChannel(channel: RTCDataChannel): void {
    dataChannel = channel;
    channel.addEventListener('open', () => {
      if (dataChannel !== channel || !sessionActive) return;
      setSessionState('Client connected', 'live', 'Client is linked. PTT is available.');
      updateTestButton();
      updatePttUi();
      sendStatusNow();
    });
    channel.addEventListener('message', (event) => {
      if (dataChannel !== channel || !sessionActive) return;
      void handleControlMessage(event.data);
    });
    channel.addEventListener('close', () => {
      if (dataChannel !== channel) return;
      onGuestLeft('Client disconnected.');
    });
    channel.addEventListener('error', () => undefined);
  }

  async function handleControlMessage(raw: unknown): Promise<void> {
    if (typeof raw !== 'string') return;
    let message: { t?: unknown; on?: unknown };
    try {
      message = JSON.parse(raw) as { t?: unknown; on?: unknown };
    } catch {
      return;
    }
    if (message.t === 'hello') {
      sendStatusNow();
      return;
    }
    if (message.t === 'ptt' && typeof message.on === 'boolean') {
      await handleRemotePtt(message.on);
    }
  }

  async function handleRemotePtt(on: boolean): Promise<void> {
    if (on && !serialReady) {
      peer?.sendData({
        t: 'ptt-ack',
        on: true,
        ok: false,
        error: 'Serial PTT is not connected on the station.',
      });
      queueStatus();
      return;
    }
    remotePtt = on;
    if (on && testPtt) {
      // A local test and client PTT must not fight; client PTT wins.
      testPtt = false;
    }
    await syncKeying();
    const keyed = serial.isKeyed;
    peer?.sendData({
      t: 'ptt-ack',
      on,
      ok: on ? keyed : !keyed,
      ...(on && !keyed ? { error: 'The station could not key the radio.' } : {}),
    });
    updatePttUi();
  }

  function syncKeying(): Promise<void> {
    keyingChain = keyingChain
      .then(async () => {
        const want = remotePtt || testPtt;
        if (!serial.isOpen) {
          if (want) {
            remotePtt = false;
            testPtt = false;
          }
          playback.setKeyed(false);
          updatePttUi();
          return;
        }
        try {
          await serial.key(want);
        } catch (error) {
          remotePtt = false;
          testPtt = false;
          playback.setKeyed(false);
          toast(error instanceof Error ? error.message : 'Serial PTT failed.', 'error');
          void serial.key(false).catch(() => undefined);
        }
        const keyed = serial.isKeyed && (remotePtt || testPtt);
        playback.setKeyed(keyed);
        if (keyed) armWatchdog();
        else clearWatchdog();
        updatePttUi();
        queueStatus();
      })
      .catch(() => undefined);
    return keyingChain;
  }

  function armWatchdog(): void {
    if (txWatchdog !== null) return;
    txWatchdog = window.setTimeout(() => {
      txWatchdog = null;
      if (!remotePtt && !testPtt) return;
      remotePtt = false;
      testPtt = false;
      void syncKeying().then(() => {
        peer?.sendData({ t: 'ptt-ack', on: false, ok: true, timedOut: true });
        toast('TX time limit reached — PTT released.', 'info');
      });
    }, MAX_TX_MS);
  }

  function clearWatchdog(): void {
    if (txWatchdog !== null) {
      window.clearTimeout(txWatchdog);
      txWatchdog = null;
    }
  }

  function updatePttUi(): void {
    const keyed = serial.isKeyed;
    const connected = serial.isOpen && serialReady;
    ui.pttLed.className = `ptt-led ${keyed ? 'is-keyed' : connected ? 'is-ready' : 'is-off'}`;
    if (keyed) {
      ui.pttTitle.textContent = 'Transmitting';
      ui.pttSub.textContent = remotePtt ? 'Radio keyed from the client.' : 'Radio keyed by local test.';
    } else if (connected) {
      ui.pttTitle.textContent = 'Standby';
      ui.pttSub.textContent = dataChannel?.readyState === 'open'
        ? 'Client connected. PTT available.'
        : 'Serial PTT ready. Waiting for a client.';
    } else {
      ui.pttTitle.textContent = 'PTT unavailable';
      ui.pttSub.textContent = 'Connect serial PTT to enable the radio key.';
    }
  }

  function updateTestButton(): void {
    const clientLinked = dataChannel !== null;
    const enabled = serial.isOpen && serialReady && !clientLinked && !ending;
    ui.testButton.disabled = !enabled;
    ui.testButton.textContent = clientLinked ? 'PTT controlled by client' : 'Hold to test PTT';
  }

  function updateSerialUi(): void {
    const connected = serial.isOpen;
    setBadge(
      ui.serialBadge,
      connected ? (serialReady ? (serial.isKeyed ? 'Keyed' : 'Ready') : 'Error') : 'Off',
      connected ? (serialReady ? 'live' : 'error') : 'neutral',
    );
    ui.serialButton.textContent = connected ? 'Disconnect serial PTT' : 'Connect serial PTT';
    ui.serialButton.disabled = !SerialPtt.supported;
    ui.baud.disabled = connected;
    ui.lineRts.disabled = connected;
    ui.lineDtr.disabled = connected;
    ui.invert.disabled = connected;
    ui.changePort.disabled = !SerialPtt.supported;
    if (connected) {
      ui.serialInfo.textContent = `${serial.label} · ${serial.currentSettings.baudRate} baud · ${
        serial.currentSettings.rts ? 'RTS' : ''
      }${serial.currentSettings.rts && serial.currentSettings.dtr ? ' + ' : ''}${
        serial.currentSettings.dtr ? 'DTR' : ''
      }${serial.currentSettings.invert ? ' · active low' : ''}`;
    }
    updateTestButton();
    updatePttUi();
  }

  function handleSerialStatus(status: SerialStatus): void {
    serialReady = status.state === 'connected';
    if (status.state === 'connecting') {
      ui.serialButton.disabled = true;
      ui.serialButton.textContent = 'Connecting…';
      setBadge(ui.serialBadge, 'Opening', 'warn');
      ui.serialInfo.textContent = 'Opening the selected serial port…';
    } else if (status.state === 'connected') {
      ui.serialButton.disabled = false;
      if (status.portLabel) ui.serialInfo.textContent = `${status.portLabel} connected.`;
      updateSerialUi();
    } else if (status.state === 'error') {
      serialReady = false;
      ui.serialButton.disabled = false;
      setBadge(ui.serialBadge, 'Error', 'error');
      ui.serialInfo.textContent = status.error || 'Serial PTT error.';
      if (status.error) toast(status.error, 'error');
      updateSerialUi();
    } else {
      setBadge(ui.serialBadge, 'Off', 'neutral');
      ui.serialInfo.textContent =
        'RTS/DTR keying only — no CAT, no Hamlib, no data commands.';
      updateSerialUi();
    }

    if (!serialReady && (remotePtt || testPtt)) {
      remotePtt = false;
      testPtt = false;
      playback.setKeyed(false);
      clearWatchdog();
      void serial.key(false).catch(() => undefined);
    }
    updatePttUi();
    updateTestButton();
    queueStatus();
  }

  function readSerialSettings(): SerialSettings {
    return {
      baudRate: clampSetting(Number(ui.baud.value), 300, 921_600, 9600),
      rts: ui.lineRts.checked,
      dtr: ui.lineDtr.checked,
      invert: ui.invert.checked,
    };
  }

  function validateSerialSettings(settings: SerialSettings): boolean {
    if (!settings.rts && !settings.dtr) {
      toast('Select at least one control line (RTS or DTR).', 'error');
      return false;
    }
    ui.baud.value = String(settings.baudRate);
    return true;
  }

  async function connectSerial(preferPicker = false): Promise<void> {
    if (serial.isOpen) return;
    const next = readSerialSettings();
    if (!validateSerialSettings(next)) return;
    serialSettings = next;
    saveSetting('station.serial', serialSettings);
    try {
      serial.updateSettings(next);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not update serial settings.', 'error');
      return;
    }

    ui.serialButton.disabled = true;
    try {
      await serial.connect(preferPicker);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not connect serial PTT.';
      if (!/cancel|No port selected/i.test(message)) toast(message, 'error');
      ui.serialButton.disabled = false;
      updateSerialUi();
    }
  }

  async function toggleSerial(): Promise<void> {
    if (serial.isOpen) {
      await serial.disconnect();
      serialReady = false;
      updateSerialUi();
      return;
    }
    await connectSerial(false);
  }

  async function chooseAnotherPort(): Promise<void> {
    if (serial.isOpen) await serial.disconnect();
    await connectSerial(true);
  }

  function releaseTestPtt(): void {
    if (!testPtt) return;
    testPtt = false;
    void syncKeying();
  }

  function startTestPtt(): void {
    if (ui.testButton.disabled || dataChannel !== null) return;
    if (testPtt) return;
    testPtt = true;
    void syncKeying();
  }

  function queueStatus(): void {
    if (!dataChannel || dataChannel.readyState !== 'open' || statusTimer !== null) return;
    statusTimer = window.setTimeout(() => {
      statusTimer = null;
      sendStatusNow();
    }, STATUS_THROTTLE_MS);
  }

  function sendStatusNow(): void {
    if (!dataChannel || dataChannel.readyState !== 'open') return;
    const payload: StationStatusPayload = {
      t: 'status',
      name: stationName(),
      serialReady: serial.isOpen && serialReady,
      serialState: serialReady ? 'connected' : serial.isOpen ? 'error' : 'disconnected',
      keyed: serial.isKeyed,
      squelchOpen: lastSquelchOpen,
      squelchEnabled: lastMeter?.enabled ?? squelchSettings.enabled,
      txTimeoutMs: MAX_TX_MS,
    };
    peer?.sendData(payload);
  }

  async function endSession(): Promise<void> {
    if (ending) return;
    ending = true;
    sessionActive = false;

    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (statusTimer !== null) {
      window.clearTimeout(statusTimer);
      statusTimer = null;
    }
    clearPeerLoss();
    clearWatchdog();
    remotePtt = false;
    testPtt = false;

    closePeer(true);
    try {
      signaling?.sendLeave();
    } catch {
      /* ignore */
    }
    signaling?.close();
    signaling = null;
    peer = null;
    dataChannel = null;
    room = null;

    playback.stop();
    audio.stop();
    try {
      await serial.disconnect();
    } catch {
      /* ignore */
    }
    serialReady = false;

    ui.sessionIdle.hidden = false;
    ui.sessionLive.hidden = true;
    ui.stationName.disabled = false;
    ui.startButton.disabled = false;
    ui.startButton.textContent = 'Start station';
    setBadge(ui.sessionBadge, 'Off air', 'neutral');
    setSessionState('Waiting for a client', 'idle', 'Share the QR or link. The room is live.');
    ui.squelchPill.className = 'badge badge-neutral';
    ui.squelchPill.innerHTML = '<span class="badge-dot"></span><span class="badge-text">—</span>';
    ui.inputFill.style.width = '0%';
    ui.squelchFill.style.width = '0%';
    ui.txFill.style.width = '0%';
    ui.inputDb.textContent = '—';
    ui.floorDb.textContent = '—';
    ui.snrDb.textContent = '—';
    ui.flatness.textContent = '—';
    ui.txDb.textContent = '—';
    lastMeter = null;
    lastSquelchOpen = false;
    qrGeneration += 1;
    const context = ui.qrCanvas.getContext('2d');
    context?.clearRect(0, 0, ui.qrCanvas.width, ui.qrCanvas.height);
    ui.clientUrl.textContent = '';
    ui.openClient.href = '#';
    updateAudioUi();
    updateSerialUi();
    updatePttUi();
    ending = false;
  }

  // ---- events -------------------------------------------------------------

  ui.startButton.addEventListener('click', () => void startSession());
  ui.endButton.addEventListener('click', () => void endSession());
  ui.copyButton.addEventListener('click', () => {
    const text = ui.clientUrl.textContent?.trim();
    if (text) void copyText(text);
  });
  ui.stationName.addEventListener('change', saveName);

  ui.linkBase.addEventListener('change', () => {
    if (!ui.linkBase.value.trim()) return;
    const normalized = normalizeBaseUrl(ui.linkBase.value);
    if (!normalized) {
      toast('Enter an http(s) base URL, or leave it empty for this origin.', 'error');
      ui.linkBase.value = storedBase;
    }
  });
  ui.saveBase.addEventListener('click', () => {
    const raw = ui.linkBase.value.trim();
    if (!raw) {
      storedBase = '';
      saveSetting('station.baseUrl', '');
    } else {
      const normalized = normalizeBaseUrl(raw);
      if (!normalized) {
        toast('Enter a valid http(s) base URL.', 'error');
        return;
      }
      storedBase = normalized;
      ui.linkBase.value = normalized;
      saveSetting('station.baseUrl', normalized);
    }
    void updateLink();
    toast('Link base updated.', 'success');
  });

  ui.squelchEnabled.addEventListener('change', () => {
    squelchSettings.enabled = ui.squelchEnabled.checked;
    applySquelchControls();
    handleSquelchChanged();
  });
  ui.squelchMode.addEventListener('change', () => {
    squelchSettings.mode = ui.squelchMode.value === 'manual' ? 'manual' : 'auto';
    applySquelchControls();
    handleSquelchChanged();
  });
  ui.threshold.addEventListener('input', () => {
    const value = Number(ui.threshold.value);
    if (squelchSettings.mode === 'auto') squelchSettings.autoThresholdDb = value;
    else squelchSettings.manualThresholdDb = value;
    ui.thresholdOut.textContent =
      squelchSettings.mode === 'auto' ? `+${value} dB` : `${value} dBFS`;
    handleSquelchChanged();
  });
  ui.attack.addEventListener('input', () => {
    squelchSettings.attackMs = Number(ui.attack.value);
    ui.attackOut.textContent = `${squelchSettings.attackMs} ms`;
    handleSquelchChanged();
  });
  ui.release.addEventListener('input', () => {
    squelchSettings.releaseMs = Number(ui.release.value);
    ui.releaseOut.textContent = `${squelchSettings.releaseMs} ms`;
    handleSquelchChanged();
  });
  ui.relearnButton.addEventListener('click', () => {
    audio.relearnFloor();
    toast('Relearning the noise floor from the current input.', 'info');
  });

  ui.inputSelect.addEventListener('change', () => {
    storedInput = ui.inputSelect.value;
    saveSetting('station.inputId', storedInput);
    if (!audio.isRunning) return;
    void audio
      .setInput(storedInput)
      .then(() => toast('Radio input switched.', 'success'))
      .catch((error) => toast(friendlyMediaError(error, 'radio input'), 'error'));
  });
  ui.outputSelect.addEventListener('change', () => {
    storedOutput = ui.outputSelect.value;
    saveSetting('station.outputId', storedOutput);
    if (!playback.isReady) return;
    void playback.setOutputDevice(storedOutput).then((ok) => {
      if (!ok) toast('Could not route the radio output to that device.', 'error');
    });
  });
  ui.monitor.addEventListener('change', () => {
    const on = ui.monitor.checked;
    saveSetting('station.monitor', on);
    audio.setMonitor(on);
  });
  audio.setMonitor(storedMonitor);

  ui.serialButton.addEventListener('click', () => void toggleSerial());
  ui.changePort.addEventListener('click', () => void chooseAnotherPort());
  for (const input of [ui.baud, ui.lineRts, ui.lineDtr, ui.invert]) {
    input.addEventListener('change', () => {
      if (serial.isOpen) return;
      const next = readSerialSettings();
      if (!validateSerialSettings(next)) return;
      serialSettings = next;
      saveSetting('station.serial', next);
      serial.updateSettings(next);
    });
  }

  ui.testButton.addEventListener('pointerdown', (event) => {
    if (ui.testButton.disabled) return;
    event.preventDefault();
    try {
      ui.testButton.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    startTestPtt();
  });
  ui.testButton.addEventListener('pointerup', releaseTestPtt);
  ui.testButton.addEventListener('pointercancel', releaseTestPtt);
  ui.testButton.addEventListener('lostpointercapture', releaseTestPtt);
  ui.testButton.addEventListener('keydown', (event) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.repeat) startTestPtt();
  });
  ui.testButton.addEventListener('keyup', (event) => {
    if (event.key === ' ' || event.key === 'Enter') releaseTestPtt();
  });
  ui.testButton.addEventListener('blur', releaseTestPtt);
  ui.testButton.addEventListener('contextmenu', (event) => event.preventDefault());

  const deviceChangeHandler = () => {
    if (audio.isRunning) void refreshDevices();
  };
  navigator.mediaDevices?.addEventListener('devicechange', deviceChangeHandler);

  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      audio.resume();
      playback.resume();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  const beforeUnload = () => {
    serial.release();
    try {
      signaling?.sendLeave();
    } catch {
      /* ignore */
    }
    signaling?.close();
    peer?.close();
    playback.stop();
    audio.stop();
  };
  window.addEventListener('pagehide', beforeUnload);

  function cleanup(): void {
    if (cleaned) return;
    cleaned = true;
    sessionActive = false;
    ending = true;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    if (statusTimer !== null) window.clearTimeout(statusTimer);
    clearPeerLoss();
    clearWatchdog();
    peer?.close();
    signaling?.close();
    playback.stop();
    audio.stop();
    serial.release();
    void serial.disconnect();
    navigator.mediaDevices?.removeEventListener('devicechange', deviceChangeHandler);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', beforeUnload);
  }

  updateAudioUi();
  updateSerialUi();
  updatePttUi();
  updateThresholdMarker();

  return cleanup;
}
