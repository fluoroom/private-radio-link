import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SQUELCH,
  SquelchController,
  gateRampSeconds,
  spectralFlatness,
  type SquelchSettings,
} from '../src/lib/audio/squelch';

function settings(overrides: Partial<SquelchSettings> = {}): SquelchSettings {
  return { ...DEFAULT_SQUELCH, mode: 'auto', ...overrides };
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

  it('re-anchors the floor on the configured interval while muted', () => {
    const controller = new SquelchController(
      settings({ relearnSeconds: 1, mode: 'manual', manualThresholdDb: -20 }),
    );
    let now = 0;
    for (let i = 0; i < 25; i += 1) {
      controller.update(-70, now);
      now += 40;
    }
    expect(controller.snapshot().floorDb).toBeCloseTo(-70, 3);

    // Band noise drops 15 dB. The re-anchor uses the slow noise average, not the
    // instant level, so the first snap only moves a little...
    const first = controller.update(-55, now);
    expect(first.snapshot.floorDb).toBeCloseTo(-69.3, 1);
    expect(first.snapshot.open).toBe(false);

    // ...and then converges over the following intervals.
    for (let i = 0; i < 60; i += 1) {
      now += 40;
      controller.update(-55, now);
    }
    expect(controller.snapshot().floorDb).toBeGreaterThan(-56);
  });

  it('does not re-anchor the floor while the gate is open', () => {
    const controller = new SquelchController(settings({ relearnSeconds: 1 }));
    let now = 0;
    for (let i = 0; i < 20; i += 1) {
      controller.update(-70, now);
      now += 40;
    }
    controller.update(-40, now);
    expect(controller.isOpen).toBe(true);

    for (let i = 0; i < 75; i += 1) {
      now += 40;
      controller.update(-40, now);
    }
    // 3 s of a strong signal must not be absorbed into the noise floor.
    expect(controller.snapshot().floorDb).toBeLessThan(-65);
  });

  it('re-anchors once the input has looked like noise for a moment', () => {
    const controller = new SquelchController(
      settings({ flatnessRelearn: 0.7, mode: 'manual', manualThresholdDb: -20 }),
    );
    let now = 40;
    for (let i = 0; i < 20; i += 1) {
      controller.update(-70, now, 0.95);
      now += 40;
    }
    expect(controller.snapshot().floorDb).toBeCloseTo(-70, 2);

    // A 10 dB jump still reads as noise for a moment; the floor must not jump
    // with it, or a signal would be absorbed before flatness catches up.
    const first = controller.update(-60, now, 0.95);
    expect(first.snapshot.floorDb).toBeGreaterThan(-70.5);
    expect(first.snapshot.floorDb).toBeLessThan(-69.5);

    for (let i = 0; i < 40; i += 1) {
      now += 40;
      controller.update(-60, now, 0.95);
    }
    expect(controller.snapshot().floorDb).toBeGreaterThan(-61);
  });

  it('does not snap the floor to a tonal carrier below the threshold', () => {
    const controller = new SquelchController(
      settings({ flatnessRelearn: 0.7, mode: 'manual', manualThresholdDb: -20 }),
    );
    let now = 40;
    for (let i = 0; i < 20; i += 1) {
      controller.update(-70, now, 0.95);
      now += 40;
    }

    // -66 dB is above the -70 floor but its flatness says "carrier", not noise.
    for (let i = 0; i < 50; i += 1) {
      controller.update(-66, now, 0.2);
      now += 40;
    }
    expect(controller.snapshot().floorDb).toBeGreaterThan(-70);
    expect(controller.snapshot().floorDb).toBeLessThan(-69.4);
    expect(controller.isOpen).toBe(false);
  });

  it('does not swallow a weak signal whose flatness still reads as noise', () => {
    const controller = new SquelchController(settings({ flatnessRelearn: 0.7 }));
    let now = 40;
    for (let i = 0; i < 25; i += 1) {
      controller.update(-70, now, 0.95);
      now += 40;
    }

    // 6 dB above the floor, with flatness lagging for the first five ticks.
    let opened = false;
    for (let i = 0; i < 15; i += 1) {
      const update = controller.update(-64, now, i < 5 ? 0.9 : 0.3);
      opened = opened || update.snapshot.open;
      now += 40;
    }
    expect(opened).toBe(true);
  });

  it('closes again when an open gate hears sustained noise', () => {
    const controller = new SquelchController(settings({ flatnessRelearn: 0.8 }));
    let now = 0;
    for (let i = 0; i < 10; i += 1) {
      controller.update(-70, now, 0.95);
      now += 40;
    }
    controller.update(-40, now, 0.2);
    expect(controller.isOpen).toBe(true);

    for (let i = 0; i < 40; i += 1) {
      now += 40;
      controller.update(-45, now, 0.95);
    }
    expect(controller.isOpen).toBe(false);
  });

  it('opens on a fast level attack before the smoothed level catches up', () => {
    const controller = new SquelchController(settings());
    let now = 40;
    for (let i = 0; i < 20; i += 1) {
      controller.update(-70, now);
      now += 40;
    }
    // The first strong frame is enough; it must not wait for the average.
    const update = controller.update(-65, now);
    expect(update.snapshot.open).toBe(true);
  });

  it('opens on a tonal onset even when the level stays below the floor', () => {
    // FM quieting can drop the discriminator below the learned noise floor
    // while a carrier is present, so flatness is the only usable cue.
    const controller = new SquelchController(settings({ flatnessRelearn: 0.7 }));
    let now = 40;
    for (let i = 0; i < 30; i += 1) {
      controller.update(-60, now, 0.95);
      now += 40;
    }
    expect(controller.isOpen).toBe(false);

    let opened = false;
    for (let i = 0; i < 3; i += 1) {
      const update = controller.update(-70, now, 0.25);
      opened = opened || update.snapshot.open;
      now += 40;
    }
    expect(opened).toBe(true);
  });

  it('closes quickly when noise returns while the gate is open', () => {
    const controller = new SquelchController(settings({ flatnessRelearn: 0.7 }));
    let now = 40;
    for (let i = 0; i < 30; i += 1) {
      controller.update(-60, now, 0.95);
      now += 40;
    }
    controller.update(-40, now, 0.2);
    expect(controller.isOpen).toBe(true);

    // 300 ms of noise-like input re-anchors the floor, then the hold expires.
    for (let i = 0; i < 20; i += 1) {
      now += 40;
      controller.update(-45, now, 0.95);
    }
    expect(controller.isOpen).toBe(false);
  });

  it('freezes the floor while keyed and for the hold after', () => {
    const controller = new SquelchController(
      settings({ mode: 'manual', manualThresholdDb: -20, flatnessRelearn: 0, pttHoldSeconds: 0.25 }),
    );
    let now = 0;
    controller.update(-70, now);
    controller.setKeyed(true, now);

    // 1 s of quiet input during TX must not move the floor.
    for (let i = 0; i < 25; i += 1) {
      now += 40;
      controller.update(-60, now);
    }
    expect(controller.snapshot().floorDb).toBeCloseTo(-70, 2);

    controller.setKeyed(false, now);
    // Still inside the 250 ms post-PTT hold.
    for (let i = 0; i < 5; i += 1) {
      now += 40;
      controller.update(-60, now);
    }
    expect(controller.snapshot().floorDb).toBeCloseTo(-70, 2);

    // Past the hold, tracking resumes.
    for (let i = 0; i < 10; i += 1) {
      now += 40;
      controller.update(-60, now);
    }
    expect(controller.snapshot().floorDb).toBeGreaterThan(-70);
  });

  it('ships the tuned defaults', () => {
    expect(DEFAULT_SQUELCH.mode).toBe('inverse');
    expect(DEFAULT_SQUELCH.inverseThresholdDb).toBe(-12);
    expect(DEFAULT_SQUELCH.autoThresholdDb).toBe(3);
    expect(DEFAULT_SQUELCH.relearnSeconds).toBe(0);
    expect(DEFAULT_SQUELCH.flatnessRelearn).toBe(0.4);
    expect(DEFAULT_SQUELCH.pttHoldSeconds).toBe(0.25);
    expect(DEFAULT_SQUELCH.lookaheadMs).toBe(40);
    expect(DEFAULT_SQUELCH.openLookaheadMs).toBe(40);
    expect(DEFAULT_SQUELCH.attackMs).toBe(50);
    expect(DEFAULT_SQUELCH.releaseMs).toBe(10);
  });
});

