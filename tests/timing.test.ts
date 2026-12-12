import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PTT_PRE_ROLL_MS,
  PTT_PRE_ROLL_OPTIONS_MS,
  pttPreRollSeconds,
  snapPttPreRollMs,
} from '../src/lib/audio/timing';

describe('PTT pre-roll timing', () => {
  it('ships the 120 ms default among the offered values', () => {
    expect(DEFAULT_PTT_PRE_ROLL_MS).toBe(120);
    expect(PTT_PRE_ROLL_OPTIONS_MS).toContain(DEFAULT_PTT_PRE_ROLL_MS);
    expect(snapPttPreRollMs(undefined)).toBe(120);
    expect(snapPttPreRollMs(Number.NaN)).toBe(120);
  });

  it('snaps saved values to the picker and clamps out-of-range input', () => {
    expect(snapPttPreRollMs(135)).toBe(120);
    expect(snapPttPreRollMs(150)).toBe(160);
    expect(snapPttPreRollMs(-5)).toBe(0);
    expect(snapPttPreRollMs(999)).toBe(200);
  });

  it('converts to seconds and clamps programmatic values', () => {
    expect(pttPreRollSeconds(0)).toBe(0);
    expect(pttPreRollSeconds(120)).toBeCloseTo(0.12, 5);
    expect(pttPreRollSeconds(999)).toBeCloseTo(0.3, 5);
    expect(pttPreRollSeconds(Number.NaN)).toBe(0);
  });
});
