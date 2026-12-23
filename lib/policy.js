export const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n';
const PRUNE_MARKER_POINTS = Array.from(PRUNE_MARKER).length;

export const DEFAULTS = Object.freeze({
  compactHeadroomTokens: 65536,
  speculativeHeadroomTokens: 131072,
  retainVerbatimRatio: 0.4,
  pruneMinReductionRatio: 0.5,
  pruneThresholdChars: 8192,
  pruneHeadChars: 4096,
  pruneTailChars: 1024,
  summaryMaxTokens: 8192,
  enableSpeculative: true,
  prewarmLocalKv: true,
  maxCompactionPasses: 2,
  maxOverflowRetries: 2,
});

function assertSafeInt(name, value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
}

function assertRatio(name, value, minExclusive, maxInclusive) {
  if (!Number.isFinite(value) || value <= minExclusive || value > maxInclusive) {
    throw new Error(`${name} must be > ${minExclusive} and <= ${maxInclusive}`);
  }
}

export function validateSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Settings must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(DEFAULTS, key)) {
      throw new Error(`Unknown setting: ${key}`);
    }
  }
  const next = { ...DEFAULTS, ...input };
  assertSafeInt('compactHeadroomTokens', next.compactHeadroomTokens, 1024, 16777216);
  assertSafeInt('speculativeHeadroomTokens', next.speculativeHeadroomTokens, 1024, 16777216);
  assertRatio('retainVerbatimRatio', next.retainVerbatimRatio, 0, 0.85);
  assertRatio('pruneMinReductionRatio', next.pruneMinReductionRatio, 0, 1);
  assertSafeInt('pruneThresholdChars', next.pruneThresholdChars, 256, 4194304);
  assertSafeInt('pruneHeadChars', next.pruneHeadChars, 0, 4194304);
  assertSafeInt('pruneTailChars', next.pruneTailChars, 0, 4194304);
  if (next.pruneHeadChars + PRUNE_MARKER_POINTS + next.pruneTailChars > next.pruneThresholdChars) {
    throw new Error('pruneHeadChars + marker + pruneTailChars must not exceed pruneThresholdChars');
  }
  assertSafeInt('summaryMaxTokens', next.summaryMaxTokens, 512, 65536);
  if (typeof next.enableSpeculative !== 'boolean') {
    throw new Error('enableSpeculative must be a boolean');
  }
  if (typeof next.prewarmLocalKv !== 'boolean') {
    throw new Error('prewarmLocalKv must be a boolean');
  }
  if (next.enableSpeculative && next.speculativeHeadroomTokens < next.compactHeadroomTokens) {
    throw new Error('speculativeHeadroomTokens must be >= compactHeadroomTokens when speculative compaction is enabled');
  }
  assertSafeInt('maxCompactionPasses', next.maxCompactionPasses, 1, 8);
  assertSafeInt('maxOverflowRetries', next.maxOverflowRetries, 0, 8);
  return Object.freeze(next);
}

/**
 * Migrate v1/rc5 settings (`{ outputBuffer, retainPercent }`) into v2 settings.
 * Returns `{ settings, migrated }`.
 */
export function migrateSettings(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || Object.keys(saved).length === 0) {
    return { settings: DEFAULTS, migrated: false };
  }
  if ('compactHeadroomTokens' in saved) {
    return { settings: validateSettings(saved), migrated: false };
  }
  // Legacy v1/rc5 settings migration: preserve user's retainPercent if valid.
  const patch = {};
  if (typeof saved.retainPercent === 'number' && Number.isFinite(saved.retainPercent)) {
    const ratio = saved.retainPercent / 100;
    if (ratio > 0 && ratio <= 0.85) {
      patch.retainVerbatimRatio = Number(ratio.toFixed(4));
    }
  }
  if (Number.isSafeInteger(saved.outputBuffer) && saved.outputBuffer > DEFAULTS.compactHeadroomTokens) {
    patch.compactHeadroomTokens = Math.min(saved.outputBuffer, 16777216);
    patch.speculativeHeadroomTokens = Math.max(DEFAULTS.speculativeHeadroomTokens, patch.compactHeadroomTokens * 2);
  }
  return { settings: validateSettings(patch), migrated: true };
}

/**
 * Compute headroom-based hard & speculative trigger budgets for any context window.
 * Guarantees `0 < speculativeTriggerTokens < compactTriggerTokens < contextWindow`
 * across small (32k-262k) and huge (1M-4M+) windows, while ignoring bogus
 * `headerMaxTokens >= contextWindow * 0.5` caps (e.g., models declaring maxTokens == contextWindow).
 */
export function resolveHeadroomPlan(settings, contextWindow, headerMaxTokens) {
  if (!Number.isInteger(contextWindow) || contextWindow < 4096) {
    throw new Error(`contextWindow (${contextWindow}) must be an integer >= 4096`);
  }
  const maxCompactHeadroom = Math.floor(contextWindow * 0.35);
  const minCompactHeadroom = Math.min(4096, Math.floor(contextWindow * 0.10));

  let baseHeadroom = settings.compactHeadroomTokens;
  if (
    Number.isInteger(headerMaxTokens) &&
    headerMaxTokens > 0 &&
    headerMaxTokens < contextWindow * 0.5
  ) {
    baseHeadroom = Math.max(baseHeadroom, headerMaxTokens);
  }

  const effectiveCompactHeadroom = Math.max(
    minCompactHeadroom,
    Math.min(baseHeadroom, maxCompactHeadroom),
  );
  const compactTriggerTokens = contextWindow - effectiveCompactHeadroom;

  const minSpecGap = Math.min(16384, Math.floor(contextWindow * 0.10));
  const maxSpecHeadroom = Math.floor(contextWindow * 0.55);
  const rawSpecHeadroom = Math.max(
    settings.speculativeHeadroomTokens,
    effectiveCompactHeadroom + minSpecGap,
  );
  const effectiveSpeculativeHeadroom = Math.max(
    effectiveCompactHeadroom + 1,
    Math.min(rawSpecHeadroom, maxSpecHeadroom),
  );
  const speculativeTriggerTokens = contextWindow - effectiveSpeculativeHeadroom;
  const minUsefulPruneGain = Math.min(8192, Math.floor(effectiveCompactHeadroom * 0.25));

  return Object.freeze({
    contextWindow,
    effectiveCompactHeadroom,
    compactTriggerTokens,
    effectiveSpeculativeHeadroom,
    speculativeTriggerTokens,
    minUsefulPruneGain,
  });
}
