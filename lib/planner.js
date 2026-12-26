import { isDeepStrictEqual } from 'node:util';

export class SurfaceChangedError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'SurfaceChangedError';
  }
}

export function systemHead(session, headSeq) {
  if (headSeq === undefined) return undefined;
  const head = session.eventAt(headSeq);
  return head?.type === 'system/message' ? head : undefined;
}

function sumTokens(nodes) {
  let total = 0;
  for (const node of nodes) total += node.tokens;
  return total;
}

function makeSlice(pricedNodes, startIdx, endIdx) {
  const nodes = pricedNodes.slice(startIdx, endIdx + 1);
  return {
    startIdx,
    endIdx,
    start: nodes[0].seq,
    end: nodes[nodes.length - 1].seq,
    seqs: nodes.map((n) => n.seq),
    nodes,
    tokens: sumTokens(nodes),
  };
}

function assertAlignedSurface(session, measurement) {
  const pricedNodes = measurement?.nodes;
  if (!pricedNodes || pricedNodes.length === 0) return null;
  const surfaceNodes = session.surface.nodes;
  if (
    surfaceNodes.length !== pricedNodes.length ||
    surfaceNodes.some((seq, idx) => seq !== pricedNodes[idx]?.seq)
  ) {
    throw new Error('compaction: token-meter surface does not match the current session surface');
  }
  return { pricedNodes, surfaceNodes };
}

/**
 * Partition the active surface into:
 * - system head (at index 0, if present — always untouched)
 * - `pruneZone`: `[firstIdx .. tailStartIdx - 1]` (eligible for Stage 1 tool pruning and Stage 2 summarization)
 * - `tail`: `[tailStartIdx .. last]` (protected verbatim tail of at least `verbatimTailTokens`)
 *
 * Every cut aligns to balanced tool-call/result boundaries.
 */
export function partitionForPrune(session, measurement, verbatimTailTokens, pairing) {
  const aligned = assertAlignedSurface(session, measurement);
  if (!aligned) return null;
  const { pricedNodes, surfaceNodes } = aligned;

  const firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1;
  if (firstIdx >= pricedNodes.length) return null;

  const systemTokens = firstIdx === 1 ? pricedNodes[0].tokens : 0;
  const nonSystemTokens = sumTokens(pricedNodes.slice(firstIdx));

  let accumulated = 0;
  let tailStartIdx = pricedNodes.length;
  for (let i = pricedNodes.length - 1; i >= firstIdx; i -= 1) {
    accumulated += pricedNodes[i].tokens;
    tailStartIdx = i;
    if (accumulated >= verbatimTailTokens) break;
  }
  if (tailStartIdx <= firstIdx) return null;

  while (tailStartIdx > firstIdx) {
    if (
      pairing.balancedBefore(session, surfaceNodes[tailStartIdx]) &&
      pairing.balancedAfter(session, surfaceNodes[tailStartIdx - 1])
    ) {
      break;
    }
    tailStartIdx -= 1;
  }
  if (tailStartIdx <= firstIdx) return null;

  return {
    firstIdx,
    tailStartIdx,
    systemTokens,
    nonSystemTokens,
    verbatimTailTokens,
    pruneZone: makeSlice(pricedNodes, firstIdx, tailStartIdx - 1),
    tail: makeSlice(pricedNodes, tailStartIdx, pricedNodes.length - 1),
  };
}

/**
 * Lightweight read-only projection of `pruneZone` when context is in the
 * speculative lead-in window (`[speculativeTriggerTokens, triggerTokens)`).
 * Selects the balanced older prefix up to `triggerTokens - systemTokens - verbatimTailTokens`
 * without consuming the final live node if the session hasn't filled that budget yet.
 */
