import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, resolveContextPlan } from '../lib/policy.js';
import {
  SurfaceChangedError,
  assertSelectedSpanStable,
  olderSeqsAfter,
  partitionForPrune,
  projectPruneZoneAtTrigger,
  selectSummarizeSpanAfterPrune,
} from '../lib/planner.js';

function makeSession(nodesSpec) {
  const events = [];
  const surfaceNodes = [];
  for (const spec of nodesSpec) {
    const seq = events.length;
    events.push({
      seq,
      type: spec.type,
      tokens: spec.tokens,
      callId: spec.callId,
      data: { message: { role: spec.role || 'user', content: [{ type: 'text', text: spec.text || 'x' }] } },
    });
    surfaceNodes.push(seq);
  }
  const session = {
    id: 'sess-plan',
    get seq() {
      return events.length;
    },
    surface: {
      get nodes() {
        return surfaceNodes;
      },
    },
    eventAt(seq) {
      return events[seq];
    },
    deriveEventMessage(ev) {
      return ev.data.message;
    },
  };
  const measurement = {
    nodes: events.map((ev) => ({ seq: ev.seq, tokens: ev.tokens, heuristicTokens: ev.tokens })),
    totalTokens: events.reduce((s, ev) => s + ev.tokens, 0),
  };
  return { session, measurement };
}

function makeToolPairing(toolPairSeqs) {
  // Each pair [callSeq, resultSeq] cannot be split between callSeq and resultSeq.
  return {
    balancedBefore(session, seq) {
      for (const [, resSeq] of toolPairSeqs) {
        if (seq === resSeq) return false;
      }
      return true;
    },
    balancedAfter(session, seq) {
      for (const [callSeq] of toolPairSeqs) {
        if (seq === callSeq) return false;
      }
      return true;
    },
  };
}

const alwaysBalanced = {
  balancedBefore: () => true,
  balancedAfter: () => true,
};

describe('planner: partitionForPrune & tool-pair balance', () => {
  it('preserves system head and protects verbatimTailTokens without splitting tool pairs', () => {
    const { session, measurement } = makeSession([
      { type: 'system/message', tokens: 5000 }, // 0: system
      { type: 'user/message', tokens: 20000 },  // 1
      { type: 'assistant/message', tokens: 20000 }, // 2 (tool call)
      { type: 'tool/result', tokens: 20000 },       // 3 (tool result paired with 2)
      { type: 'user/message', tokens: 20000 },  // 4
      { type: 'assistant/message', tokens: 20000 }, // 5 (tool call)
      { type: 'tool/result', tokens: 20000 },       // 6 (tool result paired with 5)
      { type: 'user/message', tokens: 25000 },  // 7
      { type: 'assistant/message', tokens: 20000 }, // 8
    ]);
    // Total = 170,000. Verbatim tail budget = 70,000 (35% of 200k).
    // Walking backwards: 8(20k)+7(25k)+6(20k)=65k, +5(20k)=85k >= 70k -> tailStartIdx = 5 (balanced!).
    const pairing = makeToolPairing([[2, 3], [5, 6]]);
    const part = partitionForPrune(session, measurement, 70000, pairing);
    assert.ok(part);
    assert.equal(part.firstIdx, 1);
    assert.deepEqual(part.pruneZone.seqs, [1, 2, 3, 4]);
    assert.deepEqual(part.tail.seqs, [5, 6, 7, 8]);

    // If verbatimTailTokens = 60,000 -> backwards lands on 6 (tool/result) -> backs up to 5!
    const partUnbalanced = partitionForPrune(session, measurement, 60000, pairing);
    assert.deepEqual(partUnbalanced.tail.seqs, [5, 6, 7, 8]);
    assert.deepEqual(partUnbalanced.pruneZone.seqs, [1, 2, 3, 4]);
  });
});

