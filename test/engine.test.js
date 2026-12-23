import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHeadroomCompactionEngineClass } from '../lib/engine.js';
import { detectConcurrencyMode } from '../lib/speculative.js';

class StubCompactionEngine {
  constructor(ctx) {
    this.ctx = ctx;
  }
}

const TestEngine = createHeadroomCompactionEngineClass(StubCompactionEngine, {
  toolPairingBalancedBefore: () => true,
  toolPairingBalancedAfter: () => true,
});

function createHarness({
  contextWindow = 200000,
  provider = 'basalt',
  model = 'qwen4-35b-4x',
  reasoningEffort,
  basaltProfile = { maxRunning: 4, model: { architecture: 'qwen4exp' }, engineOptions: {} },
  settings = {},
  onStream,
} = {}) {
  const listeners = new Map();
  const events = [];
  const surfaceNodes = [];
  let replaceGeneration = 0;
  let requestHeader = {
    config: {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
    tools: [{ name: 'bash' }],
  };

  const session = {
    id: 'sess-1',
    get seq() {
      return events.length;
    },
    surface: {
      get nodes() {
        return surfaceNodes;
      },
      get replaceGeneration() {
        return replaceGeneration;
      },
    },
    requestHeader: () => requestHeader,
    setRequestHeader: (h) => {
      requestHeader = h;
    },
    toolHistory: () => ({ tools: [], updates: [] }),
    eventAt: (seq) => events[seq],
    deriveEventMessage: (ev) => ev?.data?.message ?? (ev?.type === 'user/message' ? ev.data : null),
    append(type, data, opts = {}) {
      const seq = events.length;
      const ev = { seq, type, data, opts };
      events.push(ev);
      if (opts.surfaceOp === 'append') {
        surfaceNodes.push(seq);
      } else if (opts.surfaceOp?.op === 'replace') {
        const sIdx = surfaceNodes.indexOf(opts.surfaceOp.startSeq);
        const eIdx = surfaceNodes.indexOf(opts.surfaceOp.endSeq);
        if (sIdx === -1 || eIdx === -1 || sIdx > eIdx) throw new Error('invalid replace');
        surfaceNodes.splice(sIdx, eIdx - sIdx + 1, seq);
        replaceGeneration += 1;
      }
      return ev;
    },
    allEvents: () => events,
  };

  const tokenMeter = {
    estimateMessage(msg) {
      let chars = 0;
      for (const b of msg?.content || []) {
        if (b.type === 'text') chars += b.text.length;
      }
      return Math.ceil(chars / 4) + 4;
    },
    measure(sess) {
      const nodes = sess.surface.nodes.map((seq) => {
        const msg = sess.deriveEventMessage(sess.eventAt(seq));
        const tokens = this.estimateMessage(msg);
        return { seq, tokens, heuristicTokens: tokens };
      });
      return {
        nodes,
        totalTokens: nodes.reduce((s, n) => s + n.tokens, 0),
      };
    },
  };

  const streamCalls = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    tokenMeter,
    sessions: {
      flushed: 0,
      async flush() {
        this.flushed += 1;
      },
    },
    llm: {
      async resolveModelInfo() {
        return { context: { contextWindow } };
      },
      registration(prov) {
        if (prov === 'basalt') {
          return { adapter: { profile: () => basaltProfile } };
        }
        return null;
      },
      async *stream(options) {
        streamCalls.push(options);
        if (onStream) {
          yield* onStream(options);
          return;
        }
        yield {
          type: 'text-delta',
          text: '## Primary Request and Intent\n- Compacted summary.\n',
        };
        yield { type: 'finish', finish: { kind: 'completed' } };
      },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return () => {
        const list = listeners.get(event) || [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      };
    },
    effect() {},
    async emitPreStep(agent, signal = new AbortController().signal) {
      const fns = listeners.get('agent/pre-step') || [];
      let idx = 0;
      const next = async () => {
        if (idx >= fns.length) return { kind: 'enter', messages: [] };
        const fn = fns[idx++];
        return fn({ agent, signal }, next);
      };
      return next();
    },
    emitStatus(agent, status) {
      for (const fn of listeners.get('agent/status') || []) fn({ agent, status });
    },
    async emitRequest(agent, proposedConfig, signal = new AbortController().signal) {
      const fns = listeners.get('agent/request') || [];
      let idx = 0;
      const next = async () => {
        if (idx >= fns.length) return proposedConfig;
        const fn = fns[idx++];
        return fn({ agent, signal }, next);
      };
      return next();
    },
    async emitRequestError(agent, failure, signal = new AbortController().signal) {
      const fns = listeners.get('agent/request-error') || [];
      let idx = 0;
      const next = async () => {
        if (idx >= fns.length) return undefined;
        const fn = fns[idx++];
        return fn({ agent, failure, signal }, next);
      };
      return next();
    },
  };

  let maintenanceBusy = false;
  const agent = {
    session,
    options: { provider, model },
    setMaintenanceBusy(v) {
      maintenanceBusy = v;
    },
    runMaintenance(fn) {
      if (maintenanceBusy) throw new Error('busy');
      return fn(new AbortController().signal);
    },
  };

  const engine = new TestEngine(ctx, settings);
  return { ctx, session, agent, engine, tokenMeter, streamCalls };
}

function appendSystem(session, chars = 400) {
  return session.append(
    'system/message',
    { message: { role: 'system', content: [{ type: 'text', text: 'S'.repeat(chars) }] } },
    { surfaceOp: 'append' },
  );
}
function appendUser(session, chars) {
  return session.append(
    'user/message',
    { role: 'user', content: [{ type: 'text', text: 'U'.repeat(chars) }] },
    { surfaceOp: 'append' },
  );
}
function appendAssistant(session, chars) {
  return session.append(
    'assistant/message',
    { message: { role: 'assistant', content: [{ type: 'text', text: 'A'.repeat(chars) }] } },
    { surfaceOp: 'append' },
  );
}
function appendTool(session, chars, callId = 'c1') {
  return session.append(
    'tool/result',
    {
      message: {
        role: 'tool',
        source: { callId },
        content: [{ type: 'text', text: 'T'.repeat(chars) }],
      },
    },
    { surfaceOp: 'append' },
  );
}

describe('engine: Step 1 prune-only fast path (0 LLM calls)', () => {
  it('prunes oversized tools ONLY in older region when reduction >= 50% and protects newest 40% tail', async () => {
    // contextWindow=200k, compactHeadroom=65536 -> compactTrigger = 134,464 tokens.
    const { session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 200000,
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);

    // Older region (~88k tokens, dominated by 4 massive 80k-char = 20k-token tool results).
    for (let i = 0; i < 4; i += 1) {
      appendUser(session, 4000);
      appendTool(session, 80000, `old-tool-${i}`);
    }
    // Newest 40% verbatim tail (~60k tokens, including a huge recent tool result that MUST NOT be pruned!).
    const recentTool1 = appendTool(session, 120000, 'recent-tool-1');
    const recentTool2 = appendTool(session, 120000, 'recent-tool-2');

    const before = tokenMeter.measure(session).totalTokens;
    assert.ok(before >= 134464, `expected ${before} >= 134464`);

    const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
    assert.equal(result, null); // Step 1 prune-only returns null (no LLM summary)
    assert.equal(streamCalls.length, 0); // ZERO LLM calls!

    const after = tokenMeter.measure(session).totalTokens;
    assert.ok(after < 134464, `expected ${after} < 134464`);

    // Protected tail tool results must be 100% untouched!
    assert.ok(session.surface.nodes.includes(recentTool1.seq));
    assert.ok(session.surface.nodes.includes(recentTool2.seq));
    assert.equal(
      session.deriveEventMessage(session.eventAt(recentTool1.seq)).content[0].text.length,
      120000,
    );
  });
});

describe('engine: Step 2 escalation (oldest-half summary FIRST, then newer-half prune)', () => {
  it('summarizes oldest half before mutating surface (KV cache order), then prunes newer half, preserving 40% tail', async () => {
    let sawPruneBeforeSummary = false;
    const { session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 200000,
      reasoningEffort: 'uncensored',
      onStream: async function* () {
        // Verify NO compaction/prune event was written BEFORE summarization!
        if (session.allEvents().some((e) => e.type === 'compaction/prune')) {
          sawPruneBeforeSummary = true;
        }
        yield {
          type: 'text-delta',
          text: '## Primary Request and Intent\n- Summarized oldest half cleanly.\n',
        };
        yield { type: 'finish', finish: { kind: 'completed' } };
      },
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);

    // Older region: mostly prose (so tool pruning alone cuts < 50%!), plus one oversized tool in newer half.
    const oldUser1 = appendUser(session, 80000); // 20k
    const oldAsst1 = appendAssistant(session, 80000); // 20k
    const midUser = appendUser(session, 60000); // 15k
    const midTool = appendTool(session, 48000, 'mid-tool'); // 12k (in newer half of older region!)
    const midAsst = appendAssistant(session, 60000); // 15k
    // Protected 40% tail (~60k tokens).
    const tailUser = appendUser(session, 120000); // 30k
    const tailTool = appendTool(session, 120000, 'tail-tool'); // 30k

    assert.ok(tokenMeter.measure(session).totalTokens >= 134464);

    const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
    assert.ok(result !== null);
    assert.equal(sawPruneBeforeSummary, false, 'Must summarize BEFORE pruning to preserve KV prefix!');
    assert.equal(streamCalls.length, 1);
    // Verify Qwen4 reasoningEffort forwarded!
    assert.equal(streamCalls[0].reasoningEffort, 'uncensored');
    assert.equal(streamCalls[0].purpose, 'compaction');

    // Oldest half was summarized (oldUser1, oldAsst1 shadowed).
    assert.ok(result.shadowedSeqs.includes(oldUser1.seq));
    assert.ok(result.shadowedSeqs.includes(oldAsst1.seq));
    // Newer half prose (midUser, midAsst) survived intact, while midTool was pruned!
    assert.ok(session.surface.nodes.includes(midUser.seq));
    assert.ok(session.surface.nodes.includes(midAsst.seq));
    assert.ok(!session.surface.nodes.includes(midTool.seq), 'midTool should have been pruned');
    assert.ok(session.allEvents().some((e) => e.type === 'compaction/prune'));

    // Newest 40% tail completely untouched!
    assert.ok(session.surface.nodes.includes(tailUser.seq));
    assert.ok(session.surface.nodes.includes(tailTool.seq));
    assert.equal(
      session.deriveEventMessage(session.eventAt(tailTool.seq)).content[0].text.length,
      120000,
    );
  });
});

describe('engine: speculative background pre-compaction & KV pre-warming', () => {
  it('runs concurrently on multi-slot local Basalt, pre-warms KV, and commits with 0 extra LLM calls at compactAt', async () => {
    // contextWindow=200k -> speculativeAt = 90k (clamped 55% headroom = 110k -> 90k), compactAt = 134,464
    const { ctx, session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 200000,
      provider: 'basalt',
      model: 'qwen4-35b-4x',
      reasoningEffort: 'uncensored',
      basaltProfile: { maxRunning: 4, model: { architecture: 'qwen4exp' }, engineOptions: {} },
    });
    assert.equal(detectConcurrencyMode(ctx, 'basalt', 'qwen4-35b-4x'), 'concurrent-local');

    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);
    // Fill to ~100k tokens (between speculativeTrigger 90k and compactTrigger 134k), prose-heavy.
    for (let i = 0; i < 5; i += 1) {
      appendUser(session, 40000);
      appendAssistant(session, 40000);
    }
    assert.ok(tokenMeter.measure(session).totalTokens >= 90000);
    assert.ok(tokenMeter.measure(session).totalTokens < 134464);

    // Pre-step crosses speculativeTrigger -> kicks off background summary!
    await ctx.emitPreStep(agent);
    const job = engine.speculative.get(session.id);
    assert.ok(job, 'speculative job should have started');
    assert.equal(job.mode, 'concurrent-local');
    // No compaction/start written during speculation!
    assert.equal(session.allEvents().some((e) => e.type === 'compaction/start'), false);

    // Wait for speculative job + pre-warm to settle.
    await job.promise;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(job.status, 'ready');
    // Stream call 1 = speculative summary, Stream call 2 = local KV pre-warm (maxTokens: 1)!
    assert.equal(streamCalls.length, 2);
    assert.equal(streamCalls[1].maxTokens, 1);
    assert.equal(streamCalls[1].reasoningEffort, 'uncensored');

    // Append new turns AFTER speculative span pushing total over compactTrigger (134,464).
    const newTurn = appendUser(session, 160000); // +40k -> ~140k
    assert.ok(tokenMeter.measure(session).totalTokens >= 134464);

    // Hard compaction triggers -> commits speculative draft with ZERO new summary LLM calls!
    const callsBeforeCommit = streamCalls.length;
    await ctx.emitPreStep(agent);
    assert.equal(streamCalls.length, callsBeforeCommit, 'Should reuse ready speculative summary!');
    assert.ok(session.surface.nodes.includes(newTurn.seq), 'New turn after speculative span preserved!');
    assert.ok(session.allEvents().some((e) => e.type === 'compaction/summary'));
  });

  it('never pre-warms KV on cloud providers', async () => {
    const { ctx, session, agent, engine, streamCalls } = createHarness({
      contextWindow: 200000,
      provider: 'opencode-go',
      model: 'claude-haiku-5-5',
    });
    assert.equal(detectConcurrencyMode(ctx, 'opencode-go', 'claude-haiku-5-5'), 'concurrent-cloud');

    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);
    for (let i = 0; i < 5; i += 1) {
      appendUser(session, 40000);
      appendAssistant(session, 40000);
    }
    await ctx.emitPreStep(agent);
    const job = engine.speculative.get(session.id);
    assert.ok(job);
    await job.promise;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(job.status, 'ready');
    assert.equal(streamCalls.length, 1, 'Cloud must NOT send KV pre-warm call!');
  });

  it('1x local model uses idle-only speculation and aborts immediately if foreground resumes below compactAt', async () => {
    let releaseStream;
    let streamAborted = false;
    const { ctx, session, agent, engine } = createHarness({
      contextWindow: 200000,
      provider: 'basalt',
      model: 'deepseek-80g-1x',
      basaltProfile: { maxRunning: 1, model: { architecture: 'deepseek41' }, engineOptions: {} },
      onStream: async function* (opts) {
        await new Promise((resolve, reject) => {
          releaseStream = resolve;
          opts.signal?.addEventListener('abort', () => {
            streamAborted = true;
            reject(new Error('aborted'));
          });
        });
        yield { type: 'text-delta', text: 'summary' };
        yield { type: 'finish', finish: { kind: 'completed' } };
      },
    });
    assert.equal(detectConcurrencyMode(ctx, 'basalt', 'deepseek-80g-1x'), 'idle-local');

    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);
    for (let i = 0; i < 5; i += 1) {
      appendUser(session, 40000);
      appendAssistant(session, 40000);
    }

    // Mid-step pre-step MUST NOT start speculation on 1x local model!
    await ctx.emitPreStep(agent);
    assert.equal(engine.speculative.get(session.id), undefined);

    // Transition to idle -> starts idle speculative job!
    ctx.emitStatus(agent, 'idle');
    await new Promise((r) => setTimeout(r, 20));
    const job = engine.speculative.get(session.id);
    assert.ok(job);
    assert.equal(job.mode, 'idle-local');
    assert.equal(job.status, 'running');

    // Foreground turn starts before compactAt -> immediately aborts idle job so GPU is free!
    await ctx.emitPreStep(agent);
    assert.equal(streamAborted, true);
    assert.equal(engine.speculative.get(session.id), undefined);
    releaseStream?.();
  });
});

