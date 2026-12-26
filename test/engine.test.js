import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, validateSettings } from '../lib/policy.js';
import { createContextManagerEngineClass } from '../lib/engine.js';

class StubBaseCompactionEngine {
  constructor(ctx) {
    this.ctx = ctx;
  }
}

function makeMockHarness({
  contextWindow = 200000,
  defaultMaxTokens = undefined,
  provider = 'cloud-test',
  model = 'test-model',
  basaltProfile = null,
} = {}) {
  const listeners = new Map();
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return () => {};
    },
    async emitWaterfall(event, payload, fallback = () => undefined) {
      const list = listeners.get(event) || [];
      let idx = 0;
      const next = async () => {
        if (idx >= list.length) return fallback();
        const fn = list[idx++];
        return fn(payload, next);
      };
      return next();
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
    logger: { info() {}, warn() {}, debug() {} },
    llm: {
      async resolveModelInfo(p, m) {
        return {
          provider: p,
          id: m,
          name: m,
          context: { contextWindow },
          ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
        };
      },
      registration(p) {
        if (p === 'basalt' && basaltProfile) {
          return { adapter: { profile: () => basaltProfile } };
        }
        return null;
      },
    },
    tokenMeter: {
      estimateMessage(msg) {
        let chars = 0;
        for (const b of msg?.content || []) {
          if (b.type === 'text') chars += b.text.length;
        }
        return Math.ceil(chars / 4) + 4;
      },
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => {
          const ev = session.eventAt(seq);
          const msg = session.deriveEventMessage(ev);
          const tokens = ev.explicitTokens ?? this.estimateMessage(msg);
          return { seq, tokens, heuristicTokens: tokens };
        });
        return {
          nodes,
          totalTokens: nodes.reduce((s, n) => s + n.tokens, 0),
        };
      },
    },
    sessions: {
      flushed: 0,
      async flush() {
        this.flushed += 1;
      },
    },
  };

  const events = [];
  const surfaceNodes = [];
  let replaceGeneration = 0;
  let header = { config: { provider, model } };

  const session = {
    id: 'sess-engine-1',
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
    requestHeader() {
      return header;
    },
    setHeader(nextHeader) {
      header = nextHeader;
    },
    eventAt(seq) {
      return events[seq];
    },
    deriveEventMessage(ev) {
      if (!ev) return null;
      if (ev.type === 'user/message' || ev.type === 'system/message' || ev.type === 'assistant/message') {
        return ev.data?.role ? ev.data : ev.data?.message ?? null;
      }
      if (ev.type === 'tool/result') {
        return ev.data?.message ?? null;
      }
      return null;
    },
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
    allEvents() {
      return events;
    },
  };

  let status = 'running';
  let maintenanceBusy = false;
  const agent = {
    id: session.id,
    session,
    get status() {
      return status;
    },
    setStatus(s) {
      status = s;
    },
    setMaintenanceBusy(b) {
      maintenanceBusy = b;
    },
    runMaintenance(fn) {
      if (maintenanceBusy) throw new Error('busy');
      return fn(new AbortController().signal);
    },
  };

  return { ctx, session, agent };
}

function addMsg(session, type, text, extra = {}) {
  if (type === 'tool/result') {
    return session.append(
      'tool/result',
      { message: { role: 'tool', source: { callId: extra.callId || 'c' }, content: [{ type: 'text', text }] } },
      { surfaceOp: 'append' },
    );
  }
  const role = type === 'system/message' ? 'system' : type === 'assistant/message' ? 'assistant' : 'user';
  return session.append(
    type,
    { role, content: [{ type: 'text', text }] },
    { surfaceOp: 'append' },
  );
}

const EngineClass = createContextManagerEngineClass(StubBaseCompactionEngine);

