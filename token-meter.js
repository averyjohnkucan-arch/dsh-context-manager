import NativeTokenMeter from '@deepseek-ai/dsh-token-meter';
import {TAIL_RECORD} from './lib/range.js';

export default class ContextTokenMeter extends NativeTokenMeter {
  // RC5 snapshots the current surface when an assistant reply supplies a new
  // usage receipt. Fold the projection at its journal position so earlier
  // receipts see the original text and subsequent ones see the retained tail.
  _foldEvent(state, event) {
    super._foldEvent(state, event);
    if (event.type !== TAIL_RECORD) return;
    const {seq, text} = event.data;
    const index = state.surface.findIndex(node => node.seq === seq);
    if (index < 0 || typeof text !== 'string') throw new Error('Cannot price a verbatim tail outside the active surface');
    const heuristicTokens = this.estimateMessage({role: 'assistant', content: [{type: 'text', text}]});
    state.surface[index] = {...state.surface[index], heuristicTokens};
  }
}
