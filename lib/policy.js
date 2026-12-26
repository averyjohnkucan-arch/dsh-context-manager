export const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n';
export const PRUNE_MARKER_POINTS = Array.from(PRUNE_MARKER).length;

export const DEFAULTS = Object.freeze({
  triggerMode: 'percent',
  triggerPercent: 85,
  outputReserveTokens: 32768,
  honorModelMaxTokens: true,
  targetPercent: 65,
  pruneZonePercent: 50,
  summarizePercent: 33,
  pruneThresholdChars: 8192,
  pruneHeadChars: 4096,
  pruneTailChars: 1024,
  summaryMaxTokens: 8192,
  compactOnTurnEnd: true,
  enableSpeculative: true,
  speculativeLeadPercent: 5,
  prewarmLocalKv: true,
  maxCompactionPasses: 2,
  maxOverflowRetries: 2,
});

function assertSafeInt(name, value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
}

function assertBoolean(name, value) {
  if (typeof value !== 'boolean') {
    throw new Error(`${name} must be a boolean`);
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

  if (next.triggerMode !== 'percent' && next.triggerMode !== 'output-tokens') {
    throw new Error("triggerMode must be 'percent' or 'output-tokens'");
  }
  assertSafeInt('triggerPercent', next.triggerPercent, 50, 95);
  assertSafeInt('outputReserveTokens', next.outputReserveTokens, 1024, 16777216);
  assertBoolean('honorModelMaxTokens', next.honorModelMaxTokens);
  assertSafeInt('targetPercent', next.targetPercent, 20, 90);
  assertSafeInt('pruneZonePercent', next.pruneZonePercent, 10, 85);
  assertSafeInt('summarizePercent', next.summarizePercent, 10, 80);

  if (next.targetPercent >= next.triggerPercent) {
    throw new Error('targetPercent must be strictly less than triggerPercent');
  }
  if (next.pruneZonePercent > next.triggerPercent - 5) {
    throw new Error('pruneZonePercent must be at most triggerPercent - 5 (leave >= 5% verbatim)');
  }

  assertSafeInt('pruneThresholdChars', next.pruneThresholdChars, 256, 4194304);
  assertSafeInt('pruneHeadChars', next.pruneHeadChars, 0, 4194304);
  assertSafeInt('pruneTailChars', next.pruneTailChars, 0, 4194304);
  if (next.pruneHeadChars + PRUNE_MARKER_POINTS + next.pruneTailChars > next.pruneThresholdChars) {
    throw new Error('pruneHeadChars + marker + pruneTailChars must not exceed pruneThresholdChars');
  }

  assertSafeInt('summaryMaxTokens', next.summaryMaxTokens, 512, 65536);
  assertBoolean('compactOnTurnEnd', next.compactOnTurnEnd);
  assertBoolean('enableSpeculative', next.enableSpeculative);
  assertSafeInt('speculativeLeadPercent', next.speculativeLeadPercent, 1, 25);
  assertBoolean('prewarmLocalKv', next.prewarmLocalKv);
  assertSafeInt('maxCompactionPasses', next.maxCompactionPasses, 1, 8);
  assertSafeInt('maxOverflowRetries', next.maxOverflowRetries, 0, 8);

  return Object.freeze(next);
}

/**
 * Migrate v1 (`{ outputBuffer, retainPercent }`) or v2 (`{ compactHeadroomTokens, ... }`)
 * settings into v3 KISS settings, preserving compatible per-tool-call & operational options.
 * Returns `{ settings, migrated, fromVersion }`.
 */
export function migrateSettings(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || Object.keys(saved).length === 0) {
    return { settings: DEFAULTS, migrated: false, fromVersion: null };
  }
  if ('triggerPercent' in saved) {
    return { settings: validateSettings(saved), migrated: false, fromVersion: null };
  }

  const fromVersion = 'compactHeadroomTokens' in saved ? 'v2' : 'v1';
  const patch = {};

  const copyInt = (key, min, max) => {
    if (Number.isSafeInteger(saved[key]) && saved[key] >= min && saved[key] <= max) {
      patch[key] = saved[key];
    }
  };
  const copyBool = (key) => {
    if (typeof saved[key] === 'boolean') {
      patch[key] = saved[key];
    }
  };

  copyInt('pruneThresholdChars', 256, 4194304);
  copyInt('pruneHeadChars', 0, 4194304);
  copyInt('pruneTailChars', 0, 4194304);
  const thr = patch.pruneThresholdChars ?? DEFAULTS.pruneThresholdChars;
  const head = patch.pruneHeadChars ?? DEFAULTS.pruneHeadChars;
  const tail = patch.pruneTailChars ?? DEFAULTS.pruneTailChars;
  if (head + PRUNE_MARKER_POINTS + tail > thr) {
    delete patch.pruneThresholdChars;
    delete patch.pruneHeadChars;
    delete patch.pruneTailChars;
  }

  copyInt('summaryMaxTokens', 512, 65536);
  copyBool('enableSpeculative');
  copyBool('prewarmLocalKv');
  copyInt('maxCompactionPasses', 1, 8);
  copyInt('maxOverflowRetries', 0, 8);

  return { settings: validateSettings(patch), migrated: true, fromVersion };
}