describe('engine: Stage 1 prune-only vs Stage 2 warm-KV summarize-first', () => {
  it('Stage 1: commits ONLY tool prunes (0 LLM calls) when dry-run reaches <= 65% target', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000 });
    let summarizeCalls = 0;
    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async () => {
        summarizeCalls += 1;
        return { summary: [{ type: 'text', text: 'summary' }], provider: 'cloud-test', model: 'test-model' };
      },
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000)); // ~1k
    addMsg(session, 'user/message', 'U'.repeat(20000));  // ~5k
    // Two huge prunable tool outputs in pruneZone (~50k each -> ~100k total, prunes to ~2.6k -> saves ~97k!)
    const t1 = addMsg(session, 'tool/result', 'T1:' + 'A'.repeat(200000), { callId: 'c1' });
    const t2 = addMsg(session, 'tool/result', 'T2:' + 'B'.repeat(200000), { callId: 'c2' });
    // Verbatim tail (~72k tokens > 70k verbatim budget) with a huge tool result that MUST NOT be pruned!
    const tailTool = addMsg(session, 'tool/result', 'TAIL:' + 'Z'.repeat(288000), { callId: 'c3' });

    const before = ctx.tokenMeter.measure(session);
    assert.ok(before.totalTokens >= 170000, `expected >= 170k, got ${before.totalTokens}`);

    const res = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
    assert.equal(res, null);
    assert.equal(summarizeCalls, 0);

    const after = ctx.tokenMeter.measure(session);
    assert.ok(after.totalTokens <= 130000, `expected <= 130k target, got ${after.totalTokens}`);

    // Older tool results were replaced; verbatim tail tool result is completely untouched!
    assert.equal(session.surface.nodes.includes(t1.seq), false);
    assert.equal(session.surface.nodes.includes(t2.seq), false);
    assert.equal(session.surface.nodes.includes(tailTool.seq), true);
    assert.equal(engine.recentEvents()[0].action, 'prune-only');
  });

  it('Stage 2: summarizes un-pruned prefix FIRST (warm KV), commits checkpoint, THEN prunes middle tier, leaving tail verbatim', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000 });
    const eventOrder = [];
    let summarizedInputMessages = null;

    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async (input) => {
        // Verify ZERO compaction/prune events have been appended yet when summarize runs!
        const prunesSoFar = session.allEvents().filter((e) => e.type === 'compaction/prune').length;
        eventOrder.push({ phase: 'summarize', prunesSoFar });
        summarizedInputMessages = input.messages;
        return {
          summary: [{ type: 'text', text: '## Primary Request\n- compacted cleanly' }],
          provider: 'cloud-test',
          model: 'test-model',
        };
      },
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'SYS'.repeat(1000));
    // Older zone: mostly non-prunable prose (~75k) + one prunable tool result in middle tier (~25k -> saves ~23k)
    // Dry-run prune leaves ~150k > 130k target -> MUST escalate to Stage 2!
    addMsg(session, 'user/message', 'U1:' + 'a'.repeat(100000));      // ~25k
    addMsg(session, 'assistant/message', 'A1:' + 'b'.repeat(100000)); // ~25k
    addMsg(session, 'user/message', 'U2:' + 'c'.repeat(100000));      // ~25k
    const middleTool = addMsg(session, 'tool/result', 'MID:' + 'm'.repeat(100000), { callId: 'mid' }); // ~25k
    // Verbatim tail (~72k tokens) with prunable tool result that MUST remain untouched!
    const tailTool = addMsg(session, 'tool/result', 'TAIL:' + 'z'.repeat(288000), { callId: 'tail' });

    const res = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
    assert.ok(res !== null);

    // 1. Summarize ran BEFORE any compaction/prune event was written (warm KV prefix!).
    assert.equal(eventOrder.length, 1);
    assert.equal(eventOrder[0].prunesSoFar, 0);
    assert.equal(summarizedInputMessages[0].role, 'system');

    // 2. Verify event log ordering: compaction/summary + checkpoint BEFORE middle-tier compaction/prune!
    const all = session.allEvents();
    const summaryEv = all.find((e) => e.type === 'compaction/summary');
    const pruneEv = all.find((e) => e.type === 'compaction/prune');
    assert.ok(summaryEv);
    assert.ok(pruneEv);
    assert.ok(summaryEv.seq < pruneEv.seq, 'checkpoint must commit before middle-tier prune');
    assert.deepEqual(pruneEv.data.shadowedSeqs, [middleTool.seq]);

    // 3. Verbatim tail is completely untouched!
    assert.equal(session.surface.nodes.includes(tailTool.seq), true);

    // 4. Context dropped cleanly below trigger (and only 1 LLM call!).
    const after = ctx.tokenMeter.measure(session);
    assert.ok(after.totalTokens < 170000);
    assert.equal(engine.recentEvents()[0].action, 'summarize-and-prune');
  });

  it('KISS rule: accepts post-Stage-2 between target (65%) and trigger (85%) without a 2nd LLM summary call', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000 });
    let summarizeCalls = 0;
    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async () => {
        summarizeCalls += 1;
        return {
          summary: [{ type: 'text', text: 'compact summary' }],
          provider: 'cloud-test',
          model: 'test-model',
        };
      },
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000));
    // Total ~176k: 4 equal non-prunable blocks of ~26k in pruneZone + ~72k tail.
    // Stage 2 summarizes bottom ~33% (~52k) -> leaves ~124k-140k (< 170k trigger).
    addMsg(session, 'user/message', 'a'.repeat(104000));
    addMsg(session, 'assistant/message', 'b'.repeat(104000));
    addMsg(session, 'user/message', 'c'.repeat(104000));
    addMsg(session, 'assistant/message', 'd'.repeat(104000));
    addMsg(session, 'user/message', 't'.repeat(288000));

    await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
    assert.equal(summarizeCalls, 1);
  });
});

