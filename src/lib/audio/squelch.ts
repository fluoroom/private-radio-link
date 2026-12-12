export type SquelchMode = 'auto' | 'manual';

export interface SquelchSettings {
  enabled: boolean;
  mode: SquelchMode;
  autoThresholdDb: number;
  manualThresholdDb: number;
  /** Gate opening ramp in milliseconds. */
  attackMs: number;
  /** Gate closing ramp in milliseconds. */
  releaseMs: number;
}

export const DEFAULT_SQUELCH: SquelchSettings = {
  enabled: true,
  mode: 'auto',
  autoThresholdDb: 6,
  manualThresholdDb: -50,
  attackMs: 3,
  releaseMs: 25,
};

/** Gate ramps are clamped to this range so the control stays click-free and quick. */
export const ATTACK_MS_MIN = 1;
export const ATTACK_MS_MAX = 50;
export const RELEASE_MS_MIN = 10;
export const RELEASE_MS_MAX = 300;

/**
 * Gate ramp length in seconds for the next transition. The gate follows the
 * measured signal directly — there is no look-ahead delay line.
 */
export function gateRampSeconds(open: boolean, settings: SquelchSettings): number {
  const fallback = open ? DEFAULT_SQUELCH.attackMs : DEFAULT_SQUELCH.releaseMs;
  const requested = open ? settings.attackMs : settings.releaseMs;
  const ms = Number.isFinite(requested) ? requested : fallback;
  const clamped = open
    ? Math.min(ATTACK_MS_MAX, Math.max(ATTACK_MS_MIN, ms))
    : Math.min(RELEASE_MS_MAX, Math.max(RELEASE_MS_MIN, ms));
  return clamped / 1000;
}

export interface SquelchSnapshot {
  enabled: boolean;
  mode: SquelchMode;
  open: boolean;
  levelDb: number;
  floorDb: number;
  thresholdDb: number;
  snrDb: number;
}

export interface SquelchUpdate {
  changed: boolean;
  snapshot: SquelchSnapshot;
}

const HYSTERESIS_DB = 2;
const HOLD_MS = 260;
const LEVEL_SMOOTHING = 0.4;
const FLOOR_FALL = 0.28;
const FLOOR_RISE = 0.0018;
const MIN_DB = -100;

/**
 * Pure squelch controller, independent of Web Audio so it can be unit-tested.
 *
 * Auto mode tracks the noise floor while muted and opens when the signal is a
 * configurable number of dB above that floor. This is what makes unsquelched
 * direct-discriminator audio usable. Manual mode uses an absolute level.
 */
export class SquelchController {
  private settings: SquelchSettings;
  private floorDb: number | null = null;
  private smoothedDb = MIN_DB;
  private lastAbove = 0;
  private openState = false;

  constructor(settings: SquelchSettings) {
    this.settings = { ...settings };
    if (!this.settings.enabled) this.openState = true;
  }

  get isOpen(): boolean {
    return this.openState;
  }

  getSettings(): SquelchSettings {
    return { ...this.settings };
  }

  setSettings(settings: SquelchSettings): void {
    const wasEnabled = this.settings.enabled;
    this.settings = { ...settings };
    if (!this.settings.enabled) {
      this.openState = true;
    } else if (!wasEnabled) {
      this.openState = false;
      this.lastAbove = 0;
    }
  }

  resetFloor(): void {
    this.floorDb = null;
  }

  update(levelDb: number, now: number): SquelchUpdate {
    const wasOpen = this.openState;
    const level = Number.isFinite(levelDb) ? Math.max(MIN_DB, levelDb) : MIN_DB;

    if (this.floorDb === null) {
      this.floorDb = level;
      this.smoothedDb = level;
    } else {
      this.smoothedDb += (level - this.smoothedDb) * LEVEL_SMOOTHING;
    }

    if (this.settings.enabled) {
      const threshold = this.thresholdFor(this.floorDb);

      if (this.openState) {
        const closeThreshold = threshold - HYSTERESIS_DB;
        if (this.smoothedDb >= closeThreshold) {
          this.lastAbove = now;
        } else if (now - this.lastAbove > HOLD_MS) {
          this.openState = false;
        }
      } else if (this.smoothedDb > threshold) {
        this.openState = true;
        this.lastAbove = now;
      }

      if (!this.openState) {
        const alpha = this.smoothedDb < this.floorDb ? FLOOR_FALL : FLOOR_RISE;
        this.floorDb += (this.smoothedDb - this.floorDb) * alpha;
        this.floorDb = Math.max(MIN_DB, Math.min(-5, this.floorDb));
      }
    } else {
      this.openState = true;
    }

    const floor = this.floorDb ?? level;
    const threshold = this.thresholdFor(floor);
    return {
      changed: this.openState !== wasOpen,
      snapshot: {
        enabled: this.settings.enabled,
        mode: this.settings.mode,
        open: this.openState,
        levelDb: level,
        floorDb: floor,
        thresholdDb: threshold,
        snrDb: level - floor,
      },
    };
  }

