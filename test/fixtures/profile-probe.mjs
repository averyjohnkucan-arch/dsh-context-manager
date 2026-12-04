import {appendFileSync} from 'node:fs';

const {LlmAdapter} = await import(process.env.DSH_CONTEXT_TEST_LLM);
const model = {provider: 'context-test', id: 'fixture', name: 'Local fixture',
  context: {contextWindow: 131072}, defaultMaxTokens: 106020};
const original = 'OLDER_RESPONSE_SENTINEL' + 'AbcD'.repeat(106000) + 'RECENT_RESPONSE_SENTINEL';
const checkpoint = 'CHECKPOINT_OF_OLDER_HISTORY';
export const inject = ['llm'];

export function apply(ctx) {
  class Probe extends LlmAdapter {
    async listModels() {return [model];}
    async resolveModel() {return model;}
    contextManagerCanContinue({content}) {return content.every(block => block.type === 'text');}
    async *stream(request) {
      const messages = request.messages.map(message => ({
        role: message.role, source: message.source.kind, text: message.content.map(block => block.text ?? '').join(''),
      }));
      const contains = text => messages.some(message => message.text.includes(text));
      const last = messages.at(-1);
      const isFollowup = contains('FOLLOW_UP_AFTER_RESTART');
      const isSummary = request.purpose === 'compaction';
      const isInitial = !isSummary && !contains(checkpoint);
      const hasPrefix = last.role === 'assistant' && last.text.endsWith('RECENT_RESPONSE_SENTINEL') && original.endsWith(last.text);
      appendFileSync(process.env.DSH_CONTEXT_TEST_TRACE, JSON.stringify({
        session: request.sessionId, purpose: request.purpose ?? 'main', maxTokens: request.maxTokens,
        sources: messages.map(message => message.source), lastRole: last.role, hasPrefix,
        prefixCharacters: hasPrefix ? last.text.length : 0, hasCheckpoint: contains(checkpoint),
        hasOlder: contains('OLDER_RESPONSE_SENTINEL'), hasTail: contains('RECENT_RESPONSE_SENTINEL'), isFollowup,
      }) + '\n');
      if (!isInitial && !isSummary && !isFollowup && !hasPrefix) throw new Error('Expected a trailing assistant prefix');
      const text = isSummary ? checkpoint : isInitial ? original : 'FIXTURE_FINISHED';
      yield {type: 'block-start', index: 0, blockType: 'text'};
      yield {type: 'text-delta', index: 0, text};
      yield {type: 'block-end', index: 0, block: {type: 'text', text}};
      yield {type: 'finish', reason: {kind: isInitial ? 'max-tokens' : 'stop'}};
    }
  }
  ctx.llm.registerAdapter(['context-test'], new Probe());
}