describe('engine: idle turn-end compaction & Option A speculative pre-compaction', () => {
  it('compacts automatically on agent/status === idle when compactOnTurnEnd is true', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000 });
    let summarizeCalls = 0;
    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async () => {
        summarizeCalls += 1;
        return { summary: [{ type: 'text', text: 'idle summary' }], provider: 'cloud-test', model: 'test-model' };
      },
    });

    // Completed turn (no open turn!) that ended above 85% trigger.
    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000));
    addMsg(session, 'user/message', 'a'.repeat(160000));
    addMsg(session, 'assistant/message', 'b'.repeat(160000));
    addMsg(session, 'user/message', 'c'.repeat(160000));
    addMsg(session, 'assistant/message', 'd'.repeat(288000));
    session.append('turn/end', { turn: 1 });
    agent.setStatus('idle');

    ctx.emit('agent/status', { agent, status: 'idle' });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(summarizeCalls, 1);
    assert.equal(ctx.sessions.flushed, 1);
    assert.ok(ctx.tokenMeter.measure(session).totalTokens < 170000);
  });

  it('silently skips turn-end compaction if agent.runMaintenance throws busy', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000 });
    let summarizeCalls = 0;
    new EngineClass(ctx, DEFAULTS, {
      summarize: async () => {
        summarizeCalls += 1;
        return { summary: [{ type: 'text', text: 'x' }], provider: 'cloud-test', model: 'test-model' };
      },
    });
    session.append('turn/start', { turn: 1 });
    addMsg(session, 'user/message', 'a'.repeat(700000));
    session.append('turn/end', { turn: 1 });
    agent.setStatus('idle');
    agent.setMaintenanceBusy(true);

    ctx.emit('agent/status', { agent, status: 'idle' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(summarizeCalls, 0);
  });

  it('Option A speculative: skips at 80% if dry-run prune hits 65% target; starts & reuses draft if summary needed', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000, provider: 'cloud-test' });
    let summarizeCalls = 0;
    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async () => {
        summarizeCalls += 1;
        return { summary: [{ type: 'text', text: 'speculative draft' }], provider: 'cloud-test', model: 'test-model' };
      },
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000));
    // Put context at ~81% (162k tokens >= 160k speculative trigger, < 170k hard trigger) with non-prunable prose.
    addMsg(session, 'user/message', 'a'.repeat(120000));      // 30k
    addMsg(session, 'assistant/message', 'b'.repeat(120000)); // 30k
    addMsg(session, 'user/message', 'c'.repeat(120000));      // 30k
    addMsg(session, 'assistant/message', 'd'.repeat(120000)); // 30k
    addMsg(session, 'user/message', 'e'.repeat(164000));      // 41k -> total ~162k

    await ctx.emitWaterfall('agent/pre-step', { agent, signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(summarizeCalls, 1);
    const job = engine.speculative.get(session.id);
    assert.ok(job && job.status === 'ready');

    // Now push over 85% trigger (170k) -> should REUSE ready speculative draft with 0 additional LLM calls!
    addMsg(session, 'assistant/message', 'f'.repeat(80000)); // +20k -> ~182k
    await ctx.emitWaterfall('agent/pre-step', { agent, signal: new AbortController().signal });
    assert.equal(summarizeCalls, 1);
    assert.equal(engine.recentEvents()[0].action, 'speculative-commit');
  });

  it('Option A speculative: skips at 80% when dry-run prune alone reaches <= 65% target', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000, provider: 'cloud-test' });
    let summarizeCalls = 0;
    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async () => {
        summarizeCalls += 1;
        return { summary: [{ type: 'text', text: 'should not run' }], provider: 'cloud-test', model: 'test-model' };
      },
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000));
    // Giant prunable tool outputs in pruneZone (~90k -> prunes to ~2.6k -> projected post-prune at 170k = ~82k <= 130k target!)
    addMsg(session, 'tool/result', 'BIG1:' + 'a'.repeat(180000), { callId: 'c1' }); // 45k
    addMsg(session, 'tool/result', 'BIG2:' + 'b'.repeat(180000), { callId: 'c2' }); // 45k
    addMsg(session, 'user/message', 'c'.repeat(288000));                           // 72k -> total ~163k (81.5%)

    await ctx.emitWaterfall('agent/pre-step', { agent, signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(summarizeCalls, 0);
    assert.equal(engine.speculative.get(session.id), undefined);
    const tracking = engine.speculative.getTracking(session.id);
    assert.equal(tracking.pruneWillSuffice, true);
  });

  it('idle-local (1x local model): runs speculative only on idle and aborts on foreground pre-step', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000, provider: 'basalt', model: 'local-1x' });
    let aborted = false;
    let summarizeCalls = 0;
    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async (_input, _agent, signal) => {
        summarizeCalls += 1;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(signal.reason || new Error('aborted'));
          });
        });
      },
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000));
    addMsg(session, 'user/message', 'a'.repeat(120000));
    addMsg(session, 'assistant/message', 'b'.repeat(120000));
    addMsg(session, 'user/message', 'c'.repeat(120000));
    addMsg(session, 'assistant/message', 'd'.repeat(120000));
    addMsg(session, 'user/message', 'e'.repeat(164000)); // ~162k (81%)

    // Foreground pre-step does NOT start idle-local speculation.
    await ctx.emitWaterfall('agent/pre-step', { agent, signal: new AbortController().signal });
    assert.equal(summarizeCalls, 0);

    // Turn ends -> idle starts idle-local speculation.
    session.append('turn/end', { turn: 1 });
    agent.setStatus('idle');
    ctx.emit('agent/status', { agent, status: 'idle' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(summarizeCalls, 1);

    // User resumes foreground below trigger -> aborts idle-local immediately!
    session.append('turn/start', { turn: 2 });
    agent.setStatus('running');
    await ctx.emitWaterfall('agent/pre-step', { agent, signal: new AbortController().signal });
    assert.equal(aborted, true);
  });

  it('recovers via agent/request-finish on both CONTEXT_WINDOW_EXCEEDED and max-tokens', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000 });
    new EngineClass(ctx, DEFAULTS, {
      summarize: async () => ({
        summary: [{ type: 'text', text: 'overflow summary' }],
        provider: 'cloud-test',
        model: 'test-model',
      }),
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000));
    addMsg(session, 'user/message', 'a'.repeat(160000));
    addMsg(session, 'assistant/message', 'b'.repeat(160000));
    addMsg(session, 'user/message', 'c'.repeat(160000));
    addMsg(session, 'assistant/message', 'd'.repeat(160000));
    addMsg(session, 'user/message', 'e'.repeat(160000));

    const res1 = await ctx.emitWaterfall('agent/request-finish', {
      agent,
      reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' } },
      signal: new AbortController().signal,
    });
    assert.deepEqual(res1, { kind: 'retry' });

    const res2 = await ctx.emitWaterfall('agent/request-finish', {
      agent,
      reason: { kind: 'max-tokens', maxTokens: 4096 },
      signal: new AbortController().signal,
    });
    assert.equal(res2.kind, 'retry');
    assert.equal(typeof res2.beforeResend, 'function');
    const genBeforeResend = session.surface.replaceGeneration;
    await res2.beforeResend();
    assert.ok(session.surface.replaceGeneration > genBeforeResend);
  });

  it('compacts on model switch inside agent/pre-step when modelSelection changes', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000, provider: 'cloud-test', model: 'big-model' });
    ctx.llm.resolveModelInfo = async (p, m) => ({
      provider: p,
      id: m,
      name: m,
      context: { contextWindow: m === 'small-model' ? 64000 : 200000 },
    });
    let summarizeCalls = 0;
    new EngineClass(ctx, DEFAULTS, {
      summarize: async () => {
        summarizeCalls += 1;
        return { summary: [{ type: 'text', text: 'switched summary' }], provider: 'cloud-test', model: 'small-model' };
      },
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(2000));
    addMsg(session, 'user/message', 'a'.repeat(80000));      // 20k
    addMsg(session, 'assistant/message', 'b'.repeat(80000)); // 20k
    addMsg(session, 'user/message', 'c'.repeat(80000));      // 20k -> 60.5k > 54.4k (85% of 64k)

    await ctx.emitWaterfall('agent/pre-step', {
      agent,
      modelSelection: { provider: 'cloud-test', model: 'small-model' },
      signal: new AbortController().signal,
    });
    assert.equal(summarizeCalls, 1);
    assert.ok(ctx.tokenMeter.measure(session).totalTokens < 54400);
  });

  it('supports manual /compact (compactNow) with middle-tier prune and session flush', async () => {
    const { ctx, session, agent } = makeMockHarness({ contextWindow: 200000 });
    const engine = new EngineClass(ctx, DEFAULTS, {
      summarize: async () => ({
        summary: [{ type: 'text', text: 'manual compact summary' }],
        provider: 'cloud-test',
        model: 'test-model',
      }),
    });

    session.append('turn/start', { turn: 1 });
    addMsg(session, 'system/message', 'S'.repeat(4000));
    addMsg(session, 'user/message', 'a'.repeat(80000));
    addMsg(session, 'assistant/message', 'b'.repeat(80000));
    const midTool = addMsg(session, 'tool/result', 'MID:' + 'm'.repeat(80000), { callId: 'm1' });
    const tailMsg = addMsg(session, 'user/message', 't'.repeat(200000));
    session.append('turn/end', { turn: 1 });
    agent.setStatus('idle');

    const res = await engine.compactNow(agent, new AbortController().signal);
    assert.ok(res && res.compactionId);
    assert.equal(ctx.sessions.flushed, 1);
    assert.equal(session.surface.nodes.includes(midTool.seq), false);
    assert.equal(session.surface.nodes.includes(tailMsg.seq), true);
  });
});
