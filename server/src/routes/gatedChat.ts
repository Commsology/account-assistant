// The answer check after an approved change (spec 4.3, issue 221). One wrapper around the model's events, so it covers
// every model. While a change waits to be checked, the answer text is held until it is checked: if it does not name a
// read-back command that ran after the change and showed it, the model is asked once more; if the second answer fails
// too, the app ends the answer with the Not verified line.

import { NOT_VERIFIED, type DoneGate } from '../command/doneGate.js';
import type { HistoryMessage, SSEEvent } from '../model/sse-types.js';

type Usage = Extract<SSEEvent, { event: 'usage' }>['data'];
type Run = (history: HistoryMessage[], message: string) => AsyncIterable<SSEEvent>;

type Attempt = { text: string; deltas: SSEEvent[]; usage?: Usage; messages?: HistoryMessage[]; turns: number; failed: boolean };

/** One run of the model. Its text is held; its other events go out at once, except the closing three, which are held too. */
async function* attempt(events: AsyncIterable<SSEEvent>): AsyncGenerator<SSEEvent, Attempt> {
  const a: Attempt = { text: '', deltas: [], turns: 0, failed: false };
  for await (const e of events) {
    if (e.event === 'text_delta') {
      a.deltas.push(e);
      a.text = e.data.trim ? a.text.slice(0, Math.max(0, a.text.length - e.data.trim)) : a.text;
      a.text += e.data.delta;
    } else if (e.event === 'usage') a.usage = e.data;
    else if (e.event === 'history_append') a.messages = e.data.messages;
    else if (e.event === 'done') a.turns = e.data.turn_count;
    else {
      if (e.event === 'error') a.failed = true;
      yield e;
    }
  }
  if (a.messages === undefined) a.failed = true;
  return a;
}

const sum = (a?: Usage, b?: Usage): Usage | undefined => {
  if (!a || !b) return a ?? b;
  const add = (x?: number, y?: number): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return { ...b, input_tokens: a.input_tokens + b.input_tokens, output_tokens: a.output_tokens + b.output_tokens, cost_usd: a.cost_usd === null || b.cost_usd === null ? null : a.cost_usd + b.cost_usd, cache_read_tokens: add(a.cache_read_tokens, b.cache_read_tokens), cache_write_tokens: add(a.cache_write_tokens, b.cache_write_tokens), bobcoins: add(a.bobcoins, b.bobcoins) };
};

/** The messages with the note added to the end of the last assistant message. */
export function withNote(messages: HistoryMessage[], note: string): HistoryMessage[] {
  const i = messages.map((m) => m.role).lastIndexOf('assistant');
  if (i < 0) return messages;
  const m = messages[i] as { content: unknown };
  const content = typeof m.content === 'string' ? `${m.content}\n\n${note}` : Array.isArray(m.content) ? [...m.content, { type: 'text', text: `\n\n${note}` }] : m.content;
  return messages.map((x, k) => (k === i ? ({ ...x, content } as HistoryMessage) : x));
}

const RETRY = (commands: string[]): string =>
  `Approval result from the app: your answer did not name a read-back command that ran after the change. Run ${commands.length > 0 ? commands.join(' ; ') : 'a read of the changed resource'} now, then answer again and name the command you ran.`;

export async function* gatedChat(o: { gate: DoneGate; conversationId: string; history: HistoryMessage[]; message: string; run: Run; onNotVerified?: () => Promise<void> }): AsyncGenerator<SSEEvent> {
  const { gate, conversationId: id } = o;
  if (!gate.isOpen(id)) {
    yield* o.run(o.history, o.message);
    return;
  }
  const commands = gate.readCommands(id);
  const first = yield* attempt(o.run(o.history, o.message));
  let last = first;
  let verdict: 'ok' | 'unverified' = 'unverified';
  if (!first.failed) {
    const v = gate.check(id, first.text, false);
    if (v === 'retry') {
      last = yield* attempt(o.run([...o.history, ...(first.messages ?? [])], RETRY(commands)));
      verdict = last.failed ? 'unverified' : gate.check(id, last.text, true) === 'ok' ? 'ok' : 'unverified';
    } else verdict = v;
  }
  // A failed run is shown as it failed; nothing is claimed about the change.
  const shown = last.failed && last !== first ? first : last;
  yield* shown.deltas;
  if (verdict === 'unverified' && !shown.failed) {
    await o.onNotVerified?.();
    yield { event: 'text_delta', data: { delta: `\n\n${NOT_VERIFIED}` } };
  }
  const usage = last === first ? first.usage : sum(first.usage, last.usage);
  if (usage) yield { event: 'usage', data: usage };
  const kept = last === first ? first.messages : [...(first.messages ?? []), ...(last.messages ?? [])];
  if (kept) yield { event: 'history_append', data: { messages: verdict === 'unverified' && !shown.failed ? withNote(kept, NOT_VERIFIED) : kept } };
  yield { event: 'done', data: { turn_count: first.turns + (last === first ? 0 : last.turns) } };
}
