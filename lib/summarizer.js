import { systemHead } from './planner.js';

export const SUMMARY_OPEN_TAG = '<compacted-summary>';
export const SUMMARY_CLOSE_TAG = '</compacted-summary>';

export const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n');

const CONCISE_RETRY_SUFFIX =
  '\n\nCRITICAL: Your previous summary was truncated at the token limit. Keep every section, but make bullets significantly tighter and shorter so the entire checkpoint fits comfortably.';

export const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.';

export function frameSummary(summaryBlocks) {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summaryBlocks,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ];
}

/**
 * Reconstruct the exact cacheable conversation prefix for the shadowed span:
 * `[systemHead, ...shadowedMessages]` plus `header.tools`.
 */
export function buildSummarizationInput(session, shadowedSeqs) {
  const header = session.requestHeader?.();
  const nodes = session.surface.nodes;
  const head = nodes.length > 0 ? systemHead(session, nodes[0]) : undefined;
  const system = head === undefined ? null : session.deriveEventMessage(head);
  const regionMessages = shadowedSeqs
    .map((seq) => {
      const ev = session.eventAt(seq);
      return ev ? session.deriveEventMessage(ev) : null;
    })
    .filter((msg) => msg !== null && msg !== undefined);

  return {
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages: system === null ? regionMessages : [system, ...regionMessages],
  };
}

/**
 * Build a read-only simulated post-commit message list for local multi-slot KV pre-warming:
 * `[system, checkpointMessage, ...remainingSurfaceWithSimulatedPrunes]`.
 */
export function buildSimulatedPostCommitMessages(
  session,
  span,
  checkpointMessage,
  newerHalfPrunePlan,
) {
  const nodes = session.surface.nodes;
  if (nodes.length === 0) return [];
  const startIdx = nodes.indexOf(span.start);
  const endIdx = nodes.indexOf(span.end);
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) return [];

  const prunedBySeq = new Map();
  if (newerHalfPrunePlan?.candidates) {
    for (const item of newerHalfPrunePlan.candidates) {
      prunedBySeq.set(item.seq, { ...item.original, content: item.prunedContent });
    }
  }

  const messages = [];
  for (let i = 0; i < nodes.length; i += 1) {
    if (i === startIdx) {
      messages.push(checkpointMessage);
      i = endIdx;
      continue;
    }
    const seq = nodes[i];
    if (prunedBySeq.has(seq)) {
      messages.push(prunedBySeq.get(seq));
      continue;
    }
    const ev = session.eventAt(seq);
    const msg = ev ? session.deriveEventMessage(ev) : null;
    if (msg) messages.push(msg);
  }
  return messages;
}

class FallbackBlockAssembler {
  constructor() {
    this._blocks = [];
    this.finish = { kind: 'completed' };
    this.usage = undefined;
  }
  push(chunk) {
    if (!chunk) return;
    if (chunk.type === 'text-delta' || chunk.type === 'text') {
      const text = chunk.text ?? chunk.delta ?? '';
      const last = this._blocks[this._blocks.length - 1];
      if (last && last.type === 'text') last.text += text;
      else this._blocks.push({ type: 'text', text });
    } else if (chunk.type === 'block' && chunk.block) {
      this._blocks.push(chunk.block);
    } else if (chunk.type === 'image') {
      this._blocks.push(chunk);
    } else if (chunk.type === 'usage' && chunk.usage) {
      this.usage = chunk.usage;
    } else if (chunk.type === 'finish') {
      this.finish = chunk.finish ?? chunk.reason ?? { kind: 'completed' };
      if (chunk.usage) this.usage = chunk.usage;
    }
  }
  blocks() {
    return this._blocks;
  }
}

function defaultHasImage(blocks) {
  return blocks.some((b) => b && (b.type === 'image' || b.type === 'image_url'));
}

function makeFinishError(finish, LlmErrorCtor) {
  if (!finish) return undefined;
  if (finish.kind === 'error' || finish.kind === 'aborted') {
    if (LlmErrorCtor && typeof LlmErrorCtor.fromFailure === 'function') {
      return LlmErrorCtor.fromFailure(finish.failure);
    }
    const err = new Error(finish.failure?.message || `LLM stream ${finish.kind}`);
    err.code = finish.failure?.code || finish.kind.toUpperCase();
    return err;
  }
  if (finish.kind === 'max-tokens') {
    const err = new Error('summarization truncated at the token cap (incomplete checkpoint)');
    err.code = 'MAX_TOKENS';
    return err;
  }
  return undefined;
}

