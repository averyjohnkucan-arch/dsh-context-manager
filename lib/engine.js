import { randomUUID } from 'node:crypto';
import { DEFAULTS, resolveContextPlan, validateSettings } from './policy.js';
import { commitPrunePlan, planPruneInRange } from './prune.js';
import {
  SurfaceChangedError,
  assertSelectedSpanStable,
  assertWholeSurfaceUnchanged,
  olderSeqsAfter,
  partitionForPrune,
  projectPruneZoneAtTrigger,
  selectBalancedRange,
  selectSummarizeSpanAfterPrune,
  validateSurfaceRegion,
} from './planner.js';
import {
  buildSimulatedPostCommitMessages,
  buildSummarizationInput,
  frameSummary,
  prewarmLocalKvPrefix,
  summarizeSpan,
} from './summarizer.js';
import { SpeculativeManager, detectConcurrencyMode } from './speculative.js';

const CONTEXT_WINDOW_EXCEEDED_FALLBACK = 'CONTEXT_WINDOW_EXCEEDED';

class DefaultManualCompactionError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ManualCompactionError';
    this.code = code;
  }
}

function defaultErrorChain(error) {
  return error instanceof Error ? error.message : String(error);
}

function defaultCreateUserMessage({ content, source }) {
  return Object.freeze({ role: 'user', content, source });
}

function defaultCompactCheckpointSource(compactionId, sourceCommandId) {
  return {
    kind: 'compact-checkpoint',
    compactionId,
    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
  };
}

function defaultPairing() {
  return {
    balancedBefore: () => true,
    balancedAfter: () => true,
  };
}

function routedTarget(session) {
  const config = session.requestHeader?.()?.config;
  if (!config || !config.provider || !config.model) return undefined;
  return { provider: config.provider, model: config.model };
}

function inspectCompactionEntryState(session, SessionSeqFn) {
  let openTurn = null;
  let openTurnKnown = false;
  let unmatchedCompactionStart;
  let compactionKnown = false;
  let latestEndSeedSeq;
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeqFn ? SessionSeqFn(seq) : seq);
    if (!event) continue;
    if (latestEndSeedSeq === undefined && event.type === 'session/end-seed') {
      latestEndSeedSeq = event.seq;
    }
    if (!compactionKnown) {
      if (event.type === 'compaction/start') {
        unmatchedCompactionStart = event;
        compactionKnown = true;
      } else if (event.type === 'compaction/end') {
        compactionKnown = true;
      }
    }
    if (!openTurnKnown) {
      if (event.type === 'turn/start') {
        openTurn = event.data.turn;
        openTurnKnown = true;
      } else if (event.type === 'turn/end') {
        openTurnKnown = true;
      }
    }
    if (openTurnKnown && compactionKnown && latestEndSeedSeq !== undefined) break;
  }
  return { openTurn, unmatchedCompactionStart, latestEndSeedSeq };
}

function assertCompactionInactive(entryState, stage, ManualErrorCtor) {
  const { unmatchedCompactionStart, latestEndSeedSeq } = entryState;
  if (
    unmatchedCompactionStart === undefined ||
    (latestEndSeedSeq !== undefined && latestEndSeedSeq > unmatchedCompactionStart.seq)
  ) {
    return;
  }
  throw new ManualErrorCtor(
    'busy',
    `${stage}: compaction already in progress; the session compaction lock is already active`,
  );
}

/**
 * Create the 3-tier KISS ContextManagerEngine class bound to a base CompactionEngine
 * class (either real `@deepseek-ai/dsh-compaction` CompactionEngine or a test stub).
 */
