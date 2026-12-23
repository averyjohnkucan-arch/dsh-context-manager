import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../lib/policy.js';
import {
  PRUNE_MARKER,
  codePointLength,
  commitPrunePlan,
  measureContent,
  planPruneInRange,
  pruneContent,
} from '../lib/prune.js';

function makeMockSession() {
  const events = [];
  const surfaceNodes = [];
  let replaceGeneration = 0;

  const session = {
    id: 'sess-prune',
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
    eventAt(seq) {
      return events[seq];
    },
    deriveEventMessage(ev) {
      return ev?.data?.message ?? null;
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
  return session;
}

const mockMeter = {
  estimateMessage(msg) {
    let chars = 0;
    for (const b of msg.content || []) {
      if (b.type === 'text') chars += b.text.length;
    }
    return Math.ceil(chars / 4) + 4;
  },
  measure(session) {
    const nodes = session.surface.nodes.map((seq) => {
      const msg = session.deriveEventMessage(session.eventAt(seq));
      const tokens = this.estimateMessage(msg);
      return { seq, tokens, heuristicTokens: tokens };
    });
    return {
      nodes,
      totalTokens: nodes.reduce((s, n) => s + n.tokens, 0),
    };
  },
};

describe('prune: Unicode code-point slicing & non-text preservation', () => {
  it('never splits surrogate pairs (emoji) and preserves non-text blocks', () => {
    const emoji = '🚀';
    assert.equal(emoji.length, 2);
    assert.equal(codePointLength(emoji), 1);

    const bigText = emoji.repeat(10000);
    const blocks = [
      { type: 'image', data: 'abc' },
      { type: 'text', text: bigText },
    ];
    const pruned = pruneContent(blocks, DEFAULTS);
    assert.ok(pruned !== null);
    assert.equal(pruned[0].type, 'image');
    assert.equal(pruned[0].data, 'abc');
    assert.ok(pruned[1].text.includes(PRUNE_MARKER));
    // Verify zero lone surrogates.
    assert.equal(/[\uD800-\uDFFF]/.test(pruned[1].text.replace(/\p{Emoji}/gu, '')), false);
    assert.ok(measureContent(pruned) <= DEFAULTS.pruneThresholdChars);
  });

  it('returns null when content is within threshold', () => {
    const pruned = pruneContent([{ type: 'text', text: 'x'.repeat(8192) }], DEFAULTS);
    assert.equal(pruned, null);
  });
});

describe('prune: range scoping and shadow-price commit protocol', () => {
  it('prunes ONLY inside rangeSeqs and leaves protected tail untouched', () => {
    const session = makeMockSession();
    const bigTool = (label) =>
      `${label}:` + 'A'.repeat(40000);

    const s0 = session.append(
      'tool/result',
      { message: { role: 'tool', source: { callId: 'c1' }, content: [{ type: 'text', text: bigTool('old') }] } },
      { surfaceOp: 'append' },
    );
    const s1 = session.append(
      'tool/result',
      { message: { role: 'tool', source: { callId: 'c2' }, content: [{ type: 'text', text: bigTool('recent-tail') }] } },
      { surfaceOp: 'append' },
    );

    const before = mockMeter.measure(session);
    const plan = planPruneInRange(session, before, mockMeter, [s0.seq], DEFAULTS);
    assert.equal(plan.candidates.length, 1);
    assert.equal(plan.candidates[0].seq, s0.seq);
    assert.ok(plan.totalSavedTokens > 8000);

    const committed = commitPrunePlan(session, mockMeter, plan);
    assert.equal(committed.prunedCount, 1);
    assert.equal(session.surface.replaceGeneration, 1);

    // Check shadow-price event immediately precedes replacement tool/result.
    const all = session.allEvents();
    const pruneEv = all.find((e) => e.type === 'compaction/prune');
    assert.ok(pruneEv);
    assert.deepEqual(pruneEv.data.shadowedSeqs, [s0.seq]);
    assert.equal(all[pruneEv.seq + 1].type, 'tool/result');
    assert.deepEqual(all[pruneEv.seq + 1].opts.surfaceOp, {
      op: 'replace',
      startSeq: s0.seq,
      endSeq: s0.seq,
    });

    // Protected tail s1 is completely untouched!
    assert.ok(session.surface.nodes.includes(s1.seq));
    const tailMsg = session.deriveEventMessage(session.eventAt(s1.seq));
    assert.equal(tailMsg.content[0].text.length, bigTool('recent-tail').length);
  });
});