/**
 * Run a prefix-KV-cache-preserving summarization call via `ctx.llm.stream()`.
 * Forwards `header.config.reasoningEffort` so Basalt Qwen4 multi-slot steering
 * keys (`cvec=0|1`) and prompt prefixes remain aligned with the active chat.
 */
export async function summarizeSpan(ctx, settings, input, agent, signal, deps = {}) {
  const latest = agent.session.requestHeader?.()?.config;
  const agentTarget =
    agent.options?.provider && agent.options?.model
      ? { provider: agent.options.provider, model: agent.options.model }
      : undefined;
  const target = latest?.provider && latest?.model ? latest : agentTarget;
  if (!target) {
    throw new Error('no provider/model available for summarization');
  }

  const AssemblerCtor = deps.BlockAssembler || FallbackBlockAssembler;
  const hasImage = deps.contentHasImage || defaultHasImage;
  const LlmErrorCtor = deps.LlmError;

  const runOnce = async (instructionText, maxTokens) => {
    const assembler = new AssemblerCtor();
    const messages = [
      ...input.messages,
      Object.freeze({
        role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text: instructionText })]),
      }),
    ];
    const options = {
      provider: target.provider,
      model: target.model,
      ...(latest?.reasoningEffort !== undefined
        ? { reasoningEffort: latest.reasoningEffort }
        : {}),
      messages,
      ...(typeof agent.session.toolHistory === 'function'
        ? { toolHistory: agent.session.toolHistory() }
        : {}),
      ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
      maxTokens,
      sessionId: agent.session.id,
      purpose: 'compaction',
      ...(signal === undefined ? {} : { signal }),
    };

    for await (const chunk of ctx.llm.stream(options)) {
      assembler.push(chunk);
    }
    const err = makeFinishError(assembler.finish, LlmErrorCtor);
    if (err) throw err;

    const rawOutput = assembler.blocks();
    if (hasImage(rawOutput)) {
      const imgErr = LlmErrorCtor
        ? new LlmErrorCtor('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
        : Object.assign(new Error('compaction summary cannot contain image output'), {
            code: 'UNSUPPORTED_CONTENT',
          });
      throw imgErr;
    }
    const summary = rawOutput.filter((b) => b.type === 'text');
    if (!summary.some((b) => b.text.trim().length > 0)) {
      throw new Error('summarization produced no text summary content');
    }
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: options.provider,
      model: options.model,
      maxTokens,
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    };
  };

  try {
    return await runOnce(COMPACTION_INSTRUCTION, settings.summaryMaxTokens);
  } catch (error) {
    if (error?.code !== 'MAX_TOKENS' || signal?.aborted) throw error;
    const retryCap = Math.min(Math.max(settings.summaryMaxTokens * 2, 8192), 16384);
    return await runOnce(COMPACTION_INSTRUCTION + CONCISE_RETRY_SUFFIX, retryCap);
  }
}

/**
 * Best-effort 1-token KV cache pre-warm for multi-slot local models ONLY.
 * Never called for cloud APIs or 1x local models.
 */
export async function prewarmLocalKvPrefix(ctx, agent, header, simulatedMessages, signal, logger) {
  if (!simulatedMessages || simulatedMessages.length === 0 || signal?.aborted) return false;
  const target = header?.config;
  if (!target?.provider || !target?.model) return false;
  try {
    const options = {
      provider: target.provider,
      model: target.model,
      ...(target.reasoningEffort !== undefined
        ? { reasoningEffort: target.reasoningEffort }
        : {}),
      messages: simulatedMessages,
      ...(typeof agent.session.toolHistory === 'function'
        ? { toolHistory: agent.session.toolHistory() }
        : {}),
      ...(header.tools === undefined ? {} : { tools: [...header.tools] }),
      maxTokens: 1,
      sessionId: agent.session.id,
      purpose: 'compaction',
      ...(signal === undefined ? {} : { signal }),
    };
    for await (const _chunk of ctx.llm.stream(options)) {
      if (signal?.aborted) break;
    }
    return !signal?.aborted;
  } catch (error) {
    if (!signal?.aborted) {
      logger?.debug?.(`local KV prewarm skipped: ${error?.message || String(error)}`);
    }
    return false;
  }
}
