import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SurfaceChangedError,
  assertSelectedSpanStable,
  olderSeqsAfter,
  partitionSurface,
  projectPartitionAtFull,
} from '../lib/planner.js';

function makeSessionWithNodes(specs) {
  // specs: [{ type, tokens, pairGroup? }]
  const events = specs.map((spec, seq) => ({
    seq,
    type: spec.type,
    pairGroup: spec.pairGroup ?? null,
    data: { message: { role: spec.type.split('/')[0], content: [{ type: 'text', text: 'x'.repeat(spec.tokens * 4) }] } },
  }));
  const nodes = events.map((e) => e.seq);
  const session = {
    surface: { nodes },
    eventAt: (seq) => events[seq],
    deriveEventMessage: (ev) => ev.data.message,
  };
  const measurement = {
    nodes: events.map((e, i) => ({ seq: e.seq, tokens: specs[i].tokens, heuristicTokens: specs[i].tokens })),
    totalTokens: specs.reduce((s, x) => s + x.tokens, 0),
  };
  const pairing = {
    balancedBefore(sess, seq) {
      const idx = sess.surface.nodes.indexOf(seq);
      if (idx <= 0) return true;
      const prev = sess.eventAt(sess.surface.nodes[idx - 1]);
      const curr = sess.eventAt(seq);
      return !(prev.pairGroup !== null && prev.pairGroup === curr.pairGroup);
    },
    balancedAfter(sess, seq) {
      const idx = sess.surface.nodes.indexOf(seq);
      if (idx === -1 || idx === sess.surface.nodes.length - 1) return true;
      const curr = sess.eventAt(seq);
      const next = sess.eventAt(sess.surface.nodes[idx + 1]);
      return !(curr.pairGroup !== null && curr.pairGroup === next.pairGroup);
    },
  };
  return { session, measurement, pairing };
}

