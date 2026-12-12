import { el, must } from '../lib/dom';
import { dbToPercent, formatDuration } from '../lib/format';
import { icon } from '../lib/icons';
import { clientPath } from '../lib/router';
import { loadSetting, saveSetting } from '../lib/storage';
import { toast } from '../lib/toast';
import { keepScreenAwake } from '../lib/wake-lock';
import { cameraErrorMessage, startQrScanner, type QrScannerHandle } from '../lib/qr-scan';
import { brand } from '../ui/chrome';
import { themeSwitch } from '../ui/theme-switch';
import {
  ClientAudio,
} from '../lib/audio/client-audio';
import {
  DEFAULT_FILTER,
  DEFAULT_MIC_GAIN,
  DEFAULT_VOLUME,
  FILTER_PRESETS,
  type FilterId,
} from '../lib/audio/constants';
import { friendlyMediaError, listAudioDevices } from '../lib/audio/station-audio';
import {
  OPUS_BITRATE_OPTIONS_KBPS,
  getOpusBitrateKbps,
  setOpusBitrateKbps,
} from '../lib/audio/bitrate';
import { PeerLink, loadIceServers, type PeerCallbacks, type PeerSignal } from '../lib/peer';
import { SignalClient, signalingUrl, type ServerMessage } from '../lib/signaling';

const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_RECONNECT_ATTEMPTS = 12;
const OFFER_TIMEOUT_MS = 15_000;
const PTT_ACK_TIMEOUT_MS = 4_000;

type ClientState = 'idle' | 'joining' | 'linking' | 'live' | 'reconnecting' | 'error';


function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function extractRoom(input: string): string | null {
  const trimmed = input.trim();
  if (ROOM_RE.test(trimmed)) return trimmed;
  try {
    const fromQuery = new URL(trimmed, window.location.origin).searchParams.get('room');
    if (fromQuery && ROOM_RE.test(fromQuery)) return fromQuery;
  } catch {
    /* not a URL; try the path regex below */
  }
  const match = /\/(?:c|client)\/([A-Za-z0-9_-]{16,64})(?:[/?#]|$)/.exec(trimmed);
  return match ? match[1]! : null;
}

function clampSetting(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function renderLinkEntry(root: HTMLElement, error = '', prefill = ''): () => void {
  document.title = 'Client — Private Radio Link';
  document.body.className = 'page-client page-client-entry';

  const video = el('video', { id: 'scan-video', class: 'scan-video' });
  video.muted = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('autoplay', '');
  const scanStatus = el('p', { id: 'scan-status', class: 'scan-status' }, [
    'Point the camera at the QR on the station screen.',
  ]);
  const scanButton = el('button', { id: 'scan-start', class: 'btn btn-ghost', type: 'button' }, [
    'Use camera',
  ]);
  const scanCard = el('div', { id: 'scan-card', class: 'scan-card' }, [
    el('div', { class: 'scan-frame' }, [video, el('div', { class: 'scan-reticle' })]),
    scanStatus,
    scanButton,
  ]);

  const input = el('input', {
    id: 'link-input',
    type: 'text',
    inputmode: 'url',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'https://radio.example.com/c/…',
    value: prefill,
  });
  const errorNode = el('p', { class: 'form-error', hidden: !error }, [error]);
  const form = el('form', { class: 'link-form' }, [
    input,
    el('button', { class: 'btn btn-primary', type: 'submit' }, ['Open link']),
  ]);

  let scanner: QrScannerHandle | null = null;
  let starting = false;
  let retryTimer: number | null = null;

  function handleScan(text: string): void {
    const room = extractRoom(text);
    if (room) {
      window.location.href = clientPath(room);
      return;
    }
    scanStatus.textContent = 'That QR is not a Private Radio Link link.';
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void startScan();
    }, 900);
  }

  async function startScan(): Promise<void> {
    if (starting || scanner) return;
    starting = true;
    scanButton.disabled = true;
    scanStatus.textContent = 'Starting the camera…';
    try {
      scanner = await startQrScanner(video, handleScan);
      scanCard.classList.add('is-live');
      scanStatus.textContent = 'Point the camera at the QR on the station screen.';
      scanButton.hidden = true;
    } catch (cameraError) {
      scanStatus.textContent = cameraErrorMessage(cameraError);
      scanButton.hidden = false;
      scanButton.disabled = false;
    } finally {
      starting = false;
    }
  }

  scanButton.addEventListener('click', () => void startScan());

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const room = extractRoom(input.value);
    if (!room) {
      errorNode.textContent = 'That does not look like a Private Radio Link client URL. Paste the full link or scan the QR.';
      errorNode.hidden = false;
      input.focus();
      return;
    }
    window.location.href = clientPath(room);
  });

  const page = el('div', { class: 'site-shell client-shell' }, [
    el('header', { class: 'client-topbar' }, [
      brand(true),
      el('div', { class: 'topbar-right' }, [
        themeSwitch(),
        el('a', { class: 'topbar-link', href: '/' }, ['Home']),
      ]),
    ]),
    el('main', { class: 'join-main' }, [
      el('div', { class: 'join-card' }, [
        el('div', { class: 'join-mark' }, [icon('link')]),
        el('p', { class: 'eyebrow', text: 'CLIENT MODE' }),
        el('h1', {}, ['Scan the station QR']),
        el('p', { class: 'join-copy' }, [
          'Point the camera at the QR shown in Station mode. Links contain a private one-time room.',
        ]),
        scanCard,
        el('div', { class: 'scan-divider' }, [el('span', {}, ['or paste the link'])]),
        form,
        errorNode,
        el('p', { class: 'hint' }, [
          'The phone needs HTTPS for camera and microphone access. Audio connects directly between browsers; this server only relays signaling.',
        ]),
        el('a', { class: 'text-link', href: '/' }, ['Back to mode chooser']),
      ]),
    ]),
  ]);

  root.append(page);
  // Camera is the default path; the link form stays right below it.
  void startScan();
  return () => {
    scanner?.stop();
    if (retryTimer !== null) window.clearTimeout(retryTimer);
  };
}

