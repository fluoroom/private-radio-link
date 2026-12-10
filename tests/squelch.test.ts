import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SQUELCH,
  SquelchController,
  spectralFlatness,
  type SquelchSettings,
} from '../src/lib/audio/squelch';

function settings(overrides: Partial<SquelchSettings> = {}): SquelchSettings {
  return { ...DEFAULT_SQUELCH, ...overrides };
}

describe('SquelchController', () => {
  it('starts muted and learns the initial noise floor', () => {
    const controller = new SquelchController(settings());
    let update = controller.update(-62, 0);
    expect(update.snapshot.open).toBe(false);
    expect(update.snapshot.floorDb).toBeCloseTo(-62, 5);

    let now = 0;
    for (let i = 0; i < 40; i += 1) {
      now += 40;
      update = controller.update(-62 + ((i % 3) - 1), now);
    }
    expect(update.snapshot.open).toBe(false);
    expect(update.snapshot.floorDb).toBeLessThan(-58);
    expect(update.snapshot.floorDb).toBeGreaterThan(-66);
  });

  it('opens on a signal above the adaptive noise threshold and holds briefly', () => {
    const controller = new SquelchController(settings({ autoThresholdDb: 6 }));
    let now = 0;
    for (let i = 0; i < 30; i += 1) {
      controller.update(-60, now);
      now += 40;
    }
    const opened = controller.update(-40, now);
    expect(opened.changed).toBe(true);
    expect(opened.snapshot.open).toBe(true);
    expect(opened.snapshot.snrDb).toBeGreaterThan(15);

    // Brief drop below threshold does not immediately close (hold).
    const held = controller.update(-70, now + 80);
    expect(held.snapshot.open).toBe(true);

    // After the hold window it closes.
    const closed = controller.update(-70, now + 400);
    expect(closed.snapshot.open).toBe(false);
  });

  it('uses hysteresis so noise around the threshold does not chatter', () => {
    const controller = new SquelchController(settings({ autoThresholdDb: 6 }));
    for (let i = 0; i < 20; i += 1) controller.update(-60, i * 40);
    controller.update(-40, 900);
    expect(controller.isOpen).toBe(true);

    // Threshold is floor + 6 = -54. -55 is 1 dB below the open threshold but
    // above the close threshold (-56), so it must stay open during hold.
    let now = 1000;
    for (let i = 0; i < 6; i += 1) {
      controller.update(-55, now);
      now += 40;
    }
    expect(controller.isOpen).toBe(true);
  });

  it('supports a fixed manual threshold', () => {
    const controller = new SquelchController(
      settings({ mode: 'manual', manualThresholdDb: -50 }),
    );
    controller.update(-70, 0);
    expect(controller.isOpen).toBe(false);
    let now = 100;
    for (let i = 0; i < 6; i += 1) {
      controller.update(-45, now);
      now += 40;
    }
    expect(controller.isOpen).toBe(true);
    controller.update(-70, now);
    expect(controller.isOpen).toBe(true);
    controller.update(-70, now + 500);
    expect(controller.isOpen).toBe(false);
  });

  it('passes everything when disabled and mutes again when re-enabled', () => {
    const controller = new SquelchController(settings({ enabled: false }));
    const disabled = controller.update(-80, 0);
    expect(disabled.snapshot.open).toBe(true);
    expect(disabled.snapshot.enabled).toBe(false);

    controller.setSettings(settings({ enabled: true }));
    expect(controller.isOpen).toBe(false);
  });

  it('relearns the floor on demand', () => {
    const controller = new SquelchController(settings());
    controller.update(-30, 0);
    expect(controller.snapshot().floorDb).toBeCloseTo(-30, 5);
    controller.resetFloor();
    controller.update(-65, 40);
    expect(controller.snapshot().floorDb).toBeCloseTo(-65, 5);
  });
});

describe('spectralFlatness', () => {
  it('is near 1 for a flat spectrum (noise)', () => {
    const powers = new Float32Array(64).fill(0.01);
    expect(spectralFlatness(powers)).toBeCloseTo(1, 6);
  });

  it('is much lower for a peaky spectrum (voice/carrier)', () => {
    const powers = new Float32Array(64).fill(0.0001);
    powers[20] = 1;
    expect(spectralFlatness(powers)).toBeLessThan(0.1);
  });

  it('ignores zeros and invalid bins', () => {
    const powers = [0, 0.01, Number.NaN, 0.01, -1, 0];
    expect(spectralFlatness(powers)).toBeCloseTo(1, 6);
  });

  it('returns 0 for an empty/all-zero range', () => {
    expect(spectralFlatness(new Float32Array(8))).toBe(0);
    expect(spectralFlatness([1, 2, 3], 5, 8)).toBe(0);
  });
});
