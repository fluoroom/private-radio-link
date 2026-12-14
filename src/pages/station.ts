import { el, must, randomRoomId } from '../lib/dom';
import {
  dbToPercent,
  formatDb,
  formatDecimal,
  formatDelta,
  isLocalHostname,
  normalizeBaseUrl,
} from '../lib/format';
import { icon } from '../lib/icons';
import { renderQr } from '../lib/qr';
import { t, plural, untranslated } from '../lib/i18n';
import { loadSetting, saveSetting } from '../lib/storage';
import { toast } from '../lib/toast';
import { clientPath } from '../lib/router';
import { badge, brand, setBadge, setMeter, siteFooter, topbar } from '../ui/chrome';
import { languageSwitch } from '../ui/language-switch';
import { themeSwitch } from '../ui/theme-switch';
import { rangeField } from '../ui/controls';
import {
  SerialPtt,
  SerialReportedError,
  type SerialSettings,
  type SerialStatus,
} from '../lib/serial';
import {
  DEFAULT_INPUT_FILTERS,
  INPUT_FILTER_LIMITS,
  StationInput,
  StationPlayback,
  friendlyMediaError,
  listAudioDevices,
  type ClientMix,
  type InputFilters,
  type StationMeter,
} from '../lib/audio/station-audio';
import {
  DEFAULT_PTT_PRE_ROLL_MS,
  PTT_PRE_ROLL_OPTIONS_MS,
  snapPttPreRollMs,
} from '../lib/audio/timing';
import {
  ATTACK_MS_MAX,
  ATTACK_MS_MIN,
  DEFAULT_SQUELCH,
  INVERSE_THRESHOLD_MAX,
  INVERSE_THRESHOLD_MIN,
  LOOKAHEAD_OPTIONS_MS,
  PTT_HOLD_OPTIONS,
  RELEASE_MS_MAX,
  RELEASE_MS_MIN,
  type SquelchMode,
  type SquelchSettings,
} from '../lib/audio/squelch';
import {
  OPUS_BITRATE_OPTIONS_KBPS,
  getOpusBitrateKbps,
  getOpusDtxEnabled,
  setOpusBitrateKbps,
  setOpusDtxEnabled,
} from '../lib/audio/bitrate';
import { SignalClient, signalingUrl, type ServerMessage } from '../lib/signaling';
import { PeerLink, loadIceServers, type PeerCallbacks, type PeerSignal } from '../lib/peer';

const MAX_TX_MS = 180_000;
const STATUS_THROTTLE_MS = 120;

function autoSquelchHint(): string {
  return t(
    'Auto learns the unsquelched discriminator noise while muted and opens on speech above the threshold, on a level attack, or as soon as flatness collapses to a signal. The gate can run ahead of the audio (look-ahead, 40 ms by default) so the first syllable is not clipped. Floor learning pauses while the radio is keyed and for the hold after. Relearn re-anchors the floor to a slow noise average, every N seconds, only while flatness says the input is noise. Attack and release set the gate ramp. Disable squelch to pass raw audio.',
  );
}

function inverseSquelchHint(): string {
  return t(
    'Inverse opens the gate while the input is BELOW the threshold — for discriminators whose noise is loudest with no carrier and quiet on a received signal. It is level-only: no floor learning, flatness or hold, so it follows a signal immediately. Set the threshold between the idle noise level and the quietest received signal. Attack and release set the gate ramp.',
  );
}

function squelchModeHint(mode: SquelchMode): string {
  if (mode === 'inverse') return t('great for FM direct discriminator output');
  if (mode === 'manual') return t('great for squelched audio inputs with some constant low noise');
  return t('general use');
}

/** Keying follows the client's audio stream, not the button press. */
const VAD_INTERVAL_MS = 40;
const VAD_ON_DB = -50;
const VAD_OFF_DB = -56;
const VAD_ON_TICKS = 3;
const VAD_OFF_TICKS = 12;

interface StationPeer {
  id: string;
  link: PeerLink;
  channel: RTCDataChannel | null;
  roomStream: MediaStream | null;
  mix: ClientMix;
  lossTimer: number | null;
}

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

/**
 * One-time migration for the squelch/band-pass defaults. Profiles saved before
 * the tuning get the new values once; after that the UI wins again.
 */
function consumeSettingsVersion(): number {
  const version = loadSetting<number>('station.settingsVersion', 1);
  if (version < 4) saveSetting('station.settingsVersion', 4);
  return version;
}

function loadSquelchSettings(tuned: boolean): SquelchSettings {
  const saved = loadSetting<Partial<SquelchSettings> & { pttLookaheadMs?: number }>(
    'station.squelch',
    {},
  );
  const fallback = (key: keyof SquelchSettings) =>
    tuned ? saved[key] : DEFAULT_SQUELCH[key];
  const savedMode = tuned ? saved.mode : undefined;
  const mode: SquelchMode =
    savedMode === 'manual' || savedMode === 'inverse' || savedMode === 'auto'
      ? savedMode
      : DEFAULT_SQUELCH.mode;
  return {
    enabled: typeof saved.enabled === 'boolean' ? saved.enabled : DEFAULT_SQUELCH.enabled,
    mode,
    autoThresholdDb: clampSetting(fallback('autoThresholdDb'), 0, 18, DEFAULT_SQUELCH.autoThresholdDb),
    manualThresholdDb: clampSetting(saved.manualThresholdDb, -80, -20, -50),
    inverseThresholdDb: clampSetting(
      fallback('inverseThresholdDb'),
      INVERSE_THRESHOLD_MIN,
      INVERSE_THRESHOLD_MAX,
      DEFAULT_SQUELCH.inverseThresholdDb,
    ),
    attackMs: clampSetting(fallback('attackMs'), ATTACK_MS_MIN, ATTACK_MS_MAX, DEFAULT_SQUELCH.attackMs),
    releaseMs: clampSetting(
      fallback('releaseMs'),
      RELEASE_MS_MIN,
      RELEASE_MS_MAX,
      DEFAULT_SQUELCH.releaseMs,
    ),
    relearnSeconds: snapRelearnSeconds(
      clampSetting(fallback('relearnSeconds'), 0, 60, DEFAULT_SQUELCH.relearnSeconds),
    ),
    flatnessRelearn: Math.round(clampSetting(fallback('flatnessRelearn'), 0, 1, DEFAULT_SQUELCH.flatnessRelearn) * 20) / 20,
    pttHoldSeconds: snapPttHold(
      clampSetting(fallback('pttHoldSeconds'), 0, 1, DEFAULT_SQUELCH.pttHoldSeconds),
    ),
    lookaheadMs: snapLookahead(
      clampSetting(fallback('lookaheadMs'), 0, 120, DEFAULT_SQUELCH.lookaheadMs),
    ),
    openLookaheadMs: snapLookahead(
      clampSetting(
        tuned ? (saved.openLookaheadMs ?? saved.pttLookaheadMs) : undefined,
        0,
        120,
        DEFAULT_SQUELCH.openLookaheadMs,
      ),
    ),
  };
}

/** Persisted intervals are snapped to the values the picker actually offers. */
function snapRelearnSeconds(value: number): number {
  if (value <= 0) return 0;
  const options = [0.25, 0.5, 1, 2, 5, 10, 30, 60];
  return options.reduce((best, option) =>
    Math.abs(option - value) < Math.abs(best - value) ? option : best,
  );
}

function snapPttHold(value: number): number {
  return PTT_HOLD_OPTIONS.reduce((best, option) =>
    Math.abs(option - value) < Math.abs(best - value) ? option : best,
  );
}

function snapLookahead(value: number): number {
  return LOOKAHEAD_OPTIONS_MS.reduce((best, option) =>
    Math.abs(option - value) < Math.abs(best - value) ? option : best,
  );
}

function formatHz(hz: number): string {
  if (hz >= 1000) return `${formatDecimal(hz / 1000, 1)} kHz`;
  return `${formatDecimal(hz, 0)} Hz`;
}