/**
 * Resolve concrete token budgets for any context window and optional model max-output cap.
 * Guarantees `targetTokens < triggerTokens < contextWindow`,
 * `speculativeTriggerTokens < triggerTokens`, and `verbatimTailTokens >= 5%` of window.
 * Ignores bogus `modelMaxTokens >= contextWindow * 0.5` declarations (e.g., models
 * declaring `maxTokens === contextWindow`).
 */
export function resolveContextPlan(settings, contextWindow, modelMaxTokens) {
  if (!Number.isInteger(contextWindow) || contextWindow < 4096) {
    throw new Error(`contextWindow (${contextWindow}) must be an integer >= 4096`);
  }

  const minTrigger = Math.floor(contextWindow * 0.50);
  const maxTrigger = Math.floor(contextWindow * 0.95);

  const rawTrigger =
    settings.triggerMode === 'output-tokens'
      ? Math.max(minTrigger, Math.min(maxTrigger, contextWindow - settings.outputReserveTokens))
      : Math.floor(contextWindow * (settings.triggerPercent / 100));

  let triggerTokens = rawTrigger;
  let modelMaxTokensApplied = false;
  if (
    settings.honorModelMaxTokens &&
    Number.isInteger(modelMaxTokens) &&
    modelMaxTokens > 0 &&
    modelMaxTokens < contextWindow * 0.5
  ) {
    const capTrigger = Math.max(minTrigger, contextWindow - modelMaxTokens);
    if (capTrigger < triggerTokens) {
      triggerTokens = capTrigger;
      modelMaxTokensApplied = true;
    }
  }

  const outputReserveTokens = contextWindow - triggerTokens;
  const effectiveTriggerPercent = (triggerTokens / contextWindow) * 100;

  const minGap = Math.max(1024, Math.floor(contextWindow * 0.05));
  const targetTokens = Math.min(
    Math.floor(contextWindow * (settings.targetPercent / 100)),
    Math.max(1024, triggerTokens - minGap),
  );

  const pruneZoneTokens = Math.min(
    Math.floor(contextWindow * (settings.pruneZonePercent / 100)),
    Math.max(0, triggerTokens - minGap),
  );
  const verbatimTailTokens = Math.max(0, triggerTokens - pruneZoneTokens);

  const speculativeLeadTokens = Math.floor(contextWindow * (settings.speculativeLeadPercent / 100));
  const speculativeTriggerTokens = Math.max(
    targetTokens,
    Math.min(triggerTokens - 1, triggerTokens - speculativeLeadTokens),
  );

  return Object.freeze({
    contextWindow,
    triggerTokens,
    outputReserveTokens,
    effectiveTriggerPercent,
    modelMaxTokensApplied,
    targetTokens,
    pruneZoneTokens,
    verbatimTailTokens,
    speculativeTriggerTokens,
    speculativeLeadTokens,
    summarizePercent: settings.summarizePercent,
  });
}
