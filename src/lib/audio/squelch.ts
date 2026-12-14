export type SquelchMode = 'auto' | 'manual' | 'inverse';

export interface SquelchSettings {
  enabled: boolean;
  mode: SquelchMode;
  autoThresholdDb: number;
  manualThresholdDb: number;
  /**
   * Absolute level for inverse mode. The gate OPENS while the input is below
   * this level, because some discriminator outputs are loudest with no carrier
   * and go quiet when a signal arrives.
   */
  inverseThresholdDb: number;
  /** Gate opening ramp in milliseconds. */
  attackMs: number;
  /** Gate closing ramp in milliseconds. */
  releaseMs: number;
  /**
   * While muted, re-anchor the noise floor to the current level every N seconds.
   * `0` disables the periodic relearn. Useful when band noise drifts (QRN, QSB).
   */
  relearnSeconds: number;
  /**
   * While muted, re-anchor the floor as soon as spectral flatness reaches this
   * value (0..1), i.e. while the input looks like noise rather than a carrier.
   * `0` disables flatness-gated relearning.
   */
  flatnessRelearn: number;
  /**
   * Freeze floor learning while the station is keyed, and for this many seconds
   * after it unkeys. Stops the TX transition (receiver desense, TX leakage) from
   * being learned as noise. `0` disables the hold.
   */
  pttHoldSeconds: number;
  /**
   * Look-ahead delay between the squelch detector and the gate, in ms. The gate
   * needs a few tens of ms to react; this much audio is buffered so the onset is
   * inside an open gate. It is pure added latency for the listener, hence the
   * trade-off. `0` disables the look-ahead (snappiest, can clip the first syllable).
   */
  lookaheadMs: number;
  /**
   * Look-ahead used while the squelch gate is open (audio passing). Kept
   * separate from the closed-gate value so latency can be tuned for the two
   * radio-RX states without changing the onset behaviour.
   */
  openLookaheadMs: number;
}

/** Selectable squelch look-ahead values, in milliseconds. */
export const LOOKAHEAD_OPTIONS_MS = [0, 40, 80, 120] as const;

/** Selectable post-PTT floor holds, in seconds. */
export const PTT_HOLD_OPTIONS = [0, 0.1, 0.25, 0.5, 1] as const;

/** Selectable inverse-squelch threshold range, in dBFS. */
export const INVERSE_THRESHOLD_MIN = -60;
export const INVERSE_THRESHOLD_MAX = 0;

export const DEFAULT_SQUELCH: SquelchSettings = {
  enabled: true,
  mode: 'inverse',
  autoThresholdDb: 3,
  manualThresholdDb: -50,
  inverseThresholdDb: -12,
  attackMs: 50,
  releaseMs: 10,
  relearnSeconds: 0,
  flatnessRelearn: 0.4,
  pttHoldSeconds: 0.25,
  lookaheadMs: 40,
  openLookaheadMs: 40,
};

/** Gate ramps are clamped to this range so the control stays click-free and quick. */
export const ATTACK_MS_MIN = 1;
export const ATTACK_MS_MAX = 50;
export const RELEASE_MS_MIN = 10;
export const RELEASE_MS_MAX = 300;

/**
 * Gate ramp length in seconds for the next transition. The gate follows the
 * squelch decision directly; the audio path may run ahead of it through the
 * look-ahead delay, which is separate from these ramps.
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
const MAX_FLOOR_DB = -5;
/** How long a noise-like input must persist while open before re-anchoring. */
const NOISE_HOLD_MS = 300;
/**
 * How long a noise-like input must persist while muted before it may move the
 * floor. A signal onset still reads as noise for a moment; this window is what
 * stops the floor from chasing the signal before flatness catches up.
 */
const NOISE_LEARN_MS = 200;
/** Averaging applied to the noise-like level used for re-anchoring. */
const RELEARN_SMOOTHING = 0.12;
/** How far below the noise-like threshold flatness must fall to mean "signal". */
const TONAL_MARGIN = 0.2;
/** Consecutive tonal frames required before treating an onset as speech. */
const TONAL_DEBOUNCE_TICKS = 2;
/** A tonal input this far below the learned floor still counts as a signal. */
const TONAL_LOOKDOWN_DB = 12;
/** Below this absolute level nothing counts as a signal (digital silence). */
const MIN_AUDIBLE_DB = -90;
/** Instant attack margin above the level threshold (dB). */
const INSTANT_ATTACK_DB = 1;
/**
 * Closing hysteresis for inverse mode (dB): after the gate opens below the
 * threshold, noise must rise this far above it before the gate closes again.
 */
