import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createDoneGate, NOT_VERIFIED, type DoneGate, type GateEntry } from '../command/doneGate.js';
import { createLoopGuard, STOPPED_BY_APP } from '../command/loopGuard.js';
import { readBackFor } from '../command/readBack.js';
import { localOpenAccess } from '../local/openAccess.js';
import type { SSEEvent } from '../model/sse-types.js';
import { createMemoryStore } from '../store/memory.js';
import { localChatRouter, type ChatDeps } from '../routes/chat.js';

const CID = 'conv-1234-abcd';
const STOP = 'ibmcloud is instance-stop 0717-abc';
const READ = 'ibmcloud is instance 0717-abc --output json';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
  throw new Error(`unexpected ${url}`);
});

type Call = { history: unknown[]; userMessage: string };
/** A model that answers with the given texts, one per call. */
function model(answers: string[]) {
  const calls: Call[] = [];
  const chat = vi.fn(async function* (a: Call): AsyncGenerator<SSEEvent> {
    const n = calls.push({ history: a.history, userMessage: a.userMessage }) - 1;
    const text = answers[Math.min(n, answers.length - 1)];
    yield { event: 'tool_start', data: { call_id: `t${n}`, tool_name: 'run_command', tool_input: {} } };
    yield { event: 'text_delta', data: { delta: text.slice(0, 5) } };
    yield { event: 'text_delta', data: { delta: text.slice(5) } };
    yield { event: 'usage', data: { input_tokens: 10, output_tokens: 5, cost_usd: 0.5 } };
    yield { event: 'history_append', data: { messages: [{ role: 'user', content: a.userMessage }, { role: 'assistant', content: [{ type: 'text', text }] }] as never } };
    yield { event: 'done', data: { turn_count: 1 } };
  });
  return { chat, calls };
}

async function ask(gate: DoneGate, answers: string[], entries: GateEntry[] = [], guard?: ReturnType<typeof createLoopGuard>, stopDuring = false, store: unknown = {}) {
  gate.record(CID, entries);
  const m = model(answers);
  if (stopDuring && guard) {
    const inner = m.chat;
    m.chat = vi.fn(async function* (a: Call) {
      guard.markStopped(CID);
      yield* inner(a);
    }) as never;
  }
  const deps = { chatByModel: { claude: m.chat, openrouter: vi.fn(), bob: vi.fn() }, fetch: ibmFetch, access: localOpenAccess(), store, secret: Buffer.alloc(32), runAudit: vi.fn(), runTidy: vi.fn(), gate, guard } as unknown as ChatDeps;
  const app = express();
  app.use(express.json());
  app.use('/api', localChatRouter(deps, { ibm: 'fake-ibm-key', ibmRead: 'fake-read-key-0001', anthropic: 'fake-ant-key' }));
  const res = await request(app).post('/api/chat').send({ history: [], message: 'Did it stop?', conversation_id: CID }).buffer(true);
  const events = res.text.split('\n\n').filter((b) => b.startsWith('event:')).map((b) => ({ event: b.split('\n')[0].slice(7), data: JSON.parse(b.split('\n')[1].slice(6)) }));
  const text = events.filter((e) => e.event === 'text_delta').map((e) => e.data.delta as string).join('');
  return { m, events, text };
}

const verified = (): GateEntry => ({ line: STOP, command: READ, status: 'shown', rb: readBackFor(STOP)! });
const names = (events: { event: string }[], n: string) => events.filter((e) => e.event === n).length;

describe('the stop mark in the chat route (issue 222)', () => {
  it('ends the answer with the app-stopped line, and in the kept history, when the app refused a looping command', async () => {
    const { text, events } = await ask(createDoneGate(), ['I could not do it.'], [], createLoopGuard(), true);
    expect(text).toBe(`I could not do it.\n\n${STOPPED_BY_APP}`);
    expect(JSON.stringify(events.find((e) => e.event === 'history_append')!.data)).toContain(STOPPED_BY_APP);
  });

  it('adds nothing when nothing was stopped, and the mark is not repeated on the next question', async () => {
    const guard = createLoopGuard();
    expect((await ask(createDoneGate(), ['Fine.'], [], guard)).text).toBe('Fine.');
    guard.markStopped(CID);
    await ask(createDoneGate(), ['x'], [], guard);
    expect((await ask(createDoneGate(), ['Fine.'], [], guard)).text).toBe('Fine.');
  });
});

