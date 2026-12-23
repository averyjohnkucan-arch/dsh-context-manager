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

/**
 * Partition the active surface into:
 * - system head (at index 0, if present — always preserved untouched)
 * - older region: `[firstIdx .. tailStartIdx - 1]`
 *   - `oldestHalf`: oldest ~50% of older region (aligned to balanced tool-call boundaries)
 *   - `newerHalf`: remaining ~50% of older region (or `null` if older region is indivisible)
 * - protected verbatim tail: `[tailStartIdx .. last]` (~`retainVerbatimRatio` of non-system tokens)
 */
export function partitionSurface(session, measurement, retainVerbatimRatio, pairing) {
  const pricedNodes = measurement.nodes;
  if (!pricedNodes || pricedNodes.length === 0) return null;

  const surfaceNodes = session.surface.nodes;
  if (
    surfaceNodes.length !== pricedNodes.length ||
    surfaceNodes.some((seq, idx) => seq !== pricedNodes[idx]?.seq)
  ) {
    throw new Error('compaction: token-meter surface does not match the current session surface');
  }

  const firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1;
  if (firstIdx >= pricedNodes.length) return null;

  const nonSystemTokens = sumTokens(pricedNodes.slice(firstIdx));
  const retainTargetTokens = Math.floor(nonSystemTokens * retainVerbatimRatio);

  let accumulated = 0;
  let tailStartIdx = pricedNodes.length;
  for (let i = pricedNodes.length - 1; i >= firstIdx; i -= 1) {
    accumulated += pricedNodes[i].tokens;
    tailStartIdx = i;
    if (accumulated >= retainTargetTokens) break;
  }
  if (tailStartIdx <= firstIdx) return null;

  while (tailStartIdx > firstIdx) {
    if (pairing.balancedBefore(session, surfaceNodes[tailStartIdx])) break;
    tailStartIdx -= 1;
  }
  if (tailStartIdx <= firstIdx) return null;

  // Ensure the older region's end edge is also balanced.
  while (tailStartIdx > firstIdx) {
    if (pairing.balancedAfter(session, surfaceNodes[tailStartIdx - 1])) break;
    tailStartIdx -= 1;
  }
  if (tailStartIdx <= firstIdx) return null;

  const older = makeSlice(pricedNodes, firstIdx, tailStartIdx - 1);
  const tail = makeSlice(pricedNodes, tailStartIdx, pricedNodes.length - 1);

  // Split older region at balanced midpoint (~50% of older tokens).
  const halfTarget = Math.floor(older.tokens / 2);
  let running = 0;
  let bestProperIdx = -1;
  let bestDiff = Infinity;
  let bestRunning = 0;

  for (let k = firstIdx; k < tailStartIdx - 1; k += 1) {
    running += pricedNodes[k].tokens;
    const edgeOk =
      pairing.balancedAfter(session, surfaceNodes[k]) &&
      pairing.balancedBefore(session, surfaceNodes[k + 1]);
    if (!edgeOk) continue;
    const diff = Math.abs(running - halfTarget);
    if (diff < bestDiff || (diff === bestDiff && running >= halfTarget && bestRunning < halfTarget)) {
      bestDiff = diff;
      bestProperIdx = k;
      bestRunning = running;
    }
  }

  const oldestHalf =
    bestProperIdx >= firstIdx
      ? makeSlice(pricedNodes, firstIdx, bestProperIdx)
      : older;
  const newerHalf =
    bestProperIdx >= firstIdx
      ? makeSlice(pricedNodes, bestProperIdx + 1, tailStartIdx - 1)
      : null;

  return {
    firstIdx,
    tailStartIdx,
    nonSystemTokens,
    retainTargetTokens,
    older,
    oldestHalf,
    newerHalf,
    tail,
  };
}

/**
 * Project what the older region and its oldest half WOULD be once the session
 * reaches `compactTriggerTokens` ("if it WAS full").
 * Read-only; never mutates session state or splits tool-call/result pairs.
 */
