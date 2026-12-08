import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { openrouterChat, type OpenAIMessage } from '../model/openrouter.js';
import { systemPrompt } from '../model/systemPrompt.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { ReadTool } from '../tools/types.js';
import { AbortedError } from '../ibm/errors.js';
import type { IbmClient } from '../ibm/client.js';
import { createMemoryStore } from '../store/memory.js';
import { logger } from '../logger.js';

const SYSTEM_PROMPT = systemPrompt([]);

const MODEL_KEY = 'sk-or-SENTINEL-MODEL-KEY-0001';
const IBM_KEY = 'IBM-SENTINEL-KEY-0002';
const ibm = { fake: 'ibm' } as unknown as IbmClient;
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

type Chunk = Record<string, unknown>;
/** One scripted reply: SSE chunks (objects become `data:` lines, strings are sent raw), or an HTTP status. */
type Reply =
  | { chunks: (Chunk | string)[]; done?: boolean }
  | { status: number; body?: string }
  | { stream: ReadableStream<Uint8Array> };

type Sent = { url: string; init: RequestInit; body: Record<string, unknown> };

function sseBody(chunks: (Chunk | string)[], done: boolean): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const lines = chunks.map((c) => (typeof c === 'string' ? c : `data: ${JSON.stringify(c)}\n\n`));
  if (done) lines.push('data: [DONE]\n\n');
  return new ReadableStream({
    start(ctrl) {
      for (const l of lines) ctrl.enqueue(enc.encode(l));
      ctrl.close();
    },
  });
}

function fakeFetch(script: Reply[]) {
  const sent: Sent[] = [];
  let i = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({ url, init, body: JSON.parse(init.body as string) });
    const step = script[i++];
    if (!step) throw new Error('script exhausted');
    if ('status' in step) return new Response(step.body ?? `upstream detail ${MODEL_KEY}`, { status: step.status });
    return new Response('stream' in step ? step.stream : sseBody(step.chunks, step.done ?? true), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as unknown as typeof fetch;
  return { fetchFn, sent };
}

const delta = (d: Chunk, finish: string | null = null): Chunk => ({
  id: 'gen-1',
  choices: [{ index: 0, delta: d, finish_reason: finish }],
});
const usage = (prompt: number, completion: number, cost = 0): Chunk => ({
  id: 'gen-1',
  choices: [],
  usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, cost },
});
const callStart = (index: number, id: string, name: string, args = ''): Chunk =>
  delta({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: args } }] });
const callArgs = (index: number, args: string): Chunk => delta({ tool_calls: [{ index, function: { arguments: args } }] });
const finish = (reason: string): Chunk => delta({}, reason);

/** One assistant turn that calls the given tools with complete arguments. */
const calls = (...c: [id: string, name: string, args?: string][]): Reply => ({
  chunks: [...c.map(([id, name, args = '{}'], n) => callStart(n, id, name, args)), finish('tool_calls')],
});
const answer = (t = 'Done.'): Reply => ({ chunks: [delta({ role: 'assistant', content: t }), finish('stop')] });

function tool(name: string, run: ReadTool['run'], input: z.ZodType = z.object({})): ReadTool {
  return { name, description: `${name} tool`, input, run };
}

const okTool = (name = 'list_vpcs') =>
  tool(name, async () => ({
    data: [{ id: 'v1' }],
    count: 1,
    unchecked: [],
    calls: [{ method: 'GET', url: `https://us-south.iaas.cloud.ibm.com/v1/${name}`, status: 200 }],
  }));

async function run(
  script: Reply[],
  tools: ReadTool[] = [okTool()],
  extra: Partial<Parameters<typeof openrouterChat>[0]> = {},
) {
  const fake = fakeFetch(script);
  const events: SSEEvent[] = [];
  for await (const e of openrouterChat({
    modelKey: MODEL_KEY,
    ibmKey: IBM_KEY,
    ibm,
    tools,
    history: [],
    userMessage: 'How many VPCs?',
    signal: new AbortController().signal,
    fetchFn: fake.fetchFn,
    ...extra,
  })) {
    events.push(e);
  }
  return { events, ...fake };
}