describe('model events in the chat route (issue 225)', () => {
  const eventsOf = async (store: ReturnType<typeof createMemoryStore>) => (await store.listRecords('iam-u1', {})).filter((r) => r.type === 'model_event');

  it('a loop stop is recorded as a model_event with the conversation and the model, and no question text', async () => {
    const store = createMemoryStore();
    await ask(createDoneGate(), ['I could not do it.'], [], createLoopGuard(), true, store);
    const ev = await eventsOf(store);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ model: 'claude', conversation_id: CID, model_version: 'claude-sonnet-5-5', detail: { kind: 'loop_stop' } });
    expect(JSON.stringify(ev[0])).not.toContain('Did it stop?');
  });

  it('a Not verified mark is recorded as a model_event', async () => {
    const store = createMemoryStore();
    await ask(createDoneGate(), ['It is stopped.', 'Yes, it is stopped.'], [verified()], undefined, false, store);
    const ev = await eventsOf(store);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ conversation_id: CID, detail: { kind: 'not_verified' } });
  });

  it('nothing is recorded when nothing was stopped or marked', async () => {
    const store = createMemoryStore();
    await ask(createDoneGate(), ['Fine.'], [], createLoopGuard(), false, store);
    expect(await eventsOf(store)).toEqual([]);
  });

  it('a store that is down does not stop the answer', async () => {
    const down = { ...createMemoryStore(), appendRecord: async () => { throw new Error('down'); } };
    const { text } = await ask(createDoneGate(), ['I could not do it.'], [], createLoopGuard(), true, down);
    expect(text).toBe(`I could not do it.\n\n${STOPPED_BY_APP}`);
  });
});

describe('the answer check in the chat route', () => {
  it('passes an answer that names the read-back, unchanged and in one call', async () => {
    const { m, text } = await ask(createDoneGate(), [`Stopped; \`${READ}\` shows stopped.`], [verified()]);
    expect(m.calls).toHaveLength(1);
    expect(text).toBe(`Stopped; \`${READ}\` shows stopped.`);
  });

  it('does nothing when no change was approved', async () => {
    const { m, text } = await ask(createDoneGate(), ['Hello there.']);
    expect(m.calls).toHaveLength(1);
    expect(text).toBe('Hello there.');
  });

  it('(b) asks the model once more when it skipped the read, then adds the Not verified line', async () => {
    const { m, text, events } = await ask(createDoneGate(), ['It is stopped.', 'Yes, it is stopped.'], [verified()]);
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1].userMessage).toMatch(/^Approval result from the app:/);
    expect(m.calls[1].userMessage).toContain(READ);
    // The second try sees the first answer in its history.
    expect(JSON.stringify(m.calls[1].history)).toContain('It is stopped.');
    expect(text).toBe(`Yes, it is stopped.\n\n${NOT_VERIFIED}`);
    expect(text.endsWith(NOT_VERIFIED)).toBe(true);
    // One usage, one history and one done for the whole question, with both runs counted.
    expect(names(events, 'usage')).toBe(1);
    expect(events.find((e) => e.event === 'usage')!.data).toMatchObject({ input_tokens: 20, output_tokens: 10, cost_usd: 1 });
    expect(names(events, 'history_append')).toBe(1);
    expect(names(events, 'done')).toBe(1);
    const kept = events.find((e) => e.event === 'history_append')!.data.messages as { role: string; content: unknown }[];
    expect(kept).toHaveLength(4);
    expect(JSON.stringify(kept[3])).toContain(NOT_VERIFIED);
  });

  it('shows only the second answer when the retry names the read-back', async () => {
    const { m, text } = await ask(createDoneGate(), ['It is stopped.', `I ran ${READ}: stopped.`], [verified()]);
    expect(m.calls).toHaveLength(2);
    expect(text).toBe(`I ran ${READ}: stopped.`);
  });

  it('(a) marks an unchanged state not verified at once, without a retry, even when the answer cites it', async () => {
    const { m, text } = await ask(createDoneGate(), [`${READ} still shows running.`], [{ ...verified(), status: 'unchanged' }]);
    expect(m.calls).toHaveLength(1);
    expect(text.endsWith(NOT_VERIFIED)).toBe(true);
  });

  it('(e) marks a kind with no read-back not verified at once', async () => {
    const { m, text } = await ask(createDoneGate(), ['Done.'], [{ line: 'ibmcloud is vpc-update r010-1 --name x', status: 'none' }]);
    expect(m.calls).toHaveLength(1);
    expect(text).toBe(`Done.\n\n${NOT_VERIFIED}`);
  });

  it('checks a change once: the next question is not held back', async () => {
    const gate = createDoneGate();
    await ask(gate, ['Done.'], [{ line: 'x', status: 'none' }]);
    const next = await ask(gate, ['Fine.']);
    expect(next.text).toBe('Fine.');
  });
});
