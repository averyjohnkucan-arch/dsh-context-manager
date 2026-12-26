import { assertSelectedSpanStable } from './planner.js';
import { buildSummarizationInput } from './summarizer.js';

export const LOCAL_PROVIDERS = new Set(['basalt', 'ninfer', 'strata', 'dory', 'lfm']);

/**
 * Determine whether speculative background compaction can safely run concurrently
 * alongside a foreground turn, or must wait for idle think-time between turns.
 * - Cloud providers -> `'concurrent-cloud'` (concurrent summary, NEVER pre-warm KV)
 * - Multi-slot local Basalt -> `'concurrent-local'` (concurrent summary + optional KV pre-warm)
 * - Single-slot local models -> `'idle-local'` (idle-only, aborts if foreground resumes below hard trigger)
 */
export function detectConcurrencyMode(ctx, provider, model) {
  if (!LOCAL_PROVIDERS.has(provider)) return 'concurrent-cloud';
  if (provider === 'basalt') {
    try {
      const reg = ctx.llm?.registration?.('basalt');
      const profile = reg?.adapter?.profile?.(model);
      if (profile) {
        const deepseekMulti =
          [2, 4].includes(profile.maxRunning) &&
          profile.model?.architecture === 'deepseek41' &&
          profile.engineOptions?.['kv-pool'] === true;
        const qwenMulti =
          Number.isInteger(profile.maxRunning) &&
          profile.maxRunning >= 2 &&
          profile.model?.architecture === 'qwen4exp' &&
          profile.engineOptions?.['cvec-decode-only'] !== true;
        if (deepseekMulti || qwenMulti) return 'concurrent-local';
      }
    } catch {
      // Fall back to safe idle-only mode if profile lookup fails.
    }
  }
  return 'idle-local';
}

export class SpeculativeManager {
  constructor() {
    this.jobs = new Map();
    this.tracking = new Map();
  }

  get(sessionId) {
    return this.jobs.get(sessionId);
  }

  getTracking(sessionId) {
    return this.tracking.get(sessionId);
  }

  /**
   * Read-only check of whether Stage 1 tool pruning alone will reach `plan.targetTokens`
   * when context reaches `plan.triggerTokens`.
   */
  updateTracking({ sessionId, measurementTotalTokens, plan, pruneZone, prunePlan }) {
    const prunableTokens = prunePlan?.totalSavedTokens || 0;
    const pruneZoneTokens = pruneZone?.tokens || 0;
    const projectedTotalAtTrigger = Math.max(measurementTotalTokens, plan.triggerTokens);
    const projectedPostPruneAtTrigger = projectedTotalAtTrigger - prunableTokens;
    const pruneWillSuffice =
      (prunePlan?.candidates?.length || 0) > 0 &&
      projectedPostPruneAtTrigger <= plan.targetTokens;

    const entry = {
      sessionId,
      prunableTokens,
      pruneZoneTokens,
      triggerTokens: plan.triggerTokens,
      targetTokens: plan.targetTokens,
      speculativeTriggerTokens: plan.speculativeTriggerTokens,
      projectedPostPruneAtTrigger,
      pruneWillSuffice,
      updatedAt: Date.now(),
    };
    this.tracking.set(sessionId, entry);
    return entry;
  }