describe('gate envelope', () => {
  it('uses the tuned defaults so the gate does not sound smoothed over', () => {
    const defaults = settings();
    expect(gateRampSeconds(true, defaults)).toBeCloseTo(0.05, 5);
    expect(gateRampSeconds(false, defaults)).toBeCloseTo(0.01, 5);
  });

  it('maps the attack and release controls to seconds', () => {
    const custom = settings({ attackMs: 10, releaseMs: 80 });
    expect(gateRampSeconds(true, custom)).toBeCloseTo(0.01, 5);
    expect(gateRampSeconds(false, custom)).toBeCloseTo(0.08, 5);
  });

  it('clamps out-of-range and invalid times to click-free bounds', () => {
    expect(gateRampSeconds(true, settings({ attackMs: 0 }))).toBeCloseTo(0.001, 5);
    expect(gateRampSeconds(true, settings({ attackMs: 999 }))).toBeCloseTo(0.05, 5);
    expect(gateRampSeconds(false, settings({ releaseMs: 0 }))).toBeCloseTo(0.01, 5);
    expect(gateRampSeconds(false, settings({ releaseMs: 999 }))).toBeCloseTo(0.3, 5);
    expect(gateRampSeconds(true, settings({ attackMs: Number.NaN }))).toBeCloseTo(0.05, 5);
  });
});