export function createContextManagerEngineClass(BaseCompactionEngine, runtime = {}) {
  const ManualErrorCtor = runtime.ManualCompactionError || DefaultManualCompactionError;
  const CompactionIdFn = runtime.CompactionId || ((id) => id);
  const compactCheckpointSourceFn =
    runtime.compactCheckpointSource || defaultCompactCheckpointSource;
  const createUserMessageFn = runtime.createUserMessage || defaultCreateUserMessage;
  const freezeMessageFn = runtime.freezeMessage;
  const errorChainFn = runtime.errorChain || defaultErrorChain;
  const SessionSeqFn = runtime.SessionSeq;
  const CONTEXT_OVERFLOW_CODE =
    runtime.CONTEXT_WINDOW_EXCEEDED_CODE || CONTEXT_WINDOW_EXCEEDED_FALLBACK;
  const LlmErrorCtor = runtime.LlmError;
  const pairing =
    runtime.toolPairingBalancedBefore && runtime.toolPairingBalancedAfter
      ? {
          balancedBefore: runtime.toolPairingBalancedBefore,
          balancedAfter: runtime.toolPairingBalancedAfter,
        }
      : defaultPairing();

  return class ContextManagerEngine extends BaseCompactionEngine {
    static inject = ['llm', 'tokenMeter', 'sessions'];

    constructor(ctx, initialSettings = DEFAULTS, overrides = {}) {
      super(ctx);
      this.settings = validateSettings(initialSettings);
      this.speculative = new SpeculativeManager();
      this.overflowRetries = new WeakMap();
      this.overflowAgents = new WeakMap();
      this.recent = new Map();
      this.idleHandling = new Set();
      this._summarizeOverride = overrides.summarize;
      this._prewarmOverride = overrides.prewarm;
      if (overrides.registerHooks !== false) {
        this._registerAutomaticHooks();
      }
    }

    configure(nextSettings) {
      this.settings = validateSettings(nextSettings);
      if (!this.settings.enableSpeculative) {
        this.speculative.disposeAll();
      }
    }

    remember(sessionId, entry) {
      this.recent.delete(sessionId);
      this.recent.set(sessionId, { ...entry, timestamp: Date.now() });
      while (this.recent.size > 20) {
        this.recent.delete(this.recent.keys().next().value);
      }
    }

    recentEvents() {
      return [...this.recent.entries()].map(([sessionId, value]) => ({
        sessionId,
        ...value,
      }));
    }

    async summarize(input, agent, signal) {
      if (this._summarizeOverride) {
        return this._summarizeOverride(input, agent, signal);
      }
      return summarizeSpan(this.ctx, this.settings, input, agent, signal, runtime);
    }

    async _resolveModelPlan(header, signal) {
      const target = header?.config;
      if (!target?.provider || !target?.model) return null;
      const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
      if (!info?.context?.contextWindow) return null;
      const modelMaxTokens = target.maxTokens ?? info.defaultMaxTokens;
      const plan = resolveContextPlan(this.settings, info.context.contextWindow, modelMaxTokens);
      return { info, plan };
    }

    _registerAutomaticHooks() {
      const { ctx } = this;

      ctx.on('agent/pre-step', async ({ agent, modelSelection, signal }, next) => {
        if (!signal.aborted) {
          const header = agent.session.requestHeader?.();
          const hasSwitch =
            header &&
            modelSelection?.provider &&
            modelSelection?.model &&
            (header.config?.provider !== modelSelection.provider ||
              header.config?.model !== modelSelection.model);

          if (hasSwitch) {
            this.speculative.abortSession(agent.session.id);
            const switchedHeader = {
              ...header,
              config: {
                provider: modelSelection.provider,
                model: modelSelection.model,
                ...(modelSelection.reasoningEffort !== undefined
                  ? { reasoningEffort: modelSelection.reasoningEffort }
                  : {}),
              },
            };
            try {
              await this.compactPressure(agent, switchedHeader, signal, true);
            } catch (error) {
              signal.throwIfAborted?.();
              const message = `Cannot switch to ${modelSelection.provider}/${modelSelection.model}: context compaction failed: ${errorChainFn(error)}.`;
              if (LlmErrorCtor) {
                throw new LlmErrorCtor(message, 'MODEL_SWITCH_COMPACTION_FAILED', { cause: error });
              }
              const err = new Error(message, { cause: error });
              err.code = 'MODEL_SWITCH_COMPACTION_FAILED';
              throw err;
            }
          } else {
            try {
              if (header && routedTarget(agent.session)) {
                const resolved = await this._resolveModelPlan(header, signal);
                if (resolved) {
                  const { plan } = resolved;
                  const measurement = ctx.tokenMeter.measure(agent.session, header);
                  if (measurement.totalTokens < plan.triggerTokens) {
                    this.speculative.abortIdleIfRunning(agent.session.id);
                    const mode = detectConcurrencyMode(
                      ctx,
                      header.config.provider,
                      header.config.model,
                    );
                    const inSpeculativeWindow =
                      measurement.totalTokens >= plan.speculativeTriggerTokens;
                    const allowStart =
                      inSpeculativeWindow &&
                      (mode === 'concurrent-local' || mode === 'concurrent-cloud');
                    this._evaluateSpeculative(agent, header, plan, measurement, mode, allowStart);
                  } else {
                    const result = await this.compactIfNeeded(agent, 'pressure', signal);
                    if (result !== null) {
                      ctx.logger?.info?.(
                        `context compaction (step pressure): shadowed ${result.shadowedSeqs.length} nodes ` +
                          `(~${result.shadowedTokenCount} tokens)`,
                      );
                    }
                  }
                }
              }
            } catch (error) {
              ctx.logger?.warn?.(
                `context compaction pre-step failed: ${errorChainFn(error)}; continuing the turn`,
              );
            }
          }
        }
        return next();
      });

      ctx.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle') return;
        this.overflowRetries.delete(agent);
        void this._handleIdle(agent).catch(() => {});
      });

      // Model-switch compaction (matches stock BasicCompactionEngine contract).
      ctx.on(
        'agent/request',
        async ({ agent, signal }, next) => {
          const config = await next();
          const previous = agent.session.requestHeader?.();
          if (
            signal.aborted ||
            !previous ||
            !config.provider ||
            !config.model ||
            (previous.config.provider === config.provider && previous.config.model === config.model)
          ) {
            return config;
          }
          this.speculative.abortSession(agent.session.id);
          try {
            const header = { ...previous, config };
            await this.compactPressure(agent, header, signal, true);
          } catch (error) {
            signal.throwIfAborted?.();
            const message = `Cannot switch to ${config.provider}/${config.model}: context compaction failed: ${errorChainFn(error)}.`;
            if (LlmErrorCtor) {
              throw new LlmErrorCtor(message, 'MODEL_SWITCH_COMPACTION_FAILED', { cause: error });
            }
            const err = new Error(message, { cause: error });
            err.code = 'MODEL_SWITCH_COMPACTION_FAILED';
            throw err;
          }
          return config;
        },
        { prepend: true },
      );

      ctx.on('session/event', (session, event) => {
        if (event.type !== 'assistant/message') return;
        const agent = this.overflowAgents.get(session);
        if (agent !== undefined) this.overflowRetries.delete(agent);
      });

      const recoverOverflow = async (agent, signal, next) => {
        this.overflowAgents.set(agent.session, agent);
        if (!routedTarget(agent.session)) return next();
        const retries = this.overflowRetries.get(agent) ?? 0;
        if (retries >= this.settings.maxOverflowRetries) return next();

        const generation = agent.session.surface.replaceGeneration;
        try {
          await this.compactIfNeeded(agent, 'context-overflow', signal);
        } catch (recoveryError) {
          if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
            this.overflowRetries.set(agent, retries + 1);
            return { kind: 'retry' };
          }
          ctx.logger?.warn?.(
            `context-overflow compaction failed: ${errorChainFn(recoveryError)}`,
          );
          return next();
        }
        if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next();
        this.overflowRetries.set(agent, retries + 1);
        return { kind: 'retry' };
      };

      // DSH 0.3.0-rc.4+ / 0.4.0+: unified request-finish hook for context overflow and output-cap cuts.
      ctx.on('agent/request-finish', async ({ agent, reason, signal }, next) => {
        if (signal.aborted) return next();
        const cut = reason?.kind === 'max-tokens' && reason.maxTokens !== undefined;
        const overflowed =
          (reason?.kind === 'error' || reason?.kind === 'aborted') &&
          reason.failure?.code === CONTEXT_OVERFLOW_CODE;
        if (overflowed) {
          return recoverOverflow(agent, signal, next);
        }
        if (cut) {
          this.overflowAgents.set(agent.session, agent);
          if (!routedTarget(agent.session)) return next();
          const retries = this.overflowRetries.get(agent) ?? 0;
          if (retries >= this.settings.maxOverflowRetries) return next();
          this.overflowRetries.set(agent, retries + 1);
          // Defer compaction to beforeResend so DSH logs the discarded assistant/attempt FIRST.
          return {
            kind: 'retry',
            beforeResend: async () => {
              if (signal.aborted) return;
              try {
                await this.compactIfNeeded(agent, 'context-overflow', signal);
              } catch (recoveryError) {
                ctx.logger?.warn?.(
                  `max-tokens cut compaction failed: ${errorChainFn(recoveryError)}`,
                );
              }
            },
          };
        }
        return next();
      });

      // Legacy DSH 0.2.2 fallback.
      ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
        if (failure?.code !== CONTEXT_OVERFLOW_CODE || signal.aborted) return next();
        return recoverOverflow(agent, signal, next);
      });

      ctx.on('agent/disposed', ({ agent }) => {
        if (agent?.session) {
          this.speculative.abortSession(agent.session.id);
          this.speculative.clearTracking(agent.session.id);
          this.idleHandling.delete(agent.session.id);
        }
      });

      ctx.effect?.(() => () => {
        this.speculative.disposeAll();
        this.recent.clear();
        this.idleHandling.clear();
      });
    }

    async _handleIdle(agent) {
      const session = agent?.session;
      if (!session || this.idleHandling.has(session.id)) return;
      this.idleHandling.add(session.id);
      try {
        const header = session.requestHeader?.();
        if (!header || !routedTarget(session)) return;
        const resolved = await this._resolveModelPlan(header);
        if (!resolved || agent.status !== 'idle') return;
        const { plan } = resolved;
        const measurement = this.ctx.tokenMeter.measure(session, header);

        // 1. Automatic post-turn compaction when turn ended above trigger.
        if (
          this.settings.compactOnTurnEnd &&
          measurement.totalTokens >= plan.triggerTokens &&
          agent.status === 'idle' &&
          typeof agent.runMaintenance === 'function'
        ) {
          let maintenancePromise;
          try {
            maintenancePromise = agent.runMaintenance(async (agentSignal) => {
              const latestHeader = session.requestHeader?.() ?? header;
              const res = await this._runPressureCompaction(agent, latestHeader, agentSignal, {
                owner: null,
                requireBelowThreshold: false,
              });
              await this.ctx.sessions?.flush?.(session);
              return res;
            });
          } catch {
            // Agent became busy (user sent another message or another maintenance task owns it).
            return;
          }
          try {
            await maintenancePromise;
          } catch (error) {
            this.ctx.logger?.warn?.(
              `turn-end compaction failed: ${errorChainFn(error)}`,
            );
          }
          return;
        }

        // 2. Otherwise, idle-only speculative pre-compaction for 1x local models.
        if (!this.settings.enableSpeculative) return;
        const mode = detectConcurrencyMode(this.ctx, header.config.provider, header.config.model);
        if (mode !== 'idle-local') return;
        const inSpeculativeWindow = measurement.totalTokens >= plan.speculativeTriggerTokens;
        this._evaluateSpeculative(agent, header, plan, measurement, mode, inSpeculativeWindow);
      } finally {
        this.idleHandling.delete(session.id);
      }
    }

    _evaluateSpeculative(agent, header, plan, measurement, mode, allowStart) {
      const session = agent.session;
      const meter = this.ctx.tokenMeter;
      const projected = projectPruneZoneAtTrigger(session, measurement, plan, pairing);
      const pruneZone = projected?.pruneZone ?? null;
      const prunePlan = pruneZone
        ? planPruneInRange(session, measurement, meter, pruneZone.seqs, this.settings)
        : { candidates: [], totalSavedTokens: 0, charsRemoved: 0 };

      const summarizeSelection = pruneZone
        ? selectSummarizeSpanAfterPrune(
            session,
            measurement,
            pruneZone,
            prunePlan,
            this.settings.summarizePercent,
            pairing,
          )
        : null;

      const job = this.speculative.maybeStart({
        session,
        agent,
        header,
        measurementTotalTokens: measurement.totalTokens,
        plan,
        pruneZone,
        prunePlan,
        summarizeSelection,
        inSpeculativeWindow: allowStart,
        settings: this.settings,
        mode,
        meter,
        logger: this.ctx.logger,
        summarizeFn: (input, owner, sig) => this.summarize(input, owner, sig),
        buildCheckpointFn: (summaryBlocks) =>
          createUserMessageFn({
            content: frameSummary(summaryBlocks),
            source: compactCheckpointSourceFn(CompactionIdFn('speculative-preview')),
          }),
        prewarmFn: async (completedJob, sig) => {
          const middlePrunePlan =
            completedJob.middleTierSeqs.length > 0
              ? planPruneInRange(
                  session,
                  meter.measure(session, header),
                  meter,
                  completedJob.middleTierSeqs,
                  this.settings,
                )
              : null;
          const simulated = buildSimulatedPostCommitMessages(
            session,
            completedJob,
            completedJob.checkpointMessage,
            middlePrunePlan,
          );
          if (this._prewarmOverride) {
            return this._prewarmOverride(agent, header, simulated, sig);
          }
          return prewarmLocalKvPrefix(this.ctx, agent, header, simulated, sig, this.ctx.logger);
        },
      });
      if (job) {
        this.remember(session.id, {
          action: 'speculative-started',
          mode,
          span: { start: job.start, end: job.end, count: job.shadowedSeqs.length },
          provider: header.config.provider,
          model: header.config.model,
        });
      }
      return job;
    }

    async compactIfNeeded(agent, trigger, signal) {
      const header = agent.session.requestHeader?.();
      if (!header || !routedTarget(agent.session)) return null;
      if (trigger === 'pressure') {
        return this.compactPressure(agent, header, signal, false);
      }
      if (trigger === 'context-overflow') {
        return this.compactOverflow(agent, header, signal);
      }
      throw new Error(`Unknown compaction trigger: ${String(trigger)}`);
    }

    async compactOverflow(agent, header, signal) {
      const session = agent.session;
      const meter = this.ctx.tokenMeter;
      this.speculative.abortSession(session.id);

      let measurement = meter.measure(session, header);
      const resolved = await this._resolveModelPlan(header, signal).catch(() => null);
      const verbatimTailTokens = resolved
        ? resolved.plan.verbatimTailTokens
        : Math.floor(measurement.totalTokens * 0.35);

      const partition = partitionForPrune(session, measurement, verbatimTailTokens, pairing);
      if (partition) {
        const prunePlan = planPruneInRange(
          session,
          measurement,
          meter,
          partition.pruneZone.seqs,
          this.settings,
        );
        if (prunePlan.candidates.length > 0) {
          commitPrunePlan(session, meter, prunePlan, freezeMessageFn);
          measurement = meter.measure(session, header);
        }
      }

      const refreshedPart = partitionForPrune(session, measurement, verbatimTailTokens, pairing);
      const selection = refreshedPart
        ? selectSummarizeSpanAfterPrune(
            session,
            measurement,
            refreshedPart.pruneZone,
            { candidates: [], totalSavedTokens: 0 },
            this.settings.summarizePercent,
            pairing,
          )
        : null;
      const range =
        selection?.summarizeSpan ?? selectBalancedRange(session, measurement, 0, pairing);
      if (!range) {
        const allPrune = planPruneInRange(
          session,
          measurement,
          meter,
          session.surface.nodes,
          this.settings,
        );
        if (allPrune.candidates.length > 0) {
          commitPrunePlan(session, meter, allPrune, freezeMessageFn);
        }
        return null;
      }
      return this.compactRegion(range.start, range.end, agent, signal);
    }

    async compactPressure(agent, header, signal, requireBelowThreshold) {
      return this._runPressureCompaction(agent, header, signal, {
        owner: 'current-turn',
        requireBelowThreshold,
      });
    }

    async _runPressureCompaction(agent, header, signal, { owner, requireBelowThreshold }) {
      const session = agent.session;
      const meter = this.ctx.tokenMeter;
      const resolved = await this._resolveModelPlan(header, signal);
      if (!resolved) {
        throw new Error(
          `No contextWindow configured for ${header.config.provider}/${header.config.model}`,
        );
      }
      const { plan } = resolved;

      let measurement = meter.measure(session, header);
      if (measurement.totalTokens < plan.triggerTokens) return null;

      assertCompactionInactive(
        inspectCompactionEntryState(session, SessionSeqFn),
        'automatic pressure compaction',
        ManualErrorCtor,
      );

      const partition = partitionForPrune(session, measurement, plan.verbatimTailTokens, pairing);
      if (!partition) {
        if (!requireBelowThreshold) return null;
        throw new Error(
          `no safe compaction range below threshold (${measurement.totalTokens} >= ${plan.triggerTokens})`,
        );
      }

      // STAGE 1: Dry-run tool-result prune ONLY in pruneZone (never touching verbatim tail).
      const olderPrune = planPruneInRange(
        session,
        measurement,
        meter,
        partition.pruneZone.seqs,
        this.settings,
      );
      const projectedAfterPrune = measurement.totalTokens - olderPrune.totalSavedTokens;

      if (olderPrune.candidates.length > 0 && projectedAfterPrune <= plan.targetTokens) {
        const committed = commitPrunePlan(session, meter, olderPrune, freezeMessageFn);
        this.speculative.abortSession(session.id);
        const after = meter.measure(session, header);
        this.remember(session.id, {
          action: 'prune-only',
          prunedCount: committed.prunedCount,
          savedTokens: committed.savedTokens,
          tokensBefore: measurement.totalTokens,
          tokensAfter: after.totalTokens,
          targetTokens: plan.targetTokens,
          triggerTokens: plan.triggerTokens,
        });
        return null;
      }

      // STAGE 2: Warm-KV Summarize-First of bottom `summarizePercent%` of post-prune remaining,
      // then commit summary checkpoint, then commit middle-tier tool prunes, keeping tail verbatim.
      const selection = selectSummarizeSpanAfterPrune(
        session,
        measurement,
        partition.pruneZone,
        olderPrune,
        this.settings.summarizePercent,
        pairing,
      );
      const summarizeSpan = selection.summarizeSpan;
      let middleTierSeqs = selection.middleTier ? [...selection.middleTier.seqs] : [];

      let result = null;
      let usedSpeculative = false;
      const tailFirstSeq = partition.tail.seqs[0];
      const specJob = this.speculative.findReusable(
        session,
        meter,
        header,
        summarizeSpan.start,
        tailFirstSeq,
        pairing,
      );

      if (specJob) {
        const resolvedJob = await this._awaitSpeculativeJob(specJob, signal);
        if (resolvedJob && resolvedJob.status === 'ready' && resolvedJob.result) {
          this.speculative.jobs.delete(session.id);
          // Capture exact post-span middle-tier seqs BEFORE commit mutates the surface.
          const postSpecMiddleSeqs = olderSeqsAfter(session, resolvedJob.end, partition.pruneZone.end);
          try {
            result = this._commitSpeculativeJob(session, resolvedJob, {
              owner,
              stability: 'selected-span',
            });
            middleTierSeqs = postSpecMiddleSeqs;
            usedSpeculative = true;
          } catch (error) {
            if (!(error instanceof SurfaceChangedError)) throw error;
            result = null;
          }
        }
      }

      if (result === null) {
        this.speculative.abortSession(session.id);
        // Capture exact middle-tier seqs BEFORE committing the summary checkpoint.
        middleTierSeqs = olderSeqsAfter(session, summarizeSpan.end, partition.pruneZone.end);
        result = await this._runCompactionTransaction(
          session,
          summarizeSpan.start,
          summarizeSpan.end,
          agent,
          { owner, stability: owner === null ? 'selected-span' : 'whole-surface' },
          signal,
        );
      }

      // Now prune oversized tool results strictly in the middle tier (after checkpoint, before tail).
      let middlePruned = { prunedCount: 0, savedTokens: 0 };
      if (middleTierSeqs.length > 0) {
        const postSummaryMeasurement = meter.measure(session, header);
        const middlePlan = planPruneInRange(
          session,
          postSummaryMeasurement,
          meter,
          middleTierSeqs,
          this.settings,
        );
        if (middlePlan.candidates.length > 0) {
          middlePruned = commitPrunePlan(session, meter, middlePlan, freezeMessageFn);
        }
      }

      const afterStage2 = meter.measure(session, header);
      this.remember(session.id, {
        action: usedSpeculative ? 'speculative-commit' : 'summarize-and-prune',
        shadowedNodes: result.shadowedSeqs.length,
        shadowedTokens: result.shadowedTokenCount,
        middleTierPrunedCount: middlePruned.prunedCount,
        middleTierPrunedTokens: middlePruned.savedTokens,
        tokensBefore: measurement.totalTokens,
        tokensAfter: afterStage2.totalTokens,
        targetTokens: plan.targetTokens,
        triggerTokens: plan.triggerTokens,
      });

      // KISS rule: accept as soon as we're below trigger (do not burn a 2nd LLM summary call).
      if (afterStage2.totalTokens < plan.triggerTokens) {
        return result;
      }

      // Bounded escalation ONLY if still >= triggerTokens (e.g., giant unprunable messages or small model switch).
      measurement = afterStage2;
      for (let pass = 1; pass < this.settings.maxCompactionPasses; pass += 1) {
        const nextPart = partitionForPrune(session, measurement, plan.verbatimTailTokens, pairing);
        const nextRange =
          nextPart?.pruneZone ??
          (requireBelowThreshold ? selectBalancedRange(session, measurement, 0, pairing) : null);
        if (!nextRange) break;
        result = await this._runCompactionTransaction(
          session,
          nextRange.start,
          nextRange.end,
          agent,
          { owner, stability: owner === null ? 'selected-span' : 'whole-surface' },
          signal,
        );
        measurement = meter.measure(session, header);
        if (measurement.totalTokens < plan.triggerTokens) return result;
      }

      if (requireBelowThreshold && measurement.totalTokens >= plan.triggerTokens) {
        throw new Error(
          `compaction still above threshold after ${this.settings.maxCompactionPasses} passes ` +
            `(${measurement.totalTokens} >= ${plan.triggerTokens})`,
        );
      }
      return result;
    }

    async _awaitSpeculativeJob(job, signal) {
      if (job.status === 'ready') return job;
      if (job.status !== 'running') return null;
      if (!signal) return job.promise;
      if (signal.aborted) {
        throw signal.reason || new Error('Aborted');
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason || new Error('Aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        job.promise.then(
          (val) => {
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    }

    _commitSpeculativeJob(session, job, options) {
      const meter = this.ctx.tokenMeter;
      const entryState = inspectCompactionEntryState(session, SessionSeqFn);
      assertCompactionInactive(entryState, 'speculative compaction commit', ManualErrorCtor);
      assertSelectedSpanStable(session, meter, job, pairing);

      let owner;
      if (options.owner === null) {
        if (entryState.openTurn !== null) {
          throw new ManualErrorCtor('busy', 'manual compaction: session already has an open turn');
        }
        owner = null;
      } else {
        if (entryState.openTurn === null) {
          throw new Error('compactRegion: no open turn');
        }
        owner = entryState.openTurn;
      }

      const compactionId = CompactionIdFn(randomUUID());
      const lifecycle = {
        compactionId,
        ...(options.sourceCommandId === undefined
          ? {}
          : { sourceCommandId: options.sourceCommandId }),
        turn: owner,
      };
      const checkpointMessage = createUserMessageFn({
        content: frameSummary(job.result.summary),
        source: compactCheckpointSourceFn(compactionId, options.sourceCommandId),
      });

      const startEvent = session.append('compaction/start', lifecycle);
      try {
        const callRecord =
          job.result.llmStreamCall === true
            ? { rawOutput: job.result.rawOutput, llmStreamCall: true }
            : job.result.rawOutput === undefined
              ? {}
              : { rawOutput: job.result.rawOutput };
        const summaryEvent = session.append('compaction/summary', {
          compactionId,
          ...(options.sourceCommandId === undefined
            ? {}
            : { sourceCommandId: options.sourceCommandId }),
          summary: job.result.summary,
          ...callRecord,
          shadowedRange: { start: job.start, end: job.end },
          shadowedSeqs: [...job.shadowedSeqs],
          shadowedTokenCount: job.shadowedTokenCount,
          provider: job.result.provider,
          model: job.result.model,
          ...(job.result.maxTokens === undefined ? {} : { maxTokens: job.result.maxTokens }),
          ...(job.result.usage === undefined ? {} : { usage: job.result.usage }),
        });
        session.append('user/message', checkpointMessage, {
          surfaceOp: { op: 'replace', startSeq: job.start, endSeq: job.end },
          sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...job.shadowedSeqs],
        });
        const endEvent = session.append('compaction/end', lifecycle);
        return {
          compactionId,
          ...(options.sourceCommandId === undefined
            ? {}
            : { sourceCommandId: options.sourceCommandId }),
          startSeq: startEvent.seq,
          summarySeq: summaryEvent.seq,
          endSeq: endEvent.seq,
          summary: job.result.summary,
          shadowedRange: { start: job.start, end: job.end },
          shadowedSeqs: [...job.shadowedSeqs],
          shadowedTokenCount: job.shadowedTokenCount,
        };
      } catch (error) {
        try {
          session.append('compaction/end', { ...lifecycle, error: errorChainFn(error) });
        } catch {
          // Leave unmatched start detectable on double fault.
        }
        throw error;
      }
    }

    async compactRegion(start, end, agent, signal) {
      this.speculative.abortSession(agent.session.id);
      return this._runCompactionTransaction(
        agent.session,
        start,
        end,
        agent,
        { owner: 'current-turn', stability: 'whole-surface' },
        signal,
      );
    }

    compactNow(agent, signal, sourceCommandId) {
      signal?.throwIfAborted?.();
      try {
        return agent.runMaintenance(async (agentSignal) => {
          const operationSignal = signal ? AbortSignal.any([agentSignal, signal]) : agentSignal;
          try {
            operationSignal.throwIfAborted?.();
            const session = agent.session;
            const meter = this.ctx.tokenMeter;
            const header = session.requestHeader?.();
            const measurement = meter.measure(session, header);

            const resolved = header
              ? await this._resolveModelPlan(header, operationSignal).catch(() => null)
              : null;
            const verbatimRatio = resolved
              ? resolved.plan.verbatimTailTokens / resolved.plan.triggerTokens
              : (this.settings.triggerPercent - this.settings.pruneZonePercent) /
                this.settings.triggerPercent;
            const verbatimTokens = Math.floor(measurement.totalTokens * Math.max(0.05, Math.min(0.85, verbatimRatio)));

            const partition = partitionForPrune(session, measurement, verbatimTokens, pairing);

            let result = null;
            if (partition) {
              const olderPrune = planPruneInRange(
                session,
                measurement,
                meter,
                partition.pruneZone.seqs,
                this.settings,
              );
              const selection = selectSummarizeSpanAfterPrune(
                session,
                measurement,
                partition.pruneZone,
                olderPrune,
                this.settings.summarizePercent,
                pairing,
              );
              const summarizeSpan = selection.summarizeSpan;
              let middleTierSeqs = selection.middleTier ? [...selection.middleTier.seqs] : [];

              // Check ready speculative draft first.
              const specJob =
                header &&
                this.speculative.findReusable(
                  session,
                  meter,
                  header,
                  summarizeSpan.start,
                  partition.tail.seqs[0],
                  pairing,
                );
              if (specJob && specJob.status === 'ready') {
                this.speculative.jobs.delete(session.id);
                const postSpecMiddleSeqs = olderSeqsAfter(
                  session,
                  specJob.end,
                  partition.pruneZone.end,
                );
                try {
                  result = this._commitSpeculativeJob(session, specJob, {
                    owner: null,
                    stability: 'selected-span',
                    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
                  });
                  middleTierSeqs = postSpecMiddleSeqs;
                } catch (err) {
                  if (!(err instanceof SurfaceChangedError)) throw err;
                }
              }
              if (result === null) {
                this.speculative.abortSession(session.id);
                middleTierSeqs = olderSeqsAfter(
                  session,
                  summarizeSpan.end,
                  partition.pruneZone.end,
                );
                result = await this._runCompactionTransaction(
                  session,
                  summarizeSpan.start,
                  summarizeSpan.end,
                  agent,
                  {
                    owner: null,
                    stability: 'selected-span',
                    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
                  },
                  operationSignal,
                );
              }
              if (middleTierSeqs.length > 0) {
                const middlePlan = planPruneInRange(
                  session,
                  meter.measure(session, header),
                  meter,
                  middleTierSeqs,
                  this.settings,
                );
                if (middlePlan.candidates.length > 0) {
                  commitPrunePlan(session, meter, middlePlan, freezeMessageFn);
                }
              }
            } else {
              const fallback = selectBalancedRange(session, measurement, 0, pairing);
              if (!fallback) return null;
              this.speculative.abortSession(session.id);
              result = await this._runCompactionTransaction(
                session,
                fallback.start,
                fallback.end,
                agent,
                {
                  owner: null,
                  stability: 'selected-span',
                  ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
                },
                operationSignal,
              );
            }

            try {
              await this.ctx.sessions?.flush?.(session);
            } catch (flushError) {
              throw new ManualErrorCtor('persistence', 'manual compaction durability checkpoint failed', {
                cause: flushError,
              });
            }
            return result;
          } catch (error) {
            if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
              throw new ManualErrorCtor('cancelled', 'manual compaction was cancelled', {
                cause: error,
              });
            }
            operationSignal.throwIfAborted?.();
            throw error;
          }
        });
      } catch (error) {
        throw new ManualErrorCtor(
          'busy',
          'manual compaction requires an idle agent with no waking queued work',
          { cause: error },
        );
      }
    }

    async _runCompactionTransaction(session, start, end, agent, options, signal) {
      if (options.owner === null) signal?.throwIfAborted?.();
      const selection = validateSurfaceRegion(session, start, end, pairing);
      const entryState = inspectCompactionEntryState(session, SessionSeqFn);
      assertCompactionInactive(entryState, 'compaction', ManualErrorCtor);

      let owner;
      if (options.owner === null) {
        if (entryState.openTurn !== null) {
          throw new ManualErrorCtor('busy', 'manual compaction: the session already has an open turn');
        }
        owner = null;
      } else {
        if (entryState.openTurn === null) {
          throw new Error(
            'compactRegion: no open turn — automatic compaction events must be enclosed in a turn',
          );
        }
        owner = entryState.openTurn;
      }

      const meter = this.ctx.tokenMeter;
      const compactionId = CompactionIdFn(randomUUID());
      const lifecycle = {
        compactionId,
        ...(options.sourceCommandId === undefined
          ? {}
          : { sourceCommandId: options.sourceCommandId }),
        turn: owner,
      };
      const startEvent = session.append('compaction/start', lifecycle);
      const checkStable = (snap) =>
        options.stability === 'whole-surface'
          ? assertWholeSurfaceUnchanged(session, meter, snap)
          : assertSelectedSpanStable(session, meter, snap, pairing);

      let failure;
      let result;
      let closing = false;
      let stage = 'summary';

      const prepare = (sel) => {
        const measurement = meter.measure(session);
        const selectedNodes = measurement.nodes.slice(sel.startIdx, sel.endIdx + 1);
        if (
          selectedNodes.length !== sel.shadowedSeqs.length ||
          selectedNodes.some((n, i) => n.seq !== sel.shadowedSeqs[i])
        ) {
          throw new SurfaceChangedError('compaction: selected surface changed before summarization');
        }
        return {
          ...sel,
          measurement,
          selectedNodes,
          shadowedTokenCount: selectedNodes.reduce(
            (sum, n) => sum + (n.heuristicTokens ?? n.tokens),
            0,
          ),
          shadowedRouteTokenCount: selectedNodes.reduce((sum, n) => sum + n.tokens, 0),
          input: buildSummarizationInput(session, sel.shadowedSeqs),
        };
      };

      try {
        let prepared = prepare(selection);
        let summaryResult;
        for (;;) {
          signal?.throwIfAborted?.();
          try {
            summaryResult = await this.summarize(prepared.input, agent, signal);
            break;
          } catch (error) {
            if (signal?.aborted) throw error;
            checkStable(prepared);
            const recovered = this.ctx.waterfall
              ? this.ctx.waterfall(
                  'compaction/summary-error',
                  {
                    session,
                    sourceEventSeqs: prepared.shadowedSeqs,
                    error,
                    ...(signal === undefined ? {} : { signal }),
                  },
                  () => false,
                )
              : false;
            if (!recovered) throw error;
            prepared = prepare(validateSurfaceRegion(session, prepared.start, prepared.end, pairing));
          }
        }

        const checkpointMessage = createUserMessageFn({
          content: frameSummary(summaryResult.summary),
          source: compactCheckpointSourceFn(compactionId, options.sourceCommandId),
        });
        const framedTokens = meter.estimateMessage(checkpointMessage);
        if (framedTokens >= prepared.shadowedRouteTokenCount) {
          throw new Error(
            `summary is not smaller than shadowed content (${framedTokens} >= ${prepared.shadowedRouteTokenCount})`,
          );
        }

        if (options.owner === null) signal?.throwIfAborted?.();
        checkStable(prepared);
        stage = 'commit';

        const callRecord =
          summaryResult.llmStreamCall === true
            ? { rawOutput: summaryResult.rawOutput, llmStreamCall: true }
            : summaryResult.rawOutput === undefined
              ? {}
              : { rawOutput: summaryResult.rawOutput };
        const summaryEvent = session.append('compaction/summary', {
          compactionId,
          ...(options.sourceCommandId === undefined
            ? {}
            : { sourceCommandId: options.sourceCommandId }),
          summary: summaryResult.summary,
          ...callRecord,
          shadowedRange: { start: prepared.start, end: prepared.end },
          shadowedSeqs: [...prepared.shadowedSeqs],
          shadowedTokenCount: prepared.shadowedTokenCount,
          provider: summaryResult.provider,
          model: summaryResult.model,
          ...(summaryResult.maxTokens === undefined ? {} : { maxTokens: summaryResult.maxTokens }),
          ...(summaryResult.usage === undefined ? {} : { usage: summaryResult.usage }),
        });
        session.append('user/message', checkpointMessage, {
          surfaceOp: { op: 'replace', startSeq: prepared.start, endSeq: prepared.end },
          sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...prepared.shadowedSeqs],
        });
        closing = true;
        const endEvent = session.append('compaction/end', lifecycle);
        result = {
          compactionId,
          ...(options.sourceCommandId === undefined
            ? {}
            : { sourceCommandId: options.sourceCommandId }),
          startSeq: startEvent.seq,
          summarySeq: summaryEvent.seq,
          endSeq: endEvent.seq,
          summary: summaryResult.summary,
          shadowedRange: { start: prepared.start, end: prepared.end },
          shadowedSeqs: [...prepared.shadowedSeqs],
          shadowedTokenCount: prepared.shadowedTokenCount,
        };
      } catch (error) {
        failure = { error, stage: closing ? 'commit' : stage };
        if (!closing) {
          closing = true;
          try {
            session.append('compaction/end', { ...lifecycle, error: errorChainFn(error) });
          } catch (closeError) {
            failure = { error: closeError, stage: 'commit' };
          }
        }
      }

      if (options.owner === null) signal?.throwIfAborted?.();
      if (failure !== undefined) {
        if (options.owner === null) {
          if (failure.stage === 'commit') {
            throw new ManualErrorCtor('commit', 'manual compaction did not commit cleanly', {
              cause: failure.error,
            });
          }
          if (failure.error instanceof SurfaceChangedError) {
            throw new ManualErrorCtor(
              'changed',
              'the compacted history changed during manual compaction',
              { cause: failure.error },
            );
          }
          throw new ManualErrorCtor(
            'summary',
            'manual compaction could not produce a smaller summary',
            { cause: failure.error },
          );
        }
        throw failure.error;
      }
      return result;
    }
  };
}

export const createHeadroomCompactionEngineClass = createContextManagerEngineClass;