const of = <K extends SSEEvent['event']>(events: SSEEvent[], k: K) =>
  events.filter((e): e is Extract<SSEEvent, { event: K }> => e.event === k);
const msgs = (s: Sent) => s.body.messages as OpenAIMessage[];

afterEach(() => {
  delete process.env.AA_OPENROUTER_MODEL;
  delete process.env.AA_OPENROUTER_DATA_COLLECTION;
});

describe('openrouterChat', () => {
  it('streams text deltas and ends with usage, history_append, done', async () => {
    const { events, sent } = await run([
      {
        chunks: [
          ': OPENROUTER PROCESSING\n\n',
          delta({ role: 'assistant', content: 'Hello' }),
          delta({ content: ' there.' }),
          finish('stop'),
          usage(1000, 100, 0),
        ],
      },
    ]);
    expect(sent).toHaveLength(1);
    expect(of(events, 'text_delta').map((e) => e.data.delta)).toEqual(['Hello', ' there.']);
    expect(events.map((e) => e.event).slice(-3)).toEqual(['usage', 'history_append', 'done']);
    expect(of(events, 'usage')[0].data).toEqual({ input_tokens: 1000, output_tokens: 100, cost_usd: 0 });
    expect(of(events, 'done')[0].data).toEqual({ turn_count: 1 });
    expect(of(events, 'history_append')[0].data.messages).toEqual([
      { role: 'user', content: 'How many VPCs?' },
      { role: 'assistant', content: 'Hello there.' },
    ]);
  });

  it('runs a tool call whose arguments arrive in several deltas', async () => {
    let got: unknown;
    const getVpc = tool(
      'get_vpc',
      async (_ctx, input) => {
        got = input;
        return { data: { id: 'r006-1' }, count: 1, unchecked: [], calls: [] };
      },
      z.object({ id: z.string(), region: z.string() }),
    );
    const { events, sent } = await run(
      [
        {
          chunks: [
            callStart(0, 'call_1', 'get_vpc', '{"id":'),
            callArgs(0, '"r006-1",'),
            callArgs(0, '"region":"us-'),
            callArgs(0, 'south"}'),
            finish('tool_calls'),
            usage(10, 5, 0.001),
          ],
        },
        { ...answer('One VPC.'), chunks: [...answer('One VPC.').chunks as Chunk[], usage(20, 6, 0.002)] },
      ],
      [getVpc],
    );
    expect(got).toEqual({ id: 'r006-1', region: 'us-south' });
    expect(of(events, 'tool_start')[0].data).toEqual({
      call_id: 'call_1',
      tool_name: 'get_vpc',
      tool_input: { id: 'r006-1', region: 'us-south' },
    });
    expect(of(events, 'tool_result')[0].data).toMatchObject({ call_id: 'call_1', tool_name: 'get_vpc', count: 1, is_error: false });
    const second = msgs(sent[1]);
    expect(second[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_vpc', arguments: '{"id":"r006-1","region":"us-south"}' } }],
    });
    expect(second[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(JSON.parse(second[3].content as string)).toEqual({ data: { id: 'r006-1' }, count: 1, unchecked: [], calls: [] });
    expect(of(events, 'done')[0].data.turn_count).toBe(2);
    const u = of(events, 'usage')[0].data;
    expect(u.input_tokens).toBe(30);
    expect(u.output_tokens).toBe(11);
    expect(u.cost_usd).toBeCloseTo(0.003);
    expect(of(events, 'history_append')[0].data.messages).toEqual([
      { role: 'user', content: 'How many VPCs?' },
      second[2],
      second[3],
      { role: 'assistant', content: 'One VPC.' },
    ]);
  });

  it('runs two tool calls in one turn in parallel and returns both results', async () => {
    let inFlight = 0;
    let peak = 0;
    const slow = (name: string) =>
      tool(name, async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        return { data: name, count: 1, unchecked: [], calls: [] };
      });
    const { sent, events } = await run([calls(['a', 'one'], ['b', 'two']), answer()], [slow('one'), slow('two')]);
    expect(peak).toBe(2);
    const second = msgs(sent[1]);
    expect(second.slice(3).map((m) => [m.role, m.tool_call_id])).toEqual([
      ['tool', 'a'],
      ['tool', 'b'],
    ]);
    expect(JSON.parse(second[3].content as string).data).toBe('one');
    expect(JSON.parse(second[4].content as string).data).toBe('two');
    expect(of(events, 'tool_result').map((e) => e.data.call_id).sort()).toEqual(['a', 'b']);
  });

  it('an unknown tool name or invalid arguments becomes an is_error tool result', async () => {
    let ran = false;
    const strictTool = tool(
      'get_vpc',
      async () => {
        ran = true;
        return { data: null, unchecked: [], calls: [] };
      },
      z.object({ id: z.string() }),
    );
    const { events, sent } = await run(
      [
        calls(['a', 'delete_everything'], ['b', 'get_vpc', '{"id":42}'], ['c', 'get_vpc', '{"id": "r0']),
        answer(),
      ],
      [strictTool],
    );
    expect(ran).toBe(false);
    const results = of(events, 'tool_result');
    expect(results.map((e) => [e.data.call_id, e.data.is_error])).toEqual(
      expect.arrayContaining([
        ['a', true],
        ['b', true],
        ['c', true],
      ]),
    );
    const tools = msgs(sent[1]).filter((m) => m.role === 'tool');
    expect(tools.map((m) => m.tool_call_id)).toEqual(['a', 'b', 'c']);
    expect(tools[0].content).toContain('delete_everything');
    expect(tools[1].content).toContain('get_vpc');
    expect(tools[2].content).toContain('get_vpc');
    expect(events.at(-1)?.event).toBe('done');
    expect(of(events, 'error')).toHaveLength(0);
  });

  it('does not run a tool when finish_reason is length', async () => {
    let ran = false;
    const t = tool('list_vpcs', async () => {
      ran = true;
      return { data: [], unchecked: [], calls: [] };
    });
    const { events, sent } = await run(
      [{ chunks: [callStart(0, 'c1', 'list_vpcs', '{}'), finish('length')] }, answer()],
      [t],
    );
    expect(ran).toBe(false);
    expect(sent).toHaveLength(1);
    expect(of(events, 'tool_start')).toHaveLength(0);
    expect(of(events, 'error')).toHaveLength(1);
    expect(events.map((e) => e.event).slice(-4)).toEqual(['error', 'usage', 'history_append', 'done']);
  });

  it('a stream cut off mid tool call runs no tool and ends with an error', async () => {
    let ran = false;
    const t = tool('list_vpcs', async () => {
      ran = true;
      return { data: [], unchecked: [], calls: [] };
    });
    const { events, sent } = await run([{ chunks: [callStart(0, 'c1', 'list_vpcs', '{')], done: false }, answer()], [t]);
    expect(ran).toBe(false);
    expect(sent).toHaveLength(1);
    expect(of(events, 'tool_start')).toHaveLength(0);
    expect(of(events, 'error')).toHaveLength(1);
    expect(events.at(-1)?.event).toBe('done');
  });

  it('a mid-stream error chunk is a model error and never shows the upstream text', async () => {
    const { events } = await run([
      { chunks: [delta({ content: 'Part' }), { error: { code: 502, message: `provider exploded ${MODEL_KEY}` } }] },
    ]);
    expect(of(events, 'error')).toEqual([{ event: 'error', data: { message: 'The model could not answer.', recoverable: false } }]);
    expect(JSON.stringify(events)).not.toContain('provider exploded');
    expect(of(events, 'history_append')[0].data.messages).toEqual([]);
  });

  it('sends {} as the history arguments when they were empty or not JSON', async () => {
    let ranWith: unknown;
    const noArgs = tool('list_vpcs', async (_ctx, input) => {
      ranWith = input;
      return { data: [], count: 0, unchecked: [], calls: [] };
    });
    const { events, sent } = await run(
      [calls(['a', 'list_vpcs', ''], ['b', 'list_vpcs', '{"x": tru']), answer()],
      [noArgs],
    );
    expect(ranWith).toEqual({});
    expect(of(events, 'tool_result').map((e) => [e.data.call_id, e.data.is_error]).sort()).toEqual([
      ['a', false],
      ['b', true],
    ]);
    const assistant = msgs(sent[1])[2];
    expect(assistant.tool_calls?.map((c) => c.function.arguments)).toEqual(['{}', '{}']);
    const hist = of(events, 'history_append')[0].data.messages as OpenAIMessage[];
    expect(hist[1]).toEqual(assistant);
  });

  it('finish_reason length with no tool calls is a cut-off error; the partial text was streamed', async () => {
    const { events } = await run([{ chunks: [delta({ content: 'Partial answ' }), finish('length')] }]);
    expect(of(events, 'text_delta').map((e) => e.data.delta)).toEqual(['Partial answ']);
    expect(of(events, 'error')).toEqual([{ event: 'error', data: { message: 'The answer was cut off.', recoverable: false } }]);
    expect(events.map((e) => e.event).slice(-4)).toEqual(['error', 'usage', 'history_append', 'done']);
    expect(of(events, 'history_append')[0].data.messages).toEqual([]);
  });

  it('empty text with no tool calls is a model error, on any finish reason', async () => {
    for (const reason of ['stop', 'length', 'tool_calls']) {
      const { events } = await run([calls(['t1', 'list_vpcs']), { chunks: [delta({ content: '' }), finish(reason)] }]);
      expect(of(events, 'error')).toEqual([
        { event: 'error', data: { message: 'The model could not answer.', recoverable: false } },
      ]);
      const hist = of(events, 'history_append')[0].data.messages as OpenAIMessage[];
      expect(hist.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
      expect(hist.some((m) => m.role === 'assistant' && !m.tool_calls)).toBe(false);
    }
  });

  it('cancels the response body when reading stops early', async () => {
    const enc = new TextEncoder();
    const recorded = (lines: string[]) => {
      const state = { cancelled: false };
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (const l of lines) ctrl.enqueue(enc.encode(l));
          // Never closed: more data would follow.
        },
        cancel() {
          state.cancelled = true;
        },
      });
      return { stream, state };
    };
    const errored = recorded([`data: ${JSON.stringify({ error: { code: 502, message: 'x' } })}\n\n`, 'data: {"more":1}\n\n']);
    const a = await run([{ stream: errored.stream }]);
    expect(of(a.events, 'error')).toHaveLength(1);
    expect(errored.state.cancelled).toBe(true);

    const trailing = recorded([
      `data: ${JSON.stringify(delta({ content: 'Hi.' }))}\n\n`,
      `data: ${JSON.stringify(finish('stop'))}\n\n`,
      'data: [DONE]\n\ndata: {"trailing":1}\n\n',
    ]);
    const b = await run([{ stream: trailing.stream }]);
    expect(b.events.at(-1)?.event).toBe('done');
    expect(trailing.state.cancelled).toBe(true);
  });

  it('sends data_collection allow only when the server sets AA_OPENROUTER_DATA_COLLECTION to exactly allow', async () => {
    const sentValue = async (value: string | undefined) => {
      if (value === undefined) delete process.env.AA_OPENROUTER_DATA_COLLECTION;
      else process.env.AA_OPENROUTER_DATA_COLLECTION = value;
      const r = await run([answer()], [okTool()]);
      return r.sent[0].body.provider;
    };
    expect(await sentValue(undefined)).toEqual({ data_collection: 'deny' });
    expect(await sentValue('allow')).toEqual({ data_collection: 'allow' });
    for (const v of ['ALLOW', 'Allow', 'yes', 'true', ' allow', '', 'garbage']) {
      expect(await sentValue(v)).toEqual({ data_collection: 'deny' });
    }
  });

  it('keeps tool-call arguments in history only when they are a JSON object', async () => {
    const { sent } = await run(
      [calls(['a', 'list_vpcs', '[1]'], ['b', 'list_vpcs', 'null'], ['c', 'list_vpcs', '5'], ['d', 'list_vpcs', '"x"'], ['e', 'list_vpcs', '{"k":1}']), answer()],
      [okTool()],
    );
    const assistant = msgs(sent[1])[2];
    expect(assistant.tool_calls?.map((c) => c.function.arguments)).toEqual(['{}', '{}', '{}', '{}', '{"k":1}']);
  });

  it('writes the same body it sends to AA_CAPTURE_DIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-cap-or-'));
    process.env.AA_CAPTURE_DIR = dir;
    try {
      const { sent } = await run([{ chunks: [delta({ content: 'ok' }, 'stop'), usage(1, 1)] }]);
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))).toEqual(sent[0].body);
    } finally {
      delete process.env.AA_CAPTURE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends provider.data_collection deny, the model from AA_OPENROUTER_MODEL and the system prompt', async () => {
    const prior: OpenAIMessage[] = [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'earlier answer' },
    ];
    const first = await run([answer()], [okTool()], { history: prior });
    const s = first.sent[0];
    expect(s.url).toBe(ENDPOINT);
    expect(s.init.method).toBe('POST');
    expect(s.init.redirect).toBe('manual');
    expect(s.init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(s.init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${MODEL_KEY}`);
    expect(headers.get('x-title')).toBeNull();
    expect(headers.get('http-referer')).toBeNull();
    expect([...headers.keys()].sort()).toEqual(['authorization', 'content-type']);
    expect(s.body).toMatchObject({
      model: 'deepseek/deepseek-v4.1-flash',
      stream: true,
      usage: { include: true },
      provider: { data_collection: 'deny' },
    });
    expect(s.body.messages).toEqual([
      { role: 'system', content: SYSTEM_PROMPT },
      ...prior,
      { role: 'user', content: 'How many VPCs?' },
    ]);
    expect(s.body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'list_vpcs',
          description: 'list_vpcs tool',
          parameters: expect.objectContaining({ type: 'object', additionalProperties: false }),
        },
      },
    ]);

    process.env.AA_OPENROUTER_MODEL = 'some/other-model:free';
    const second = await run([answer()]);
    expect(second.sent[0].body.model).toBe('some/other-model:free');
  });

  it('maps 401, 402, 429 to fixed messages; 429 is recoverable', async () => {
    const cases: [number, string, boolean][] = [
      [401, 'That OpenRouter key was not accepted.', false],
      [402, 'Your OpenRouter account has no credit for this model.', false],
      [429, 'OpenRouter is rate-limiting this key. Try again in a minute.', true],
      [500, 'The model could not answer.', false],
      [302, 'The model could not answer.', false],
    ];
    for (const [status, message, recoverable] of cases) {
      const retried = status === 429 || status === 500;
      const reply = { status, body: `upstream says no ${MODEL_KEY}` };
      const { events, sent } = await run(retried ? [reply, reply] : [reply], [okTool()], { sleep: async () => undefined });
      expect(sent).toHaveLength(retried ? 2 : 1);
      expect(events.map((e) => e.event)).toEqual(['error', 'usage', 'history_append', 'done']);
      expect(of(events, 'error')[0].data).toEqual({ message, recoverable });
      expect(of(events, 'history_append')[0].data.messages).toEqual([]);
      expect(JSON.stringify(events)).not.toContain('upstream says no');
    }
  });

  describe('one retry for a temporary failure', () => {
    const sleeps = () => {
      const waited: number[] = [];
      return { waited, sleep: async (ms: number) => void waited.push(ms) };
    };

    it('a 503 then an answer gives the answer and sends the request twice', async () => {
      const s = sleeps();
      const { events, sent } = await run([{ status: 503 }, answer('Back again.')], [okTool()], { sleep: s.sleep });
      expect(sent).toHaveLength(2);
      expect(of(events, 'error')).toEqual([]);
      expect(of(events, 'text_delta').map((e) => e.data.delta)).toEqual(['Back again.']);
      expect(s.waited).toEqual([2000]);
    });

    it('a network error then an answer gives the answer', async () => {
      const s = sleeps();
      const ok = fakeFetch([answer('Fine.')]);
      let n = 0;
      const fetchFn = (async (url: string, init: RequestInit) => {
        if (n++ === 0) throw new TypeError('fetch failed');
        return ok.fetchFn(url, init);
      }) as unknown as typeof fetch;
      const { events } = await run([], [okTool()], { sleep: s.sleep, fetchFn });
      expect(n).toBe(2);
      expect(of(events, 'error')).toEqual([]);
      expect(of(events, 'text_delta').map((e) => e.data.delta)).toEqual(['Fine.']);
    });

    it('two 429s give the rate-limit message and send the request twice', async () => {
      const s = sleeps();
      const { events, sent } = await run([{ status: 429 }, { status: 429 }], [okTool()], { sleep: s.sleep });
      expect(sent).toHaveLength(2);
      expect(of(events, 'error')[0].data).toEqual({ message: 'OpenRouter is rate-limiting this key. Try again in a minute.', recoverable: true });
    });

    it('does not retry a 401, 402 or 400', async () => {
      for (const status of [400, 401, 402]) {
        const s = sleeps();
        const { sent } = await run([{ status }], [okTool()], { sleep: s.sleep });
        expect(sent).toHaveLength(1);
        expect(s.waited).toEqual([]);
      }
    });

    it('does not retry an error that comes after text was sent', async () => {
      const s = sleeps();
      const { events, sent } = await run(
        [{ chunks: [delta({ role: 'assistant', content: 'Partial' }), { error: { code: 503, message: 'upstream gone' } }], done: false }],
        [okTool()],
        { sleep: s.sleep },
      );
      expect(sent).toHaveLength(1);
      expect(s.waited).toEqual([]);
      expect(of(events, 'text_delta').map((e) => e.data.delta)).toEqual(['Partial']);
      expect(of(events, 'error')).toHaveLength(1);
    });

    it('waits for Retry-After in seconds, at most 10 seconds', async () => {
      for (const [header, ms] of [['30', 10000], ['3', 3000], ['soon', 2000]] as const) {
        const s = sleeps();
        const ok = fakeFetch([answer()]);
        let n = 0;
        const fetchFn = (async (url: string, init: RequestInit) =>
          n++ === 0 ? new Response('busy', { status: 429, headers: { 'Retry-After': header } }) : ok.fetchFn(url, init)) as unknown as typeof fetch;
        await run([], [okTool()], { sleep: s.sleep, fetchFn });
        expect(s.waited).toEqual([ms]);
      }
    });

    it('does not retry, or wait, once the request is aborted', async () => {
      const s = sleeps();
      const ctl = new AbortController();
      const fetchFn = (async () => {
        ctl.abort();
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch;
      const { events } = await run([], [okTool()], { sleep: s.sleep, fetchFn, signal: ctl.signal });
      expect(s.waited).toEqual([]);
      expect(events).toEqual([]);
    });
  });

  it('logs the status, error type and message of a failed request, with key-shaped text redacted', async () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const body = JSON.stringify({ error: { code: 400, type: 'invalid_request', message: `bad tool schema sk-or-v1-abcdef1234567890 ${MODEL_KEY}` } });
    const { events } = await run([{ status: 400, body }]);
    expect(of(events, 'error')[0].data.message).toBe('The model could not answer.');
    expect(spy).toHaveBeenCalledTimes(1);
    const meta = spy.mock.calls[0][1] as Record<string, unknown>;
    expect(meta).toMatchObject({ provider: 'openrouter', status: 400, error_type: 'invalid_request' });
    expect(String(meta.error_message)).toContain('bad tool schema');
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/sk-or-v1|SENTINEL/);
    spy.mockRestore();
  });

  it('an error after a tool turn keeps the completed turns', async () => {
    const { events } = await run([calls(['t1', 'list_vpcs']), { status: 500 }, { status: 500 }], [okTool()], { sleep: async () => undefined });
    expect(events.map((e) => e.event).slice(-4)).toEqual(['error', 'usage', 'history_append', 'done']);
    const hist = of(events, 'history_append')[0].data.messages as OpenAIMessage[];
    expect(hist.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });

  it('a step-limit stop is recorded as a model_event for the conversation, with no question text', async () => {
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'openrouter' as const, modelVersion: async () => 'v-test' };
    const script = Array.from({ length: 55 }, (_, n) => calls([`t${n}`, 'list_vpcs']));
    await run(script, [okTool()], { changes, conversationId: 'conv-step' });
    const ev = (await changes.store.listRecords('IBMid-a', {})).filter((r) => r.type === 'model_event');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ model: 'openrouter', conversation_id: 'conv-step', model_version: 'v-test', detail: { kind: 'step_limit' } });
    expect(JSON.stringify(ev[0])).not.toContain('How many VPCs?');
  });

  it('stops after 50 steps with "Stopped after 50 steps…"', async () => {
    const script = Array.from({ length: 55 }, (_, n) => calls([`t${n}`, 'list_vpcs']));
    const { events, sent } = await run(script);
    expect(sent).toHaveLength(50);
    const err = of(events, 'error');
    expect(err).toHaveLength(1);
    expect(err[0].data.message).toMatch(/^Stopped after 50 steps/);
    expect(err[0].data.recoverable).toBe(true);
    expect(of(events, 'done')[0].data.turn_count).toBe(50);
    const hist = of(events, 'history_append')[0].data.messages as OpenAIMessage[];
    // user, then 50 × (assistant tool_calls, tool result): every call is answered.
    expect(hist).toHaveLength(101);
    expect(hist.at(-1)?.role).toBe('tool');
  });

  it('abort ends quietly with no error, history_append or done', async () => {
    const ac = new AbortController();
    const t = tool('list_vpcs', async () => {
      ac.abort();
      throw new AbortedError();
    });
    const a = await run([calls(['t1', 'list_vpcs']), answer()], [t], { signal: ac.signal });
    expect(of(a.events, 'error')).toHaveLength(0);
    expect(of(a.events, 'history_append')).toHaveLength(0);
    expect(of(a.events, 'done')).toHaveLength(0);

    // A tool that ignores the signal still ends the generator.
    const ac2 = new AbortController();
    const stuck = tool('list_vpcs', () => {
      setTimeout(() => ac2.abort(), 5);
      return new Promise(() => {});
    });
    const b = await run([calls(['t1', 'list_vpcs']), answer()], [stuck], { signal: ac2.signal });
    expect(b.events.map((e) => e.event)).toEqual(['tool_start']);

    // fetch rejecting with an AbortError ends quietly too.
    const ac3 = new AbortController();
    ac3.abort();
    const abortingFetch = (async () => {
      throw new DOMException('aborted', 'AbortError');
    }) as unknown as typeof fetch;
    const events: SSEEvent[] = [];
    for await (const e of openrouterChat({
      modelKey: MODEL_KEY,
      ibmKey: IBM_KEY,
      ibm,
      tools: [okTool()],
      history: [],
      userMessage: 'q',
      signal: ac3.signal,
      fetchFn: abortingFetch,
    })) {
      events.push(e);
    }
    expect(events).toEqual([]);
  });

  it('no event and no request body contains the IBM key; no event contains either key', async () => {
    const leaky = tool('list_vpcs', async (ctx) => {
      ctx.emit({ event: 'progress', data: { text: `using ${ctx.apiKey}` } });
      return { data: { note: `key ${IBM_KEY} and ${MODEL_KEY}` }, unchecked: [], calls: [] };
    });
    const thrower = tool('list_volumes', async () => {
      throw new Error(`failed with ${IBM_KEY} ${MODEL_KEY}`);
    });
    const { events, sent } = await run(
      [calls(['a', 'list_vpcs'], ['b', 'list_volumes']), answer(`echo ${MODEL_KEY} ${IBM_KEY}`)],
      [leaky, thrower],
    );
    for (const e of events) {
      const s = JSON.stringify(e);
      expect(s).not.toContain(IBM_KEY);
      expect(s).not.toContain(MODEL_KEY);
    }
    for (const s of sent) {
      expect(s.init.body as string).not.toContain(IBM_KEY);
      expect(s.init.body as string).not.toContain(MODEL_KEY);
      expect(JSON.stringify(s.init.headers)).not.toContain(IBM_KEY);
    }
  });

  it('sends the model a bounded unchecked list', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({
      scope: `tags: crn:v1:bluemix:public:is:eu-de-1:a/acc::floating-ip:r010-${i}`,
      reason: i % 2 ? 'get failed after 3 attempts: TLS' : 'HTTP 400',
    }));
    const big = tool('audit_account', async () => ({
      data: { headline: 'h', tiles: [], unchecked: many },
      count: 5,
      unchecked: many,
      calls: [],
    }));
    const { events, sent } = await run([calls(['t1', 'audit_account']), answer()], [big]);
    expect(of(events, 'tool_result')[0].data.unchecked).toHaveLength(1000);
    const raw = msgs(sent[1])[3].content as string;
    expect(raw.length).toBeLessThan(5000);
    const s = JSON.parse(raw);
    expect(s.unchecked.total).toBe(1000);
    expect(s.unchecked.omitted).toBe(980);
    expect(s.unchecked.first).toHaveLength(20);
    expect(s.data.unchecked.total).toBe(1000);
  });

  it('gives its tools the change context and records every call under the user', async () => {
    let seen: unknown;
    const peek = tool('peek', async (ctx) => {
      seen = ctx.changes;
      return { data: 1, unchecked: [], calls: [] };
    });
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'openrouter' as const };
    await run([calls(['c1', 'peek']), answer()], [peek], { changes });
    expect((seen as { store: unknown }).store).toBe(changes.store);
    const recs = await changes.store.listRecords('IBMid-a', {});
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ type: 'tool_call', model: 'openrouter', detail: { tool: 'peek' } });
    expect(JSON.stringify(recs)).not.toContain(MODEL_KEY);
  });
});

describe('openrouterChat error body', () => {
  it('reads at most a few KB of a huge failed response body', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1024).fill(32);
    const makeBody = () =>
      new ReadableStream<Uint8Array>({
        pull(ctrl) {
          pulled += chunk.length;
          if (pulled > 50_000_000) ctrl.close();
          else ctrl.enqueue(chunk);
        },
      });
    const fetchFn = (async () => new Response(makeBody(), { status: 500 })) as unknown as typeof fetch;
    const { events } = await run([], [okTool()], { fetchFn, sleep: async () => undefined });
    expect(of(events, 'error')).toHaveLength(1);
    expect(pulled).toBeLessThan(64 * 1024);
  });
});

describe('skills in the system prompt', () => {
  it('lists the skills it is given when read_skill is offered', async () => {
    const skills = [{ name: 'skill-for-router', useWhen: 'Use when testing.', dir: '/x' }];
    const { sent } = await run([answer()], [okTool('read_skill'), okTool('run_command')], { skills });
    const first = msgs(sent[0])[0];
    expect(first.content).toContain('skill-for-router');
    expect(first.content).toContain('run_command takes one command line');
  });
});