const INVERSE_HYSTERESIS_DB = 2;

/**
 * Pure squelch controller, independent of Web Audio so it can be unit-tested.
 *
 * Auto mode tracks the noise floor while muted and opens when the signal is a
 * configurable number of dB above that floor. This is what makes unsquelched
 * direct-discriminator audio usable. Manual mode uses an absolute level.
 *
 * Inverse mode also uses an absolute level, but opens while the input is BELOW
 * it. Direct-discriminator outputs are often loudest with no carrier and go
 * quiet on a signal; that transition is instant and needs none of the floor or
 * flatness machinery.
 */
export class SquelchController {
  private settings: SquelchSettings;
  private floorDb: number | null = null;
  private smoothedDb = MIN_DB;
  private slowDb = MIN_DB;
  private lastAbove = 0;
  private openState = false;
  private lastRelearnAt = 0;
  private noiseSince = 0;
  private tonalTicks = 0;
  private keyed = false;
  private keyedUntil = 0;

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
    const modeChanged = this.settings.mode !== settings.mode;
    this.settings = { ...settings };
    if (!this.settings.enabled) {
      this.openState = true;
      this.noiseSince = 0;
    } else if (!wasEnabled) {
      this.openState = false;
      this.lastAbove = 0;
      this.noiseSince = 0;
    } else if (modeChanged) {
      // Different detector: start clean instead of carrying the previous
      // mode's open state and learned floor.
      this.openState = false;
      this.lastAbove = 0;
      this.noiseSince = 0;
      this.resetFloor();
    }
  }

  resetFloor(): void {
    this.floorDb = null;
    this.slowDb = MIN_DB;
    this.lastRelearnAt = 0;
    this.noiseSince = 0;
    this.tonalTicks = 0;
  }

  /**
   * Keyed state from the station. Floor learning pauses while keyed and for
   * `pttHoldSeconds` after the unkey, so the TX transition is never learned as
   * noise.
   */
  setKeyed(on: boolean, now: number): void {
    this.keyed = on;
    if (!on) {
      this.keyedUntil = now + Math.max(0, this.settings.pttHoldSeconds) * 1000;
    }
  }

  update(levelDb: number, now: number, flatness?: number): SquelchUpdate {
    const wasOpen = this.openState;
    const level = Number.isFinite(levelDb) ? Math.max(MIN_DB, levelDb) : MIN_DB;

    if (this.floorDb === null) {
      this.floorDb = level;
      this.smoothedDb = level;
      this.slowDb = level;
      this.lastRelearnAt = now;
    } else {
      this.smoothedDb += (level - this.smoothedDb) * LEVEL_SMOOTHING;
    }

    const flat = typeof flatness === 'number' && Number.isFinite(flatness) ? flatness : null;
    const flatnessGate = this.settings.flatnessRelearn > 0;
    const noiseLike = flatnessGate && flat !== null && flat >= this.settings.flatnessRelearn;
    if (noiseLike) {
      if (this.noiseSince === 0) this.noiseSince = now;
    } else {
      this.noiseSince = 0;
    }

    // Spectral speech detection. FM quieting can drop the discriminator level
    // below the learned noise floor while a signal is present, so level alone
    // opens late; a flatness collapse means "signal" almost immediately.
    const tonal =
      this.settings.mode === 'auto' &&
      flatnessGate &&
      flat !== null &&
      flat < this.settings.flatnessRelearn - TONAL_MARGIN;
    if (tonal) this.tonalTicks += 1;
    else this.tonalTicks = 0;
    const currentFloor = this.floorDb ?? level;
    const audible = level > Math.max(MIN_AUDIBLE_DB, currentFloor - TONAL_LOOKDOWN_DB);
    const signalLike = tonal && audible;
    // Floor learning is frozen while keyed and during the post-PTT hold.
    const floorHeld = this.keyed || now < this.keyedUntil;

    if (this.settings.enabled && this.settings.mode === 'inverse') {
      // Receiving is the QUIET state. Level only: no floor learning, flatness
      // debounce or hold, so the gate follows the discriminator instantly.
      const threshold = this.settings.inverseThresholdDb;
      if (this.openState) {
        if (level > threshold + INVERSE_HYSTERESIS_DB) this.openState = false;
      } else if (level < threshold) {
        this.openState = true;
      }
      this.tonalTicks = 0;
      this.noiseSince = 0;
    } else if (this.settings.enabled) {
      const threshold = this.thresholdFor(this.floorDb);
      const instantAttack = level > threshold + INSTANT_ATTACK_DB;

      if (this.openState) {
        const closeThreshold = threshold - HYSTERESIS_DB;
        if (signalLike || this.smoothedDb >= closeThreshold) {
          this.lastAbove = now;
        } else if (now - this.lastAbove > HOLD_MS) {
          this.openState = false;
        }
      } else if (
        this.smoothedDb > threshold ||
        instantAttack ||
        (signalLike && this.tonalTicks >= TONAL_DEBOUNCE_TICKS)
      ) {
        this.openState = true;
        this.lastAbove = now;
      }

      if (!this.openState) {
        if (!floorHeld) this.trackFloor(now, flat, noiseLike);
      } else if (!floorHeld && noiseLike && now - this.noiseSince >= NOISE_HOLD_MS) {
        // The gate is open on something that has looked like pure noise for a
        // while (band crash, open carrier). Re-anchor the floor so it closes,
        // and teach the slow tracker this level so the next muted tick does not
        // snap the floor straight back down and reopen the gate.
        this.slowDb = this.smoothedDb;
        this.floorDb = this.clampFloor(this.smoothedDb);
        this.lastRelearnAt = now;
      }
    } else {
      this.openState = true;
      this.tonalTicks = 0;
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

  /**
   * Noise-floor tracking while muted.
   *
   * The base behaviour is the original slow drift. Two optional relearn modes
   * re-anchor the floor to a slow average of the noise-like level:
   *
   * - `flatnessRelearn`: re-anchor while the input looks like noise. A signal
   *   onset still reads as noise for a moment, so the floor only follows after
   *   `NOISE_LEARN_MS` of continuous noise-likeness and only from the slow
   *   average. That stops the floor from chasing a signal whose flatness has
   *   not caught up yet (which would otherwise keep the gate muted forever).
   * - `relearnSeconds`: re-anchor on an interval. When flatness gating is on,
   *   the interval only fires while the input is stably noise-like, for the
   *   same reason.
   */
  private trackFloor(now: number, flatness: number | null, noiseLike: boolean): void {
    const floor = this.floorDb ?? this.slowDb;
    const flatnessKnown = flatness !== null;
    const noiseStable = noiseLike && now - this.noiseSince >= NOISE_LEARN_MS;
    // With no flatness data, or with the gate disabled, fall back to tracking
    // whatever is present while muted.
    const relearnAllowed = !flatnessKnown || this.settings.flatnessRelearn <= 0 || noiseStable;

    if (relearnAllowed) {
      this.slowDb += (this.smoothedDb - this.slowDb) * RELEARN_SMOOTHING;
    }

    const intervalMs = this.settings.relearnSeconds * 1000;
    const intervalDue = intervalMs <= 0 || now - this.lastRelearnAt >= intervalMs;

    if (relearnAllowed && intervalDue) {
      this.floorDb = this.clampFloor(this.slowDb);
      this.lastRelearnAt = now;
      return;
    }

    const alpha = this.smoothedDb < floor ? FLOOR_FALL : FLOOR_RISE;
    this.floorDb = this.clampFloor(floor + (this.smoothedDb - floor) * alpha);
  }

  private clampFloor(value: number): number {
    return Math.max(MIN_DB, Math.min(MAX_FLOOR_DB, value));
  }

  private thresholdFor(floorDb: number): number {
    if (this.settings.mode === 'inverse') return this.settings.inverseThresholdDb;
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

  constructor(
    context: BaseAudioContext,
    source: AudioNode,
    // Keep the analysis window near 43 ms at every supported context rate.
    fftSize = context.sampleRate >= 32_000 ? 2048 : 1024,
  ) {
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = fftSize;
    // Instant flatness: no cross-frame averaging. The 1024/2048-sample FFT
    // window is ~43 ms, and any extra smoothing delays speech detection.
    this.analyser.smoothingTimeConstant = 0;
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