export function mountClient(root: HTMLElement, roomParam: string | null): () => void {
  if (!roomParam) return renderLinkEntry(root);

  const room = roomParam.trim();
  if (!ROOM_RE.test(room)) {
    return renderLinkEntry(
      root,
      'This client link is malformed or incomplete. Ask the station for a fresh QR code.',
      window.location.href,
    );
  }

  document.title = 'Client — Private Radio Link';
  document.body.className = 'page-client';

  let volume = clampSetting(loadSetting<unknown>('client.volume', DEFAULT_VOLUME), 0, 100, DEFAULT_VOLUME);
  let micGain = clampSetting(loadSetting<unknown>('client.micGain', DEFAULT_MIC_GAIN), 0, 200, DEFAULT_MIC_GAIN);
  const storedFilter = loadSetting<string>('client.filter', DEFAULT_FILTER);
  let filter: FilterId = FILTER_PRESETS.some((preset) => preset.id === storedFilter)
    ? (storedFilter as FilterId)
    : DEFAULT_FILTER;
  let nrEnabled = loadSetting<boolean>('client.nr', false);
  let micId = loadSetting<string>('client.micId', '');
  let outputId = loadSetting<string>('client.outputId', '');

  let state: ClientState = 'idle';
  let stationName = 'Station';
  let serialReady = false;
  let stationKeyed = false;
  let squelchOpen = false;
  let transmitting = false;
  let txStartedAt = 0;
  let controlShown = false;
  let manualClose = false;
  let reconnectActive = false;
  let reconnectAttempts = 0;
  let cleaned = false;

  let signaling: SignalClient | null = null;
  let peer: PeerLink | null = null;
  let dataChannel: RTCDataChannel | null = null;
  let earlyCandidates: RTCIceCandidateInit[] = [];

  let txTimer: number | null = null;
  let txAckTimer: number | null = null;
  let offerTimer: number | null = null;
  let reconnectTimer: number | null = null;
  let pathTimer: number | null = null;
  let releaseWake: (() => void) | null = null;

  const page = el('div', { class: 'site-shell client-shell' }, [
    buildTopbar(),
    buildJoinScreen(),
    buildControlScreen(),
    buildSettingsDialog(),
  ]);
  root.append(page);

  const $ = <T extends Element>(selector: string): T => must<T>(page, selector);
  const ui = {
    connectionPill: $<HTMLElement>('#connection-pill'),
    connectionText: $<HTMLElement>('#connection-text'),
    settingsButton: $<HTMLButtonElement>('#settings-btn'),
    joinScreen: $<HTMLElement>('#join-screen'),
    joinTitle: $<HTMLElement>('#join-title'),
    joinStatus: $<HTMLElement>('#join-status'),
    joinError: $<HTMLElement>('#join-error'),
    connectButton: $<HTMLButtonElement>('#connect-btn'),
    controlScreen: $<HTMLElement>('#control-screen'),
    stationName: $<HTMLElement>('#client-station-name'),
    radioDot: $<HTMLElement>('#radio-dot'),
    radioLabel: $<HTMLElement>('#radio-label'),
    signalChip: $<HTMLElement>('#signal-chip'),
    connType: $<HTMLElement>('#conn-type'),
    pttWrap: $<HTMLElement>('#ptt-wrap'),
    pttButton: $<HTMLButtonElement>('#ptt-button'),
    pttLabel: $<HTMLElement>('#ptt-label'),
    pttTimer: $<HTMLElement>('#ptt-timer'),
    pttHint: $<HTMLElement>('#ptt-hint'),
    volume: $<HTMLInputElement>('#volume-slider'),
    volumeOut: $<HTMLOutputElement>('#volume-out'),
    micGain: $<HTMLInputElement>('#mic-gain-slider'),
    micGainOut: $<HTMLOutputElement>('#mic-gain-out'),
    filterChips: $<HTMLElement>('#filter-chips'),
    nrToggle: $<HTMLInputElement>('#nr-toggle'),
    dialog: $<HTMLDialogElement>('#settings-dialog'),
    micSelect: $<HTMLSelectElement>('#mic-select'),
    outputSelect: $<HTMLSelectElement>('#output-select'),
    bitrateSelect: $<HTMLSelectElement>('#bitrate-select'),
    outputNote: $<HTMLElement>('#output-note'),
    pathValue: $<HTMLElement>('#path-value'),
    dialogStation: $<HTMLElement>('#dialog-station'),
    dialogClose: $<HTMLButtonElement>('#settings-close'),
    disconnectButton: $<HTMLButtonElement>('#disconnect-btn'),
  };

  const audio = new ClientAudio(handleRxLevel);
  audio.setVolume(volume);
  audio.setMicGain(micGain);
  audio.setFilter(filter);
  audio.setNrEnabled(nrEnabled);

  applyControlUi();
  updatePttUi();
  updateRadioUi();
  setConnection('Not connected', 'idle');
  renderFilterChips();
  refreshDeviceSelects();

  function buildTopbar(): HTMLElement {
    return el('header', { class: 'client-topbar' }, [
      brand(true),
      el('div', { class: 'topbar-right' }, [
        el('span', { id: 'connection-pill', class: 'connection-pill state-idle' }, [
          el('span', { class: 'dot' }),
          el('span', { id: 'connection-text' }, ['Not connected']),
        ]),
        el('button', {
          id: 'settings-btn',
          class: 'icon-btn',
          type: 'button',
          attrs: { 'aria-label': 'Audio settings', title: 'Audio settings' },
          hidden: true,
        }, [icon('gear')]),
      ]),
    ]);
  }

  function buildJoinScreen(): HTMLElement {
    return el('main', { id: 'join-screen', class: 'join-main' }, [
      el('div', { class: 'join-card' }, [
        el('div', { class: 'join-mark' }, [icon('radio')]),
        el('p', { class: 'eyebrow', text: 'PRIVATE RADIO LINK' }),
        el('h1', { id: 'join-title' }, ['Connect to station']),
        el('p', { class: 'join-copy' }, [
          'One private room, one station, peer-to-peer audio. Your microphone is requested when you connect and stays muted until you hold PTT.',
        ]),
        el('div', { class: 'join-room' }, [icon('link'), el('span', {}, ['Peer-to-peer audio · secret room link'])]),
        el('button', { id: 'connect-btn', class: 'btn btn-primary btn-block btn-lg', type: 'button' }, [
          'Connect',
        ]),
        el('p', { id: 'join-status', class: 'join-status' }, ['Tap connect to request microphone access.']),
        el('p', { id: 'join-error', class: 'form-error', hidden: true }),
        el('p', { class: 'hint join-hint' }, [
          'Best in Chrome, Edge, Firefox or Safari over HTTPS. Headphones reduce acoustic feedback.',
        ]),
        el('div', { class: 'theme-row' }, [
          el('span', { class: 'theme-label' }, ['THEME']),
          themeSwitch(),
        ]),
      ]),
    ]);
  }

  function buildControlScreen(): HTMLElement {
    return el('main', { id: 'control-screen', class: 'client-main', hidden: true }, [
      el('section', { class: 'station-strip' }, [
        el('div', { class: 'station-ident' }, [
          el('p', { class: 'label', text: 'CONNECTED TO' }),
          el('h1', { id: 'client-station-name' }, ['Station']),
          el('div', { class: 'radio-state' }, [
            el('span', { id: 'radio-dot', class: 'dot dot-muted' }),
            el('span', { id: 'radio-label' }, ['Waiting for radio status…']),
            el('span', { id: 'signal-chip', class: 'signal-chip', hidden: true }, ['SIGNAL']),
          ]),
        ]),
        el('span', { id: 'conn-type', class: 'conn-type' }, ['—']),
      ]),
      el('section', { class: 'ptt-zone' }, [
        el('div', { id: 'ptt-wrap', class: 'ptt-wrap', style: { '--level': '0%' } }, [
          el('div', { class: 'ptt-ring', attrs: { 'aria-hidden': 'true' } }),
          el('button', {
            id: 'ptt-button',
            class: 'ptt-button',
            type: 'button',
            disabled: true,
            attrs: { 'aria-pressed': 'false' },
          }, [
            el('span', { class: 'ptt-icon' }, [icon('mic')]),
            el('span', { id: 'ptt-label', class: 'ptt-label' }, ['Connect first']),
            el('span', { id: 'ptt-timer', class: 'ptt-timer', hidden: true }, ['0:00']),
          ]),
        ]),
        el('p', { id: 'ptt-hint', class: 'ptt-hint' }, ['Connect to a station to start.']),
      ]),
      el('section', { class: 'controls-card' }, [
        el('div', { class: 'slider-row' }, [
          el('div', { class: 'slider-head' }, [
            el('span', { class: 'slider-name' }, [icon('volume'), 'Volume']),
            el('output', { id: 'volume-out' }, ['75']),
          ]),
          el('input', {
            id: 'volume-slider',
            class: 'range',
            type: 'range',
            min: '0',
            max: '100',
            step: '1',
            value: String(volume),
            attrs: { 'aria-label': 'Receive volume' },
          }),
        ]),
        el('div', { class: 'slider-row' }, [
          el('div', { class: 'slider-head' }, [
            el('span', { class: 'slider-name' }, [icon('slider'), 'Mic gain']),
            el('output', { id: 'mic-gain-out' }, ['100%']),
          ]),
          el('input', {
            id: 'mic-gain-slider',
            class: 'range',
            type: 'range',
            min: '0',
            max: '200',
            step: '5',
            value: String(micGain),
            attrs: { 'aria-label': 'Microphone gain' },
          }),
        ]),
        el('div', { class: 'filter-row' }, [
          el('div', { class: 'filter-head' }, [
            el('span', { class: 'slider-name' }, [icon('wave'), 'Filter']),
          ]),
          el('div', { id: 'filter-chips', class: 'filter-chips', attrs: { role: 'group', 'aria-label': 'Receive filter' } }),
          el('label', { class: 'nr-switch', attrs: { title: 'Noise reduction expander' } }, [
            el('input', { id: 'nr-toggle', type: 'checkbox', checked: nrEnabled }),
            el('span', { class: 'nr-track' }),
            el('span', { text: 'NR' }),
          ]),
        ]),
      ]),
    ]);
  }

  function buildSettingsDialog(): HTMLDialogElement {
    return el('dialog', { id: 'settings-dialog', class: 'settings-dialog' }, [
      el('div', { class: 'dialog-head' }, [
        el('div', {}, [
          el('p', { class: 'panel-kicker', text: 'AUDIO' }),
          el('h2', {}, ['Client settings']),
        ]),
        el('button', {
          id: 'settings-close',
          class: 'icon-btn',
          type: 'button',
          attrs: { 'aria-label': 'Close settings' },
        }, [icon('x')]),
      ]),
      el('div', { class: 'dialog-body' }, [
        el('label', { class: 'field' }, [
          el('span', {}, ['Microphone']),
          el('select', { id: 'mic-select' }, [el('option', { value: '' }, ['System default'])]),
        ]),
        el('label', { class: 'field' }, [
          el('span', {}, ['Speaker / headphones']),
          el('select', { id: 'output-select' }, [el('option', { value: '' }, ['System default'])]),
        ]),
        el('p', { id: 'output-note', class: 'hint', hidden: true }, [
          'This browser does not support choosing an output device; audio uses the system route.',
        ]),
        el('label', { class: 'field' }, [
          el('span', {}, ['Uplink bitrate']),
          el('select', { id: 'bitrate-select' }, OPUS_BITRATE_OPTIONS_KBPS.map((kbps) =>
            el('option', { value: String(kbps) }, [`${kbps} kbps`]),
          )),
        ]),
        el('p', { class: 'hint' }, [
          'Opus bitrate cap for your microphone; it applies on the next connect. The stream clock stays 48 kHz.',
        ]),
        el('div', { class: 'field theme-field' }, [
          el('span', {}, ['Theme']),
          themeSwitch(),
        ]),
        el('div', { class: 'settings-facts' }, [
          el('div', {}, [el('span', { text: 'Station' }), el('strong', { id: 'dialog-station' }, ['—'])]),
          el('div', {}, [el('span', { text: 'Media path' }), el('strong', { id: 'path-value' }, ['Checking…'])]),
          el('div', {}, [el('span', { text: 'Server' }), el('strong', {}, ['Signaling only'])]),
        ]),
        el('p', { class: 'hint' }, [
          'The microphone track is disabled whenever PTT is released. Filter and NR apply to received audio only.',
        ]),
      ]),
      el('div', { class: 'dialog-actions' }, [
        el('button', { id: 'disconnect-btn', class: 'btn btn-danger btn-sm', type: 'button' }, ['Disconnect']),
        el('button', { class: 'btn btn-ghost btn-sm', type: 'button', attrs: { 'data-close': 'true' } }, ['Done']),
      ]),
    ]);
  }

  function renderFilterChips(): void {
    ui.filterChips.replaceChildren(
      ...FILTER_PRESETS.map((preset) => {
        const button = el('button', {
          class: `filter-chip${preset.id === filter ? ' is-active' : ''}`,
          type: 'button',
          attrs: {
            'aria-pressed': String(preset.id === filter),
            title: preset.hint,
            'data-filter': preset.id,
          },
        }, [preset.label]);
        button.addEventListener('click', () => setFilter(preset.id));
        return button;
      }),
    );
  }

  function setFilter(next: FilterId): void {
    filter = next;
    audio.setFilter(next);
    saveSetting('client.filter', next);
    for (const chip of ui.filterChips.querySelectorAll<HTMLButtonElement>('.filter-chip')) {
      const active = chip.dataset.filter === next;
      chip.classList.toggle('is-active', active);
      chip.setAttribute('aria-pressed', String(active));
    }
  }

  function setNr(enabled: boolean): void {
    nrEnabled = enabled;
    audio.setNrEnabled(enabled);
    saveSetting('client.nr', enabled);
  }

  function applyControlUi(): void {
    ui.volume.value = String(volume);
    ui.volumeOut.textContent = String(volume);
    ui.micGain.value = String(micGain);
    ui.micGainOut.textContent = `${micGain}%`;
    ui.nrToggle.checked = nrEnabled;
    updateRange(ui.volume);
    updateRange(ui.micGain);
  }

  function updateRange(input: HTMLInputElement): void {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const value = Number(input.value);
    const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--range-fill', `${percent}%`);
  }

  function setConnection(text: string, tone: 'idle' | 'warn' | 'live' | 'error'): void {
    ui.connectionText.textContent = text;
    ui.connectionPill.className = `connection-pill state-${tone}`;
  }

  function showJoinScreen(show: boolean): void {
    ui.joinScreen.hidden = !show;
    ui.controlScreen.hidden = show;
    if (show) controlShown = false;
  }

  function setJoinStatus(text: string): void {
    ui.joinStatus.textContent = text;
  }

  function showJoinError(message: string): void {
    ui.joinError.textContent = message;
    ui.joinError.hidden = !message;
  }

  function setConnectingButton(connecting: boolean, label = 'Connect'): void {
    ui.connectButton.disabled = connecting;
    ui.connectButton.textContent = label;
  }

  function updateRadioUi(): void {
    if (state !== 'live') {
      ui.radioDot.className = 'dot dot-muted';
      ui.radioLabel.textContent = state === 'reconnecting' ? 'Reconnecting…' : 'Waiting for link…';
      ui.signalChip.hidden = true;
      return;
    }
    if (serialReady) {
      ui.radioDot.className = `dot ${stationKeyed ? 'dot-red' : 'dot-green'}`;
      ui.radioLabel.textContent = stationKeyed ? 'Radio transmitting' : 'Radio PTT ready';
    } else {
      ui.radioDot.className = 'dot dot-amber';
      ui.radioLabel.textContent = 'Radio PTT offline';
    }
    ui.signalChip.hidden = !squelchOpen;
  }

  function updatePttUi(): void {
    const live = state === 'live' && dataChannel?.readyState === 'open';
    const canTransmit = live && serialReady;
    ui.pttButton.disabled = !canTransmit && !transmitting;
    ui.pttButton.setAttribute('aria-pressed', String(transmitting));
    ui.pttWrap.classList.toggle('is-transmitting', transmitting);
    ui.pttWrap.classList.toggle('is-ready', canTransmit && !transmitting);

    if (transmitting) {
      ui.pttLabel.textContent = 'ON AIR';
      ui.pttHint.textContent = 'Release to listen.';
    } else if (state === 'live' && !serialReady) {
      ui.pttLabel.textContent = 'PTT offline';
      ui.pttHint.textContent = 'The station has not connected its serial PTT yet. Ask the operator to connect it.';
    } else if (live) {
      ui.pttLabel.textContent = 'Hold to talk';
      ui.pttHint.textContent = 'Hold the button to transmit. Release to listen.';
    } else if (state === 'reconnecting') {
      ui.pttLabel.textContent = 'Reconnecting';
      ui.pttHint.textContent = 'Trying to reach the station again…';
    } else if (state === 'linking' || state === 'joining') {
      ui.pttLabel.textContent = 'Linking…';
      ui.pttHint.textContent = 'Negotiating peer-to-peer audio.';
    } else {
      ui.pttLabel.textContent = 'Connect first';
      ui.pttHint.textContent = 'Connect to a station to start.';
    }
  }

  function handleRxLevel(db: number): void {
    const percent = dbToPercent(db, -70, 0);
    ui.pttWrap.style.setProperty('--level', `${percent.toFixed(1)}%`);
  }

  async function refreshDeviceSelects(): Promise<void> {
    const { inputs, outputs } = await listAudioDevices();
    const fill = (
      select: HTMLSelectElement,
      devices: MediaDeviceInfo[],
      selected: string,
      fallback: string,
    ): void => {
      select.replaceChildren(el('option', { value: '' }, [fallback]));
      for (const [index, device] of devices.entries()) {
        select.append(
          el('option', { value: device.deviceId }, [device.label || `Device ${index + 1}`]),
        );
      }
      select.value = devices.some((device) => device.deviceId === selected) ? selected : '';
    };

    fill(ui.micSelect, inputs, micId, 'System default microphone');
    const supportsOutput = audio.supportsOutputSelection;
    ui.outputSelect.disabled = !supportsOutput;
    ui.outputNote.hidden = supportsOutput;
    fill(ui.outputSelect, outputs, outputId, 'System default output');
    if (!supportsOutput) ui.outputSelect.value = '';
  }

  function chooseDevice(savedId: string, kind: MediaDeviceKind): Promise<string> {
    return (async () => {
      if (!savedId) return '';
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        return devices.some((device) => device.kind === kind && device.deviceId === savedId) ? savedId : '';
      } catch {
        return '';
      }
    })();
  }

  async function connect(): Promise<void> {
    if (state === 'joining' || state === 'linking' || state === 'live') return;
    manualClose = false;
    reconnectActive = false;
    reconnectAttempts = 0;
    showJoinError('');
    showJoinScreen(true);
    setConnectingButton(true, 'Connecting…');
    setJoinStatus('Requesting microphone access…');
    setConnection('Connecting', 'warn');

    try {
      if (!audio.isRunning) {
        const resolvedMic = await chooseDevice(micId, 'audioinput');
        const resolvedOutput = await chooseDevice(outputId, 'audiooutput');
        micId = resolvedMic;
        outputId = resolvedOutput;
        saveSetting('client.micId', micId);
        saveSetting('client.outputId', outputId);

        await audio.start(micId, outputId);
        audio.setVolume(volume);
        audio.setMicGain(micGain);
        audio.setFilter(filter);
        audio.setNrEnabled(nrEnabled);
        audio.setTransmitting(false);
      }
      state = 'joining';
      setJoinStatus('Contacting the station…');
      await refreshDeviceSelects();
      openSignaling(false);
    } catch (error) {
      audio.stop();
      state = 'error';
      setConnection('Offline', 'error');
      setJoinStatus('');
      setConnectingButton(false, 'Try again');
      showJoinError(friendlyMediaError(error, 'microphone'));
    }
  }

  function openSignaling(isReconnect: boolean): void {
    if (manualClose || cleaned) return;
    closeSignaling();
    clearOfferTimer();

    const client = new SignalClient(signalingUrl(), {
      onMessage: (message) => handleServerMessage(client, message, isReconnect),
      onClose: () => {
        if (signaling !== client || manualClose) return;
        signaling = null;
        if (isReconnect || reconnectActive) {
          beginReconnect('The signaling connection dropped.');
        } else if (state === 'joining' || state === 'idle') {
          failInitial('Could not stay connected to the signaling server. Try again.');
        } else {
          beginReconnect('The signaling connection dropped.');
        }
      },
      onError: () => undefined,
    });
    signaling = client;

    client
      .connect()
      .then(() => {
        if (signaling !== client || manualClose) return;
        client.sendJoin(room);
        setJoinStatus(isReconnect ? 'Rejoining the room…' : 'Waiting for the station to start audio…');
        if (state === 'joining') state = 'linking';
        startOfferTimer(isReconnect);
      })
      .catch(() => {
        if (signaling !== client || manualClose) return;
        signaling = null;
        if (isReconnect || reconnectActive) {
          beginReconnect('Could not reach the signaling server.');
        } else {
          failInitial('Could not reach the signaling server. Check the link and try again.');
        }
      });
  }

  function handleServerMessage(client: SignalClient, message: ServerMessage, isReconnect: boolean): void {
    if (signaling !== client) return;
    switch (message.t) {
      case 'joined':
        if (message.name) {
          stationName = message.name;
          ui.stationName.textContent = stationName;
          ui.dialogStation.textContent = stationName;
        }
        if (state === 'joining') state = 'linking';
        setJoinStatus('Linking peer-to-peer audio…');
        updatePttUi();
        startOfferTimer(isReconnect || reconnectActive);
        break;
      case 'signal':
        handlePeerSignal(message.data);
        break;
      case 'host-left':
        if (state === 'live' || state === 'linking' || state === 'joining') {
          beginReconnect('The station went offline.');
        }
        break;
      case 'peer-left':
        break;
      case 'error': {
        if (message.code === 'room-not-found') {
          if (reconnectActive) {
            beginReconnect('The room is not available yet.');
          } else {
            failInitial('This station link is offline or has expired. Ask the station for a fresh QR code.');
          }
        } else if (message.code === 'room-busy') {
          failInitial('Another client is already connected to this station.');
        } else if (state === 'live' || state === 'linking' || reconnectActive) {
          beginReconnect(message.message);
        } else {
          failInitial(message.message);
        }
        break;
      }
      case 'hosted':
        break;
      default:
        break;
    }
  }

  function handlePeerSignal(data: unknown): void {
    const signal = asRecord(data);
    if (!signal) return;
    if (signal.kind === 'offer' && typeof signal.sdp === 'string') {
      void acceptOffer(signal.sdp);
      return;
    }
    if (signal.kind === 'candidate') {
      const candidate = asRecord(signal.candidate);
      if (!candidate) return;
      const init = candidate as unknown as RTCIceCandidateInit;
      if (peer) void peer.addRemoteCandidate(init);
      else if (earlyCandidates.length < 30) earlyCandidates.push(init);
    }
  }

  async function acceptOffer(sdp: string): Promise<void> {
    clearOfferTimer();
    const track = audio.track;
    if (!track || !audio.isRunning) {
      failInitial('The microphone audio graph is not ready. Reconnect and try again.');
      return;
    }

    state = 'linking';
    updatePttUi();
    setJoinStatus('Starting peer-to-peer audio…');
    closePeer();

    let iceServers: RTCIceServer[] = [];
    try {
      iceServers = await loadIceServers();
    } catch {
      iceServers = [];
    }
    if (manualClose || cleaned) return;

    let link: PeerLink;
    const callbacks: PeerCallbacks = {
      onSignal: (signal: PeerSignal) => {
        try {
          signaling?.sendSignal(signal);
        } catch {
          /* reconnect path will catch it */
        }
      },
      onRemoteStream: (stream) => {
        if (peer !== link) return;
        try {
          audio.attachRemote(stream);
        } catch (error) {
          toast(error instanceof Error ? error.message : 'Could not play the station audio.', 'error');
        }
      },
      onDataChannel: (channel) => {
        if (peer !== link) return;
        wireDataChannel(channel);
      },
      onState: (connectionState) => {
        if (peer !== link) return;
        if (connectionState === 'failed') {
          beginReconnect('Peer-to-peer audio failed.');
        } else if (connectionState === 'disconnected') {
          window.setTimeout(() => {
            if (peer === link && state === 'live' && link.connectionState !== 'connected') {
              beginReconnect('Peer-to-peer audio disconnected.');
            }
          }, 2200);
        }
      },
    };

    link = new PeerLink(iceServers, callbacks);
    peer = link;

    try {
      await link.acceptOffer(sdp, track);
      for (const candidate of earlyCandidates.splice(0)) {
        await link.addRemoteCandidate(candidate);
      }
    } catch (error) {
      if (peer === link) closePeer();
      if (reconnectActive) beginReconnect('Could not establish peer-to-peer audio.');
      else failInitial(error instanceof Error ? error.message : 'Could not establish peer-to-peer audio.');
    }
  }

  function wireDataChannel(channel: RTCDataChannel): void {
    dataChannel = channel;
    channel.addEventListener('open', () => {
      if (dataChannel !== channel || manualClose) return;
      goLive();
    });
    channel.addEventListener('message', (event) => {
      if (dataChannel !== channel) return;
      handleDataMessage(event.data);
    });
    channel.addEventListener('close', () => {
      if (dataChannel !== channel) return;
      dataChannel = null;
      if (state === 'live' || state === 'linking') {
        beginReconnect('The peer connection closed.');
      }
      updatePttUi();
    });
  }

  function handleDataMessage(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let message: Record<string, unknown>;
    try {
      message = asRecord(JSON.parse(raw)) ?? {};
    } catch {
      return;
    }

    if (message.t === 'status') {
      if (typeof message.name === 'string' && message.name.trim()) {
        stationName = message.name.trim();
        ui.stationName.textContent = stationName;
        ui.dialogStation.textContent = stationName;
      }
      serialReady = message.serialReady === true;
      stationKeyed = message.keyed === true;
      squelchOpen = message.squelchOpen === true;
      updateRadioUi();
      updatePttUi();
      if (!serialReady && transmitting) {
        stopTransmitting('The station PTT went offline; transmission released.');
      }
      return;
    }

    if (message.t === 'ptt-ack') {
      if (message.on === true) {
        clearAckTimer();
        if (message.ok === false) {
          stopTransmitting(
            typeof message.error === 'string'
              ? message.error
              : 'The station could not key the radio.',
          );
        }
      } else if (message.timedOut === true) {
        stopTransmitting('The station released PTT: 3-minute time limit.');
      }
    }
  }

  function goLive(): void {
    const wasReconnect = reconnectActive || state === 'reconnecting';
    state = 'live';
    reconnectActive = false;
    reconnectAttempts = 0;
    serialReady = false;
    stationKeyed = false;
    squelchOpen = false;
    clearReconnectTimer();
    clearOfferTimer();
    setJoinStatus('');
    showJoinError('');
    showJoinScreen(false);
    controlShown = true;
    ui.settingsButton.hidden = false;
    setConnection('Linked', 'live');
    setConnectingButton(false, 'Connect');
    updateRadioUi();
    updatePttUi();
    audio.resume();
    sendData({ t: 'hello' });
    if (!releaseWake) releaseWake = keepScreenAwake();
    startPathPolling();
    if (wasReconnect) toast('Reconnected to the station.', 'success');
  }

  function beginReconnect(reason: string): void {
    if (manualClose || cleaned || state === 'error') return;
    if (reconnectTimer !== null) return;
    if (!reconnectActive) {
      reconnectActive = true;
      reconnectAttempts = 0;
      toast(reason, 'info');
    }
    state = 'reconnecting';
    stopTransmitting();
    clearAckTimer();
    clearOfferTimer();
    closePeer();
    closeSignaling();
    clearPathPolling();
    serialReady = false;
    stationKeyed = false;
    squelchOpen = false;
    if (releaseWake) {
      releaseWake();
      releaseWake = null;
    }
    setConnection('Reconnecting', 'warn');
    updateRadioUi();
    updatePttUi();
    if (!controlShown) {
      showJoinScreen(true);
      setJoinStatus('Connection lost. Reconnecting…');
    }
    scheduleReconnect();
  }

  function scheduleReconnect(): void {
    if (manualClose || cleaned) return;
    if (!reconnectActive) return;
    if (reconnectTimer !== null) return;
    reconnectAttempts += 1;
    if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
      failInitial('Could not reconnect. The station may have ended the session. Ask for a fresh link.');
      return;
    }
    const delay = Math.min(4000, 900 + reconnectAttempts * 300);
    if (!controlShown) setJoinStatus(`Reconnecting… attempt ${reconnectAttempts}`);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      if (manualClose || cleaned) return;
      openSignaling(true);
    }, delay);
  }

  function failInitial(message: string): void {
    manualClose = true;
    reconnectActive = false;
    state = 'error';
    stopTransmitting();
    clearTimers();
    closePeer();
    closeSignaling();
    audio.stop();
    if (releaseWake) {
      releaseWake();
      releaseWake = null;
    }
    ui.settingsButton.hidden = true;
    if (ui.dialog.open) ui.dialog.close();
    showJoinScreen(true);
    setConnectingButton(false, 'Try again');
    setConnection('Offline', 'error');
    setJoinStatus('');
    showJoinError(message);
    updateRadioUi();
    updatePttUi();
  }

  function closePeer(): void {
    const current = peer;
    peer = null;
    dataChannel = null;
    earlyCandidates = [];
    if (current) current.close();
  }

  function closeSignaling(): void {
    const current = signaling;
    signaling = null;
    current?.close();
  }

  function sendData(payload: unknown): boolean {
    if (!dataChannel || dataChannel.readyState !== 'open') return false;
    try {
      dataChannel.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function startTransmitting(): void {
    if (transmitting) return;
    if (state !== 'live' || !serialReady || dataChannel?.readyState !== 'open') {
      toast('The station radio is not ready for PTT.', 'error');
      return;
    }
    if (!audio.isRunning) {
      toast('Audio is not running. Reconnect and try again.', 'error');
      return;
    }

    transmitting = true;
    txStartedAt = Date.now();
    audio.setTransmitting(true);
    if (!sendData({ t: 'ptt', on: true })) {
      transmitting = false;
      audio.setTransmitting(false);
      updatePttUi();
      return;
    }

    if (navigator.vibrate) navigator.vibrate(14);
    ui.pttTimer.hidden = false;
    ui.pttTimer.textContent = '0:00';
    txTimer = window.setInterval(() => {
      ui.pttTimer.textContent = formatDuration(Date.now() - txStartedAt);
    }, 250);
    clearAckTimer();
    txAckTimer = window.setTimeout(() => {
      txAckTimer = null;
      if (transmitting) stopTransmitting('No PTT acknowledgement from the station; released.');
    }, PTT_ACK_TIMEOUT_MS);
    updatePttUi();
  }

  function stopTransmitting(reason?: string): void {
    if (!transmitting) {
      if (reason) toast(reason, 'info');
      return;
    }
    transmitting = false;
    audio.setTransmitting(false);
    sendData({ t: 'ptt', on: false });
    if (navigator.vibrate) navigator.vibrate(8);
    if (txTimer !== null) {
      window.clearInterval(txTimer);
      txTimer = null;
    }
    clearAckTimer();
    ui.pttTimer.hidden = true;
    ui.pttTimer.textContent = '0:00';
    updatePttUi();
    if (reason) {
      toast(reason, 'info');
    }
  }

  function clearAckTimer(): void {
    if (txAckTimer !== null) {
      window.clearTimeout(txAckTimer);
      txAckTimer = null;
    }
  }

  function startOfferTimer(isReconnect: boolean): void {
    clearOfferTimer();
    offerTimer = window.setTimeout(() => {
      offerTimer = null;
      if (state === 'live') return;
      if (isReconnect || reconnectActive) beginReconnect('The station did not answer in time.');
      else failInitial('The station did not start audio in time. Tap try again.');
    }, OFFER_TIMEOUT_MS);
  }

  function clearOfferTimer(): void {
    if (offerTimer !== null) {
      window.clearTimeout(offerTimer);
      offerTimer = null;
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearTimers(): void {
    clearReconnectTimer();
    clearOfferTimer();
    clearAckTimer();
    clearPathPolling();
    if (txTimer !== null) {
      window.clearInterval(txTimer);
      txTimer = null;
    }
  }

  function startPathPolling(): void {
    clearPathPolling();
    const poll = () => {
      if (!peer || state !== 'live') return;
      void peer.connectionPath().then((path) => {
        if (state !== 'live') return;
        ui.connType.textContent = path === 'direct' ? 'P2P' : path === 'relay' ? 'TURN' : '—';
        ui.pathValue.textContent =
          path === 'direct'
            ? 'Direct peer-to-peer'
            : path === 'relay'
              ? 'Relayed via TURN'
              : 'Checking…';
      });
    };
    poll();
    pathTimer = window.setInterval(poll, 5000);
  }

  function clearPathPolling(): void {
    if (pathTimer !== null) {
      window.clearInterval(pathTimer);
      pathTimer = null;
    }
    ui.connType.textContent = '—';
    ui.pathValue.textContent = 'Checking…';
  }

  async function openSettings(): Promise<void> {
    ui.dialogStation.textContent = stationName;
    await refreshDeviceSelects();
    if (!ui.dialog.open) ui.dialog.showModal();
  }

  async function disconnectClient(): Promise<void> {
    manualClose = true;
    reconnectActive = false;
    state = 'idle';
    stopTransmitting();
    clearTimers();
    closePeer();
    closeSignaling();
    audio.stop();
    if (releaseWake) {
      releaseWake();
      releaseWake = null;
    }
    ui.settingsButton.hidden = true;
    if (ui.dialog.open) ui.dialog.close();
    showJoinScreen(true);
    showJoinError('');
    setJoinStatus('Tap connect to request microphone access.');
    setConnection('Not connected', 'idle');
    setConnectingButton(false, 'Connect');
    updateRadioUi();
    updatePttUi();
  }

  // ---- UI events ----------------------------------------------------------

  ui.connectButton.addEventListener('click', () => void connect());
  ui.settingsButton.addEventListener('click', () => void openSettings());
  ui.dialogClose.addEventListener('click', () => ui.dialog.close());
  ui.dialog.addEventListener('click', (event) => {
    if (event.target === ui.dialog) ui.dialog.close();
  });
  for (const closer of ui.dialog.querySelectorAll<HTMLButtonElement>('[data-close]')) {
    closer.addEventListener('click', () => ui.dialog.close());
  }
  ui.disconnectButton.addEventListener('click', () => {
    ui.dialog.close();
    void disconnectClient();
  });

  ui.volume.addEventListener('input', () => {
    volume = Number(ui.volume.value);
    ui.volumeOut.textContent = String(volume);
    updateRange(ui.volume);
    audio.setVolume(volume);
    saveSetting('client.volume', volume);
  });
  ui.micGain.addEventListener('input', () => {
    micGain = Number(ui.micGain.value);
    ui.micGainOut.textContent = `${micGain}%`;
    updateRange(ui.micGain);
    audio.setMicGain(micGain);
    saveSetting('client.micGain', micGain);
  });
  ui.nrToggle.addEventListener('change', () => setNr(ui.nrToggle.checked));

  ui.bitrateSelect.value = String(getOpusBitrateKbps());
  ui.bitrateSelect.addEventListener('change', () => {
    const kbps = setOpusBitrateKbps(Number(ui.bitrateSelect.value));
    ui.bitrateSelect.value = String(kbps);
    toast(`Uplink bitrate capped at ${kbps} kbps; applied on the next connect.`, 'info');
  });

  ui.micSelect.addEventListener('change', () => {
    const next = ui.micSelect.value;
    void audio
      .switchMic(next)
      .then(() => {
        micId = next;
        saveSetting('client.micId', micId);
        toast('Microphone switched.', 'success');
      })
      .catch((error) => {
        ui.micSelect.value = micId;
        toast(friendlyMediaError(error, 'microphone'), 'error');
      });
  });

  ui.outputSelect.addEventListener('change', () => {
    const next = ui.outputSelect.value;
    void audio.setOutputDevice(next).then((result) => {
      if (result === 'ok') {
        outputId = next;
        saveSetting('client.outputId', outputId);
      } else if (result === 'unsupported') {
        ui.outputNote.hidden = false;
      } else {
        ui.outputSelect.value = outputId;
        toast('Could not switch the output device.', 'error');
      }
    });
  });

  // PTT: pointer, keyboard and safety releases.
  ui.pttButton.addEventListener('pointerdown', (event) => {
    if (ui.pttButton.disabled) return;
    event.preventDefault();
    ui.pttButton.focus({ preventScroll: true });
    try {
      ui.pttButton.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    startTransmitting();
  });
  ui.pttButton.addEventListener('pointerup', () => stopTransmitting());
  ui.pttButton.addEventListener('pointercancel', () => stopTransmitting());
  ui.pttButton.addEventListener('lostpointercapture', () => stopTransmitting());
  ui.pttButton.addEventListener('contextmenu', (event) => event.preventDefault());
  ui.pttButton.addEventListener('keydown', (event) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.repeat) startTransmitting();
  });
  ui.pttButton.addEventListener('keyup', (event) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      stopTransmitting();
    }
  });
  ui.pttButton.addEventListener('blur', () => stopTransmitting());

  const onVisibility = () => {
    if (document.visibilityState === 'hidden' && transmitting) {
      stopTransmitting('Microphone released while the page was hidden.');
    } else if (document.visibilityState === 'visible') {
      audio.resume();
    }
  };
  const onWindowBlur = () => {
    if (transmitting) stopTransmitting('Microphone released when the window lost focus.');
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    manualClose = true;
    stopTransmitting();
    clearTimers();
    closePeer();
    closeSignaling();
    audio.stop();
    if (releaseWake) {
      releaseWake();
      releaseWake = null;
    }
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('blur', onWindowBlur);
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('blur', onWindowBlur);

  return cleanup;
}
