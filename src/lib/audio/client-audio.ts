import {
  DEFAULT_FILTER,
  DEFAULT_MIC_GAIN,
  DEFAULT_VOLUME,
  FILTER_PRESETS,
  NR_CLOSED_DB,
  NR_FLOOR_GAIN,
  NR_OPEN_DB,
  filterPreset,
  type FilterId,
} from './constants';
import { RemoteAudioPrimer } from './remote-audio';

interface SinkableContext extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

/**
 * Client audio:
 *  - mic → high-pass → gain → limiter → MediaStreamDestination → WebRTC
 *  - remote radio → filters → NR expander → analyser → volume/limiter → output
 *
 * The mic track is muted except while PTT is held. The audio context is created
 * inside the Connect tap to satisfy mobile autoplay/gesture requirements.
 */
export class ClientAudio {
  private ctx: SinkableContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micHighpass: BiquadFilterNode | null = null;
  private micGainNode: GainNode | null = null;
  private micCompressor: DynamicsCompressorNode | null = null;
  private micDestination: MediaStreamAudioDestinationNode | null = null;
  private micTrack: MediaStreamTrack | null = null;

  private rxSource: MediaStreamAudioSourceNode | null = null;
  private rxStream: MediaStream | null = null;
  private readonly rxTap = new RemoteAudioPrimer();
  private rxHighpass: BiquadFilterNode | null = null;
  private rxLowpass: BiquadFilterNode | null = null;
  private rxNr: GainNode | null = null;
  private rxAnalyser: AnalyserNode | null = null;
  private rxVolume: GainNode | null = null;
  private rxLimiter: DynamicsCompressorNode | null = null;
  private rxMute: GainNode | null = null;
  private rxMuted = false;
  private meterTimer: number | null = null;
  private timeData: Float32Array<ArrayBuffer> | null = null;
  private lastNrTarget = 1;
  private smoothedLevel = -100;

  private volume = DEFAULT_VOLUME;
  private micGain = DEFAULT_MIC_GAIN;
  private filter: FilterId = DEFAULT_FILTER;
  private nrEnabled = false;
  private onLevel: (levelDb: number) => void;

  constructor(onLevel: (levelDb: number) => void) {
    this.onLevel = onLevel;
  }

  get isRunning(): boolean {
    return this.ctx !== null;
  }

  get track(): MediaStreamTrack | null {
    return this.micTrack;
  }

  get supportsOutputSelection(): boolean {
    return this.ctx ? typeof this.ctx.setSinkId === 'function' : 'setSinkId' in AudioContext.prototype;
  }

  resume(): void {
    void this.ctx?.resume().catch(() => undefined);
  }