export function projectPruneZoneAtTrigger(session, measurement, plan, pairing) {
  const aligned = assertAlignedSurface(session, measurement);
  if (!aligned) return null;
  const { pricedNodes, surfaceNodes } = aligned;

  const firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1;
  if (firstIdx >= pricedNodes.length) return null;

  const systemTokens = firstIdx === 1 ? pricedNodes[0].tokens : 0;
  const nonSystemNow = sumTokens(pricedNodes.slice(firstIdx));
  const projectedNonSystemAtTrigger = Math.max(
    nonSystemNow,
    Math.max(0, plan.triggerTokens - systemTokens),
  );
  const pruneBudgetAtTrigger = Math.max(0, projectedNonSystemAtTrigger - plan.verbatimTailTokens);

  const maxEndIdx =
    nonSystemNow <= pruneBudgetAtTrigger ? pricedNodes.length - 2 : pricedNodes.length - 1;

  let endIdx = -1;
  let firstBalancedIdx = -1;
  let running = 0;
  for (let k = firstIdx; k <= maxEndIdx; k += 1) {
    running += pricedNodes[k].tokens;
    const edgeOk =
      pairing.balancedAfter(session, surfaceNodes[k]) &&
      (k === pricedNodes.length - 1 || pairing.balancedBefore(session, surfaceNodes[k + 1]));
    if (!edgeOk) continue;
    if (firstBalancedIdx === -1) firstBalancedIdx = k;
    if (running <= pruneBudgetAtTrigger) {
      endIdx = k;
    } else {
      break;
    }
  }
  if (endIdx === -1 && firstBalancedIdx !== -1 && firstBalancedIdx <= maxEndIdx) {
    endIdx = firstBalancedIdx;
  }
  if (endIdx < firstIdx) return null;

  return {
    firstIdx,
    systemTokens,
    nonSystemNow,
    projectedNonSystemAtTrigger,
    pruneBudgetAtTrigger,
    pruneZone: makeSlice(pricedNodes, firstIdx, endIdx),
  };
}

/**
 * Stage 2 span selector: chooses the bottom `summarizePercent%` of the
 * remaining post-prune non-system tokens, strictly capped inside `pruneZone`
 * so the protected verbatim tail is never touched.
 *
 * Returns `{ summarizeSpan, middleTier, summarizeBudget, postPruneSpanTokens }`.
 */
export function selectSummarizeSpanAfterPrune(
  session,
  measurement,
  pruneZone,
  prunePlan,
  summarizePercent,
  pairing,
) {
  const aligned = assertAlignedSurface(session, measurement);
  if (!aligned || !pruneZone) return null;
  const { pricedNodes, surfaceNodes } = aligned;

  const firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1;
  const postPruneBySeq = new Map();
  if (prunePlan?.candidates) {
    for (const item of prunePlan.candidates) {
      postPruneBySeq.set(item.seq, item.tokensAfter);
    }
  }

  const nonSystemTokens = sumTokens(pricedNodes.slice(firstIdx));
  const savedTokens = prunePlan?.totalSavedTokens || 0;
  const remainingNonSystemTokens = Math.max(0, nonSystemTokens - savedTokens);
  const summarizeBudget = Math.floor(remainingNonSystemTokens * (summarizePercent / 100));

  let postPrunePruneZoneTokens = 0;
  for (let k = pruneZone.startIdx; k <= pruneZone.endIdx; k += 1) {
    const node = pricedNodes[k];
    postPrunePruneZoneTokens += postPruneBySeq.get(node.seq) ?? node.tokens;
  }

  let running = 0;
  let bestIdx = -1;
  let bestDiff = Infinity;
  let bestRunning = 0;

  for (let k = pruneZone.startIdx; k <= pruneZone.endIdx; k += 1) {
    const node = pricedNodes[k];
    running += postPruneBySeq.get(node.seq) ?? node.tokens;

    const edgeOk =
      pairing.balancedAfter(session, surfaceNodes[k]) &&
      (k === pricedNodes.length - 1 || pairing.balancedBefore(session, surfaceNodes[k + 1]));
    if (!edgeOk) continue;

    const diff = Math.abs(running - summarizeBudget);
    const betterTie =
      diff === bestDiff &&
      // Prefer interior cut (leaving a pruned middle tier) on exact tie, otherwise prefer >= budget.
      ((k < pruneZone.endIdx && bestIdx === pruneZone.endIdx) ||
        (running >= summarizeBudget && bestRunning < summarizeBudget));
    if (diff < bestDiff || betterTie) {
      bestDiff = diff;
      bestIdx = k;
      bestRunning = running;
    }
  }

  const chosenIdx = bestIdx !== -1 ? bestIdx : pruneZone.endIdx;
  const chosenPostPruneTokens = bestIdx !== -1 ? bestRunning : postPrunePruneZoneTokens;

  return {
    summarizeSpan: makeSlice(pricedNodes, pruneZone.startIdx, chosenIdx),
    middleTier:
      chosenIdx < pruneZone.endIdx
        ? makeSlice(pricedNodes, chosenIdx + 1, pruneZone.endIdx)
        : null,
    summarizeBudget,
    postPruneSpanTokens: chosenPostPruneTokens,
  };
}

