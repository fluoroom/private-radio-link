import {
  NoiseDetector,
  SquelchController,
  gateRampSeconds,
  type SquelchSettings,
  type SquelchSnapshot,
} from './squelch';
import { t } from '../i18n';
import { RemoteAudioPrimer } from './remote-audio';
import { VOICE_SAMPLE_RATE, createVoiceAudioContext } from './context';
import {
  DEFAULT_PTT_PRE_ROLL_MS,
  PTT_PRE_ROLL_MAX_MS,
  effectiveLookaheadMs,
  pttPreRollSeconds,
} from './timing';

export interface StationMeter extends SquelchSnapshot {
  flatness: number;
}

/** Per-client outbound mix: radio RX plus the other clients' microphones. */
export interface ClientMix {
  readonly track: MediaStreamTrack;
  addPeerStream(stream: MediaStream): void;
  removePeerStream(stream: MediaStream): void;
  close(): void;
}

export interface StationInputCallbacks {
  onMeter: (meter: StationMeter) => void;
  onError: (message: string) => void;
}

/** Band-pass applied to the raw receiver audio before squelch and encoding. */
export interface InputFilters {
  highpassHz: number;
  lowpassHz: number;
}

export const DEFAULT_INPUT_FILTERS: InputFilters = {
  highpassHz: 100,
  lowpassHz: 3500,
};

export const INPUT_FILTER_LIMITS = {
  highpassMin: 20,
  highpassMax: 500,
  lowpassMin: 1000,
  // Nyquist of the 24 kHz voice graph: anything above this would alias/filter away.
  lowpassMax: VOICE_SAMPLE_RATE / 2,
};

/**
 * Default look-ahead between the detector tap and the squelch gate, before the
 * user setting is applied. The gate takes a few tens of milliseconds to react;
 * this much audio is buffered so the onset is already inside the open gate.
 */
const DEFAULT_LOOKAHEAD_MS = 80;

export function friendlyMediaError(error: unknown, what = t('audio device')): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
        return t('Permission to use {what} was denied. Allow access and try again.', { what });
      case 'NotFoundError':
      case 'OverconstrainedError':
        return t('{what} was not found. Pick another device.', { what });
      case 'NotReadableError':
        return t('{what} is busy or unavailable in another application.', { what });
      case 'SecurityError':
        return t('Audio access needs a secure context (HTTPS or localhost).');
      default:
        return t('{what} error: {detail}', { what, detail: error.message || error.name });
    }
  }
  return error instanceof Error ? error.message : t('Could not access {what}.', { what });
}

async function listAudioDevices(): Promise<{ inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }> {
  if (!navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [] };
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      inputs: devices.filter((device) => device.kind === 'audioinput'),
      outputs: devices.filter((device) => device.kind === 'audiooutput'),
    };
  } catch {
    return { inputs: [], outputs: [] };
  }
}

export { listAudioDevices };

/**
 * Radio input graph: raw receiver audio → high-pass → low-pass → noise squelch
 * gate → limiter → outbound WebRTC track. Echo cancellation, AGC and noise
 * suppression are explicitly disabled because discriminator audio is not a
 * phone call. The band-pass trims rumble/hum and hiss before the squelch sees
 * it, so the threshold is computed on what is actually sent.
 */
export class StationInput {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private highpass: BiquadFilterNode | null = null;
  private lowpass: BiquadFilterNode | null = null;
  private lookahead: DelayNode | null = null;
  private gate: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private streamMute: GainNode | null = null;
  private streamMuted = false;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private monitorGain: GainNode | null = null;
  private detector: NoiseDetector | null = null;
  private controller: SquelchController;
  private callbacks: StationInputCallbacks;
  private timer: number | null = null;
  private keyed = false;
  private outboundTrack: MediaStreamTrack | null = null;
  private lastMeterAt = 0;
  private lastOpen: boolean | null = null;
  private currentInputId = '';
  private monitorOn = false;
  private filters: InputFilters = { ...DEFAULT_INPUT_FILTERS };

