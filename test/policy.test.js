import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  PRUNE_MARKER_POINTS,
  migrateSettings,
  resolveContextPlan,
  validateSettings,
} from '../lib/policy.js';

describe('policy: defaults and validation', () => {
  it('exposes KISS v3 defaults (85% trigger, 65% target, 50% prune, 33% summarize, 5% lead)', () => {
    assert.equal(DEFAULTS.triggerMode, 'percent');
    assert.equal(DEFAULTS.triggerPercent, 85);
    assert.equal(DEFAULTS.targetPercent, 65);
    assert.equal(DEFAULTS.pruneZonePercent, 50);
    assert.equal(DEFAULTS.summarizePercent, 33);
    assert.equal(DEFAULTS.speculativeLeadPercent, 5);
    assert.equal(DEFAULTS.honorModelMaxTokens, true);
    assert.equal(DEFAULTS.compactOnTurnEnd, true);
    assert.equal(DEFAULTS.enableSpeculative, true);
    assert.deepEqual(validateSettings({}), DEFAULTS);
  });

  it('rejects unknown keys and invalid relationships', () => {
    assert.throws(() => validateSettings({ bogus: 1 }), /Unknown setting/);
    assert.throws(() => validateSettings({ triggerMode: 'invalid' }), /triggerMode/);
    assert.throws(() => validateSettings({ triggerPercent: 80, targetPercent: 80 }), /targetPercent/);
    assert.throws(() => validateSettings({ triggerPercent: 80, pruneZonePercent: 76 }), /pruneZonePercent/);
    assert.throws(
      () =>
        validateSettings({
          pruneThresholdChars: 1000,
          pruneHeadChars: 600,
          pruneTailChars: 500,
        }),
      /must not exceed pruneThresholdChars/,
    );
    assert.throws(() => validateSettings({ speculativeLeadPercent: 0 }), /speculativeLeadPercent/);
    assert.throws(() => validateSettings({ compactOnTurnEnd: 'yes' }), /compactOnTurnEnd/);
    assert.ok(PRUNE_MARKER_POINTS > 0);
  });
});

describe('policy: v1 and v2 migration', () => {
  it('returns defaults without migration on empty input', () => {
    const res = migrateSettings({});
    assert.equal(res.migrated, false);
    assert.deepEqual(res.settings, DEFAULTS);
  });

  it('keeps valid v3 settings untouched', () => {
    const res = migrateSettings({ triggerPercent: 88, targetPercent: 60 });
    assert.equal(res.migrated, false);
    assert.equal(res.settings.triggerPercent, 88);
    assert.equal(res.settings.targetPercent, 60);
  });

  it('migrates v2 settings while preserving tool-prune and operational preferences', () => {
    const v2 = {
      compactHeadroomTokens: 65536,
      speculativeHeadroomTokens: 131072,
      retainVerbatimRatio: 0.4,
      pruneMinReductionRatio: 0.5,
      pruneThresholdChars: 16384,
      pruneHeadChars: 6144,
      pruneTailChars: 2048,
      summaryMaxTokens: 12288,
      enableSpeculative: false,
      prewarmLocalKv: false,
      maxCompactionPasses: 3,
      maxOverflowRetries: 4,
    };
    const res = migrateSettings(v2);
    assert.equal(res.migrated, true);
    assert.equal(res.fromVersion, 'v2');
    assert.equal(res.settings.triggerPercent, 85);
    assert.equal(res.settings.targetPercent, 65);
    assert.equal(res.settings.pruneZonePercent, 50);
    assert.equal(res.settings.summarizePercent, 33);
    assert.equal(res.settings.pruneThresholdChars, 16384);
    assert.equal(res.settings.pruneHeadChars, 6144);
    assert.equal(res.settings.pruneTailChars, 2048);
    assert.equal(res.settings.summaryMaxTokens, 12288);
    assert.equal(res.settings.enableSpeculative, false);
    assert.equal(res.settings.prewarmLocalKv, false);
    assert.equal(res.settings.maxCompactionPasses, 3);
    assert.equal(res.settings.maxOverflowRetries, 4);
  });

  it('migrates v1 settings cleanly', () => {
    const res = migrateSettings({ outputBuffer: 32768, retainPercent: 40 });
    assert.equal(res.migrated, true);
    assert.equal(res.fromVersion, 'v1');
    assert.equal(res.settings.triggerPercent, 85);
    assert.equal(res.settings.targetPercent, 65);
  });
});

describe('policy: resolveContextPlan', () => {
  it('computes default 85% trigger / 65% target / 50% prune / 35% verbatim / 80% speculative', () => {
    const plan = resolveContextPlan(DEFAULTS, 200000);
    assert.equal(plan.triggerTokens, 170000);
    assert.equal(plan.outputReserveTokens, 30000);
    assert.equal(plan.targetTokens, 130000);
    assert.equal(plan.pruneZoneTokens, 100000);
    assert.equal(plan.verbatimTailTokens, 70000);
    assert.equal(plan.speculativeTriggerTokens, 160000);
    assert.equal(plan.modelMaxTokensApplied, false);
  });

  it('supports output-tokens trigger mode clamped to [50%, 95%]', () => {
    const s = validateSettings({ triggerMode: 'output-tokens', outputReserveTokens: 40000 });
    const plan = resolveContextPlan(s, 200000);
    assert.equal(plan.triggerTokens, 160000);
    assert.equal(plan.outputReserveTokens, 40000);

    // Huge reserve clamps to 50% floor.
    const huge = validateSettings({ triggerMode: 'output-tokens', outputReserveTokens: 180000 });
    const clampedLow = resolveContextPlan(huge, 200000);
    assert.equal(clampedLow.triggerTokens, 100000);
    assert.ok(clampedLow.targetTokens < clampedLow.triggerTokens);

    // Tiny reserve clamps to 95% ceiling.
    const tiny = validateSettings({ triggerMode: 'output-tokens', outputReserveTokens: 1024 });
    const clampedHigh = resolveContextPlan(tiny, 200000);
    assert.equal(clampedHigh.triggerTokens, 190000);
  });

  it('honors real model maxTokens (< 50% window) and ignores bogus maxTokens === contextWindow', () => {
    // Real cap: 65536 on 262144 window (25%) -> trigger capped to 196608 (75%) instead of 85% (222822).
    const capped = resolveContextPlan(DEFAULTS, 262144, 65536);
    assert.equal(capped.triggerTokens, 196608);
    assert.equal(capped.modelMaxTokensApplied, true);
    assert.equal(capped.outputReserveTokens, 65536);

    // Bogus cap: maxTokens === contextWindow (Basalt/Flint/SubQ/Kimi) -> ignored!
    const bogus = resolveContextPlan(DEFAULTS, 262144, 262144);
    assert.equal(bogus.triggerTokens, Math.floor(262144 * 0.85));
    assert.equal(bogus.modelMaxTokensApplied, false);

    // Disabled checkbox -> does not clamp even for real cap.
    const disabled = validateSettings({ honorModelMaxTokens: false });
    const uncapped = resolveContextPlan(disabled, 262144, 65536);
    assert.equal(uncapped.triggerTokens, Math.floor(262144 * 0.85));
    assert.equal(uncapped.modelMaxTokensApplied, false);
  });
});