  snapshot(levelDb = this.smoothedDb, flatness = 0): SquelchSnapshot & { flatness: number } {
    const floor = this.floorDb ?? levelDb;
    return {
      enabled: this.settings.enabled,
      mode: this.settings.mode,
      open: this.openState,
      levelDb,
      floorDb: floor,
      thresholdDb: this.thresholdFor(floor),
      snrDb: levelDb - floor,
      flatness,
    };
  }

  private thresholdFor(floorDb: number): number {
    if (this.settings.mode === 'manual') return this.settings.manualThresholdDb;
    return floorDb + this.settings.autoThresholdDb;
  }
}

/** Spectral flatness of a power spectrum: ~1 for noise, lower for tonal audio. */
export function spectralFlatness(powers: ArrayLike<number>, start = 0, end = powers.length): number {
  let logSum = 0;
  let sum = 0;
  let count = 0;
  const from = Math.max(0, start);
  const to = Math.min(powers.length, end);
  for (let i = from; i < to; i += 1) {
    const value = powers[i];
    if (value === undefined || !Number.isFinite(value) || value <= 0) continue;
    logSum += Math.log(value);
    sum += value;
    count += 1;
  }
  if (count === 0 || sum <= 0) return 0;
  const geometric = Math.exp(logSum / count);
  const arithmetic = sum / count;
  return Math.max(0, Math.min(1, geometric / arithmetic));
}

export interface NoiseReading {
  levelDb: number;
  flatness: number;
}

/**
 * Reads an AnalyserNode attached to the raw radio input. The squelch decision is
 * level-based; flatness is reported to the UI as a noise indicator.
 */
export class NoiseDetector {
  private analyser: AnalyserNode;
  private timeData: Float32Array<ArrayBuffer>;
  private freqData: Float32Array<ArrayBuffer>;
  private binHz: number;
  private minBin: number;
  private maxBin: number;

  constructor(context: BaseAudioContext, source: AudioNode, fftSize = 2048) {
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = fftSize;
    this.analyser.smoothingTimeConstant = 0.25;
    this.timeData = new Float32Array(this.analyser.fftSize);
    this.freqData = new Float32Array(this.analyser.frequencyBinCount);
    this.binHz = context.sampleRate / this.analyser.fftSize;
    this.minBin = Math.max(1, Math.floor(250 / this.binHz));
    this.maxBin = Math.min(this.analyser.frequencyBinCount - 1, Math.ceil(3500 / this.binHz));
    source.connect(this.analyser);
  }

  read(): NoiseReading {
    this.analyser.getFloatTimeDomainData(this.timeData);
    let sum = 0;
    for (const sample of this.timeData) sum += sample * sample;
    const meanSquare = sum / this.timeData.length;
    const levelDb = meanSquare > 1e-12 ? 10 * Math.log10(meanSquare) : -120;

    this.analyser.getFloatFrequencyData(this.freqData);
    const powers = this.freqPower(this.freqData);
    const flatness = spectralFlatness(powers, this.minBin, this.maxBin);

    return { levelDb: Math.max(-100, levelDb), flatness };
  }

  disconnect(): void {
    try {
      this.analyser.disconnect();
    } catch {
      /* ignore */
    }
  }

  private freqPower(data: Float32Array<ArrayBuffer>): Float32Array {
    const powers = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      const db = data[i];
      powers[i] = db === undefined || !Number.isFinite(db) ? 0 : 10 ** (db / 10);
    }
    return powers;
  }
}