  constructor(settings: SquelchSettings, callbacks: StationInputCallbacks) {
    this.controller = new SquelchController(settings);
    this.callbacks = callbacks;
  }

  get isRunning(): boolean {
    return this.ctx !== null;
  }

  get track(): MediaStreamTrack | null {
    return this.outboundTrack;
  }

  get inputId(): string {
    return this.currentInputId;
  }

  resume(): void {
    void this.ctx?.resume().catch(() => undefined);
  }

  async start(
    inputId: string,
    settings: SquelchSettings,
    filters: InputFilters = DEFAULT_INPUT_FILTERS,
  ): Promise<MediaStreamTrack> {
    if (this.ctx) throw new Error('Station audio is already running.');

    this.controller = new SquelchController(settings);
    this.filters = { ...filters };
    const ctx = createVoiceAudioContext();
    this.ctx = ctx;
    try {
      await ctx.resume();
      const stream = await this.openStream(inputId);
      this.stream = stream;
      this.currentInputId = inputId;

      this.source = ctx.createMediaStreamSource(stream);
      this.highpass = ctx.createBiquadFilter();
      this.highpass.type = 'highpass';
      this.highpass.frequency.value = filters.highpassHz;
      this.highpass.Q.value = 0.707;

      this.lowpass = ctx.createBiquadFilter();
      this.lowpass.type = 'lowpass';
      this.lowpass.frequency.value = filters.lowpassHz;
      this.lowpass.Q.value = 0.707;

      this.lookahead = ctx.createDelay(0.5);
      this.lookahead.delayTime.value = settings.enabled
        ? (settings.lookaheadMs ?? DEFAULT_LOOKAHEAD_MS) / 1000
        : 0;

      this.gate = ctx.createGain();
      this.gate.gain.value = settings.enabled ? 0 : 1;

      this.limiter = ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -3;
      this.limiter.knee.value = 0;
      this.limiter.ratio.value = 20;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.12;

      // Rx stream to the clients; the local monitor taps the limiter directly,
      // so muting the stream while the station is keyed never silences the
      // operator's own monitor.
      this.streamMute = ctx.createGain();
      this.streamMute.gain.value = this.streamMuted ? 0 : 1;

      this.destination = ctx.createMediaStreamDestination();
      this.destination.channelCount = 1;
      this.destination.channelCountMode = 'explicit';

      this.monitorGain = ctx.createGain();
      this.monitorGain.gain.value = this.monitorOn ? 0.7 : 0;

      this.source.connect(this.highpass);
      this.highpass.connect(this.lowpass);
      // The detector taps before the delay, so the gate is already open by the
      // time the delayed onset reaches it.
      this.lowpass.connect(this.lookahead);
      this.lookahead.connect(this.gate);
      this.gate.connect(this.limiter);
      this.limiter.connect(this.streamMute);
      this.streamMute.connect(this.destination);
      this.limiter.connect(this.monitorGain);
      this.monitorGain.connect(ctx.destination);

      this.detector = new NoiseDetector(ctx, this.lowpass);

      this.outboundTrack = this.destination.stream.getAudioTracks()[0] ?? null;
      if (!this.outboundTrack) throw new Error('Could not create the outbound audio track.');
      this.outboundTrack.contentHint = 'speech';

      this.timer = window.setInterval(() => this.tick(), 20);
      return this.outboundTrack;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  async setInput(deviceId: string): Promise<void> {
    if (!this.ctx) throw new Error(t('Start the station before changing inputs.'));
    const stream = await this.openStream(deviceId);
    const source = this.ctx.createMediaStreamSource(stream);
    source.connect(this.highpass!);
    this.source?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.source = source;
    this.stream = stream;
    this.currentInputId = deviceId;
  }

  updateSquelch(settings: SquelchSettings): void {
    this.controller.setSettings(settings);
    this.applyLookahead();
    if (settings.enabled) {
      this.setGate(this.controller.isOpen);
    } else {
      this.setGate(true);
    }
  }

  /**
   * Station keyed state. Freezes noise-floor learning while the radio is
   * transmitting and for the configured hold after it unkeys.
   */
  setKeyed(on: boolean): void {
    this.keyed = on;
    this.controller.setKeyed(on, performance.now());
    this.applyLookahead();
  }

  /**
   * Mute the radio RX stream to clients while the station is keyed. The local
   * monitor is unaffected; never stream receiver audio during a transmission.
   */
  setStreamMuted(on: boolean): void {
    this.streamMuted = on;
    if (this.ctx && this.streamMute) {
      this.streamMute.gain.setTargetAtTime(on ? 0 : 1, this.ctx.currentTime, 0.01);
    }
  }

  /**
   * One outbound mix per client: the squelched radio RX (already muted while the
   * station is keyed) plus the other clients' microphone streams. Each peer gets
   * its own track, so clients can join and leave without renegotiation.
   */
  createClientMix(): ClientMix | null {
    if (!this.ctx || !this.streamMute) return null;
    const ctx = this.ctx;
    const radio = this.streamMute;
    const destination = ctx.createMediaStreamDestination();
    destination.channelCount = 1;
    destination.channelCountMode = 'explicit';
    radio.connect(destination);

    const roomGain = ctx.createGain();
    roomGain.connect(destination);
    const sources = new Map<MediaStream, MediaStreamAudioSourceNode>();
    const track = destination.stream.getAudioTracks()[0];
    if (!track) return null;

    return {
      track,
      addPeerStream: (stream) => {
        if (sources.has(stream)) return;
        try {
          const source = ctx.createMediaStreamSource(stream);
          source.connect(roomGain);
          sources.set(stream, source);
        } catch {
          /* a stream without an audio track cannot be mixed */
        }
      },
      removePeerStream: (stream) => {
        const source = sources.get(stream);
        if (!source) return;
        source.disconnect();
        sources.delete(stream);
      },
      close: () => {
        for (const source of sources.values()) source.disconnect();
        sources.clear();
        try {
          radio.disconnect(destination);
        } catch {
          /* already disconnected */
        }
        roomGain.disconnect();
        destination.disconnect();
        track.stop();
      },
    };
  }

  /** Live-update the receiver band-pass; safe before start (values are stored). */
  setInputFilters(filters: InputFilters): void {
    this.filters = { ...filters };
    if (!this.ctx || !this.highpass || !this.lowpass) return;
    const now = this.ctx.currentTime;
    this.highpass.frequency.setTargetAtTime(filters.highpassHz, now, 0.03);
    this.lowpass.frequency.setTargetAtTime(filters.lowpassHz, now, 0.03);
  }

  get inputFilters(): InputFilters {
    return { ...this.filters };
  }

  relearnFloor(): void {
    this.controller.resetFloor();
  }

  /**
   * Pick the look-ahead for the current station state: the keyed value while
   * PTT is held, the receiving value otherwise.
   */
  private applyLookahead(): void {
    if (!this.ctx) return;
    const settings = this.controller.getSettings();
    this.setLookahead(effectiveLookaheadMs(settings, this.keyed) / 1000);
  }

  /** Look-ahead in seconds; 0 bypasses the delay (and the added latency). */
  private setLookahead(seconds: number): void {
    if (!this.lookahead || !this.ctx) return;
    this.lookahead.delayTime.setTargetAtTime(
      Math.max(0, seconds),
      this.ctx.currentTime,
      0.01,
    );
  }

  setMonitor(on: boolean): void {
    this.monitorOn = on;
    if (this.monitorGain && this.ctx) {
      this.monitorGain.gain.setTargetAtTime(on ? 0.7 : 0, this.ctx.currentTime, 0.03);
    }
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    this.detector?.disconnect();
    this.detector = null;
    this.source?.disconnect();
    this.highpass?.disconnect();
    this.lowpass?.disconnect();
    this.lookahead?.disconnect();
    this.gate?.disconnect();
    this.limiter?.disconnect();
    this.streamMute?.disconnect();
    this.monitorGain?.disconnect();
    this.destination?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.outboundTrack?.stop();
    if (this.ctx) void this.ctx.close().catch(() => undefined);

    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.highpass = null;
    this.lowpass = null;
    this.lookahead = null;
    this.gate = null;
    this.limiter = null;
    this.streamMute = null;
    this.monitorGain = null;
    this.destination = null;
    this.outboundTrack = null;
    this.keyed = false;
    this.lastOpen = null;
  }

  private async openStream(deviceId: string): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(t('Audio input is not supported in this browser.'));
    }
    const audio: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 1 },
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    return navigator.mediaDevices.getUserMedia({ audio, video: false });
  }

  private tick(): void {
    if (!this.ctx || !this.detector || !this.gate) return;
    const now = performance.now();
    const reading = this.detector.read();
    const update = this.controller.update(reading.levelDb, now, reading.flatness);

    if (update.changed || this.lastOpen === null) {
      this.setGate(update.snapshot.open);
      this.lastOpen = update.snapshot.open;
    }

    if (now - this.lastMeterAt >= 100) {
      this.lastMeterAt = now;
      this.callbacks.onMeter({ ...update.snapshot, flatness: reading.flatness });
    }
  }

  private setGate(open: boolean): void {
    if (!this.ctx || !this.gate) return;
    const now = this.ctx.currentTime;
    const gain = this.gate.gain;
    const target = open ? 1 : 0;
    const ramp = gateRampSeconds(open, this.controller.getSettings());

    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(target, now + ramp);
  }
}

