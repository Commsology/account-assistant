import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createRecorder } from '../changes/recorder.js';
import { redactor, toolRunner } from '../model/toolResult.js';
import type { SSEEvent } from '../model/sse-types.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import type { ReadTool, ToolContext } from '../tools/types.js';

const echo: ReadTool = {
  name: 'echo',
  description: 'echo',
  input: z.object({ q: z.string() }),
  run: async (_c, i) => ({ data: { said: (i as { q: string }).q }, count: 1, unchecked: [], calls: [{ method: 'GET', url: 'https://x.cloud.ibm.com/a', status: 200 }] }),
};
const boom: ReadTool = { name: 'boom', description: 'boom', input: z.object({}), run: async () => { throw new Error('secret-detail'); } };

function runner(store: Store, tools = [echo, boom]) {
  const events: SSEEvent[] = [];
  const redact = redactor(['KEY-123']);
  const run = toolRunner({
    tools,
    ctx: { client: {} as never, apiKey: 'KEY-123', signal: new AbortController().signal, emit: (e) => events.push(e), conversationId: 'c1' } as ToolContext,
    push: (e) => events.push(e),
    redact,
    isAbort: () => false,
    record: createRecorder({ store, iamId: 'IBMid-a', model: 'bob', redact }),
  });
  return { run, events };
}

describe('toolRunner records', () => {
  it('appends a tool_call record for a call, with the calls it made', async () => {
    const store = createMemoryStore();
    await runner(store).run({ id: 'c1', name: 'echo', input: { q: 'hi' } });
    const recs = await store.listRecords('IBMid-a', {});
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ type: 'tool_call', model: 'bob', detail: { tool: 'echo', input: { q: 'hi' }, is_error: false, count: 1 } });
    expect((recs[0].detail.calls as unknown[])).toHaveLength(1);
  });

  it('records a failed call and an unknown tool as errors', async () => {
    const store = createMemoryStore();
    const { run } = runner(store);
    await run({ id: 'c1', name: 'boom', input: {} });
    await run({ id: 'c2', name: 'rm_rf', input: {} });
    const recs = (await store.listRecords('IBMid-a', {})).filter((r) => r.type === 'tool_call');
    expect(recs.map((r) => r.detail.is_error)).toEqual([true, true]);
    expect(JSON.stringify(recs)).not.toContain('secret-detail');
  });

  it('a tool name that was not offered is also recorded as a foreign_tool model_event, with only the name', async () => {
    const store = createMemoryStore();
    await runner(store).run({ id: 'c2', name: 'rm_rf', input: { secret: 'not recorded' } });
    const ev = (await store.listRecords('IBMid-a', {})).filter((r) => r.type === 'model_event');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ detail: { kind: 'foreign_tool', reason: 'tool name: rm_rf' } });
    expect(JSON.stringify(ev[0])).not.toContain('not recorded');
  });

  it('never writes a key into a record', async () => {
    const store = createMemoryStore();
    await runner(store).run({ id: 'c1', name: 'echo', input: { q: 'my key is KEY-123' } });
    expect(JSON.stringify(await store.listRecords('IBMid-a', {}))).not.toContain('KEY-123');
  });

  it('a store that is down does not stop a read tool from answering', async () => {
    const down: Store = { ...createMemoryStore(), appendRecord: async () => { throw new StoreUnavailable(); } };
    const out = await runner(down).run({ id: 'c1', name: 'echo', input: { q: 'hi' } });
    expect(out.isError).toBe(false);
    expect(out.content).toContain('hi');
  });

  it('with no recorder, behaves as before', async () => {
    const events: SSEEvent[] = [];
    const run = toolRunner({
      tools: [echo],
      ctx: { client: {} as never, apiKey: 'k', signal: new AbortController().signal, emit: () => {}, conversationId: 'c1' } as ToolContext,
      push: (e) => events.push(e),
      redact: (s) => s,
      isAbort: () => false,
    });
    expect((await run({ id: 'c1', name: 'echo', input: { q: 'x' } })).isError).toBe(false);
  });
});