describe('planner: surface partitioning & balanced midpoint split', () => {
  it('protects system head at index 0, newest 40% verbatim tail, and splits older region in half', () => {
    const specs = [
      { type: 'system/message', tokens: 500 },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000 },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000 },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000 },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000 },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000 },
    ];
    const { session, measurement, pairing } = makeSessionWithNodes(specs);
    const part = partitionSurface(session, measurement, 0.4, pairing);
    assert.ok(part);
    assert.equal(part.firstIdx, 1);
    // System message (seq 0) never included in older or tail.
    assert.ok(!part.older.seqs.includes(0));
    assert.ok(!part.tail.seqs.includes(0));
    // Non-system = 10,000 tokens; 40% = 4,000 -> last 4 nodes (seqs 7,8,9,10).
    assert.deepEqual(part.tail.seqs, [7, 8, 9, 10]);
    assert.equal(part.tail.tokens, 4000);
    // Older region = 6 nodes (seqs 1..6, 6,000 tokens).
    assert.deepEqual(part.older.seqs, [1, 2, 3, 4, 5, 6]);
    // Midpoint split -> oldestHalf = [1,2,3], newerHalf = [4,5,6].
    assert.deepEqual(part.oldestHalf.seqs, [1, 2, 3]);
    assert.deepEqual(part.newerHalf.seqs, [4, 5, 6]);
  });

  it('never splits a tool-call/result pair at tail boundary or midpoint boundary', () => {
    const specs = [
      { type: 'system/message', tokens: 200 },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000, pairGroup: 'g1' },
      { type: 'tool/result', tokens: 1000, pairGroup: 'g1' },
      { type: 'assistant/message', tokens: 1000, pairGroup: 'g2' },
      { type: 'tool/result', tokens: 1000, pairGroup: 'g2' },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000, pairGroup: 'g3' },
      { type: 'tool/result', tokens: 1000, pairGroup: 'g3' },
    ];
    const { session, measurement, pairing } = makeSessionWithNodes(specs);
    const part = partitionSurface(session, measurement, 0.4, pairing);
    assert.ok(part);
    // Tail boundary must be balanced.
    assert.equal(pairing.balancedBefore(session, part.tail.seqs[0]), true);
    assert.equal(pairing.balancedAfter(session, part.older.end), true);
    // Midpoint boundary must be balanced.
    assert.equal(pairing.balancedAfter(session, part.oldestHalf.end), true);
    if (part.newerHalf) {
      assert.equal(pairing.balancedBefore(session, part.newerHalf.start), true);
    }
  });

  it('assertSelectedSpanStable allows new nodes appended after end, rejects mutation inside span', () => {
    const specs = [
      { type: 'system/message', tokens: 200 },
      { type: 'user/message', tokens: 1000 },
      { type: 'assistant/message', tokens: 1000 },
      { type: 'user/message', tokens: 1000 },
    ];
    const { session, measurement, pairing } = makeSessionWithNodes(specs);
    const meter = { measure: () => measurement };
    const snap = {
      start: 1,
      end: 2,
      shadowedSeqs: [1, 2],
      selectedNodes: measurement.nodes.slice(1, 3),
    };
    // Append a new node AFTER end (seq 4).
    session.surface.nodes.push(4);
    measurement.nodes.push({ seq: 4, tokens: 500, heuristicTokens: 500 });
    assert.doesNotThrow(() => assertSelectedSpanStable(session, meter, snap, pairing));

    // Mutating token count inside span fails with SurfaceChangedError.
    measurement.nodes[1] = { seq: 1, tokens: 999, heuristicTokens: 999 };
    assert.throws(
      () => assertSelectedSpanStable(session, meter, snap, pairing),
      SurfaceChangedError,
    );
  });

  it('projectPartitionAtFull computes full-target budgets, projectedOlder, and projectedOldestHalf', () => {
    // 10 nodes x 10k = 100k non-system now; compactTrigger = 150k, system = 0 -> olderBudgetAtFull = 90k, oldestHalfBudget = 45k
    const specs = [
      { type: 'system/message', tokens: 0 },
      ...Array.from({ length: 10 }, (_, i) => ({
        type: i % 2 === 0 ? 'user/message' : 'assistant/message',
        tokens: 10000,
      })),
    ];
    const { session, measurement, pairing } = makeSessionWithNodes(specs);
    const proj = projectPartitionAtFull(session, measurement, 150000, 0.4, pairing);
    assert.ok(proj);
    assert.equal(proj.olderBudgetAtFull, 90000);
    assert.equal(proj.oldestHalfBudgetAtFull, 45000);
    assert.equal(proj.olderRegionPopulated, true);
    // projectedOlder = seqs 1..9 (90k tokens), projectedOldestHalf = seqs 1..5 (50k, tie-breaks >= 45k over 40k)
    assert.deepEqual(proj.projectedOlder.seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(proj.projectedOldestHalf.seqs, [1, 2, 3, 4, 5]);
    assert.deepEqual(proj.projectedNewerHalf.seqs, [6, 7, 8, 9]);
  });

  it('projectPartitionAtFull sets olderRegionPopulated=false and preserves live tail when short', () => {
    const specs = [
      { type: 'system/message', tokens: 500 },
      { type: 'user/message', tokens: 10000 },
      { type: 'assistant/message', tokens: 10000 },
      { type: 'user/message', tokens: 10000 },
    ];
    const { session, measurement, pairing } = makeSessionWithNodes(specs);
    const proj = projectPartitionAtFull(session, measurement, 100500, 0.4, pairing);
    assert.equal(proj.olderRegionPopulated, false);
    assert.equal(proj.olderBudgetAtFull, 60000);
    // Never consumes the final live node (seq 3).
    assert.deepEqual(proj.projectedOlder.seqs, [1, 2]);
  });

  it('olderSeqsAfter slices strictly after afterSeq through olderEndSeq inclusive', () => {
    const specs = [
      { type: 'system/message', tokens: 100 },
      { type: 'user/message', tokens: 100 },
      { type: 'assistant/message', tokens: 100 },
      { type: 'tool/result', tokens: 100 },
      { type: 'user/message', tokens: 100 },
      { type: 'assistant/message', tokens: 100 },
    ];
    const { session } = makeSessionWithNodes(specs);
    assert.deepEqual(olderSeqsAfter(session, 2, 4), [3, 4]);
    assert.deepEqual(olderSeqsAfter(session, 4, 4), []);
    assert.deepEqual(olderSeqsAfter(session, 5, 4), []);
    assert.deepEqual(olderSeqsAfter(session, 99, 4), []);
  });
});