interface SinkableContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

/**
 * Guest → radio-TX playback on a separate audio context so the station can route
 * it to the radio's USB sound card independently of the local monitor speakers.
 */
export class StationPlayback {
  private ctx: SinkableContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private lookahead: DelayNode | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private inputData: Float32Array<ArrayBuffer> | null = null;
  private keyGate: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private remoteStream: MediaStream | null = null;
  private readonly tap = new RemoteAudioPrimer();
  private meterTimer: number | null = null;
  private timeData: Float32Array<ArrayBuffer> | null = null;
  private keyed = false;
  private preRollMs = DEFAULT_PTT_PRE_ROLL_MS;
  private outputId = '';
  private onLevel: (levelDb: number) => void;
  private onError: (message: string) => void;

  constructor(onLevel: (levelDb: number) => void, onError: (message: string) => void) {
    this.onLevel = onLevel;
    this.onError = onError;
  }

  get isReady(): boolean {
    return this.ctx !== null;
  }

  resume(): void {
    void this.ctx?.resume().catch(() => undefined);
  }

  /**
   * PTT/TX pre-roll in milliseconds. This is deliberately independent of the
   * RX squelch look-ahead: one delays client voice before the key gate, the
   * other delays receiver audio after the squelch detector.
   */
  setPreRollMs(ms: number): void {
    this.preRollMs = Math.min(
      PTT_PRE_ROLL_MAX_MS,
      Math.max(0, Number.isFinite(ms) ? ms : DEFAULT_PTT_PRE_ROLL_MS),
    );
    if (this.ctx && this.lookahead) {
      this.lookahead.delayTime.setTargetAtTime(
        pttPreRollSeconds(this.preRollMs),
        this.ctx.currentTime,
        0.01,
      );
    }
  }

