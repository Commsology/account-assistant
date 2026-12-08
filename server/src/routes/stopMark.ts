// The mark on an answer the app cut short to stop a loop (issue 222). If the app refused a command during this
// question because it kept failing, the answer ends with a line saying so, and the line is kept in the history too,
// so the user sees that the app stopped it and the model sees it next question.

import { STOPPED_BY_APP, type LoopGuard } from '../command/loopGuard.js';
import type { HistoryMessage, SSEEvent } from '../model/sse-types.js';
import { withNote } from './gatedChat.js';

/** Passes the events on. At the first closing event (usage, history or done) the mark is added once, if a stop happened. */
export async function* markStopped(guard: LoopGuard, conversationId: string, events: AsyncIterable<SSEEvent>, onStop?: () => Promise<void>): AsyncGenerator<SSEEvent> {
  let marked = false;
  let stopped = false;
  for await (const e of events) {
    if (!marked && (e.event === 'usage' || e.event === 'history_append' || e.event === 'done')) {
      marked = true;
      if (guard.takeStopped(conversationId)) {
        yield { event: 'text_delta', data: { delta: `\n\n${STOPPED_BY_APP}` } };
        stopped = true;
        await onStop?.();
      }
    }
    yield e.event === 'history_append' && stopped ? { event: 'history_append', data: { messages: withNote(e.data.messages as HistoryMessage[], STOPPED_BY_APP) } } : e;
  }
}