describe('engine: compactNow (/compact), model-switch, and context-overflow recovery', () => {
  it('compactNow compacts oldest half, flushes session, and rejects when busy', async () => {
    const { ctx, session, agent, engine } = createHarness({ contextWindow: 200000 });
    appendSystem(session, 400);
    appendUser(session, 20000);
    appendAssistant(session, 20000);
    appendUser(session, 20000);
    appendAssistant(session, 20000);

    const res = await engine.compactNow(agent, new AbortController().signal, 'cmd-1');
    assert.ok(res);
    assert.equal(ctx.sessions.flushed, 1);

    agent.setMaintenanceBusy(true);
    assert.throws(
      () => engine.compactNow(agent, new AbortController().signal),
      (err) => err.code === 'busy',
    );
  });

  it('model switch to smaller window triggers compaction before switching', async () => {
    const { ctx, session, agent, streamCalls } = createHarness({
      contextWindow: 100000,
      provider: 'basalt',
      model: 'big-model',
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);
    // 80k tokens exceeds 100k model's compactTrigger (65k).
    for (let i = 0; i < 4; i += 1) {
      appendUser(session, 40000);
      appendAssistant(session, 40000);
    }
    const nextCfg = await ctx.emitRequest(agent, { provider: 'basalt', model: 'small-model' });
    assert.equal(nextCfg.model, 'small-model');
    assert.ok(streamCalls.length >= 1);
  });

  it('context-overflow error triggers recovery and returns { kind: retry }', async () => {
    const { ctx, session, agent } = createHarness({ contextWindow: 200000 });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);
    appendUser(session, 20000);
    appendAssistant(session, 20000);
    appendUser(session, 20000);
    appendAssistant(session, 20000);

    const action = await ctx.emitRequestError(agent, { code: 'CONTEXT_WINDOW_EXCEEDED' });
    assert.deepEqual(action, { kind: 'retry' });
  });
});