/**
 * Return the exact surface-order seqs strictly after `afterSeq` through `olderEndSeq` inclusive.
 */
export function olderSeqsAfter(session, afterSeq, olderEndSeq) {
  const nodes = session.surface.nodes;
  const afterIdx = nodes.indexOf(afterSeq);
  const endIdx = nodes.indexOf(olderEndSeq);
  if (afterIdx === -1 || endIdx === -1 || afterIdx >= endIdx) return [];
  return nodes.slice(afterIdx + 1, endIdx + 1);
}

/**
 * Fallback balanced range selection (e.g., `retainTokens = 0` for overflow or tiny `/compact`).
 */
export function selectBalancedRange(session, measurement, retainTokens, pairing) {
  const aligned = assertAlignedSurface(session, measurement);
  if (!aligned) return null;
  const { pricedNodes, surfaceNodes } = aligned;

  const firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1;
  let accumulated = 0;
  let keepFromIdx = pricedNodes.length;
  for (let i = pricedNodes.length - 1; i >= firstIdx; i -= 1) {
    accumulated += pricedNodes[i].tokens;
    keepFromIdx = i;
    if (accumulated >= retainTokens) break;
  }
  if (keepFromIdx <= firstIdx) return null;

  while (keepFromIdx > firstIdx) {
    if (
      pairing.balancedBefore(session, surfaceNodes[keepFromIdx]) &&
      pairing.balancedAfter(session, surfaceNodes[keepFromIdx - 1])
    ) {
      break;
    }
    keepFromIdx -= 1;
  }
  if (keepFromIdx <= firstIdx) return null;

  return {
    start: surfaceNodes[firstIdx],
    end: surfaceNodes[keepFromIdx - 1],
    startIdx: firstIdx,
    endIdx: keepFromIdx - 1,
    seqs: surfaceNodes.slice(firstIdx, keepFromIdx),
  };
}

export function validateSurfaceRegion(session, start, end, pairing) {
  const nodes = session.surface.nodes;
  const startIdx = nodes.indexOf(start);
  const endIdx = nodes.indexOf(end);
  if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`);
  if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`);
  if (startIdx > endIdx) {
    throw new Error(`compactRegion: start seq ${start} is after end seq ${end} on the surface`);
  }
  if (!pairing.balancedBefore(session, nodes[startIdx])) {
    throw new Error(`compactRegion: start seq ${start} is not a balanced boundary`);
  }
  if (!pairing.balancedAfter(session, nodes[endIdx])) {
    throw new Error(`compactRegion: end seq ${end} is not a balanced boundary`);
  }
  return {
    start,
    end,
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1),
  };
}

/**
 * Verify that the selected span remains present, contiguous, balanced, and
 * identically priced — allowing new messages appended AFTER `end` to remain intact.
 */
export function assertSelectedSpanStable(session, meter, snapshot, pairing) {
  let current;
  try {
    current = validateSurfaceRegion(session, snapshot.start, snapshot.end, pairing);
  } catch (error) {
    throw new SurfaceChangedError('compaction: selected span is no longer a valid replacement target', {
      cause: error,
    });
  }
  if (!isDeepStrictEqual([...current.shadowedSeqs], [...snapshot.shadowedSeqs])) {
    throw new SurfaceChangedError('compaction: selected span changed during summarization');
  }
  const measured = meter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1);
  if (!isDeepStrictEqual(measured, snapshot.selectedNodes)) {
    throw new SurfaceChangedError('compaction: selected span was rewritten during summarization');
  }
}

export function assertWholeSurfaceUnchanged(session, meter, snapshot) {
  const current = meter.measure(session);
  if (!isDeepStrictEqual(current.nodes, snapshot.measurement.nodes)) {
    throw new SurfaceChangedError('compaction: session surface changed during summarization');
  }
}