describe('planner: selectSummarizeSpanAfterPrune', () => {
  it('selects bottom 33% of post-prune remaining tokens inside pruneZone and leaves middleTier', () => {
    const { session, measurement } = makeSession([
      { type: 'system/message', tokens: 5000 }, // 0
      { type: 'user/message', tokens: 20000 },  // 1
      { type: 'tool/result', tokens: 25000 },   // 2 (prunes to 5000 -> saves 20000)
      { type: 'user/message', tokens: 25000 },  // 3
      { type: 'tool/result', tokens: 25000 },   // 4 (prunes to 5000 -> saves 20000)
      { type: 'user/message', tokens: 35000 },  // 5 (tail)
      { type: 'assistant/message', tokens: 35000 }, // 6 (tail)
    ]);
    const part = partitionForPrune(session, measurement, 70000, alwaysBalanced);
    assert.deepEqual(part.pruneZone.seqs, [1, 2, 3, 4]);

    const prunePlan = {
      candidates: [
        { seq: 2, tokensBefore: 25000, tokensAfter: 5000, savedTokens: 20000 },
        { seq: 4, tokensBefore: 25000, tokensAfter: 5000, savedTokens: 20000 },
      ],
      totalSavedTokens: 40000,
    };
    // nonSystem = 165,000; postPruneRemaining = 125,000; 33% budget = 41,250.
    // Post-prune weights in pruneZone: [1:20k, 2:5k, 3:25k, 4:5k] -> cumul: 20k, 25k, 50k, 55k.
    // Closest to 41,250 is k=3 (50k, diff 8.75k vs 25k diff 16.25k), leaving middleTier=[4]!
    const sel = selectSummarizeSpanAfterPrune(
      session,
      measurement,
      part.pruneZone,
      prunePlan,
      33,
      alwaysBalanced,
    );
    assert.deepEqual(sel.summarizeSpan.seqs, [1, 2, 3]);
    assert.deepEqual(sel.middleTier.seqs, [4]);
    assert.equal(sel.summarizeBudget, 41250);
  });

  it('caps summarizeSpan strictly inside pruneZone even when summarizePercent is high', () => {
    const { session, measurement } = makeSession([
      { type: 'system/message', tokens: 5000 },
      { type: 'user/message', tokens: 30000 },
      { type: 'assistant/message', tokens: 30000 },
      { type: 'user/message', tokens: 50000 },
      { type: 'assistant/message', tokens: 55000 },
    ]);
    const part = partitionForPrune(session, measurement, 70000, alwaysBalanced);
    const sel = selectSummarizeSpanAfterPrune(
      session,
      measurement,
      part.pruneZone,
      { candidates: [], totalSavedTokens: 0 },
      80,
      alwaysBalanced,
    );
    assert.deepEqual(sel.summarizeSpan.seqs, part.pruneZone.seqs);
    assert.equal(sel.middleTier, null);
    for (const tailSeq of part.tail.seqs) {
      assert.equal(sel.summarizeSpan.seqs.includes(tailSeq), false);
    }
  });
});

describe('planner: projectPruneZoneAtTrigger, olderSeqsAfter, assertSelectedSpanStable', () => {
  it('projects pruneZone cleanly at 80% speculative lead-in', () => {
    const plan = resolveContextPlan(DEFAULTS, 200000); // trigger 170k, spec 160k, verbatim 70k
    const { session, measurement } = makeSession([
      { type: 'system/message', tokens: 5000 },
      { type: 'user/message', tokens: 30000 },
      { type: 'assistant/message', tokens: 30000 },
      { type: 'user/message', tokens: 30000 },
      { type: 'assistant/message', tokens: 30000 },
      { type: 'user/message', tokens: 35000 },
    ]); // total = 160,000 (80%)
    const proj = projectPruneZoneAtTrigger(session, measurement, plan, alwaysBalanced);
    assert.ok(proj);
    // pruneBudgetAtTrigger = (170k - 5k) - 70k = 95k -> seqs [1,2,3] = 90k <= 95k
    assert.deepEqual(proj.pruneZone.seqs, [1, 2, 3]);
    assert.deepEqual(olderSeqsAfter(session, 2, 3), [3]);
  });

  it('allows appends after span end while rejecting mutations inside selected span', () => {
    const { session, measurement } = makeSession([
      { type: 'system/message', tokens: 100 },
      { type: 'user/message', tokens: 500 },
      { type: 'assistant/message', tokens: 500 },
    ]);
    const meter = { measure: () => measurement };
    const snap = {
      start: 1,
      end: 2,
      shadowedSeqs: [1, 2],
      selectedNodes: measurement.nodes.slice(1, 3),
    };
    assert.doesNotThrow(() => assertSelectedSpanStable(session, meter, snap, alwaysBalanced));

    // Mutate pricing inside span -> throws SurfaceChangedError.
    const alteredMeter = {
      measure: () => ({
        ...measurement,
        nodes: measurement.nodes.map((n) => (n.seq === 2 ? { ...n, tokens: 999 } : n)),
      }),
    };
    assert.throws(
      () => assertSelectedSpanStable(session, alteredMeter, snap, alwaysBalanced),
      SurfaceChangedError,
    );
  });
});
