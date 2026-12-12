import {
  NoiseDetector,
  SquelchController,
  gateRampSeconds,
  type SquelchSettings,
  type SquelchSnapshot,
} from './squelch';

export interface StationMeter extends SquelchSnapshot {
  flatness: number;
}

export interface StationInputCallbacks {
  onMeter: (meter: StationMeter) => void;
  onError: (message: string) => void;
}

export function friendlyMediaError(error: unknown, what = 'audio device'): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
        return `Permission to use the ${what} was denied. Allow microphone access and try again.`;
      case 'NotFoundError':
      case 'OverconstrainedError':
        return `The selected ${what} was not found. Pick another device.`;
      case 'NotReadableError':
        return `The ${what} is busy or unavailable in another application.`;
      case 'SecurityError':
        return 'Audio access needs a secure context (HTTPS or localhost).';
      default:
        return `${what} error: ${error.message || error.name}`;
    }
  }
  return error instanceof Error ? error.message : `Could not access the ${what}.`;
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
 * Radio input graph: raw receiver audio → high-pass → noise squelch gate →
 * limiter → outbound WebRTC track. Echo cancellation, AGC and noise suppression
 * are explicitly disabled because discriminator audio is not a phone call.
 */
export class StationInput {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private highpass: BiquadFilterNode | null = null;
  private gate: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private monitorGain: GainNode | null = null;
  private detector: NoiseDetector | null = null;
  private controller: SquelchController;
  private callbacks: StationInputCallbacks;
  private timer: number | null = null;
  private outboundTrack: MediaStreamTrack | null = null;
  private lastMeterAt = 0;
  private lastOpen: boolean | null = null;
  private currentInputId = '';
  private monitorOn = false;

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

  async start(inputId: string, settings: SquelchSettings): Promise<MediaStreamTrack> {
    if (this.ctx) throw new Error('Station audio is already running.');

    this.controller = new SquelchController(settings);
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    try {
      await ctx.resume();
      const stream = await this.openStream(inputId);
      this.stream = stream;
      this.currentInputId = inputId;

      this.source = ctx.createMediaStreamSource(stream);
      this.highpass = ctx.createBiquadFilter();
      this.highpass.type = 'highpass';
      this.highpass.frequency.value = 80;
      this.highpass.Q.value = 0.707;

      this.gate = ctx.createGain();
      this.gate.gain.value = settings.enabled ? 0 : 1;

      this.limiter = ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -3;
      this.limiter.knee.value = 0;
      this.limiter.ratio.value = 20;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.12;

      this.destination = ctx.createMediaStreamDestination();
      this.destination.channelCount = 1;
      this.destination.channelCountMode = 'explicit';

      this.monitorGain = ctx.createGain();
      this.monitorGain.gain.value = this.monitorOn ? 0.7 : 0;

      this.source.connect(this.highpass);
      this.highpass.connect(this.gate);
      this.gate.connect(this.limiter);
      this.limiter.connect(this.destination);
      this.limiter.connect(this.monitorGain);
      this.monitorGain.connect(ctx.destination);

      this.detector = new NoiseDetector(ctx, this.highpass);

      this.outboundTrack = this.destination.stream.getAudioTracks()[0] ?? null;
      if (!this.outboundTrack) throw new Error('Could not create the outbound audio track.');
      this.outboundTrack.contentHint = 'speech';

      this.timer = window.setInterval(() => this.tick(), 40);
      return this.outboundTrack;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  async setInput(deviceId: string): Promise<void> {
    if (!this.ctx) throw new Error('Start the station before changing inputs.');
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
    if (settings.enabled) {
      this.setGate(this.controller.isOpen);
    } else {
      this.setGate(true);
    }
  }

  relearnFloor(): void {
    this.controller.resetFloor();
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
    this.gate?.disconnect();
    this.limiter?.disconnect();
    this.monitorGain?.disconnect();
    this.destination?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.outboundTrack?.stop();
    if (this.ctx) void this.ctx.close().catch(() => undefined);

    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.highpass = null;
    this.gate = null;
    this.limiter = null;
    this.monitorGain = null;
    this.destination = null;
    this.outboundTrack = null;
    this.lastOpen = null;
  }

  private async openStream(deviceId: string): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Audio input is not supported in this browser.');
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
    const update = this.controller.update(reading.levelDb, now);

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
  private keyGate: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private remoteStream: MediaStream | null = null;
  private meterTimer: number | null = null;
  private timeData: Float32Array<ArrayBuffer> | null = null;
  private keyed = false;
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

  /** Must run inside a user gesture on the station page. */
  async prepare(outputId = ''): Promise<void> {
    if (!this.ctx) {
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
    this.detach(true);
    this.remoteStream = stream;

    this.source = this.ctx.createMediaStreamSource(stream);
    this.keyGate = this.ctx.createGain();
    this.keyGate.gain.value = this.keyed ? 1 : 0;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.timeData = new Float32Array(this.analyser.fftSize);

    this.source.connect(this.keyGate);
    this.keyGate.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);

    this.meterTimer = window.setInterval(() => this.readLevel(), 120);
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
    this.source?.disconnect();
    this.keyGate?.disconnect();
    this.analyser?.disconnect();
    if (stopTracks) this.remoteStream?.getTracks().forEach((track) => track.stop());
    this.source = null;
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