export function projectPartitionAtFull(
  session,
  measurement,
  compactTriggerTokens,
  retainVerbatimRatio,
  pairing,
) {
  const pricedNodes = measurement.nodes;
  if (!pricedNodes || pricedNodes.length === 0) return null;

  const surfaceNodes = session.surface.nodes;
  if (
    surfaceNodes.length !== pricedNodes.length ||
    surfaceNodes.some((seq, idx) => seq !== pricedNodes[idx]?.seq)
  ) {
    throw new Error('compaction: token-meter surface does not match the current session surface');
  }

  const firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1;
  if (firstIdx >= pricedNodes.length) return null;

  const systemTokens = firstIdx === 1 ? pricedNodes[0].tokens : 0;
  const nonSystemNow = sumTokens(pricedNodes.slice(firstIdx));
  const nonSystemAtFull = Math.max(nonSystemNow, Math.max(0, compactTriggerTokens - systemTokens));
  const tailBudgetAtFull = Math.floor(nonSystemAtFull * retainVerbatimRatio);
  const olderBudgetAtFull = Math.max(0, nonSystemAtFull - tailBudgetAtFull);
  const oldestHalfBudgetAtFull = Math.floor(olderBudgetAtFull / 2);
  const olderRegionPopulated = nonSystemNow >= olderBudgetAtFull;

  // Never consume the final live node if nonSystemNow <= olderBudgetAtFull (unless only 1 node exists).
  const maxOlderEndIdx =
    nonSystemNow <= olderBudgetAtFull ? pricedNodes.length - 2 : pricedNodes.length - 1;

  let olderEndIdx = -1;
  let running = 0;
  let firstBalancedIdx = -1;
  for (let k = firstIdx; k <= maxOlderEndIdx; k += 1) {
    running += pricedNodes[k].tokens;
    const edgeOk =
      pairing.balancedAfter(session, surfaceNodes[k]) &&
      (k === pricedNodes.length - 1 || pairing.balancedBefore(session, surfaceNodes[k + 1]));
    if (!edgeOk) continue;
    if (firstBalancedIdx === -1) firstBalancedIdx = k;
    if (running <= olderBudgetAtFull) {
      olderEndIdx = k;
    } else {
      break;
    }
  }
  if (olderEndIdx === -1 && firstBalancedIdx !== -1 && firstBalancedIdx <= maxOlderEndIdx) {
    olderEndIdx = firstBalancedIdx;
  }

  if (olderEndIdx < firstIdx) {
    return {
      firstIdx,
      systemTokens,
      nonSystemNow,
      nonSystemAtFull,
      tailBudgetAtFull,
      olderBudgetAtFull,
      oldestHalfBudgetAtFull,
      olderRegionPopulated,
      projectedOlder: null,
      projectedOldestHalf: null,
      projectedNewerHalf: null,
    };
  }

  const projectedOlder = makeSlice(pricedNodes, firstIdx, olderEndIdx);

  // Split projectedOlder at balanced boundary closest to oldestHalfBudgetAtFull.
  let halfRunning = 0;
  let bestProperIdx = -1;
  let bestDiff = Infinity;
  let bestRunning = 0;
  for (let k = firstIdx; k < olderEndIdx; k += 1) {
    halfRunning += pricedNodes[k].tokens;
    const edgeOk =
      pairing.balancedAfter(session, surfaceNodes[k]) &&
      pairing.balancedBefore(session, surfaceNodes[k + 1]);
    if (!edgeOk) continue;
    const diff = Math.abs(halfRunning - oldestHalfBudgetAtFull);
    if (
      diff < bestDiff ||
      (diff === bestDiff &&
        halfRunning >= oldestHalfBudgetAtFull &&
        bestRunning < oldestHalfBudgetAtFull)
    ) {
      bestDiff = diff;
      bestProperIdx = k;
      bestRunning = halfRunning;
    }
  }

  const projectedOldestHalf =
    bestProperIdx >= firstIdx
      ? makeSlice(pricedNodes, firstIdx, bestProperIdx)
      : projectedOlder;
  const projectedNewerHalf =
    bestProperIdx >= firstIdx
      ? makeSlice(pricedNodes, bestProperIdx + 1, olderEndIdx)
      : null;

  return {
    firstIdx,
    systemTokens,
    nonSystemNow,
    nonSystemAtFull,
    tailBudgetAtFull,
    olderBudgetAtFull,
    oldestHalfBudgetAtFull,
    olderRegionPopulated,
    projectedOlder,
    projectedOldestHalf,
    projectedNewerHalf,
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
  const pricedNodes = measurement.nodes;
  if (!pricedNodes || pricedNodes.length === 0) return null;

  const surfaceNodes = session.surface.nodes;
  if (
    surfaceNodes.length !== pricedNodes.length ||
    surfaceNodes.some((seq, idx) => seq !== pricedNodes[idx]?.seq)
  ) {
    throw new Error('compaction: token-meter surface does not match the current session surface');
  }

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