  async start(micId = '', outputId = ''): Promise<MediaStreamTrack> {
    if (this.ctx) throw new Error('Client audio is already running.');

    // Native device rate: the phone already resamples for Opus, and a non-native
    // context adds a resampler stage on both the mic and the playback path.
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    try {
      await ctx.resume();

      const stream = await this.openMic(micId);
      this.micStream = stream;
      this.micSource = ctx.createMediaStreamSource(stream);

      this.micHighpass = ctx.createBiquadFilter();
      this.micHighpass.type = 'highpass';
      this.micHighpass.frequency.value = 100;
      this.micHighpass.Q.value = 0.707;

      this.micGainNode = ctx.createGain();
      this.micGainNode.gain.value = this.micGain / 100;

      this.micCompressor = ctx.createDynamicsCompressor();
      this.micCompressor.threshold.value = -6;
      this.micCompressor.knee.value = 3;
      this.micCompressor.ratio.value = 12;
      this.micCompressor.attack.value = 0.003;
      this.micCompressor.release.value = 0.15;

      this.micDestination = ctx.createMediaStreamDestination();
      this.micDestination.channelCount = 1;
      this.micDestination.channelCountMode = 'explicit';

      this.micSource.connect(this.micHighpass);
      this.micHighpass.connect(this.micGainNode);
      this.micGainNode.connect(this.micCompressor);
      this.micCompressor.connect(this.micDestination);

      this.micTrack = this.micDestination.stream.getAudioTracks()[0] ?? null;
      if (!this.micTrack) throw new Error('Could not create the microphone track.');
      this.micTrack.contentHint = 'speech';
      this.micTrack.enabled = false;

      if (outputId) await this.setOutputDevice(outputId);
      await ctx.resume();
      return this.micTrack;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  attachRemote(stream: MediaStream): void {
    if (!this.ctx) throw new Error('Connect before attaching remote audio.');
    void this.ctx.resume().catch(() => undefined);
    this.detachRemote(true);
    this.rxStream = stream;
    this.rxTap.attach(stream);
    this.rxSource = this.ctx.createMediaStreamSource(stream);

    this.rxHighpass = this.ctx.createBiquadFilter();
    this.rxHighpass.type = 'highpass';
    this.rxHighpass.frequency.value = 300;
    this.rxHighpass.Q.value = 0.707;

    this.rxLowpass = this.ctx.createBiquadFilter();
    this.rxLowpass.type = 'lowpass';
    this.rxLowpass.frequency.value = 3000;
    this.rxLowpass.Q.value = 0.707;

    this.rxAnalyser = this.ctx.createAnalyser();
    this.rxAnalyser.fftSize = 512;
    this.timeData = new Float32Array(this.rxAnalyser.fftSize);

    this.rxNr = this.ctx.createGain();
    this.rxNr.gain.value = this.nrEnabled ? NR_FLOOR_GAIN : 1;

    this.rxVolume = this.ctx.createGain();
    this.rxVolume.gain.value = this.volumeGain();

    this.rxLimiter = this.ctx.createDynamicsCompressor();
    this.rxLimiter.threshold.value = -2;
    this.rxLimiter.knee.value = 0;
    this.rxLimiter.ratio.value = 20;
    this.rxLimiter.attack.value = 0.002;
    this.rxLimiter.release.value = 0.1;

    // Hard mute for the whole receive chain while PTT is held. Not exposed as a
    // setting: hearing the link while transmitting feeds the phone's own audio
    // back into the microphone (and into the radio), so it is always muted.
    this.rxMute = this.ctx.createGain();
    this.rxMute.gain.value = this.rxMuted ? 0 : 1;

    this.rxSource.connect(this.rxHighpass);
    this.rxHighpass.connect(this.rxLowpass);
    this.rxLowpass.connect(this.rxAnalyser);
    this.rxAnalyser.connect(this.rxNr);
    this.rxNr.connect(this.rxVolume);
    this.rxVolume.connect(this.rxLimiter);
    this.rxLimiter.connect(this.rxMute);
    this.rxMute.connect(this.ctx.destination);

    this.applyFilter(this.filter);
    this.meterTimer = window.setInterval(() => this.tick(), 60);
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(100, Math.round(volume)));
    if (this.ctx && this.rxVolume) {
      this.rxVolume.gain.setTargetAtTime(this.volumeGain(), this.ctx.currentTime, 0.03);
    }
  }

  setMicGain(percent: number): void {
    this.micGain = Math.max(0, Math.min(200, Math.round(percent)));
    if (this.ctx && this.micGainNode) {
      this.micGainNode.gain.setTargetAtTime(this.micGain / 100, this.ctx.currentTime, 0.03);
    }
  }

  setFilter(id: FilterId): void {
    this.filter = id;
    this.applyFilter(id);
  }

  setNrEnabled(enabled: boolean): void {
    this.nrEnabled = enabled;
    if (this.ctx && this.rxNr) {
      this.rxNr.gain.setTargetAtTime(enabled ? this.lastNrTarget : 1, this.ctx.currentTime, 0.05);
    }
  }

  setTransmitting(on: boolean): void {
    if (this.micTrack) this.micTrack.enabled = on;
    // Always mute the receive chain while transmitting (not configurable).
    this.rxMuted = on;
    if (this.ctx && this.rxMute) {
      this.rxMute.gain.setTargetAtTime(on ? 0 : 1, this.ctx.currentTime, 0.01);
    }
    if (on) void this.ctx?.resume().catch(() => undefined);
  }

  async setOutputDevice(deviceId: string): Promise<'ok' | 'unsupported' | 'error'> {
    if (!this.ctx) return 'ok';
    if (typeof this.ctx.setSinkId !== 'function') return 'unsupported';
    try {
      await this.ctx.setSinkId(deviceId || 'default');
      return 'ok';
    } catch {
      return 'error';
    }
  }

  async switchMic(deviceId: string): Promise<void> {
    if (!this.ctx) throw new Error('Client audio is not running.');
    const stream = await this.openMic(deviceId);
    const source = this.ctx.createMediaStreamSource(stream);
    source.connect(this.micHighpass!);
    this.micSource?.disconnect();
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micSource = source;
    this.micStream = stream;
    if (this.micTrack) this.micTrack.enabled = false;
  }

  stop(): void {
    if (this.meterTimer !== null) {
      window.clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
    this.detachRemote(true);
    this.micSource?.disconnect();
    this.micHighpass?.disconnect();
    this.micGainNode?.disconnect();
    this.micCompressor?.disconnect();
    this.micDestination?.disconnect();
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micTrack?.stop();
    if (this.ctx) void this.ctx.close().catch(() => undefined);

    this.ctx = null;
    this.micStream = null;
    this.micSource = null;
    this.micHighpass = null;
    this.micGainNode = null;
    this.micCompressor = null;
    this.micDestination = null;
    this.micTrack = null;
    this.onLevel(-100);
  }

  private detachRemote(stopTracks: boolean): void {
    if (this.meterTimer !== null) {
      window.clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
    this.rxTap.detach();
    this.rxSource?.disconnect();
    this.rxHighpass?.disconnect();
    this.rxLowpass?.disconnect();
    this.rxAnalyser?.disconnect();
    this.rxNr?.disconnect();
    this.rxVolume?.disconnect();
    this.rxLimiter?.disconnect();
    this.rxMute?.disconnect();
    if (stopTracks) this.rxStream?.getTracks().forEach((track) => track.stop());
    this.rxSource = null;
    this.rxHighpass = null;
    this.rxLowpass = null;
    this.rxAnalyser = null;
    this.rxNr = null;
    this.rxVolume = null;
    this.rxLimiter = null;
    this.rxMute = null;
    this.rxStream = null;
    this.timeData = null;
  }

  private tick(): void {
    if (!this.ctx || !this.rxAnalyser || !this.timeData || !this.rxNr) return;
    this.rxAnalyser.getFloatTimeDomainData(this.timeData);
    let sum = 0;
    for (const sample of this.timeData) sum += sample * sample;
    const mean = sum / this.timeData.length;
    const db = Math.max(-100, mean > 1e-12 ? 10 * Math.log10(mean) : -100);
    this.smoothedLevel += (db - this.smoothedLevel) * 0.35;
    this.onLevel(this.smoothedLevel);

    if (this.nrEnabled) {
      let target: number;
      if (this.smoothedLevel <= NR_CLOSED_DB) target = NR_FLOOR_GAIN;
      else if (this.smoothedLevel >= NR_OPEN_DB) target = 1;
      else {
        const ratio = (this.smoothedLevel - NR_CLOSED_DB) / (NR_OPEN_DB - NR_CLOSED_DB);
        target = NR_FLOOR_GAIN + ratio * (1 - NR_FLOOR_GAIN);
      }
      const timeConstant = target > this.lastNrTarget ? 0.02 : 0.14;
      this.rxNr.gain.setTargetAtTime(target, this.ctx.currentTime, timeConstant);
      this.lastNrTarget = target;
    }
  }

  private applyFilter(id: FilterId): void {
    if (!this.ctx || !this.rxHighpass || !this.rxLowpass) return;
    const preset = filterPreset(id);
    const now = this.ctx.currentTime;
    this.rxHighpass.frequency.setTargetAtTime(preset.highpass, now, 0.03);
    this.rxLowpass.frequency.setTargetAtTime(preset.lowpass, now, 0.03);
    this.rxHighpass.Q.setTargetAtTime(preset.q, now, 0.03);
    this.rxLowpass.Q.setTargetAtTime(preset.q, now, 0.03);
  }

  private volumeGain(): number {
    return 1.5 * (this.volume / 100) ** 2;
  }

  private async openMic(deviceId: string): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access is not supported in this browser.');
    }
    const audio: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      channelCount: { ideal: 1 },
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    return navigator.mediaDevices.getUserMedia({ audio, video: false });
  }
}

export { FILTER_PRESETS };