describe('engine: v2.1.0 projected-at-full prune tracking (Option A)', () => {
  it('1. Lookahead prune-sufficient stays silent (0 LLM calls) when aging tool pushes projectedPruneRatio >= 50%', async () => {
    // contextWindow=200k -> speculativeAt=90k, compactAt=134,464, olderBudgetAtFull=~80,616
    const { ctx, session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 200000,
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);

    // First 35k is non-prunable prose (so currentOlder at ~60% of 100k = 60k would see <50% prunable if tool sits past 60k).
    appendUser(session, 70000); // 17.5k prose
    appendAssistant(session, 70000); // 17.5k prose
    // Next 45k is a massive prunable tool output (180k chars -> saves ~43.7k tokens > 50% of 80.6k olderBudgetAtFull!).
    appendTool(session, 180000, 'aging-big-tool'); // ~45k
    // Plus 20k recent prose -> total ~100k (inside speculativeWindow [90k..134k]).
    appendUser(session, 80000); // 20k

    const total = tokenMeter.measure(session).totalTokens;
    assert.ok(total >= 90000 && total < 134464, `total=${total}`);

    await ctx.emitPreStep(agent);
    const track = engine.speculative.getTracking(session.id);
    assert.ok(track);
    assert.equal(track.pruneWillSuffice, true);
    assert.ok(track.projectedPruneRatio >= 0.5);
    assert.equal(engine.speculative.get(session.id), undefined);
    assert.equal(streamCalls.length, 0);
  });

  it('2. Lookahead ratio drop summarizes "if full" projectedOldestHalf (larger than currentOlder half)', async () => {
    // contextWindow=200k -> speculativeAt=90k, compactAt=134,464, olderBudgetAtFull=~80,616, oldestHalfBudgetAtFull=~40,308
    const { ctx, session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 200000,
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);

    // Start with a 35k prunable tool (saves ~33.7k), then 45k of non-prunable prose, then 20k recent prose -> total ~100k.
    // In currentOlder (~60k), 33.7k/60k = 56% >= 50%!
    // In projectedOlderAtFull (~80.6k), 33.7k/80.6k = 41.8% < 50%!
    const t0 = appendTool(session, 140000, 'old-tool'); // ~35k
    const p1 = appendUser(session, 60000); // 15k
    const p2 = appendAssistant(session, 60000); // 15k
    const p3 = appendUser(session, 60000); // 15k
    appendAssistant(session, 80000); // 20k

    const total = tokenMeter.measure(session).totalTokens;
    assert.ok(total >= 90000 && total < 134464, `total=${total}`);

    await ctx.emitPreStep(agent);
    const track = engine.speculative.getTracking(session.id);
    assert.ok(track);
    assert.equal(track.pruneWillSuffice, false);
    assert.ok(track.projectedPruneRatio < 0.5);

    const job = engine.speculative.get(session.id);
    assert.ok(job, 'speculative job should have fired');
    // projectedOldestHalf targets ~40.3k -> includes [t0] (35k) or [t0, p1] (50k), NOT just a tiny currentOlder half.
    assert.ok(job.shadowedSeqs.includes(t0.seq));
    assert.ok(job.shadowedRouteTokenCount >= 35000);
    await job.promise;
    assert.equal(job.status, 'ready');
    assert.ok(streamCalls.length >= 1);
    void p1;
    void p2;
    void p3;
  });

  it('3. Below speculativeTriggerTokens stays silent (Option A) while continuously updating tracking', async () => {
    // 1M window -> speculativeAt = 917,504, compactAt = 983,040. Fill to ~600k (60%) pure prose!
    const { ctx, session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 1048576,
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);
    for (let i = 0; i < 6; i += 1) {
      appendUser(session, 200000); // 50k each
      appendAssistant(session, 200000); // 50k each
    }
    const total = tokenMeter.measure(session).totalTokens;
    assert.ok(total >= 580000 && total < 917504, `total=${total}`);

    await ctx.emitPreStep(agent);
    const track = engine.speculative.getTracking(session.id);
    assert.ok(track, 'tracking should update even below speculativeTriggerTokens');
    assert.equal(track.pruneWillSuffice, false);
    assert.equal(engine.speculative.get(session.id), undefined, 'must NOT start speculation below speculativeTriggerTokens');
    assert.equal(streamCalls.length, 0);
  });

  it('4. Commit-time olderSeqsAfter aligns strictly after job.end through older.end with 0 gap and 0 overlap', async () => {
    // contextWindow=200k -> speculativeAt=90k, compactAt=134,464
    const { ctx, session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 200000,
      provider: 'opencode-go',
      model: 'claude-haiku-5-5',
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);

    // 40k prose (will be projectedOldestHalf), then 25k prose + 15k prunable tool (in newer older half), then 20k recent -> 100k.
    appendUser(session, 80000); // 20k
    appendAssistant(session, 80000); // 20k
    appendUser(session, 100000); // 25k
    const midTool = appendTool(session, 60000, 'mid-tool-after-job'); // 15k (prunable, in newer half!)
    appendAssistant(session, 80000); // 20k

    await ctx.emitPreStep(agent);
    const job = engine.speculative.get(session.id);
    assert.ok(job);
    await job.promise;
    assert.equal(job.status, 'ready');
    assert.equal(streamCalls.length, 1);

    // Push total past compactTrigger (134,464) with protected tail prose + protected tail huge tool.
    appendUser(session, 80000); // +20k
    const tailTool = appendTool(session, 100000, 'protected-tail-tool'); // +25k -> total ~145k
    assert.ok(tokenMeter.measure(session).totalTokens >= 134464);

    // Commit triggers -> 0 extra LLM calls, midTool pruned via olderSeqsAfter, tailTool 100% untouched!
    await ctx.emitPreStep(agent);
    assert.equal(streamCalls.length, 1, '0 extra LLM calls at commit');
    assert.ok(!session.surface.nodes.includes(midTool.seq), 'midTool between job.end and older.end must be pruned');
    assert.ok(session.surface.nodes.includes(tailTool.seq), 'protected tail tool must stay verbatim');
    assert.equal(
      session.deriveEventMessage(session.eventAt(tailTool.seq)).content[0].text.length,
      100000,
    );
  });

  it('5. Late prunable tool output at compactAt overrides speculation via Step 1 prune-only fast path', async () => {
    // contextWindow=262144 -> speculativeAt=131,072, compactAt=196,608, olderBudgetAtFull=~117,900
    const { ctx, session, agent, engine, tokenMeter, streamCalls } = createHarness({
      contextWindow: 262144,
      provider: 'opencode-go',
      model: 'claude-haiku-5-5',
    });
    session.append('turn/start', { turn: 1 });
    appendSystem(session, 400);

    // At 140k: projectedOlder=[u1(25k), a1(25k), t1(50k)] -> prunable ~48.7k / 117.9k = 41.3% < 50% -> speculative fires!
    appendUser(session, 100000); // 25k prose
    appendAssistant(session, 100000); // 25k prose
    appendTool(session, 200000, 'early-tool'); // 50k prunable
    const agingTool = appendTool(session, 160000, 'aging-tool'); // 40k prunable (past 117.9k boundary)

    const midTotal = tokenMeter.measure(session).totalTokens;
    assert.ok(midTotal >= 131072 && midTotal < 196608, `midTotal=${midTotal}`);

    await ctx.emitPreStep(agent);
    const job = engine.speculative.get(session.id);
    assert.ok(job, 'speculative job should have started');
    await job.promise;
    assert.equal(job.status, 'ready');
    assert.equal(streamCalls.length, 1);

    // Late prunable tool + tail pushes total to ~310k:
    // older = 185k (prunable ~131k = 71% >= 50%), tail = 125k (>= 40%), projectedTotal = 179k < 196,608!
    const hugeLateTool = appendTool(session, 180000, 'huge-late-tool'); // 45k prunable
    appendUser(session, 500000); // 125k tail
    assert.ok(tokenMeter.measure(session).totalTokens >= 196608);

    // Step 1 prune-only fast path must win: 0 extra LLM calls, NO compaction/summary written, speculative draft discarded!
    await ctx.emitPreStep(agent);
    assert.equal(streamCalls.length, 1, '0 extra LLM calls');
    assert.equal(session.allEvents().some((e) => e.type === 'compaction/summary'), false);
    assert.ok(!session.surface.nodes.includes(agingTool.seq), 'agingTool pruned by Step 1');
    assert.ok(!session.surface.nodes.includes(hugeLateTool.seq), 'hugeLateTool pruned by Step 1');
    assert.equal(engine.speculative.get(session.id), undefined, 'speculative draft discarded');
  });
});