function loadInputFilters(tuned: boolean): InputFilters {
  const saved = loadSetting<Partial<InputFilters>>('station.inputFilters', {});
  return {
    highpassHz: clampSetting(
      tuned ? saved.highpassHz : DEFAULT_INPUT_FILTERS.highpassHz,
      INPUT_FILTER_LIMITS.highpassMin,
      INPUT_FILTER_LIMITS.highpassMax,
      DEFAULT_INPUT_FILTERS.highpassHz,
    ),
    lowpassHz: clampSetting(
      tuned ? saved.lowpassHz : DEFAULT_INPUT_FILTERS.lowpassHz,
      INPUT_FILTER_LIMITS.lowpassMin,
      INPUT_FILTER_LIMITS.lowpassMax,
      DEFAULT_INPUT_FILTERS.lowpassHz,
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
    toast(t('Client link copied.'), 'success');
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
    toast(t('Client link copied.'), 'success');
  } catch {
    toast(t('Could not copy the link. Select it manually.'), 'error');
  }
}

export function mountStation(root: HTMLElement): () => void {
  document.title = t('Station — Private Radio Link');
  document.body.className = 'page-station';

  const storedName = loadSetting<string>('station.name', '');
  let storedBase = loadSetting<string>('station.baseUrl', '');
  let storedInput = loadSetting<string>('station.inputId', '');
  let storedOutput = loadSetting<string>('station.outputId', '');
  const storedMonitor = loadSetting<boolean>('station.monitor', false);
  const settingsVersion = consumeSettingsVersion();
  let squelchSettings = loadSquelchSettings(settingsVersion >= 4);
  let pttPreRollMs = snapPttPreRollMs(
    loadSetting<unknown>('station.pttPreRollMs', DEFAULT_PTT_PRE_ROLL_MS),
  );
  let inputFilters = loadInputFilters(settingsVersion >= 3);
  let serialSettings = loadSerialSettings();

  let sessionActive = false;
  let ending = false;
  let room: string | null = null;
  let signaling: SignalClient | null = null;
  /** One peer connection per connected client, keyed by the server's guest id. */
  const peers = new Map<string, StationPeer>();
  /** Client currently holding PTT; the station keys the radio for it. */
  let talkingId: string | null = null;
  /** True while the inbound stream is above the voice threshold. */
  let streamKeyed = false;
  let vadTimer: number | null = null;
  let vadOnTicks = 0;
  let vadOffTicks = 0;
  let remotePtt = false;
  let testPtt = false;
  let serialReady = false;
  let serialFault = false;
  let lastMeter: StationMeter | null = null;
  let lastSquelchOpen = false;
  let reconnectTimer: number | null = null;
  let reconnectDelay = 1000;
  let statusTimer: number | null = null;
  let txWatchdog: number | null = null;
  let latencyTimer: number | null = null;
  let keyingChain: Promise<void> = Promise.resolve();
  let qrGeneration = 0;
  let cleaned = false;

  const page = el('div', { class: 'shell' }, [
    topbar(
      [brand(), el('h1', { class: 'topbar-page', text: t('Station') })],
      [languageSwitch(), themeSwitch(), el('a', { class: 'topbar-link', href: '/' }, [t('Exit')])],
      'station-topbar',
    ),
    el('main', { class: 'container console' }, [
      buildSessionPanel(),
      buildRadioPanel(),
      el('div', { class: 'console-side' }, [buildPttPanel(), buildTxPanel()]),
    ]),
    siteFooter(),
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
    linkBaseError: $<HTMLParagraphElement>('#link-base-error'),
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
    inputHighpass: $<HTMLInputElement>('#input-highpass'),
    inputHighpassOut: $<HTMLOutputElement>('#input-highpass-out'),
    inputLowpass: $<HTMLInputElement>('#input-lowpass'),
    inputLowpassOut: $<HTMLOutputElement>('#input-lowpass-out'),
    filterSummary: $<HTMLElement>('#filter-summary'),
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
    floorMarker: $<HTMLElement>('#floor-marker'),
    thresholdMarker: $<HTMLElement>('#threshold-marker'),
    floorDb: $<HTMLElement>('#floor-db'),
    thresholdDb: $<HTMLElement>('#threshold-db'),
    snrDb: $<HTMLElement>('#snr-db'),
    flatness: $<HTMLElement>('#flatness'),
    relearnButton: $<HTMLButtonElement>('#btn-relearn'),
    relearnGrid: $<HTMLElement>('#squelch-relearn-grid'),
    pttHoldRow: $<HTMLElement>('#ptt-hold-row'),
    squelchHint: $<HTMLElement>('#squelch-hint'),
    floorStat: $<HTMLElement>('#floor-stat'),
    snrLabel: $<HTMLElement>('#snr-label'),
    relearnSeconds: $<HTMLSelectElement>('#relearn-seconds'),
    flatnessRelearn: $<HTMLInputElement>('#flatness-relearn'),
    flatnessOut: $<HTMLOutputElement>('#flatness-out'),
    pttHold: $<HTMLSelectElement>('#ptt-hold'),
    lookahead: $<HTMLSelectElement>('#lookahead'),
    openLookahead: $<HTMLSelectElement>('#open-lookahead'),
    timingOpen: $<HTMLButtonElement>('#btn-timing'),
    timingDialog: $<HTMLDialogElement>('#timing-dialog'),
    timingClose: $<HTMLButtonElement>('#timing-close'),
    pttPreRoll: $<HTMLSelectElement>('#ptt-preroll'),
    txFill: $<HTMLElement>('#tx-fill'),
    txDb: $<HTMLElement>('#tx-db'),
    txLatency: $<HTMLElement>('#tx-latency'),
    bitrateSelect: $<HTMLSelectElement>('#bitrate-select'),
    dtxToggle: $<HTMLInputElement>('#dtx-toggle'),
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
  playback.setPreRollMs(pttPreRollMs);

  const serial = new SerialPtt(serialSettings, handleSerialStatus);

  ui.stationName.value = storedName || t('My Station');
  ui.linkBase.value = storedBase;
  ui.monitor.checked = storedMonitor;
  ui.bitrateSelect.value = String(getOpusBitrateKbps());
  ui.dtxToggle.checked = getOpusDtxEnabled();
  ui.pttPreRoll.value = String(pttPreRollMs);
  ui.baud.value = String(serialSettings.baudRate);
  ui.lineRts.checked = serialSettings.rts;
  ui.lineDtr.checked = serialSettings.dtr;
  ui.invert.checked = serialSettings.invert;
  applySquelchControls();
  applyInputFilterControls();
  latencyTimer = window.setInterval(updateTxLatency, 2000);
  updateLinkWarning();
  updatePttUi();
  updateSerialUi();
  updateTestButton();

  if (!SerialPtt.supported) {
    ui.serialButton.disabled = true;
    ui.serialButton.textContent = t('Web Serial unavailable');
    ui.serialInfo.textContent = t(
      'Serial PTT needs desktop Chrome or Edge over HTTPS (or localhost). Firefox/Safari cannot key the radio.',
    );
  } else {
    void serial.listAuthorizedPorts().then((count) => {
      if (serial.isOpen) return;
      ui.serialInfo.textContent = count
        ? plural(
            count,
            '1 authorized port remembered. Connect to reuse it.',
            '{n} authorized ports remembered. Connect to reuse one.',
          )
        : t('Pick the USB serial PTT interface. RTS and DTR are used as control lines only.');
    });
  }

  if (!window.isSecureContext) {
    showStartError(
      t('This page is not a secure context. Microphone and Web Serial need HTTPS (or localhost).'),
    );
  }


  function switchControl(id: string, label: string, options: { checked?: boolean; className?: string; title?: string } = {}): HTMLLabelElement {
    return el('label', { class: options.className ? `switch ${options.className}` : 'switch', attrs: { title: options.title } }, [
      el('input', { id, type: 'checkbox', checked: options.checked ?? false, attrs: { role: 'switch' } }),
      el('span', { class: 'switch-track', attrs: { 'aria-hidden': 'true' } }),
      el('span', { text: label }),
    ]);
  }

  function checkControl(id: string, label: string, checked: boolean): HTMLLabelElement {
    return el('label', { class: 'check' }, [
      el('input', { id, type: 'checkbox', checked }),
      el('span', { text: label }),
    ]);
  }

  function selectField(label: string, select: HTMLSelectElement, id?: string): HTMLElement {
    return el('label', { id, class: 'field' }, [el('span', { text: label }), select]);
  }

  function msOptions(values: readonly number[]): HTMLOptionElement[] {
    return values.map((ms) => el('option', { value: String(ms) }, [ms === 0 ? t('Off') : `${ms} ms`]));
  }

  function stat(label: string, valueId: string, options: { id?: string; labelId?: string; swatch?: string } = {}): HTMLElement {
    return el('div', { id: options.id }, [
      el('dt', { id: options.labelId }, [
        options.swatch ? el('span', { class: `swatch ${options.swatch}`, attrs: { 'aria-hidden': 'true' } }) : null,
        label,
      ]),
      el('dd', { id: valueId }, ['—']),
    ]);
  }

  function meterScale(): HTMLElement {
    return el(
      'div',
      { class: 'meter-scale', attrs: { 'aria-hidden': 'true' } },
      [-80, -60, -40, -20, 0].map((db) =>
        el('span', { style: { left: `${dbToPercent(db)}%` }, text: db === 0 ? '0 dBFS' : `\u2212${-db}` }),
      ),
    );
  }

  function buildSessionPanel(): HTMLElement {
    return el('section', { class: 'panel session-panel', attrs: { 'aria-labelledby': 'session-title' } }, [
      el('div', { class: 'panel-head' }, [
        el('h2', { id: 'session-title', text: t('Session') }),
        badge(t('Off air'), 'neutral', 'session-badge'),
      ]),
      el('div', { id: 'session-idle' }, [
        el('div', { class: 'panel-section' }, [
          el('label', { class: 'field' }, [
            el('span', { text: t('Station name / callsign') }),
            el('input', {
              id: 'station-name',
              type: 'text',
              maxlength: '48',
              autocomplete: 'off',
              spellcheck: 'false',
              placeholder: t('e.g. LU1ABC'),
            }),
          ]),
          el('p', {
            class: 'hint',
            text: t(
              'Start the radio audio and publish a fresh one-time client link. The room secret is discarded when you end the session.',
            ),
          }),
          el('button', { id: 'btn-start', class: 'btn btn-primary btn-block btn-lg', type: 'button' }, [
            t('Start station'),
          ]),
          el('p', { id: 'start-error', class: 'form-error', hidden: true, attrs: { role: 'alert' } }),
        ]),
        el('div', { class: 'panel-section' }, [
          el('h3', { class: 'section-title', text: t('Before you start') }),
          el('ul', { class: 'plain-list' }, [
            el('li', { text: t('Chrome / Edge on desktop for Web Serial and device selection.') }),
            el('li', { text: t('Radio audio in/out through a USB sound interface.') }),
            el('li', { text: t('Open this page over your public HTTPS address before sharing.') }),
          ]),
        ]),
      ]),
      el('div', { id: 'session-live', hidden: true }, [
        el('div', { class: 'panel-section' }, [
          el('div', { class: 'session-state', attrs: { role: 'status', 'aria-live': 'polite' } }, [
            el('span', { id: 'session-dot', class: 'dot dot-amber', attrs: { 'aria-hidden': 'true' } }),
            el('div', {}, [
              el('strong', { id: 'session-state' }, [t('Connecting…')]),
              el('span', { id: 'session-detail' }, [t('Preparing the signaling room.')]),
            ]),
          ]),
        ]),
        el('div', { class: 'panel-section' }, [
          el('div', { class: 'qr' }, [
            el('div', { class: 'qr-tile' }, [
              el('canvas', {
                id: 'qr-canvas',
                attrs: { role: 'img', 'aria-label': t('QR code with the client link') },
              }),
            ]),
            el('p', { text: t('Scan it with the phone’s camera, or send the link below.') }),
          ]),
          el('p', { id: 'link-warning', class: 'callout', hidden: true }),
          el('div', { class: 'link-row' }, [
            el('code', { id: 'client-url' }),
            el('button', {
              id: 'btn-copy',
              class: 'icon-btn',
              type: 'button',
              attrs: { title: t('Copy client link'), 'aria-label': t('Copy client link') },
            }, [icon('copy')]),
          ]),
          el('div', { class: 'button-row' }, [
            el('a', {
              id: 'open-client',
              class: 'btn btn-sm',
              href: '#',
              target: '_blank',
              rel: 'noopener',
            }, [t('Test client')]),
            el('button', { id: 'btn-end', class: 'btn btn-danger btn-sm', type: 'button' }, [t('End session')]),
          ]),
        ]),
        el('div', { class: 'panel-section' }, [
          el('details', { class: 'link-settings' }, [
            el('summary', { text: t('Link settings') }),
            el('div', { class: 'field-stack' }, [
              el('label', { class: 'field' }, [
                el('span', { text: t('Public base URL') }),
                el('input', {
                  id: 'link-base',
                  type: 'url',
                  placeholder: 'https://radio.example.com',
                  autocomplete: 'off',
                  spellcheck: 'false',
                  attrs: { 'aria-describedby': 'link-base-error link-base-hint' },
                }),
              ]),
              el('p', { id: 'link-base-error', class: 'field-error', hidden: true }),
              el('p', {
                id: 'link-base-hint',
                class: 'hint',
                text: t(
                  'Leave empty to use this page’s origin. Set it if you are configuring the station from localhost but phones use your Cloudflare hostname.',
                ),
              }),
              el('button', { id: 'btn-save-base', class: 'btn btn-sm', type: 'button' }, [t('Apply base URL')]),
            ]),
          ]),
        ]),
      ]),
    ]);
  }

  function buildRadioPanel(): HTMLElement {
    const highpass = rangeField({
      id: 'input-highpass',
      outputId: 'input-highpass-out',
      label: t('High-pass'),
      value: inputFilters.highpassHz,
      display: formatHz(inputFilters.highpassHz),
      min: INPUT_FILTER_LIMITS.highpassMin,
      max: INPUT_FILTER_LIMITS.highpassMax,
      step: 5,
    });
    const lowpass = rangeField({
      id: 'input-lowpass',
      outputId: 'input-lowpass-out',
      label: t('Low-pass'),
      value: inputFilters.lowpassHz,
      display: formatHz(inputFilters.lowpassHz),
      min: INPUT_FILTER_LIMITS.lowpassMin,
      max: INPUT_FILTER_LIMITS.lowpassMax,
      step: 100,
    });
    const threshold = rangeField({
      id: 'threshold',
      labelId: 'threshold-label',
      outputId: 'threshold-out',
      label: t('Open above noise'),
      value: squelchSettings.autoThresholdDb,
      display: `+${squelchSettings.autoThresholdDb} dB`,
      min: 0,
      max: 18,
      step: 0.5,
    });
    const attack = rangeField({
      id: 'gate-attack',
      outputId: 'attack-out',
      label: t('Gate attack'),
      value: squelchSettings.attackMs,
      display: `${squelchSettings.attackMs} ms`,
      min: ATTACK_MS_MIN,
      max: ATTACK_MS_MAX,
      step: 1,
    });
    const release = rangeField({
      id: 'gate-release',
      outputId: 'release-out',
      label: t('Gate release'),
      value: squelchSettings.releaseMs,
      display: `${squelchSettings.releaseMs} ms`,
      min: RELEASE_MS_MIN,
      max: RELEASE_MS_MAX,
      step: 5,
    });
    const flatness = rangeField({
      id: 'flatness-relearn',
      labelId: 'flatness-label',
      outputId: 'flatness-out',
      label: t('Relearn while noise-like'),
      value: Math.round(squelchSettings.flatnessRelearn * 100),
      display:
        squelchSettings.flatnessRelearn > 0
          ? `${Math.round(squelchSettings.flatnessRelearn * 100)}%`
          : t('off'),
      min: 0,
      max: 100,
      step: 5,
    });

    const relearnOptions = [
      ['0', t('Off — drift only')],
      ['0.25', t('Every 0.25 s')],
      ['0.5', t('Every 0.5 s')],
      ['1', t('Every 1 s')],
      ['2', t('Every 2 s')],
      ['5', t('Every 5 s')],
      ['10', t('Every 10 s')],
      ['30', t('Every 30 s')],
      ['60', t('Every 60 s')],
    ].map(([value, text]) => el('option', { value }, [text]));

    const timingDialog = el('dialog', {
      id: 'timing-dialog',
      class: 'settings-dialog settings-dialog-wide',
      attrs: { 'aria-labelledby': 'timing-title' },
    }, [
      el('div', { class: 'dialog-head' }, [
        el('h2', { id: 'timing-title', text: t('Detection and timing') }),
        el('button', {
          id: 'timing-close',
          class: 'icon-btn',
          type: 'button',
          attrs: { 'aria-label': t('Close timing settings') },
        }, [icon('x')]),
      ]),
      el('div', { class: 'dialog-body' }, [
        el('div', { id: 'squelch-relearn-grid', class: 'field-row' }, [
          selectField(t('Relearn floor'), el('select', { id: 'relearn-seconds' }, relearnOptions)),
          flatness.field,
        ]),
        el('div', { class: 'field-row field-row-3' }, [
          selectField(
            t('Hold floor after PTT'),
            el(
              'select',
              { id: 'ptt-hold' },
              PTT_HOLD_OPTIONS.map((seconds) =>
                el('option', { value: String(seconds) }, [seconds === 0 ? t('Off') : `${seconds} s`]),
              ),
            ),
            'ptt-hold-row',
          ),
          selectField(t('Look-ahead while squelch closed'), el('select', { id: 'lookahead' }, msOptions(LOOKAHEAD_OPTIONS_MS))),
          selectField(t('Look-ahead while squelch open'), el('select', { id: 'open-lookahead' }, msOptions(LOOKAHEAD_OPTIONS_MS))),
        ]),
        el('div', { class: 'field-row' }, [attack.field, release.field]),
        el('p', {
          class: 'hint',
          text: t(
            'The closed look-ahead catches the start of a transmission; the open value applies while the gate is passing audio.',
          ),
        }),
        el('p', { id: 'squelch-hint', class: 'hint' }, [autoSquelchHint()]),
      ]),
      el('div', { class: 'dialog-actions' }, [
        el('button', { class: 'btn btn-primary btn-sm', type: 'button', attrs: { 'data-close-timing': 'true' } }, [
          t('Done'),
        ]),
      ]),
    ]);

    return el('section', { class: 'panel radio-panel', attrs: { 'aria-labelledby': 'radio-title' } }, [
      el('div', { class: 'panel-head' }, [
        el('h2', { id: 'radio-title', text: t('Radio audio') }),
        badge(t('Stopped'), 'neutral', 'audio-badge'),
      ]),
      el('div', { class: 'panel-section' }, [
        el('div', { class: 'field-row' }, [
          selectField(
            t('Radio input (RX)'),
            el('select', { id: 'input-select', disabled: true }, [
              el('option', { value: '' }, [t('Start station to list devices')]),
            ]),
          ),
          selectField(
            t('Radio output (TX)'),
            el('select', { id: 'output-select', disabled: true }, [
              el('option', { value: '' }, [t('Start station to list devices')]),
            ]),
          ),
        ]),
        switchControl('monitor', t('Monitor receiver on local speakers')),
        el('p', { class: 'hint', text: t('Use headphones when monitoring; speakers near the radio can feed back.') }),
      ]),
      el('div', { class: 'panel-section' }, [
        el('div', { class: 'rx-head' }, [
          el('div', {}, [
            el('span', { class: 'readout-label', text: t('Receiver input') }),
            el('span', { id: 'input-db', class: 'rx-level' }, ['—']),
          ]),
          el('div', { class: 'readout' }, [
            el('span', { class: 'readout-label', text: t('Squelch gate') }),
            badge('—', 'neutral', 'squelch-pill'),
          ]),
        ]),
        el('div', { class: 'rx-meter' }, [
          el('div', { class: 'meter meter-lg', attrs: { 'aria-hidden': 'true' } }, [
            el('div', { id: 'input-fill', class: 'meter-fill' }),
            el('span', { id: 'floor-marker', class: 'meter-marker marker-floor' }),
            el('span', { id: 'threshold-marker', class: 'meter-marker marker-threshold' }),
          ]),
          meterScale(),
        ]),
        el('div', { class: 'stats-row' }, [
          el('dl', { class: 'stats' }, [
            stat(t('Floor'), 'floor-db', { id: 'floor-stat', swatch: 'marker-floor' }),
            stat(t('Threshold'), 'threshold-db', { swatch: 'marker-threshold' }),
            stat(t('SNR'), 'snr-db', { labelId: 'snr-label' }),
            stat(t('Flatness'), 'flatness'),
          ]),
          el('button', { id: 'btn-relearn', class: 'text-btn', type: 'button' }, [t('Relearn floor')]),
        ]),
      ]),
      el('div', { class: 'panel-section' }, [
        el('div', { class: 'readout' }, [
          el('span', { class: 'readout-label', text: t('Receiver filter') }),
          el('span', { id: 'filter-summary', class: 'readout-value' }, [
            `${formatHz(inputFilters.highpassHz)} – ${formatHz(inputFilters.lowpassHz)}`,
          ]),
        ]),
        el('div', { class: 'field-row' }, [highpass.field, lowpass.field]),
        el('p', {
          class: 'hint',
          text: t(
            'Band-pass applied to the receiver audio before squelch and encoding. 12 kHz is full bandwidth at the 24 kHz voice rate; tighten it to reject hiss.',
          ),
        }),
      ]),
      el('div', { class: 'panel-section' }, [
        switchControl('squelch-enabled', t('Noise squelch'), { checked: true }),
        el('div', { class: 'field-row' }, [
          selectField(
            t('Mode'),
            el('select', { id: 'squelch-mode' }, [
              el('option', { value: 'auto', title: t('general use') }, [t('Auto — track noise')]),
              el('option', { value: 'manual', title: t('great for squelched audio inputs with some constant low noise') }, [
                t('Manual — fixed level'),
              ]),
              el('option', { value: 'inverse', title: t('great for FM direct discriminator output') }, [
                t('Inverse — below level'),
              ]),
            ]),
          ),
          threshold.field,
        ]),
        el('button', { id: 'btn-timing', class: 'text-btn', type: 'button' }, [t('Detection and timing…')]),
        timingDialog,
      ]),
    ]);
  }

  function buildTxPanel(): HTMLElement {
    return el('section', { class: 'panel tx-panel', attrs: { 'aria-labelledby': 'tx-title' } }, [
      el('div', { class: 'panel-head' }, [el('h2', { id: 'tx-title', text: t('Client audio') })]),
      el('div', { class: 'panel-section' }, [
        el('div', { class: 'readout' }, [
          el('span', { class: 'readout-label', text: t('Client → radio TX') }),
          el('span', { id: 'tx-db', class: 'readout-value' }, ['—']),
        ]),
        el('div', { class: 'meter', attrs: { 'aria-hidden': 'true' } }, [
          el('div', { id: 'tx-fill', class: 'meter-fill fill-tx' }),
        ]),
        el('dl', { class: 'stats' }, [stat(t('Latency'), 'tx-latency')]),
      ]),
      el('div', { class: 'panel-section' }, [
        el('div', { class: 'field-row' }, [
          selectField(
            t('Voice bitrate'),
            el(
              'select',
              { id: 'bitrate-select' },
              OPUS_BITRATE_OPTIONS_KBPS.map((kbps) => el('option', { value: String(kbps) }, [`${kbps} kbps`])),
            ),
          ),
          selectField(
            t('PTT pre-roll'),
            el(
              'select',
              {
                id: 'ptt-preroll',
                attrs: {
                  title: t('Buffers client audio before the radio key. Separate from the RX squelch look-ahead.'),
                },
              },
              msOptions(PTT_PRE_ROLL_OPTIONS_MS),
            ),
          ),
        ]),
        switchControl('dtx-toggle', t('Station DTX (silence suppression)'), {
          className: 'dtx-switch',
          title: t('Stops sending voice frames during silence; applies on the next connection.'),
        }),
      ]),
    ]);
  }

  function buildPttPanel(): HTMLElement {
    return el('section', { class: 'panel ptt-panel', attrs: { 'aria-labelledby': 'ptt-panel-title' } }, [
      el('div', { class: 'panel-head' }, [
        el('h2', { id: 'ptt-panel-title', text: t('PTT interface') }),
        badge(t('Off'), 'neutral', 'serial-badge'),
      ]),
      el('div', { class: 'panel-section' }, [
        el('div', { class: 'ptt-state', attrs: { role: 'status', 'aria-live': 'polite' } }, [
          el('span', { id: 'ptt-led', class: 'ptt-led', attrs: { 'aria-hidden': 'true' } }),
          el('div', { class: 'ptt-copy' }, [
            el('strong', { id: 'ptt-title' }, [t('PTT unavailable')]),
            el('span', { id: 'ptt-sub' }, [t('Connect serial PTT to enable the radio key.')]),
          ]),
        ]),
        el('button', { id: 'btn-serial', class: 'btn btn-primary btn-block', type: 'button' }, [
          t('Connect serial PTT'),
        ]),
        el('button', { id: 'btn-change-port', class: 'text-btn', type: 'button' }, [t('Choose another port')]),
        el('p', { id: 'serial-info', class: 'hint' }, [t('RTS/DTR keying only — no CAT, no Hamlib, no data commands.')]),
        el('details', { class: 'serial-settings' }, [
          el('summary', { text: t('Serial settings') }),
          el('div', { class: 'field-stack' }, [
            el('label', { class: 'field' }, [
              el('span', { text: t('Baud rate') }),
              el('input', {
                id: 'baud',
                type: 'number',
                inputmode: 'numeric',
                min: '300',
                max: '921600',
                step: '300',
                value: '9600',
              }),
            ]),
            el('fieldset', {}, [
              el('legend', { text: t('Control lines') }),
              el('div', { class: 'check-row' }, [
                checkControl('line-rts', 'RTS', true),
                checkControl('line-dtr', 'DTR', true),
                checkControl('invert', t('Active low (invert)'), false),
              ]),
            ]),
            el('p', { class: 'hint', text: t('Disconnect serial PTT to change these settings.') }),
          ]),
        ]),
      ]),
      el('div', { class: 'panel-section' }, [
        el('button', { id: 'btn-test-ptt', class: 'btn btn-hold btn-block', type: 'button', disabled: true }, [
          t('Hold to test PTT'),
        ]),
        el('p', {
          class: 'hint',
          text: t(
            'Keys the selected control lines only while held. Disabled while a client is connected; the 3-minute TX watchdog protects the radio.',
          ),
        }),
        el('p', { class: 'callout' }, [
          icon('alert'),
          el('span', {
            text: t(
              'Use a proper PTT interface or opto-isolation. Do not wire a radio PTT line directly to a USB serial adapter.',
            ),
          }),
        ]),
      ]),
    ]);
  }

  function stationName(): string {
    return ui.stationName.value.trim() || t('My Station');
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
      ? t('This link points to a local address. Set a public base URL below or open the station via your HTTPS hostname so phones can reach it.')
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
      toast(t('Could not render the QR code. Use the link instead.'), 'error');
    }
  }

  function applySquelchControls(): void {
    ui.squelchEnabled.checked = squelchSettings.enabled;
    ui.squelchMode.value = squelchSettings.mode;
    ui.squelchMode.title = squelchModeHint(squelchSettings.mode);
    const isAuto = squelchSettings.mode === 'auto';
    const isInverse = squelchSettings.mode === 'inverse';
    const value = isAuto
      ? squelchSettings.autoThresholdDb
      : isInverse
        ? squelchSettings.inverseThresholdDb
        : squelchSettings.manualThresholdDb;

    ui.threshold.min = isAuto ? '0' : isInverse ? String(INVERSE_THRESHOLD_MIN) : '-80';
    ui.threshold.max = isAuto ? '18' : isInverse ? String(INVERSE_THRESHOLD_MAX) : '-20';
    ui.threshold.step = isAuto || isInverse ? '0.5' : '1';
    ui.threshold.value = String(value);
    ui.threshold.disabled = !squelchSettings.enabled;
    ui.squelchMode.disabled = !squelchSettings.enabled;
    ui.thresholdLabel.textContent = isAuto
      ? t('Open above noise')
      : isInverse
        ? t('Receive below level')
        : t('Open above level');
    ui.thresholdOut.textContent = isAuto
      ? `+${formatDecimal(value, 1)} dB`
      : `${formatDecimal(value, 1)} dBFS`;

    // The learned floor, relearning and the PTT hold only exist for the
    // noise-floor detectors; inverse mode is a bare level comparison.
    ui.relearnGrid.hidden = isInverse;
    ui.pttHoldRow.hidden = isInverse;
    ui.floorStat.hidden = isInverse;
    ui.floorMarker.hidden = isInverse;
    ui.relearnButton.hidden = isInverse;
    ui.snrLabel.textContent = isInverse ? t('Below threshold') : t('SNR');
    ui.squelchHint.textContent = isInverse ? inverseSquelchHint() : autoSquelchHint();

    ui.attack.value = String(squelchSettings.attackMs);
    ui.attackOut.textContent = `${squelchSettings.attackMs} ms`;
    ui.attack.disabled = !squelchSettings.enabled;
    ui.release.value = String(squelchSettings.releaseMs);
    ui.releaseOut.textContent = `${squelchSettings.releaseMs} ms`;
    ui.release.disabled = !squelchSettings.enabled;
    applyRelearnControls();
    updateThresholdMarker();
  }

  function applyRelearnControls(): void {
    const disabled = !squelchSettings.enabled;
    const relearnDisabled = disabled || squelchSettings.mode === 'inverse';
    ui.relearnSeconds.value = String(squelchSettings.relearnSeconds);
    ui.relearnSeconds.disabled = relearnDisabled;
    const percent = Math.round(squelchSettings.flatnessRelearn * 100);
    ui.flatnessRelearn.value = String(percent);
    ui.flatnessRelearn.disabled = relearnDisabled;
    ui.flatnessOut.textContent = percent > 0 ? `${percent}%` : t('off');
    ui.pttHold.value = String(squelchSettings.pttHoldSeconds);
    ui.pttHold.disabled = relearnDisabled;
    ui.relearnButton.disabled = relearnDisabled;
    ui.lookahead.value = String(squelchSettings.lookaheadMs);
    ui.lookahead.disabled = disabled;
    ui.openLookahead.value = String(squelchSettings.openLookaheadMs);
    ui.openLookahead.disabled = disabled;
  }

  function applyInputFilterControls(): void {
    ui.inputHighpass.min = String(INPUT_FILTER_LIMITS.highpassMin);
    ui.inputHighpass.max = String(INPUT_FILTER_LIMITS.highpassMax);
    ui.inputLowpass.min = String(INPUT_FILTER_LIMITS.lowpassMin);
    ui.inputLowpass.max = String(INPUT_FILTER_LIMITS.lowpassMax);
    ui.inputHighpass.value = String(inputFilters.highpassHz);
    ui.inputLowpass.value = String(inputFilters.lowpassHz);
    ui.inputHighpassOut.textContent = formatHz(inputFilters.highpassHz);
    ui.inputLowpassOut.textContent = formatHz(inputFilters.lowpassHz);
    ui.filterSummary.textContent = `${formatHz(inputFilters.highpassHz)} – ${formatHz(inputFilters.lowpassHz)}`;
  }

  function applyInputFilterChange(): void {
    ui.inputHighpassOut.textContent = formatHz(inputFilters.highpassHz);
    ui.inputLowpassOut.textContent = formatHz(inputFilters.lowpassHz);
    ui.filterSummary.textContent = `${formatHz(inputFilters.highpassHz)} – ${formatHz(inputFilters.lowpassHz)}`;
    audio.setInputFilters(inputFilters);
    saveSetting('station.inputFilters', inputFilters);
  }

  function updateThresholdMarker(): void {
    const threshold =
      squelchSettings.mode === 'auto'
        ? (lastMeter?.thresholdDb ?? -60)
        : squelchSettings.mode === 'inverse'
          ? squelchSettings.inverseThresholdDb
          : squelchSettings.manualThresholdDb;
    ui.thresholdMarker.style.left = `${dbToPercent(threshold)}%`;
    if (lastMeter && squelchSettings.mode !== 'inverse') {
      ui.floorMarker.style.left = `${dbToPercent(lastMeter.floorDb)}%`;
    }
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
    setMeter(ui.inputFill, dbToPercent(meter.levelDb));
    ui.inputDb.textContent = formatDb(meter.levelDb);
    const inverse = meter.mode === 'inverse';
    ui.floorDb.textContent = inverse ? '—' : formatDb(meter.floorDb);
    ui.thresholdDb.textContent = meter.enabled ? formatDb(meter.thresholdDb) : '—';
    // Positive margin means the input is below the threshold: receiving.
    ui.snrDb.textContent = inverse
      ? formatDelta(meter.thresholdDb - meter.levelDb)
      : formatDelta(meter.snrDb);
    ui.flatness.textContent = `${Math.round(meter.flatness * 100)}%`;
    if (!inverse) ui.floorMarker.style.left = `${dbToPercent(meter.floorDb)}%`;
    ui.thresholdMarker.style.left = `${dbToPercent(meter.thresholdDb)}%`;

    const label = !meter.enabled ? t('Off') : meter.open ? t('Open') : t('Muted');
    setBadge(ui.squelchPill, label, !meter.enabled ? 'neutral' : meter.open ? 'live' : 'warn');

    if (meter.open !== lastSquelchOpen) {
      lastSquelchOpen = meter.open;
      queueStatus();
    }
  }

  function updateTxLatency(): void {
    if (!sessionActive) return;
    const out = playback.latencyMs();
    const outText = out !== null ? t('out {ms} ms', { ms: Math.round(out) }) : null;
    const entry = talkingId ? peers.get(talkingId) : null;
    if (!entry) {
      ui.txLatency.textContent = outText ?? '—';
      return;
    }
    void entry.link
      .inboundJitterMs()
      .then((jitter) => {
        if (!sessionActive || peers.get(entry.id) !== entry) return;
        const parts: string[] = [];
        if (jitter !== null) parts.push(t('in {ms} ms', { ms: Math.round(jitter) }));
        if (outText) parts.push(outText);
        ui.txLatency.textContent = parts.length ? parts.join(' · ') : '—';
      })
      .catch(() => undefined);
  }

  function handleTxLevel(db: number): void {
    setMeter(ui.txFill, dbToPercent(db));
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
    setBadge(ui.audioBadge, audio.isRunning ? t('Live') : t('Stopped'), audio.isRunning ? 'live' : 'neutral');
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
          device.label || t('Device {n}', { n: index + 1 }),
        ]);
        select.append(option);
      });
      const exists = devices.some((device) => device.deviceId === current);
      select.value = exists ? current : '';
      return select.value;
    };

    const inputValue = fill(ui.inputSelect, inputs, storedInput || audio.inputId, t('System default input'));
    const outputValue = fill(ui.outputSelect, outputs, storedOutput, t('System default output'));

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
      showStartError(
        t('Audio and Web Serial require HTTPS (or localhost). Open the station through your Cloudflare hostname.'),
      );
      return;
    }

    ui.startButton.disabled = true;
    ui.startButton.textContent = t('Starting…');

    let inputId = ui.inputSelect.value || storedInput;
    let outputId = ui.outputSelect.value || storedOutput;

    // A previously selected USB interface may be unplugged. Fall back to the
    // system default instead of making the station impossible to start.
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (inputId && !devices.some((device) => device.kind === 'audioinput' && device.deviceId === inputId)) {
        toast(t('Saved radio input is unavailable; using the system default.'), 'info');
        inputId = '';
        storedInput = '';
        saveSetting('station.inputId', '');
        ui.inputSelect.value = '';
      }
      if (outputId && !devices.some((device) => device.kind === 'audiooutput' && device.deviceId === outputId)) {
        toast(t('Saved radio output is unavailable; using the system default.'), 'info');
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
        audio.start(inputId, squelchSettings, inputFilters),
        playback.prepare(outputId),
      ]);
      if (!track) throw new Error(t('No outbound radio audio track was created.'));

      sessionActive = true;
      ending = false;
      room = randomRoomId();
      lastSquelchOpen = false;
      reconnectDelay = 1000;

      ui.sessionIdle.hidden = true;
      ui.sessionLive.hidden = false;
      ui.stationName.disabled = true;
      setBadge(ui.sessionBadge, t('Live'), 'live');
      ui.startButton.textContent = t('Start station');
      updateAudioUi();
      void refreshDevices();
      await updateLink();
      setSessionState(
        t('Connecting…'),
        'linking',
        t('Registering the room with the signaling server.'),
      );
      openSignaling();
    } catch (error) {
      audio.stop();
      playback.stop();
      sessionActive = false;
      room = null;
      ui.startButton.disabled = false;
      ui.startButton.textContent = t('Start station');
      showStartError(friendlyMediaError(error, t('radio audio devices')));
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
        setSessionState(
          t('Signaling error'),
          'warn',
          t('Retrying the connection to the room.'),
        );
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
        setSessionState(t('Signaling unavailable'), 'warn', t('Retrying in a moment.'));
        scheduleReconnect();
      });
  }

  function handleSignalingLost(): void {
    if (!sessionActive) return;
    closeAllPeers();
    talkingId = null;
    streamKeyed = false;
    remotePtt = false;
    testPtt = false;
    stopVad();
    void syncKeying();
    setSessionState(
      t('Signaling lost'),
      'warn',
      t('Reconnecting the room; the client will retry automatically.'),
    );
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
        if (peers.size === 0) {
          setSessionState(t('Waiting for a client'), 'idle', t('Share the QR or link. The room is live.'));
        }
        break;
      case 'peer-joined':
        void startHostPeer(message.id);
        break;
      case 'signal':
        void handlePeerSignal(message.from, message.data);
        break;
      case 'peer-left':
        onGuestLeft(message.id, t('Client disconnected.'));
        break;
      case 'error':
        toast(t(message.message), 'error');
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

  function sendSignal(to: string, data: PeerSignal): void {
    try {
      signaling?.sendSignal(data, to);
    } catch {
      /* signaling will reconnect */
    }
  }

  function peerLabel(): string {
    return plural(peers.size, '1 client connected', '{n} clients connected');
  }

  function updateSessionForPeers(): void {
    if (!sessionActive) return;
    if (peers.size === 0) {
      setSessionState(t('Waiting for a client'), 'idle', t('Share the QR or link. The room is live.'));
    } else {
      setSessionState(peerLabel(), 'live', t('PTT is available to the connected clients.'));
    }
  }

  function sendTo(entry: StationPeer, payload: unknown): void {
    if (!entry.channel || entry.channel.readyState !== 'open') return;
    try {
      entry.channel.send(JSON.stringify(payload));
    } catch {
      /* socket closing */
    }
  }

  function attachPlayback(entry: StationPeer): void {
    if (!entry.roomStream) return;
    try {
      playback.attach(entry.roomStream);
    } catch (error) {
      toast(error instanceof Error ? error.message : t('Could not play the client audio.'), 'error');
    }
  }

  async function startHostPeer(id: string): Promise<void> {
    if (!sessionActive) return;
    closePeer(id);

    const mix = audio.createClientMix();
    if (!mix) {
      toast(t('Radio audio is not running.'), 'error');
      return;
    }

    let iceServers: RTCIceServer[] = [];
    try {
      iceServers = await loadIceServers();
    } catch {
      iceServers = [];
    }
    if (!sessionActive) {
      mix.close();
      return;
    }

    let entry: StationPeer;
    let link: PeerLink;
    const callbacks: PeerCallbacks = {
      onSignal: (signal) => {
        if (peers.get(id) !== entry) return;
        sendSignal(id, signal);
      },
      onRemoteStream: (stream) => {
        if (peers.get(id) !== entry) return;
        entry.roomStream = stream;
        // Every other client hears this one; the mic is silent unless it talks.
        for (const other of peers.values()) {
          if (other.id !== id) other.mix.addPeerStream(stream);
        }
        if (talkingId === id) attachPlayback(entry);
      },
      onDataChannel: (channel) => {
        if (peers.get(id) !== entry) return;
        wireDataChannel(entry, channel);
      },
      onState: (state) => handlePeerState(entry, state),
    };
    link = new PeerLink(iceServers, callbacks);
    entry = { id, link, channel: null, roomStream: null, mix, lossTimer: null };
    peers.set(id, entry);

    // The newcomer also hears everyone already connected.
    for (const other of peers.values()) {
      if (other.id !== id && other.roomStream) mix.addPeerStream(other.roomStream);
    }

    try {
      await link.startAsHost(mix.track);
    } catch (error) {
      if (peers.get(id) === entry) closePeer(id);
      toast(error instanceof Error ? error.message : t('WebRTC setup failed.'), 'error');
    }
    updateTestButton();
    updateSessionForPeers();
  }

  async function handlePeerSignal(from: unknown, data: unknown): Promise<void> {
    if (typeof from !== 'string') return;
    const entry = peers.get(from);
    if (!entry || !data || typeof data !== 'object') return;
    const signal = data as { kind?: unknown; sdp?: unknown; candidate?: unknown };
    if (signal.kind === 'answer' && typeof signal.sdp === 'string') {
      await entry.link.acceptAnswer(signal.sdp);
    } else if (signal.kind === 'candidate') {
      await entry.link.addRemoteCandidate(
        signal.candidate && typeof signal.candidate === 'object'
          ? (signal.candidate as RTCIceCandidateInit)
          : null,
      );
    }
  }

  function handlePeerState(entry: StationPeer, state: RTCPeerConnectionState): void {
    if (peers.get(entry.id) !== entry || !sessionActive) return;
    if (state === 'connected') {
      if (entry.lossTimer !== null) {
        window.clearTimeout(entry.lossTimer);
        entry.lossTimer = null;
      }
      updateTestButton();
      queueStatus();
      return;
    }
    if (state === 'failed' || state === 'disconnected' || state === 'closed') {
      schedulePeerLoss(entry, state === 'disconnected' ? 2200 : 500);
    }
  }

  function schedulePeerLoss(entry: StationPeer, delay: number): void {
    if (entry.lossTimer !== null) window.clearTimeout(entry.lossTimer);
    entry.lossTimer = window.setTimeout(() => {
      entry.lossTimer = null;
      if (peers.get(entry.id) !== entry || !sessionActive) return;
      if (entry.link.connectionState === 'connected') return;
      onGuestLeft(entry.id, t('Client connection lost.'));
    }, delay);
  }

  function closePeer(id: string): void {
    const entry = peers.get(id);
    if (!entry) return;
    peers.delete(id);
    if (entry.lossTimer !== null) window.clearTimeout(entry.lossTimer);
    entry.channel = null;
    entry.link.close();
    if (entry.roomStream) {
      for (const other of peers.values()) other.mix.removePeerStream(entry.roomStream);
    }
    entry.mix.close();
    if (talkingId === id) {
      talkingId = null;
      streamKeyed = false;
      remotePtt = false;
      stopVad();
      playback.setKeyed(false);
      audio.setKeyed(false);
      audio.setStreamMuted(false);
      playback.detach(true);
      void syncKeying();
    }
    updateTestButton();
    updateSessionForPeers();
  }

  function closeAllPeers(): void {
    for (const id of [...peers.keys()]) closePeer(id);
  }

  function onGuestLeft(id: string, detail: string): void {
    if (!sessionActive || ending) return;
    const wasTalking = talkingId === id;
    closePeer(id);
    if (wasTalking) {
      talkingId = null;
      streamKeyed = false;
      remotePtt = false;
      testPtt = false;
      stopVad();
      void syncKeying();
    }
    updatePttUi();
    if (peers.size === 0) setSessionState(t('Waiting for a client'), 'idle', detail);
    else setSessionState(peerLabel(), 'live', detail);
  }

  function wireDataChannel(entry: StationPeer, channel: RTCDataChannel): void {
    entry.channel = channel;
    channel.addEventListener('open', () => {
      if (peers.get(entry.id) !== entry || !sessionActive) return;
      updateTestButton();
      updatePttUi();
      sendStatusTo(entry);
      updateSessionForPeers();
    });
    channel.addEventListener('message', (event) => {
      if (peers.get(entry.id) !== entry || !sessionActive) return;
      void handleControlMessage(entry, event.data);
    });
    channel.addEventListener('close', () => {
      if (peers.get(entry.id) !== entry) return;
      onGuestLeft(entry.id, t('Client disconnected.'));
    });
    channel.addEventListener('error', () => undefined);
  }

  async function handleControlMessage(entry: StationPeer, raw: unknown): Promise<void> {
    if (typeof raw !== 'string') return;
    let message: { t?: unknown; on?: unknown };
    try {
      message = JSON.parse(raw) as { t?: unknown; on?: unknown };
    } catch {
      return;
    }
    if (message.t === 'hello') {
      sendStatusTo(entry);
      return;
    }
    if (message.t === 'ptt' && typeof message.on === 'boolean') {
      await handleRemotePtt(entry, message.on);
    }
  }

  async function handleRemotePtt(entry: StationPeer, on: boolean): Promise<void> {
    if (on) {
      if (talkingId !== null && talkingId !== entry.id) {
        sendTo(entry, {
          t: 'ptt-ack',
          on: true,
          ok: false,
          error: untranslated('Another client is transmitting.'),
        });
        return;
      }
      if (!serialReady) {
        sendTo(entry, {
          t: 'ptt-ack',
          on: true,
          ok: false,
          error: untranslated('Serial PTT is not connected on the station.'),
        });
        queueStatus();
        return;
      }
      talkingId = entry.id;
      remotePtt = true;
      if (testPtt) {
        // A local test and client PTT must not fight; client PTT wins.
        testPtt = false;
      }
      attachPlayback(entry);
      startVad();
      // Holding PTT forces the key immediately; the stream only extends it.
      void syncKeying();
      sendTo(entry, { t: 'ptt-ack', on: true, ok: true });
      updatePttUi();
      return;
    }
    // Release: unkey now only if nothing is still arriving. `streamKeyed` keeps
    // the key up while the delayed tail plays, then the VAD drops it.
    remotePtt = false;
    if (talkingId === entry.id) talkingId = null;
    void syncKeying();
    sendTo(entry, { t: 'ptt-ack', on: false, ok: true });
    updatePttUi();
  }

  function startVad(): void {
    if (vadTimer !== null) return;
    vadOnTicks = 0;
    vadOffTicks = 0;
    vadTimer = window.setInterval(vadTick, VAD_INTERVAL_MS);
  }

  function stopVad(): void {
    if (vadTimer !== null) {
      window.clearInterval(vadTimer);
      vadTimer = null;
    }
    vadOnTicks = 0;
    vadOffTicks = 0;
  }

  /** Key/unkey the radio from the inbound audio stream, not from the button. */
  function vadTick(): void {
    if (!sessionActive) {
      stopVad();
      return;
    }
    const db = playback.inputLevelDb();
    if (db >= VAD_ON_DB) {
      vadOffTicks = 0;
      vadOnTicks += 1;
    } else if (db <= VAD_OFF_DB) {
      vadOnTicks = 0;
      vadOffTicks += 1;
    }

    if (!streamKeyed && vadOnTicks >= VAD_ON_TICKS) {
      streamKeyed = true;
      void syncKeying();
    } else if (streamKeyed && vadOffTicks >= VAD_OFF_TICKS) {
      streamKeyed = false;
      void syncKeying();
    }

    if (!remotePtt && !streamKeyed && !testPtt) stopVad();
  }

  function syncKeying(): Promise<void> {
    keyingChain = keyingChain
      .then(async () => {
        const want = remotePtt || streamKeyed || testPtt;
        if (!serial.isOpen) {
          if (want) {
            talkingId = null;
            streamKeyed = false;
            remotePtt = false;
            testPtt = false;
            stopVad();
          }
          playback.setKeyed(false);
          audio.setKeyed(false);
          audio.setStreamMuted(false);
          updatePttUi();
          return;
        }
        try {
          await serial.key(want);
        } catch (error) {
          talkingId = null;
          streamKeyed = false;
          remotePtt = false;
          testPtt = false;
          stopVad();
          playback.setKeyed(false);
          audio.setKeyed(false);
          audio.setStreamMuted(false);
          if (!(error instanceof SerialReportedError)) {
            toast(error instanceof Error ? error.message : t('Serial PTT failed.'), 'error');
          }
          void serial.key(false).catch(() => undefined);
        }
        // `want` covers the forced press as well as the stream-held tail; using
        // only streamKeyed here meant the floor hold, playback gate and RX mute
        // stayed off for the silent start of every over.
        const keyed = serial.isKeyed && want;
        playback.setKeyed(keyed);
        audio.setKeyed(keyed);
        audio.setStreamMuted(keyed);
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
      const talker = talkingId ? peers.get(talkingId) : null;
      talkingId = null;
      streamKeyed = false;
      remotePtt = false;
      testPtt = false;
      stopVad();
      void syncKeying().then(() => {
        if (talker) sendTo(talker, { t: 'ptt-ack', on: false, ok: true, timedOut: true });
        toast(t('TX time limit reached — PTT released.'), 'info');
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
      ui.pttTitle.textContent = t('Transmitting');
      ui.pttSub.textContent = remotePtt
        ? t('Radio keyed from the client.')
        : streamKeyed
          ? t('Holding key: client audio still arriving.')
          : t('Radio keyed by local test.');
    } else if (connected) {
      ui.pttTitle.textContent = t('Standby');
      ui.pttSub.textContent =
        peers.size > 0
          ? t('{clients}. PTT available.', { clients: peerLabel() })
          : t('Serial PTT ready. Waiting for a client.');
    } else {
      ui.pttTitle.textContent = t('PTT unavailable');
      ui.pttSub.textContent = t('Connect serial PTT to enable the radio key.');
    }
  }

  function updateTestButton(): void {
    const clientLinked = peers.size > 0;
    const enabled = serial.isOpen && serialReady && !clientLinked && !ending;
    ui.testButton.disabled = !enabled;
    ui.testButton.textContent = clientLinked ? t('PTT controlled by client') : t('Hold to test PTT');
  }

  function updateSerialUi(): void {
    const connected = serial.isOpen;
    if (connected && serialReady) {
      setBadge(ui.serialBadge, serial.isKeyed ? t('Keyed') : t('Ready'), 'live');
    } else if (connected || serialFault) {
      setBadge(ui.serialBadge, t('Error'), 'error');
    } else {
      setBadge(ui.serialBadge, t('Off'), 'neutral');
    }
    ui.serialButton.textContent = connected ? t('Disconnect serial PTT') : t('Connect serial PTT');
    ui.serialButton.classList.toggle('btn-primary', !connected);
    ui.serialButton.disabled = !SerialPtt.supported;
    ui.baud.disabled = connected;
    ui.lineRts.disabled = connected;
    ui.lineDtr.disabled = connected;
    ui.invert.disabled = connected;
    ui.changePort.disabled = !SerialPtt.supported;
    if (connected) {
      ui.serialInfo.textContent = `${serial.label} · ${t('{baud} baud', { baud: serial.currentSettings.baudRate })} · ${
        serial.currentSettings.rts ? 'RTS' : ''
      }${serial.currentSettings.rts && serial.currentSettings.dtr ? ' + ' : ''}${
        serial.currentSettings.dtr ? 'DTR' : ''
      }${serial.currentSettings.invert ? ` · ${t('active low')}` : ''}`;
    }
    updateTestButton();
    updatePttUi();
  }

  function handleSerialStatus(status: SerialStatus): void {
    serialReady = status.state === 'connected';
    serialFault = status.state === 'error';
    if (status.state === 'connecting') {
      ui.serialButton.disabled = true;
      ui.serialButton.textContent = t('Connecting…');
      setBadge(ui.serialBadge, t('Opening'), 'warn');
      ui.serialInfo.textContent = t('Opening the selected serial port…');
    } else if (status.state === 'connected') {
      ui.serialButton.disabled = false;
      if (status.portLabel) {
        ui.serialInfo.textContent = t('{port} connected.', { port: status.portLabel });
      }
      updateSerialUi();
    } else if (status.state === 'error') {
      serialReady = false;
      ui.serialButton.disabled = false;
      ui.serialInfo.textContent = status.error || t('Serial PTT error.');
      if (status.error) toast(status.error, 'error');
      updateSerialUi();
    } else {
      setBadge(ui.serialBadge, t('Off'), 'neutral');
      ui.serialInfo.textContent = t('RTS/DTR keying only — no CAT, no Hamlib, no data commands.');
      updateSerialUi();
    }

    if (!serialReady && (remotePtt || testPtt || streamKeyed)) {
      remotePtt = false;
      streamKeyed = false;
      testPtt = false;
      stopVad();
      playback.setKeyed(false);
      audio.setKeyed(false);
      audio.setStreamMuted(false);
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
      toast(t('Select at least one control line (RTS or DTR).'), 'error');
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
      toast(error instanceof Error ? error.message : t('Could not update serial settings.'), 'error');
      return;
    }

    ui.serialButton.disabled = true;
    try {
      await serial.connect(preferPicker);
    } catch (error) {
      if (!(error instanceof SerialReportedError)) {
        toast(error instanceof Error ? error.message : t('Could not connect serial PTT.'), 'error');
      }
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
    if (ui.testButton.disabled || peers.size > 0) return;
    if (testPtt) return;
    testPtt = true;
    void syncKeying();
  }

  function queueStatus(): void {
    if (peers.size === 0 || statusTimer !== null) return;
    statusTimer = window.setTimeout(() => {
      statusTimer = null;
      sendStatusNow();
    }, STATUS_THROTTLE_MS);
  }

  function statusPayload(): StationStatusPayload {
    return {
      t: 'status',
      name: stationName(),
      serialReady: serial.isOpen && serialReady,
      serialState: serialReady ? 'connected' : serial.isOpen ? 'error' : 'disconnected',
      keyed: serial.isKeyed,
      squelchOpen: lastSquelchOpen,
      squelchEnabled: lastMeter?.enabled ?? squelchSettings.enabled,
      txTimeoutMs: MAX_TX_MS,
    };
  }

  function sendStatusTo(entry: StationPeer): void {
    sendTo(entry, statusPayload());
  }

  function sendStatusNow(): void {
    for (const entry of peers.values()) sendStatusTo(entry);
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
    clearWatchdog();
    stopVad();
    talkingId = null;
    streamKeyed = false;
    remotePtt = false;
    testPtt = false;

    closeAllPeers();
    try {
      signaling?.sendLeave();
    } catch {
      /* ignore */
    }
    signaling?.close();
    signaling = null;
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
    ui.startButton.textContent = t('Start station');
    setBadge(ui.sessionBadge, t('Off air'), 'neutral');
    setSessionState(t('Waiting for a client'), 'idle', t('Share the QR or link. The room is live.'));
    setBadge(ui.squelchPill, '—', 'neutral');
    setMeter(ui.inputFill, 0);
    setMeter(ui.txFill, 0);
    ui.inputDb.textContent = '—';
    ui.floorDb.textContent = '—';
    ui.thresholdDb.textContent = '—';
    ui.snrDb.textContent = '—';
    ui.flatness.textContent = '—';
    ui.txDb.textContent = '—';
    ui.txLatency.textContent = '—';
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
  ui.timingOpen.addEventListener('click', () => ui.timingDialog.showModal());
  ui.timingClose.addEventListener('click', () => ui.timingDialog.close());
  ui.timingDialog.addEventListener('click', (event) => {
    if (event.target === ui.timingDialog) ui.timingDialog.close();
  });
  for (const closer of ui.timingDialog.querySelectorAll<HTMLButtonElement>('[data-close-timing]')) {
    closer.addEventListener('click', () => ui.timingDialog.close());
  }
  ui.copyButton.addEventListener('click', () => {
    const text = ui.clientUrl.textContent?.trim();
    if (text) void copyText(text);
  });
  ui.stationName.addEventListener('change', saveName);

  function setLinkBaseError(message: string): void {
    ui.linkBaseError.textContent = message;
    ui.linkBaseError.hidden = !message;
    if (message) ui.linkBase.setAttribute('aria-invalid', 'true');
    else ui.linkBase.removeAttribute('aria-invalid');
  }

  ui.linkBase.addEventListener('change', () => {
    const raw = ui.linkBase.value.trim();
    setLinkBaseError(
      raw && !normalizeBaseUrl(raw) ? t('Enter an http(s) base URL, or leave it empty for this origin.') : '',
    );
  });
  ui.saveBase.addEventListener('click', () => {
    const raw = ui.linkBase.value.trim();
    if (!raw) {
      setLinkBaseError('');
      storedBase = '';
      saveSetting('station.baseUrl', '');
    } else {
      const normalized = normalizeBaseUrl(raw);
      if (!normalized) {
        setLinkBaseError(t('Enter an http(s) base URL, or leave it empty for this origin.'));
        ui.linkBase.focus();
        return;
      }
      setLinkBaseError('');
      storedBase = normalized;
      ui.linkBase.value = normalized;
      saveSetting('station.baseUrl', normalized);
    }
    void updateLink();
    toast(t('Link base updated.'), 'success');
  });

  ui.inputHighpass.addEventListener('input', () => {
    inputFilters.highpassHz = Number(ui.inputHighpass.value);
    applyInputFilterChange();
  });
  ui.inputLowpass.addEventListener('input', () => {
    inputFilters.lowpassHz = Number(ui.inputLowpass.value);
    applyInputFilterChange();
  });

  ui.squelchEnabled.addEventListener('change', () => {
    squelchSettings.enabled = ui.squelchEnabled.checked;
    applySquelchControls();
    handleSquelchChanged();
  });
  ui.squelchMode.addEventListener('change', () => {
    const mode = ui.squelchMode.value;
    squelchSettings.mode = mode === 'manual' ? 'manual' : mode === 'inverse' ? 'inverse' : 'auto';
    applySquelchControls();
    handleSquelchChanged();
  });
  ui.threshold.addEventListener('input', () => {
    const value = Number(ui.threshold.value);
    if (squelchSettings.mode === 'auto') squelchSettings.autoThresholdDb = value;
    else if (squelchSettings.mode === 'inverse') squelchSettings.inverseThresholdDb = value;
    else squelchSettings.manualThresholdDb = value;
    ui.thresholdOut.textContent =
      squelchSettings.mode === 'auto'
        ? `+${formatDecimal(value, 1)} dB`
        : `${formatDecimal(value, 1)} dBFS`;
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
    toast(t('Relearning the noise floor from the current input.'), 'info');
  });
  ui.relearnSeconds.addEventListener('change', () => {
    squelchSettings.relearnSeconds = Number(ui.relearnSeconds.value) || 0;
    applyRelearnControls();
    handleSquelchChanged();
  });
  ui.flatnessRelearn.addEventListener('input', () => {
    const percent = Number(ui.flatnessRelearn.value);
    squelchSettings.flatnessRelearn = percent / 100;
    ui.flatnessOut.textContent = percent > 0 ? `${percent}%` : t('off');
    handleSquelchChanged();
  });
  ui.pttHold.addEventListener('change', () => {
    squelchSettings.pttHoldSeconds = Number(ui.pttHold.value) || 0;
    applyRelearnControls();
    handleSquelchChanged();
  });
  ui.lookahead.addEventListener('change', () => {
    squelchSettings.lookaheadMs = Number(ui.lookahead.value) || 0;
    applyRelearnControls();
    handleSquelchChanged();
  });
  ui.openLookahead.addEventListener('change', () => {
    squelchSettings.openLookaheadMs = Number(ui.openLookahead.value) || 0;
    applyRelearnControls();
    handleSquelchChanged();
  });
  ui.pttPreRoll.addEventListener('change', () => {
    pttPreRollMs = snapPttPreRollMs(Number(ui.pttPreRoll.value));
    ui.pttPreRoll.value = String(pttPreRollMs);
    playback.setPreRollMs(pttPreRollMs);
    saveSetting('station.pttPreRollMs', pttPreRollMs);
  });

  ui.inputSelect.addEventListener('change', () => {
    storedInput = ui.inputSelect.value;
    saveSetting('station.inputId', storedInput);
    if (!audio.isRunning) return;
    void audio
      .setInput(storedInput)
      .then(() => toast(t('Radio input switched.'), 'success'))
      .catch((error) => toast(friendlyMediaError(error, t('radio input')), 'error'));
  });
  ui.outputSelect.addEventListener('change', () => {
    storedOutput = ui.outputSelect.value;
    saveSetting('station.outputId', storedOutput);
    if (!playback.isReady) return;
    void playback.setOutputDevice(storedOutput).then((ok) => {
      if (!ok) toast(t('Could not route the radio output to that device.'), 'error');
    });
  });
  ui.monitor.addEventListener('change', () => {
    const on = ui.monitor.checked;
    saveSetting('station.monitor', on);
    audio.setMonitor(on);
  });
  audio.setMonitor(storedMonitor);

  ui.bitrateSelect.addEventListener('change', () => {
    const kbps = setOpusBitrateKbps(Number(ui.bitrateSelect.value));
    ui.bitrateSelect.value = String(kbps);
    toast(t('Station bitrate capped at {kbps} kbps; applies to the next client connection.', { kbps }), 'info');
  });
  ui.dtxToggle.addEventListener('change', () => {
    setOpusDtxEnabled(ui.dtxToggle.checked);
    toast(t('DTX updated; applies on the next connection.'), 'info');
  });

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
    closeAllPeers();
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
    if (latencyTimer !== null) window.clearInterval(latencyTimer);
    stopVad();
    clearWatchdog();
    closeAllPeers();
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