  get preRollMsValue(): number {
    return this.preRollMs;
  }

  /** Must run inside a user gesture on the station page. */
  async prepare(outputId = ''): Promise<void> {
    if (!this.ctx) {
      // Native device rate: this graph only plays the client's voice to the
      // radio card, so resampling it to the 24 kHz voice rate buys nothing and
      // can add output buffering.
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.outputId = outputId;
      try {
        await this.ctx.resume();
      } catch {
        /* resumed again on PTT/attach */
      }
      if (outputId) await this.applySink(outputId);
    } else if (outputId && outputId !== this.outputId) {
      await this.setOutputDevice(outputId);
    }
  }

  async setOutputDevice(deviceId: string): Promise<boolean> {
    this.outputId = deviceId;
    if (!this.ctx) return true;
    return this.applySink(deviceId);
  }

  attach(stream: MediaStream): void {
    if (!this.ctx) {
      this.onError('Radio output audio is not ready. Restart the station.');
      return;
    }
    void this.ctx.resume().catch(() => undefined);
    // The remote stream is owned by the peer connection and may also be mixed
    // into other clients, so detaching must not stop its tracks.
    this.detach(false);
    this.remoteStream = stream;
    this.tap.attach(stream);

    this.source = this.ctx.createMediaStreamSource(stream);

    // Voice-activity tap: the keying decision uses the stream as it arrives,
    // before the pre-roll delay below.
    this.inputAnalyser = this.ctx.createAnalyser();
    this.inputAnalyser.fftSize = 1024;
    this.inputData = new Float32Array(this.inputAnalyser.fftSize);
    this.source.connect(this.inputAnalyser);

    // Pre-roll: the station keys the radio from this tap, so the configured
    // amount of client audio is buffered and played into an already-keyed radio.
    this.lookahead = this.ctx.createDelay(0.5);
    this.lookahead.delayTime.value = pttPreRollSeconds(this.preRollMs);

    this.keyGate = this.ctx.createGain();
    this.keyGate.gain.value = this.keyed ? 1 : 0;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.timeData = new Float32Array(this.analyser.fftSize);

    this.source.connect(this.lookahead);
    this.lookahead.connect(this.keyGate);
    this.keyGate.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);