  /**
   * Option A (Lead-in window gated):
   * - Updates read-only prune-sufficiency tracking.
   * - Does nothing (0 LLM calls) if speculative is disabled, outside the lead-in
   *   window (`< trigger - speculativeLead%`), or Stage 1 pruning alone will hit `targetTokens`.
   * - Otherwise pre-summarizes the bottom `summarizePercent%` span in the background
   *   while the conversation prefix is hot in KV cache.
   * Never writes `compaction/start` during speculation.
   */
  maybeStart({
    session,
    agent,
    header,
    measurementTotalTokens,
    plan,
    pruneZone,
    prunePlan,
    summarizeSelection,
    inSpeculativeWindow,
    settings,
    mode,
    summarizeFn,
    buildCheckpointFn,
    prewarmFn,
    meter,
    logger,
  }) {
    const track = this.updateTracking({
      sessionId: session.id,
      measurementTotalTokens,
      plan,
      pruneZone,
      prunePlan,
    });

    if (
      !settings.enableSpeculative ||
      !inSpeculativeWindow ||
      track.pruneWillSuffice ||
      !summarizeSelection?.summarizeSpan
    ) {
      return null;
    }

    const span = summarizeSelection.summarizeSpan;
    const provider = header.config.provider;
    const model = header.config.model;
    const fingerprint = `${provider}/${model}:${span.start}:${span.end}:${span.seqs.join(',')}`;

    const existing = this.jobs.get(session.id);
    if (
      existing &&
      existing.fingerprint === fingerprint &&
      (existing.status === 'running' || existing.status === 'ready')
    ) {
      return existing;
    }

    if (existing) this.abortSession(session.id);

    const controller = new AbortController();
    const selectedNodes = span.nodes;
    const shadowedTokenCount = selectedNodes.reduce(
      (sum, node) => sum + (node.heuristicTokens ?? node.tokens),
      0,
    );
    const shadowedRouteTokenCount = selectedNodes.reduce((sum, node) => sum + node.tokens, 0);
    const input = buildSummarizationInput(session, span.seqs);

    const job = {
      sessionId: session.id,
      fingerprint,
      provider,
      model,
      mode,
      start: span.start,
      end: span.end,
      shadowedSeqs: [...span.seqs],
      selectedNodes: selectedNodes.map((n) => ({ ...n })),
      shadowedTokenCount,
      shadowedRouteTokenCount,
      middleTierSeqs: summarizeSelection.middleTier ? [...summarizeSelection.middleTier.seqs] : [],
      controller,
      status: 'running',
      result: null,
      checkpointMessage: null,
      prewarmed: false,
      error: null,
      createdAt: Date.now(),
      promise: null,
    };

    job.promise = (async () => {
      try {
        const summaryResult = await summarizeFn(input, agent, controller.signal);
        if (controller.signal.aborted) {
          job.status = 'aborted';
          return null;
        }
        const previewCheckpoint = buildCheckpointFn(summaryResult.summary);
        const framedTokens = meter.estimateMessage(previewCheckpoint);
        if (framedTokens >= shadowedRouteTokenCount) {
          throw new Error(
            `speculative summary did not shrink span (${framedTokens} >= ${shadowedRouteTokenCount})`,
          );
        }
        job.result = summaryResult;
        job.checkpointMessage = previewCheckpoint;
        job.status = 'ready';

        // Best-effort local KV pre-warming ONLY on multi-slot local models.
        if (
          mode === 'concurrent-local' &&
          settings.prewarmLocalKv &&
          typeof prewarmFn === 'function' &&
          !controller.signal.aborted
        ) {
          void Promise.resolve(prewarmFn(job, controller.signal))
            .then((ok) => {
              if (ok) job.prewarmed = true;
            })
            .catch(() => {});
        }
        return job;
      } catch (error) {
        if (controller.signal.aborted) {
          job.status = 'aborted';
        } else {
          job.status = 'failed';
          job.error = error;
          logger?.debug?.(
            `speculative pre-compaction failed for ${session.id}: ${error?.message || String(error)}`,
          );
        }
        return null;
      }
    })();
    job.promise.catch(() => {});

    this.jobs.set(session.id, job);
    return job;
  }

  /**
   * Look up a running or ready speculative job whose immutable prefix span is
   * still intact (`assertSelectedSpanStable`) and sits strictly before the
   * protected verbatim tail.
   */
  findReusable(session, meter, header, targetStart, tailFirstSeq, pairing) {
    const job = this.jobs.get(session.id);
    if (!job) return null;
    if (job.status !== 'running' && job.status !== 'ready') return null;
    if (job.provider !== header.config.provider || job.model !== header.config.model) return null;
    if (job.start !== targetStart) return null;

    try {
      assertSelectedSpanStable(session, meter, job, pairing);
    } catch {
      this.abortSession(session.id);
      return null;
    }

    if (tailFirstSeq !== undefined) {
      const nodes = session.surface.nodes;
      const endIdx = nodes.indexOf(job.end);
      const tailIdx = nodes.indexOf(tailFirstSeq);
      if (tailIdx !== -1 && endIdx >= tailIdx) {
        this.abortSession(session.id);
        return null;
      }
    }
    return job;
  }

  abortIdleIfRunning(sessionId) {
    const job = this.jobs.get(sessionId);
    if (job && job.mode === 'idle-local' && job.status === 'running') {
      this.abortSession(sessionId);
      return true;
    }
    return false;
  }

  abortSession(sessionId) {
    const job = this.jobs.get(sessionId);
    if (!job) return;
    this.jobs.delete(sessionId);
    if (!job.controller.signal.aborted) {
      job.controller.abort(new Error('speculative compaction superseded'));
    }
    if (job.status === 'running') job.status = 'aborted';
  }

  clearTracking(sessionId) {
    this.tracking.delete(sessionId);
  }

  disposeAll() {
    for (const sessionId of [...this.jobs.keys()]) {
      this.abortSession(sessionId);
    }
    this.tracking.clear();
  }

  snapshot() {
    return [...this.jobs.values()].map((job) => ({
      sessionId: job.sessionId,
      provider: job.provider,
      model: job.model,
      mode: job.mode,
      status: job.status,
      span: { start: job.start, end: job.end, count: job.shadowedSeqs.length },
      shadowedRouteTokenCount: job.shadowedRouteTokenCount,
      prewarmed: job.prewarmed,
      createdAt: job.createdAt,
    }));
  }

  trackingSnapshot() {
    return [...this.tracking.values()];
  }
}
