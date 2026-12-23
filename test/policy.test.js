import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  migrateSettings,
  resolveHeadroomPlan,
  validateSettings,
} from '../lib/policy.js';

describe('policy: headroom plan scaling', () => {
  const windows = [32768, 65536, 131072, 200000, 262144, 500000, 1048576, 4194304];

  for (const cw of windows) {
    it(`maintains strict invariants for contextWindow=${cw}`, () => {
      const plan = resolveHeadroomPlan(DEFAULTS, cw);
      assert.equal(plan.contextWindow, cw);
      assert.ok(plan.effectiveCompactHeadroom > 0);
      assert.ok(plan.speculativeTriggerTokens > 0);
      assert.ok(plan.speculativeTriggerTokens < plan.compactTriggerTokens);
      assert.ok(plan.compactTriggerTokens < cw);
      assert.ok(plan.effectiveCompactHeadroom <= Math.floor(cw * 0.35));
      assert.ok(plan.effectiveSpeculativeHeadroom <= Math.floor(cw * 0.55));
    });
  }

  it('uses exact configured 65536 headroom on 262k, 1M, and 4M windows', () => {
    for (const cw of [262144, 1048576, 4194304]) {
      const plan = resolveHeadroomPlan(DEFAULTS, cw);
      assert.equal(plan.effectiveCompactHeadroom, 65536);
      assert.equal(plan.compactTriggerTokens, cw - 65536);
      assert.equal(plan.effectiveSpeculativeHeadroom, 131072);
      assert.equal(plan.speculativeTriggerTokens, cw - 131072);
    }
  });

  it('clamps headroom cleanly on 128k window instead of inverting', () => {
    const plan = resolveHeadroomPlan(DEFAULTS, 131072);
    assert.equal(plan.effectiveCompactHeadroom, Math.floor(131072 * 0.35));
    assert.equal(plan.compactTriggerTokens, 131072 - Math.floor(131072 * 0.35));
    assert.ok(plan.speculativeTriggerTokens < plan.compactTriggerTokens);
  });

  it('ignores bogus headerMaxTokens === contextWindow (Basalt / Flint / SubQ / Kimi)', () => {
    const plan = resolveHeadroomPlan(DEFAULTS, 262144, 262144);
    assert.equal(plan.effectiveCompactHeadroom, 65536);
    assert.equal(plan.compactTriggerTokens, 262144 - 65536);
  });

  it('respects reasonable explicit headerMaxTokens larger than compactHeadroomTokens', () => {
    const plan = resolveHeadroomPlan(DEFAULTS, 1048576, 100000);
    assert.equal(plan.effectiveCompactHeadroom, 100000);
    assert.equal(plan.compactTriggerTokens, 1048576 - 100000);
  });

  it('rejects invalid contextWindow', () => {
    assert.throws(() => resolveHeadroomPlan(DEFAULTS, 2048));
    assert.throws(() => resolveHeadroomPlan(DEFAULTS, 0));
  });
});

describe('policy: settings validation & legacy migration', () => {
  it('accepts valid overrides and freezes result', () => {
    const s = validateSettings({ compactHeadroomTokens: 32768, retainVerbatimRatio: 0.35 });
    assert.equal(s.compactHeadroomTokens, 32768);
    assert.equal(s.retainVerbatimRatio, 0.35);
    assert.ok(Object.isFrozen(s));
  });

  it('rejects unknown keys, bad ratios, inverted speculative headroom, and bad prune chars', () => {
    assert.throws(() => validateSettings({ bogus: 1 }), /Unknown setting/);
    assert.throws(() => validateSettings({ retainVerbatimRatio: 0.9 }));
    assert.throws(() => validateSettings({ retainVerbatimRatio: 0 }));
    assert.throws(() => validateSettings({ pruneMinReductionRatio: 0 }));
    assert.throws(() =>
      validateSettings({
        compactHeadroomTokens: 100000,
        speculativeHeadroomTokens: 50000,
        enableSpeculative: true,
      }),
    );
    assert.throws(() =>
      validateSettings({
        pruneThresholdChars: 1000,
        pruneHeadChars: 600,
        pruneTailChars: 500,
      }),
    );
  });

  it('migrates legacy v1/rc5 settings preserving retainPercent', () => {
    const res = migrateSettings({ outputBuffer: 32768, retainPercent: 40 });
    assert.equal(res.migrated, true);
    assert.equal(res.settings.retainVerbatimRatio, 0.4);
    assert.equal(res.settings.compactHeadroomTokens, DEFAULTS.compactHeadroomTokens);
  });

  it('keeps existing v2 settings without marking migrated', () => {
    const res = migrateSettings({ ...DEFAULTS, compactHeadroomTokens: 48000 });
    assert.equal(res.migrated, false);
    assert.equal(res.settings.compactHeadroomTokens, 48000);
  });
});