    this.meterTimer = window.setInterval(() => this.readLevel(), 120);
  }

  /** RMS of the incoming client audio, before the pre-roll delay. */
  inputLevelDb(): number {
    if (!this.inputAnalyser || !this.inputData) return -100;
    this.inputAnalyser.getFloatTimeDomainData(this.inputData);
    let sum = 0;
    for (const sample of this.inputData) sum += sample * sample;
    const mean = sum / this.inputData.length;
    return mean > 1e-12 ? Math.max(-100, 10 * Math.log10(mean)) : -100;
  }

  /** Measured output latency of the radio TX context, in milliseconds. */
  latencyMs(): number | null {
    if (!this.ctx) return null;
    const seconds = this.ctx.outputLatency || this.ctx.baseLatency;
    return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : null;
  }

  setKeyed(on: boolean): void {
    this.keyed = on;
    if (this.ctx && this.keyGate) {
      this.keyGate.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.01);
    }
  }

  detach(stopTracks = false): void {
    if (this.meterTimer !== null) {
      window.clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
    this.tap.detach();
    this.source?.disconnect();
    this.lookahead?.disconnect();
    this.inputAnalyser?.disconnect();
    this.keyGate?.disconnect();
    this.analyser?.disconnect();
    if (stopTracks) this.remoteStream?.getTracks().forEach((track) => track.stop());
    this.source = null;
    this.lookahead = null;
    this.inputAnalyser = null;
    this.inputData = null;
    this.keyGate = null;
    this.analyser = null;
    this.remoteStream = null;
    this.onLevel(-100);
  }

  stop(): void {
    this.detach(true);
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
    this.keyed = false;
  }

  private async applySink(deviceId: string): Promise<boolean> {
    if (!this.ctx) return true;
    if (typeof this.ctx.setSinkId !== 'function') {
      this.onError('This browser cannot select an audio output device.');
      return false;
    }
    try {
      await this.ctx.setSinkId(deviceId || 'default');
      return true;
    } catch {
      this.onError('Could not route radio output to that device.');
      return false;
    }
  }

  private readLevel(): void {
    if (!this.analyser || !this.timeData) return;
    this.analyser.getFloatTimeDomainData(this.timeData);
    let sum = 0;
    for (const sample of this.timeData) sum += sample * sample;
    const mean = sum / this.timeData.length;
    const db = mean > 1e-12 ? 10 * Math.log10(mean) : -100;
    this.onLevel(Math.max(-100, db));
  }
}