describe('inverse squelch', () => {
  function inverse(overrides: Partial<SquelchSettings> = {}): SquelchSettings {
    return settings({ mode: 'inverse', inverseThresholdDb: -12, ...overrides });
  }

  it('opens while the input is below the threshold and closes when noise returns', () => {
    const controller = new SquelchController(inverse());
    let update = controller.update(-7, 0);
    expect(update.snapshot.open).toBe(false);
    expect(update.snapshot.thresholdDb).toBeCloseTo(-12, 5);

    update = controller.update(-13, 20);
    expect(update.changed).toBe(true);
    expect(update.snapshot.open).toBe(true);

    update = controller.update(-7, 40);
    expect(update.changed).toBe(true);
    expect(update.snapshot.open).toBe(false);
  });

  it('keeps the gate open inside the hysteresis band', () => {
    const controller = new SquelchController(inverse());
    controller.update(-7, 0);
    controller.update(-13, 20);
    expect(controller.isOpen).toBe(true);

    // Close needs the level above threshold + 2 dB (-10).
    expect(controller.update(-11, 40).snapshot.open).toBe(true);
    expect(controller.update(-9.5, 60).snapshot.open).toBe(false);
  });

  it('follows the level immediately, ignoring flatness and the hold', () => {
    const controller = new SquelchController(inverse());
    controller.update(-7, 0);

    // One quiet frame is enough even though it still reads as noise.
    expect(controller.update(-15, 20, 0.99).snapshot.open).toBe(true);
    // One loud frame closes it even though it reads as a carrier.
    expect(controller.update(-7, 40, 0.1).snapshot.open).toBe(false);
  });

  it('does not learn a noise floor', () => {
    const controller = new SquelchController(inverse());
    controller.update(-7, 0);
    for (let i = 1; i < 30; i += 1) controller.update(-25, i * 20);
    expect(controller.snapshot().floorDb).toBeCloseTo(-7, 5);
  });

  it('re-decides cleanly when switching back to auto', () => {
    const controller = new SquelchController(inverse());
    controller.update(-7, 0);
    controller.update(-13, 20);
    expect(controller.isOpen).toBe(true);

    controller.setSettings(settings({ mode: 'auto' }));
    expect(controller.isOpen).toBe(false);
    const update = controller.update(-7, 40);
    expect(update.snapshot.mode).toBe('auto');
    expect(update.snapshot.open).toBe(false);
  });

  it('passes everything when disabled', () => {
    const controller = new SquelchController(inverse({ enabled: false }));
    expect(controller.update(-7, 0).snapshot.open).toBe(true);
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
