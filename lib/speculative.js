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
  }

  get(sessionId) {
    return this.jobs.get(sessionId);
  }

  /**
   * Launch at most one non-blocking speculative summary per session when:
   * - `enableSpeculative` is true
   * - Step 1 dry-run prune alone will NOT cut the older region by `pruneMinReductionRatio`
   * - No identical span job is already running or ready
   * Never writes `compaction/start` during speculation.
   */
  maybeStart({
    session,
    agent,
    header,
    partition,
    olderPrunePlan,
    settings,
    mode,
    summarizeFn,
    buildCheckpointFn,
    prewarmFn,
    meter,
    logger,
  }) {
    if (!settings.enableSpeculative || !partition?.oldestHalf) return null;

    // Skip speculative LLM call when Step 1 dry-run prune alone will suffice.
    const olderTokens = partition.older.tokens;
    const pruneRatio = olderTokens > 0 ? (olderPrunePlan?.totalSavedTokens || 0) / olderTokens : 0;
    if (pruneRatio >= settings.pruneMinReductionRatio) {
      return null;
    }

    const span = partition.oldestHalf;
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
      newerHalfSeqs: partition.newerHalf ? [...partition.newerHalf.seqs] : [],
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
    // Prevent unhandled rejection noise.
    job.promise.catch(() => {});

    this.jobs.set(session.id, job);
    return job;
  }

  /**
   * Look up a running or ready speculative job whose immutable prefix span is
   * still intact (`assertSelectedSpanStable`) and sits entirely before the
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

  disposeAll() {
    for (const sessionId of [...this.jobs.keys()]) {
      this.abortSession(sessionId);
    }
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
}
