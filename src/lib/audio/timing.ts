/** Selectable PTT/TX pre-roll values, in milliseconds. */
export const PTT_PRE_ROLL_OPTIONS_MS = [0, 40, 80, 120, 160, 200] as const;

/** Default PTT pre-roll: enough to key before the first syllable reaches the card. */
export const DEFAULT_PTT_PRE_ROLL_MS = 120;

/** Hard ceiling for a saved or programmatic value. */
export const PTT_PRE_ROLL_MAX_MS = 300;

/** Snap a stored preference to one of the values the picker offers. */
export function snapPttPreRollMs(value: unknown): number {
  const requested =
    typeof value === 'number' && Number.isFinite(value)
      ? value
      : DEFAULT_PTT_PRE_ROLL_MS;
  const clamped = Math.min(PTT_PRE_ROLL_MAX_MS, Math.max(0, requested));
  return PTT_PRE_ROLL_OPTIONS_MS.reduce((best, option) =>
    Math.abs(option - clamped) < Math.abs(best - clamped) ? option : best,
  );
}

/** DelayNode value for a pre-roll setting, in seconds. */
export function pttPreRollSeconds(ms: number): number {
  const clamped = Math.min(PTT_PRE_ROLL_MAX_MS, Math.max(0, Number.isFinite(ms) ? ms : 0));
  return clamped / 1000;
}

export interface LookaheadSettings {
  enabled: boolean;
  lookaheadMs: number;
  openLookaheadMs: number;
}

/**
 * Effective RX look-ahead for the squelch gate state. A closed gate uses
 * `lookaheadMs` (the value that catches a transmission onset); an open gate uses
 * `openLookaheadMs`, so steady-state RX latency can be tuned separately. Squelch
 * off means no delay at all.
 */
export function effectiveLookaheadMs(settings: LookaheadSettings, squelchOpen: boolean): number {
  if (!settings.enabled) return 0;
  const requested = squelchOpen ? settings.openLookaheadMs : settings.lookaheadMs;
  return Number.isFinite(requested) ? Math.min(500, Math.max(0, requested)) : 0;
}
