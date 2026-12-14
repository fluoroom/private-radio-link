import { el, must } from '../lib/dom';
import { dbToPercent, formatDuration } from '../lib/format';
import { t } from '../lib/i18n';
import { icon } from '../lib/icons';
import { clientPath } from '../lib/router';
import { loadSetting, saveSetting } from '../lib/storage';
import { toast } from '../lib/toast';
import { keepScreenAwake } from '../lib/wake-lock';
import { cameraErrorMessage, startQrScanner, type QrScannerHandle } from '../lib/qr-scan';
import { brand, siteFooter, topbar } from '../ui/chrome';
import { languageSwitch } from '../ui/language-switch';
import { themeSwitch } from '../ui/theme-switch';
import { rangeField } from '../ui/controls';
import { ClientAudio } from '../lib/audio/client-audio';
import { DEFAULT_MIC_GAIN, DEFAULT_VOLUME } from '../lib/audio/constants';
import { friendlyMediaError, listAudioDevices } from '../lib/audio/station-audio';
import {
  OPUS_BITRATE_OPTIONS_KBPS,
  getOpusBitrateKbps,
  getOpusDtxEnabled,
  setOpusBitrateKbps,
  setOpusDtxEnabled,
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
  document.title = t('Client — Private Radio Link');
  document.body.className = 'page-client page-client-entry';

  const video = el('video', { id: 'scan-video', class: 'scan-video' });
  video.muted = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('autoplay', '');
  const scanStatus = el('p', { id: 'scan-status', class: 'scan-status' }, [
    t('Point the camera at the QR on the station screen.'),
  ]);
  const scanButton = el('button', { id: 'scan-start', class: 'btn', type: 'button' }, [t('Use camera')]);
  const scanCard = el('div', { id: 'scan-card', class: 'scan-card' }, [
    el('div', { class: 'scan-frame' }, [video, el('div', { class: 'scan-reticle', attrs: { 'aria-hidden': 'true' } })]),
    el('div', { class: 'scan-foot' }, [scanStatus, scanButton]),
  ]);

  const input = el('input', {
    id: 'link-input',
    type: 'text',
    inputmode: 'url',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'https://radio.example.com/c/…',
    value: prefill,
    attrs: { 'aria-describedby': 'link-error link-hint', 'aria-invalid': error ? 'true' : null },
  });
  const errorNode = el(
    'p',
    { id: 'link-error', class: 'field-error', hidden: !error, attrs: { role: 'alert' } },
    [error],
  );
  const form = el('form', { class: 'link-form', novalidate: true }, [
    el('label', { class: 'field-label', for: 'link-input', text: t('Client link or room code') }),
    el('div', { class: 'input-row' }, [
      input,
      el('button', { class: 'btn btn-primary', type: 'submit' }, [t('Open link')]),
    ]),
    errorNode,
  ]);

  const showError = (message: string) => {
    errorNode.textContent = message;
    errorNode.hidden = !message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  };
  input.addEventListener('input', () => {
    if (!errorNode.hidden) showError('');
  });

  let scanner: QrScannerHandle | null = null;
  let starting = false;
  let retryTimer: number | null = null;

  function handleScan(text: string): void {
    const room = extractRoom(text);
    if (room) {
      window.location.href = clientPath(room);
      return;
    }
    scanStatus.textContent = t('That QR is not a Private Radio Link link.');
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void startScan();
    }, 900);
  }

  async function startScan(): Promise<void> {
    if (starting || scanner) return;
    starting = true;
    scanButton.disabled = true;
    scanStatus.textContent = t('Starting the camera…');
    try {
      scanner = await startQrScanner(video, handleScan);
      scanCard.classList.add('is-live');
      scanStatus.textContent = t('Point the camera at the QR on the station screen.');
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
      showError(t('That does not look like a Private Radio Link client URL. Paste the full link or scan the QR.'));
      input.focus();
      return;
    }
    window.location.href = clientPath(room);
  });

  const page = el('div', { class: 'shell' }, [
    topbar([brand(true)], [languageSwitch(), themeSwitch()]),
    el('main', { class: 'join-main' }, [
      el('h1', {}, [t('Scan the station QR')]),
      el('p', { class: 'join-copy' }, [
        t('Point the camera at the QR shown in Station mode. Links contain a private one-time room.'),
      ]),
      scanCard,
      form,
      el('p', {
        id: 'link-hint',
        class: 'hint',
        text: t(
          'The phone needs HTTPS for camera and microphone access. Audio connects directly between browsers; this server only relays signaling.',
        ),
      }),
      el('a', { href: '/' }, [t('Back to the start page')]),
    ]),
    siteFooter(),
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
      t('This client link is malformed or incomplete. Ask the station for a fresh QR code.'),
      window.location.href,
    );
  }

  document.title = t('Client — Private Radio Link');
  document.body.className = 'page-client';

  let volume = clampSetting(loadSetting<unknown>('client.volume', DEFAULT_VOLUME), 0, 100, DEFAULT_VOLUME);
  let micGain = clampSetting(loadSetting<unknown>('client.micGain', DEFAULT_MIC_GAIN), 0, 200, DEFAULT_MIC_GAIN);
  let micId = loadSetting<string>('client.micId', '');
  let outputId = loadSetting<string>('client.outputId', '');

  let state: ClientState = 'idle';
  let stationName = t('Station');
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

  const page = el('div', { class: 'shell' }, [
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
    dialog: $<HTMLDialogElement>('#settings-dialog'),
    micSelect: $<HTMLSelectElement>('#mic-select'),
    outputSelect: $<HTMLSelectElement>('#output-select'),
    bitrateSelect: $<HTMLSelectElement>('#bitrate-select'),
    dtxToggle: $<HTMLInputElement>('#dtx-toggle'),
    outputNote: $<HTMLElement>('#output-note'),
    pathValue: $<HTMLElement>('#path-value'),
    dialogStation: $<HTMLElement>('#dialog-station'),
    dialogClose: $<HTMLButtonElement>('#settings-close'),
    disconnectButton: $<HTMLButtonElement>('#disconnect-btn'),
  };

  const audio = new ClientAudio(handleRxLevel);
  audio.setVolume(volume);
  audio.setMicGain(micGain);

  applyControlUi();
  updatePttUi();
  updateRadioUi();
  setConnection(t('Not connected'), 'idle');
  refreshDeviceSelects();

  function buildTopbar(): HTMLElement {
    return topbar([brand(true)], [
      el('span', {
        id: 'connection-pill',
        class: 'connection-pill state-idle',
        attrs: { role: 'status', 'aria-live': 'polite' },
      }, [
        el('span', { class: 'dot', attrs: { 'aria-hidden': 'true' } }),
        el('span', { id: 'connection-text' }, [t('Not connected')]),
      ]),
      el('button', {
        id: 'settings-btn',
        class: 'icon-btn',
        type: 'button',
        attrs: { 'aria-label': t('Audio settings'), title: t('Audio settings') },
        hidden: true,
      }, [icon('gear')]),
    ]);
  }

  function buildJoinScreen(): HTMLElement {
    return el('main', { id: 'join-screen', class: 'join-main' }, [
      el('h1', { id: 'join-title' }, [t('Connect to station')]),
      el('p', {
        class: 'join-copy',
        text: t(
          'Connecting asks for your microphone. It stays muted until you hold the talk button, and the audio goes directly between this browser and the station.',
        ),
      }),
      el('button', { id: 'connect-btn', class: 'btn btn-primary btn-block btn-lg', type: 'button' }, [t('Connect')]),
      el('p', { id: 'join-status', class: 'join-status', attrs: { role: 'status', 'aria-live': 'polite' } }, [
        t('Tap connect to request microphone access.'),
      ]),
      el('p', { id: 'join-error', class: 'form-error', hidden: true, attrs: { role: 'alert' } }),
      el('ul', { class: 'join-notes' }, [
        el('li', { text: t('Use headphones so the receiver audio does not feed back into your microphone.') }),
        el('li', { text: t('Works in current Chrome, Edge, Firefox and Safari over HTTPS.') }),
        el('li', { text: t('Keep this page in front while you talk. Switching away releases the talk button.') }),
      ]),
      el('div', { class: 'theme-row' }, [
        el('span', { text: t('Language') }),
        languageSwitch(),
        el('span', { text: t('Theme') }),
        themeSwitch(),
      ]),
    ]);
  }

  function buildControlScreen(): HTMLElement {
    return el('main', { id: 'control-screen', class: 'client-main', hidden: true }, [
      el('section', { class: 'station-strip', attrs: { 'aria-label': t('Station') } }, [
        el('div', { class: 'station-ident' }, [
          el('p', { class: 'label', text: t('Connected to') }),
          el('h1', { id: 'client-station-name' }, [t('Station')]),
          el('p', { class: 'radio-state' }, [
            el('span', { id: 'radio-dot', class: 'dot dot-muted', attrs: { 'aria-hidden': 'true' } }),
            el('span', { id: 'radio-label', attrs: { 'aria-live': 'polite' } }, [t('Waiting for radio status…')]),
          ]),
        ]),
        el('div', { class: 'station-flags' }, [
          el('span', { id: 'signal-chip', class: 'badge badge-live', hidden: true }, [
            el('span', { class: 'badge-dot', attrs: { 'aria-hidden': 'true' } }),
            el('span', { class: 'badge-text', text: t('Signal') }),
          ]),
          el('span', { id: 'conn-type', class: 'badge', attrs: { title: t('Media path') } }, ['—']),
        ]),
      ]),
      el('section', { class: 'ptt-zone', attrs: { 'aria-label': t('Push to talk') } }, [
        el('div', { id: 'ptt-wrap', class: 'ptt-wrap', style: { '--level': '0' } }, [
          el('div', { class: 'rx-row', attrs: { 'aria-hidden': 'true' } }, [
            el('span', { text: t('Receive') }),
            el('div', { class: 'meter' }, [el('div', { class: 'meter-fill' })]),
          ]),
          el('button', {
            id: 'ptt-button',
            class: 'ptt-button',
            type: 'button',
            disabled: true,
            attrs: { 'aria-pressed': 'false', 'aria-describedby': 'ptt-hint' },
          }, [
            el('span', { class: 'ptt-icon' }, [icon('mic')]),
            el('span', { id: 'ptt-label', class: 'ptt-label' }, [t('Connect first')]),
            el('span', { id: 'ptt-timer', class: 'ptt-timer', hidden: true }, ['0:00']),
          ]),
        ]),
        el('p', { id: 'ptt-hint', class: 'ptt-hint' }, [t('Connect to a station to start.')]),
      ]),
      el('section', { class: 'controls-card', attrs: { 'aria-label': t('Audio controls') } }, [
        rangeField({
          id: 'volume-slider',
          outputId: 'volume-out',
          label: t('Volume'),
          value: volume,
          display: String(volume),
          min: 0,
          max: 100,
          step: 1,
        }).field,
        rangeField({
          id: 'mic-gain-slider',
          outputId: 'mic-gain-out',
          label: t('Mic gain'),
          value: micGain,
          display: `${micGain}%`,
          min: 0,
          max: 200,
          step: 5,
        }).field,
      ]),
    ]);
  }

  function fact(label: string, id: string | undefined, value: string): HTMLElement {
    return el('div', {}, [el('dt', { text: label }), el('dd', { id, text: value })]);
  }

  function buildSettingsDialog(): HTMLDialogElement {
    return el('dialog', {
      id: 'settings-dialog',
      class: 'settings-dialog',
      attrs: { 'aria-labelledby': 'settings-title' },
    }, [
      el('div', { class: 'dialog-head' }, [
        el('h2', { id: 'settings-title', text: t('Audio settings') }),
        el('button', {
          id: 'settings-close',
          class: 'icon-btn',
          type: 'button',
          attrs: { 'aria-label': t('Close settings') },
        }, [icon('x')]),
      ]),
      el('div', { class: 'dialog-body' }, [
        el('label', { class: 'field' }, [
          el('span', { text: t('Microphone') }),
          el('select', { id: 'mic-select' }, [el('option', { value: '' }, [t('System default')])]),
        ]),
        el('label', { class: 'field' }, [
          el('span', { text: t('Speaker / headphones') }),
          el('select', { id: 'output-select' }, [el('option', { value: '' }, [t('System default')])]),
        ]),
        el('p', { id: 'output-note', class: 'hint', hidden: true }, [
          t('This browser does not support choosing an output device; audio uses the system route.'),
        ]),
        el('label', { class: 'field' }, [
          el('span', { text: t('Uplink bitrate') }),
          el(
            'select',
            { id: 'bitrate-select', attrs: { 'aria-describedby': 'bitrate-hint' } },
            OPUS_BITRATE_OPTIONS_KBPS.map((kbps) => el('option', { value: String(kbps) }, [`${kbps} kbps`])),
          ),
        ]),
        el('p', {
          id: 'bitrate-hint',
          class: 'hint',
          text: t('Opus bitrate cap for your microphone; it applies on the next connect. The stream clock stays 48 kHz.'),
        }),
        el('label', { class: 'switch' }, [
          el('input', { id: 'dtx-toggle', type: 'checkbox', attrs: { role: 'switch', 'aria-describedby': 'dtx-hint' } }),
          el('span', { class: 'switch-track', attrs: { 'aria-hidden': 'true' } }),
          el('span', { text: t('My DTX (silence suppression)') }),
        ]),
        el('p', {
          id: 'dtx-hint',
          class: 'hint',
          text: t('Stops sending voice frames during silence; applies on the next connection.'),
        }),
        el('div', { class: 'field-row' }, [
          el('div', { class: 'field' }, [el('span', { text: t('Language') }), languageSwitch()]),
          el('div', { class: 'field' }, [el('span', { text: t('Theme') }), themeSwitch()]),
        ]),
        el('dl', { class: 'facts' }, [
          fact(t('Station'), 'dialog-station', '—'),
          fact(t('Media path'), 'path-value', t('Checking…')),
          fact(t('Server'), undefined, t('Signaling only')),
        ]),
        el('p', { class: 'hint', text: t('The microphone track is disabled whenever PTT is released.') }),
      ]),
      el('div', { class: 'dialog-actions' }, [
        el('button', { id: 'disconnect-btn', class: 'btn btn-danger btn-sm', type: 'button' }, [t('Disconnect')]),
        el('button', { class: 'btn btn-primary btn-sm', type: 'button', attrs: { 'data-close': 'true' } }, [t('Done')]),
      ]),
    ]);
  }

  function applyControlUi(): void {
    ui.volume.value = String(volume);
    ui.volumeOut.textContent = String(volume);
    ui.micGain.value = String(micGain);
    ui.micGainOut.textContent = `${micGain}%`;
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

  function setConnectingButton(connecting: boolean, label = t('Connect')): void {
    ui.connectButton.disabled = connecting;
    ui.connectButton.textContent = label;
  }

  function updateRadioUi(): void {
    if (state !== 'live') {
      ui.radioDot.className = 'dot dot-muted';
      ui.radioLabel.textContent = state === 'reconnecting' ? t('Reconnecting…') : t('Waiting for link…');
      ui.signalChip.hidden = true;
      return;
    }
    if (serialReady) {
      ui.radioDot.className = `dot ${stationKeyed ? 'dot-red' : 'dot-green'}`;
      ui.radioLabel.textContent = stationKeyed ? t('Radio transmitting') : t('Radio PTT ready');
    } else {
      ui.radioDot.className = 'dot dot-amber';
      ui.radioLabel.textContent = t('Radio PTT offline');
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
      ui.pttLabel.textContent = t('ON AIR');
      ui.pttHint.textContent = t('Release to listen.');
    } else if (state === 'live' && !serialReady) {
      ui.pttLabel.textContent = t('PTT offline');
      ui.pttHint.textContent = t('The station has not connected its serial PTT yet. Ask the operator to connect it.');
    } else if (live) {
      ui.pttLabel.textContent = t('Hold to talk');
      ui.pttHint.textContent = t('Hold the button to transmit. Release to listen.');
    } else if (state === 'reconnecting') {
      ui.pttLabel.textContent = t('Reconnecting');
      ui.pttHint.textContent = t('Trying to reach the station again…');
    } else if (state === 'linking' || state === 'joining') {
      ui.pttLabel.textContent = t('Linking…');
      ui.pttHint.textContent = t('Negotiating peer-to-peer audio.');
    } else {
      ui.pttLabel.textContent = t('Connect first');
      ui.pttHint.textContent = t('Connect to a station to start.');
    }
  }

  function handleRxLevel(db: number): void {
    const percent = dbToPercent(db, -70, 0);
    ui.pttWrap.style.setProperty('--level', (percent / 100).toFixed(3));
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
          el('option', { value: device.deviceId }, [
            device.label || t('Device {n}', { n: index + 1 }),
          ]),
        );
      }
      select.value = devices.some((device) => device.deviceId === selected) ? selected : '';
    };

    fill(ui.micSelect, inputs, micId, t('System default microphone'));
    const supportsOutput = audio.supportsOutputSelection;
    ui.outputSelect.disabled = !supportsOutput;
    ui.outputNote.hidden = supportsOutput;
    fill(ui.outputSelect, outputs, outputId, t('System default output'));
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
    setConnectingButton(true, t('Connecting…'));
    setJoinStatus(t('Requesting microphone access…'));
    setConnection(t('Connecting'), 'warn');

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
        audio.setTransmitting(false);
      }
      state = 'joining';
      setJoinStatus(t('Contacting the station…'));
      await refreshDeviceSelects();
      openSignaling(false);
    } catch (error) {
      audio.stop();
      state = 'error';
      setConnection(t('Offline'), 'error');
      setJoinStatus('');
      setConnectingButton(false, t('Try again'));
      showJoinError(friendlyMediaError(error, t('microphone')));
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
          beginReconnect(t('The signaling connection dropped.'));
        } else if (state === 'joining' || state === 'idle') {
          failInitial(t('Could not stay connected to the signaling server. Try again.'));
        } else {
          beginReconnect(t('The signaling connection dropped.'));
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
        setJoinStatus(
          isReconnect ? t('Rejoining the room…') : t('Waiting for the station to start audio…'),
        );
        if (state === 'joining') state = 'linking';
        startOfferTimer(isReconnect);
      })
      .catch(() => {
        if (signaling !== client || manualClose) return;
        signaling = null;
        if (isReconnect || reconnectActive) {
          beginReconnect(t('Could not reach the signaling server.'));
        } else {
          failInitial(t('Could not reach the signaling server. Check the link and try again.'));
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
        setJoinStatus(t('Linking peer-to-peer audio…'));
        updatePttUi();
        startOfferTimer(isReconnect || reconnectActive);
        break;
      case 'signal':
        handlePeerSignal(message.data);
        break;
      case 'host-left':
        if (state === 'live' || state === 'linking' || state === 'joining') {
          beginReconnect(t('The station went offline.'));
        }
        break;
      case 'peer-left':
        break;
      case 'error': {
        if (message.code === 'room-not-found') {
          if (reconnectActive) {
            beginReconnect(t('The room is not available yet.'));
          } else {
            failInitial(t('This station link is offline or has expired. Ask the station for a fresh QR code.'));
          }
        } else if (message.code === 'room-busy') {
          failInitial(t('Another client is already connected to this station.'));
        } else if (state === 'live' || state === 'linking' || reconnectActive) {
          beginReconnect(t(message.message));
        } else {
          failInitial(t(message.message));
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
      failInitial(t('The microphone audio graph is not ready. Reconnect and try again.'));
      return;
    }

    state = 'linking';
    updatePttUi();
    setJoinStatus(t('Starting peer-to-peer audio…'));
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
          toast(error instanceof Error ? error.message : t('Could not play the station audio.'), 'error');
        }
      },
      onDataChannel: (channel) => {
        if (peer !== link) return;
        wireDataChannel(channel);
      },
      onState: (connectionState) => {
        if (peer !== link) return;
        if (connectionState === 'failed') {
          beginReconnect(t('Peer-to-peer audio failed.'));
        } else if (connectionState === 'disconnected') {
          window.setTimeout(() => {
            if (peer === link && state === 'live' && link.connectionState !== 'connected') {
              beginReconnect(t('Peer-to-peer audio disconnected.'));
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
      if (reconnectActive) beginReconnect(t('Could not establish peer-to-peer audio.'));
      else failInitial(error instanceof Error ? error.message : t('Could not establish peer-to-peer audio.'));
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
        beginReconnect(t('The peer connection closed.'));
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
        stopTransmitting(t('The station PTT went offline; transmission released.'));
      }
      return;
    }

    if (message.t === 'ptt-ack') {
      if (message.on === true) {
        clearAckTimer();
        if (message.ok === false) {
          stopTransmitting(
            typeof message.error === 'string'
              ? t(message.error)
              : t('The station could not key the radio.'),
          );
        }
      } else if (message.timedOut === true) {
        stopTransmitting(t('The station released PTT: 3-minute time limit.'));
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
    setConnection(t('Linked'), 'live');
    setConnectingButton(false, t('Connect'));
    updateRadioUi();
    updatePttUi();
    audio.resume();
    sendData({ t: 'hello' });
    if (!releaseWake) releaseWake = keepScreenAwake();
    startPathPolling();
    if (wasReconnect) toast(t('Reconnected to the station.'), 'success');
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
    setConnection(t('Reconnecting'), 'warn');
    updateRadioUi();
    updatePttUi();
    if (!controlShown) {
      showJoinScreen(true);
      setJoinStatus(t('Connection lost. Reconnecting…'));
    }
    scheduleReconnect();
  }

  function scheduleReconnect(): void {
    if (manualClose || cleaned) return;
    if (!reconnectActive) return;
    if (reconnectTimer !== null) return;
    reconnectAttempts += 1;
    if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
      failInitial(t('Could not reconnect. The station may have ended the session. Ask for a fresh link.'));
      return;
    }
    const delay = Math.min(4000, 900 + reconnectAttempts * 300);
    if (!controlShown) setJoinStatus(t('Reconnecting… attempt {n}', { n: reconnectAttempts }));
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
    setConnectingButton(false, t('Try again'));
    setConnection(t('Offline'), 'error');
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
      toast(t('The station radio is not ready for PTT.'), 'error');
      return;
    }
    if (!audio.isRunning) {
      toast(t('Audio is not running. Reconnect and try again.'), 'error');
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
      if (transmitting) stopTransmitting(t('No PTT acknowledgement from the station; released.'));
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
      if (isReconnect || reconnectActive) beginReconnect(t('The station did not answer in time.'));
      else failInitial(t('The station did not start audio in time. Tap try again.'));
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
        ui.connType.textContent = path === 'direct' ? t('Direct') : path === 'relay' ? t('Via TURN') : '—';
        ui.pathValue.textContent =
          path === 'direct'
            ? t('Direct peer-to-peer')
            : path === 'relay'
              ? t('Relayed via TURN')
              : t('Checking…');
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
    ui.pathValue.textContent = t('Checking…');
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
    setJoinStatus(t('Tap connect to request microphone access.'));
    setConnection(t('Not connected'), 'idle');
    setConnectingButton(false, t('Connect'));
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
    audio.setVolume(volume);
    saveSetting('client.volume', volume);
  });
  ui.micGain.addEventListener('input', () => {
    micGain = Number(ui.micGain.value);
    ui.micGainOut.textContent = `${micGain}%`;
    audio.setMicGain(micGain);
    saveSetting('client.micGain', micGain);
  });

  ui.bitrateSelect.value = String(getOpusBitrateKbps());
  ui.dtxToggle.checked = getOpusDtxEnabled();
  ui.bitrateSelect.addEventListener('change', () => {
    const kbps = setOpusBitrateKbps(Number(ui.bitrateSelect.value));
    ui.bitrateSelect.value = String(kbps);
    toast(t('Uplink bitrate capped at {kbps} kbps; applied on the next connect.', { kbps }), 'info');
  });
  ui.dtxToggle.addEventListener('change', () => {
    setOpusDtxEnabled(ui.dtxToggle.checked);
    toast(t('DTX updated; applies on the next connection.'), 'info');
  });

  ui.micSelect.addEventListener('change', () => {
    const next = ui.micSelect.value;
    void audio
      .switchMic(next)
      .then(() => {
        micId = next;
        saveSetting('client.micId', micId);
        toast(t('Microphone switched.'), 'success');
      })
      .catch((error) => {
        ui.micSelect.value = micId;
        toast(friendlyMediaError(error, t('microphone')), 'error');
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
        toast(t('Could not switch the output device.'), 'error');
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
      stopTransmitting(t('Microphone released while the page was hidden.'));
    } else if (document.visibilityState === 'visible') {
      audio.resume();
    }
  };
  const onWindowBlur = () => {
    if (transmitting) stopTransmitting(t('Microphone released when the window lost focus.'));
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
