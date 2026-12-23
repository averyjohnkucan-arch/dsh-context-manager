import { PRUNE_MARKER } from './policy.js';

export { PRUNE_MARKER };

export function codePointLength(text) {
  return Array.from(text).length;
}

export function measureContent(blocks) {
  let chars = 0;
  for (const block of blocks) {
    if (block.type === 'text') chars += codePointLength(block.text);
  }
  return chars;
}

/**
 * Deterministic middle-pruning of tool-result content blocks.
 * Slices by Unicode code point (never splits surrogate pairs) and preserves
 * non-text blocks (e.g., images) in their original order.
 * Returns pruned blocks, or `null` if already within threshold.
 */
export function pruneContent(blocks, config) {
  const { pruneThresholdChars, pruneHeadChars, pruneTailChars } = config;
  const totalChars = measureContent(blocks);
  if (totalChars <= pruneThresholdChars) return null;

  const removedStart = pruneHeadChars;
  const removedEnd = totalChars - pruneTailChars;
  const pruned = [];
  let consumed = 0;
  let markerInserted = false;

  for (const block of blocks) {
    if (block.type !== 'text') {
      pruned.push(block);
      continue;
    }
    const points = Array.from(block.text);
    const blockStart = consumed;
    const blockEnd = blockStart + points.length;
    const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart));
    const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart));
    const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart;
    const marker = intersectsRemoved && !markerInserted ? PRUNE_MARKER : '';
    if (marker.length > 0) markerInserted = true;
    const text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('');
    if (text.length > 0) pruned.push({ ...block, text });
    consumed = blockEnd;
  }

  if (!markerInserted) return null;
  const charsAfter = measureContent(pruned);
  if (charsAfter > pruneThresholdChars || charsAfter >= totalChars) return null;
  return pruned;
}

/**
 * Pure read-only dry-run of tool-result pruning restricted strictly to `rangeSeqs`.
 * Never inspects or mutates nodes outside `rangeSeqs` (protecting the verbatim tail).
 */
export function planPruneInRange(session, measurement, meter, rangeSeqs, config) {
  const nodeTokensBySeq = new Map();
  if (measurement?.nodes) {
    for (const node of measurement.nodes) {
      nodeTokensBySeq.set(node.seq, node.tokens);
    }
  }

  const candidates = [];
  let totalSavedTokens = 0;
  let charsRemoved = 0;

  for (const seq of rangeSeqs) {
    const event = session.eventAt(seq);
    if (event?.type !== 'tool/result') continue;
    const original = session.deriveEventMessage(event);
    if (!original || !Array.isArray(original.content)) continue;
    const prunedContent = pruneContent(original.content, config);
    if (prunedContent === null) continue;

    const charsBefore = measureContent(original.content);
    const charsAfter = measureContent(prunedContent);
    const prunedMessage = { ...original, content: prunedContent };
    const tokensBefore = nodeTokensBySeq.get(seq) ?? meter.estimateMessage(original);
    const tokensAfter = meter.estimateMessage(prunedMessage);
    const savedTokens = Math.max(0, tokensBefore - tokensAfter);

    candidates.push({
      seq,
      event,
      original,
      prunedContent,
      charsBefore,
      charsAfter,
      tokensBefore,
      tokensAfter,
      savedTokens,
    });
    totalSavedTokens += savedTokens;
    charsRemoved += charsBefore - charsAfter;
  }

  return { candidates, totalSavedTokens, charsRemoved };
}

function defaultFreeze(message) {
  return Object.freeze(structuredClone(message));
}

/**
 * Commit a dry-run prune plan using DSH's exact replay-safe shadow-price protocol:
 * `compaction/prune` synchronously adjacent to `tool/result` with `surfaceOp: replace`.
 */
export function commitPrunePlan(session, meter, plan, freezeMessageFn = defaultFreeze) {
  const activeSeqs = new Set(session.surface.nodes);
  const prunedEntries = [];
  let charsRemoved = 0;
  let savedTokens = 0;

  for (const item of plan.candidates) {
    if (!activeSeqs.has(item.seq)) continue;
    const message = freezeMessageFn({
      ...item.original,
      content: item.prunedContent,
    });
    session.append('compaction/prune', {
      shadowedRange: { start: item.seq, end: item.seq },
      shadowedSeqs: [item.seq],
      shadowedTokenCount: meter.estimateMessage(item.original),
    });
    const replacement = session.append(
      'tool/result',
      { ...item.event.data, message },
      {
        surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
        sourceEventSeqs: [item.seq],
      },
    );
    activeSeqs.delete(item.seq);
    prunedEntries.push({
      originalSeq: item.seq,
      replacementSeq: replacement.seq,
      callId: item.event.data?.message?.source?.callId,
      charsBefore: item.charsBefore,
      charsAfter: item.charsAfter,
      savedTokens: item.savedTokens,
    });
    charsRemoved += item.charsBefore - item.charsAfter;
    savedTokens += item.savedTokens;
  }

  return {
    prunedCount: prunedEntries.length,
    charsRemoved,
    savedTokens,
    prunedEntries,
  };
}
