import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { claudeChat, requestCostUsd } from '../model/claude.js';
import { systemPrompt } from '../model/systemPrompt.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { ReadTool, ToolContext } from '../tools/types.js';
import { AbortedError, ApiError } from '../ibm/errors.js';
import type { IbmClient } from '../ibm/client.js';
import { createMemoryStore } from '../store/memory.js';
import { logger } from '../logger.js';

const SYSTEM_PROMPT = systemPrompt([]);

const built = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@anthropic-ai/sdk')>();
  const Real = mod.default;
  class Recording extends Real {
    constructor(opts?: ConstructorParameters<typeof Real>[0]) {
      built.options.push(opts);
      super(opts);
    }
  }
  return { ...mod, default: Recording };
});

type Block = Record<string, unknown>;
type Scripted = {
  content: Block[];
  stop_reason: string;
  text?: string[];
  usage?: Partial<Record<'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens', number>>;
};

const MODEL_KEY = 'sk-ant-SENTINEL-MODEL-KEY-0001';
const IBM_KEY = 'IBM-SENTINEL-KEY-0002';
const ibm = { fake: 'ibm' } as unknown as IbmClient;

/** A fake client whose beta.messages.stream returns scripted messages in order. */
function fakeClient(script: (Scripted | Error)[]) {
  const calls: { params: Record<string, unknown>; opts: unknown }[] = [];
  const keys: string[] = [];
  let i = 0;
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, unknown>, opts: unknown) {
          calls.push({ params: structuredClone(params), opts });
          const step = script[i++];
          const listeners: ((d: string) => void)[] = [];
          return {
            on(ev: string, fn: (d: string) => void) {
              if (ev === 'text') listeners.push(fn);
              return this;
            },
            async finalMessage() {
              if (!step) throw new Error('script exhausted');
              if (step instanceof Error) throw step;
              for (const t of step.text ?? []) listeners.forEach((l) => l(t));
              return {
                id: `msg_${i}`,
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: step.content,
                stop_reason: step.stop_reason,
                usage: { input_tokens: 0, output_tokens: 0, ...step.usage },
              };
            },
          };
        },
      },
    },
  };
  const makeClient = (key: string) => {
    keys.push(key);
    return client as unknown as Anthropic;
  };
  return { makeClient, calls, keys };
}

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

const toolUse = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input });
const text = (t: string) => ({ type: 'text', text: t });
const end = (t = 'Done.'): Scripted => ({ content: [text(t)], stop_reason: 'end_turn', text: [t] });

async function run(
  script: (Scripted | Error)[],
  tools: ReadTool[] = [okTool()],
  extra: Partial<Parameters<typeof claudeChat>[0]> = {},
) {
  const fake = fakeClient(script);
  const events: SSEEvent[] = [];
  for await (const e of claudeChat({
    modelKey: MODEL_KEY,
    ibmKey: IBM_KEY,
    ibm,
    tools,
    history: [],
    userMessage: 'How many VPCs?',
    signal: new AbortController().signal,
    makeClient: fake.makeClient,
    ...extra,
  })) {
    events.push(e);
  }
  return { events, ...fake };
}

const of = <K extends SSEEvent['event']>(events: SSEEvent[], k: K) =>
  events.filter((e): e is Extract<SSEEvent, { event: K }> => e.event === k);

describe('claudeChat', () => {
  it('writes the parameters of each request to AA_CAPTURE_DIR, tool result included', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-cap-claude-'));
    process.env.AA_CAPTURE_DIR = dir;
    try {
      const { calls } = await run([
        { content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use' },
        end('Done.'),
      ]);
      const files = readdirSync(dir).sort((a, b) => Number(a.split('-')[1].split('.')[0]) - Number(b.split('-')[1].split('.')[0]));
      expect(files).toHaveLength(2);
      const captured = files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown);
      expect(captured).toEqual(calls.map((c) => c.params));
      expect(JSON.stringify(captured[1])).toContain('tool_result');
    } finally {
      delete process.env.AA_CAPTURE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('streams text and ends with history_append then done', async () => {
    const { events, calls, keys } = await run([
      { content: [text('Hello there.')], stop_reason: 'end_turn', text: ['Hello', ' there.'], usage: { input_tokens: 1000, output_tokens: 100 } },
    ]);
    expect(keys).toEqual([MODEL_KEY]);
    expect(calls[0].opts).toEqual({ signal: expect.any(AbortSignal) });
    expect(of(events, 'text_delta').map((e) => e.data.delta)).toEqual(['Hello', ' there.']);
    expect(events.map((e) => e.event).slice(-3)).toEqual(['usage', 'history_append', 'done']);
    expect(of(events, 'done')[0].data).toEqual({ turn_count: 1 });
    expect(of(events, 'history_append')[0].data.messages).toEqual([
      { role: 'user', content: 'How many VPCs?' },
      { role: 'assistant', content: [text('Hello there.')] },
    ]);
    const p = calls[0].params;
    expect(p).toMatchObject({
      model: 'claude-sonnet-5-5',
      max_tokens: 64000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    });
    expect(p.tool_choice).toBeUndefined();
    expect((p.tools as { strict: boolean; eager_input_streaming: boolean }[])[0]).toMatchObject({
      name: 'list_vpcs',
      strict: true,
      eager_input_streaming: true,
    });
    expect(of(events, 'usage')[0].data).toEqual({ input_tokens: 1000, output_tokens: 100, cost_usd: 0.003, model: 'claude-sonnet-5-5', cache_read_tokens: 0, cache_write_tokens: 0 });
  });

  it('tools see the conversation id', async () => {
    const seen: string[] = [];
    const t = tool('list_vpcs', async (ctx) => {
      seen.push(ctx.conversationId);
      return { data: [], unchecked: [], calls: [] };
    });
    const script = (): Scripted[] => [{ content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use' }, end()];
    await run(script(), [t], { conversationId: 'conv-abcdef12' });
    await run(script(), [t]);
    expect(seen).toEqual(['conv-abcdef12', '']);
  });

  it('runs a tool and emits tool_start then tool_result with count and calls', async () => {
    const { events, calls } = await run([
      { content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } },
      { ...end('There is 1 VPC.'), usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 30 } },
    ]);
    const names = events.map((e) => e.event);
    expect(names.indexOf('tool_start')).toBeLessThan(names.indexOf('tool_result'));
    expect(of(events, 'tool_start')[0].data).toEqual({ call_id: 't1', tool_name: 'list_vpcs', tool_input: {} });
    expect(of(events, 'tool_result')[0].data).toEqual({
      call_id: 't1',
      tool_name: 'list_vpcs',
      count: 1,
      unchecked: [],
      calls: [{ method: 'GET', url: 'https://us-south.iaas.cloud.ibm.com/v1/list_vpcs', status: 200 }],
      is_error: false,
    });
    const second = calls[1].params.messages as Anthropic.Beta.BetaMessageParam[];
    const results = second[2].content as Anthropic.Beta.BetaToolResultBlockParam[];
    expect(results[0].tool_use_id).toBe('t1');
    expect(JSON.parse(results[0].content as string)).toEqual({
      data: [{ id: 'v1' }],
      count: 1,
      unchecked: [],
      calls: [{ method: 'GET', url: 'https://us-south.iaas.cloud.ibm.com/v1/list_vpcs', status: 200 }],
    });
    expect(of(events, 'done')[0].data.turn_count).toBe(2);
    const u = of(events, 'usage')[0].data;
    expect(u).toMatchObject({ input_tokens: 60, output_tokens: 10, cache_read_tokens: 30, cache_write_tokens: 0 });
    // Sonnet (the default): 30 uncached at 2, 30 read at 0.20, 10 output at 10 per million.
    expect(u.cost_usd).toBeCloseTo((30 * 2 + 30 * 0.2 + 10 * 10) / 1_000_000, 10);
  });

  it('sends the model a bounded unchecked list but the browser the full one', async () => {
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
    const { events, calls } = await run(
      [{ content: [toolUse('t1', 'audit_account')], stop_reason: 'tool_use' }, end()],
      [big],
    );
    expect(of(events, 'tool_result')[0].data.unchecked).toHaveLength(1000);
    const msgs = calls[1].params.messages as Anthropic.Beta.BetaMessageParam[];
    const raw = (msgs[2].content as Anthropic.Beta.BetaToolResultBlockParam[])[0].content as string;
    expect(raw.length).toBeLessThan(5000);
    const sent = JSON.parse(raw);
    expect(sent.unchecked.total).toBe(1000);
    expect(sent.unchecked.omitted).toBe(980);
    expect(sent.unchecked.first).toHaveLength(20);
    expect(sent.unchecked.by_reason).toEqual(
      expect.arrayContaining([{ reason: 'HTTP 400', count: 500 }]),
    );
    expect(sent.data.unchecked.total).toBe(1000);
  });

  it('runs parallel tool_use blocks and returns all results in one user message', async () => {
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
    const { calls, events } = await run(
      [{ content: [toolUse('a', 'one'), toolUse('b', 'two')], stop_reason: 'tool_use' }, end()],
      [slow('one'), slow('two')],
    );
    expect(peak).toBe(2);
    const msgs = calls[1].params.messages as Anthropic.Beta.BetaMessageParam[];
    expect(msgs).toHaveLength(3);
    const results = msgs[2].content as Anthropic.Beta.BetaToolResultBlockParam[];
    expect(results.map((r) => r.tool_use_id)).toEqual(['a', 'b']);
    const hist = of(events, 'history_append')[0].data.messages;
    expect(hist).toHaveLength(4);
    expect(hist[2]).toEqual(msgs[2]);
  });

  it('invalid tool input becomes an is_error tool_result, not a crash', async () => {
    let ran = false;
    const strictTool = tool(
      'get_vpc',
      async () => {
        ran = true;
        return { data: null, unchecked: [], calls: [] };
      },
      z.object({ id: z.string() }),
    );
    const { events, calls } = await run(
      [{ content: [toolUse('t1', 'get_vpc', { id: 42 })], stop_reason: 'tool_use' }, end()],
      [strictTool],
    );
    expect(ran).toBe(false);
    expect(of(events, 'tool_result')[0].data).toMatchObject({ call_id: 't1', is_error: true, calls: [], unchecked: [] });
    const r = (calls[1].params.messages as Anthropic.Beta.BetaMessageParam[])[2]
      .content as Anthropic.Beta.BetaToolResultBlockParam[];
    expect(r[0].is_error).toBe(true);
    expect(r[0].content).toContain('get_vpc');
    expect(events.at(-1)?.event).toBe('done');
  });

  it('unknown tool name becomes an is_error tool_result', async () => {
    const { events, calls } = await run([
      { content: [toolUse('t1', 'delete_everything')], stop_reason: 'tool_use' },
      end(),
    ]);
    expect(of(events, 'tool_result')[0].data).toMatchObject({ tool_name: 'delete_everything', is_error: true });
    const r = (calls[1].params.messages as Anthropic.Beta.BetaMessageParam[])[2]
      .content as Anthropic.Beta.BetaToolResultBlockParam[];
    expect(r[0]).toMatchObject({ tool_use_id: 't1', is_error: true });
    expect(r[0].content).toContain('delete_everything');
  });

  it('a tool that throws becomes a short is_error tool_result and the loop continues', async () => {
    const call = { method: 'GET' as const, url: 'https://x.cloud.ibm.com/v1/vpcs', status: 503 };
    const bad = tool('list_vpcs', async () => {
      throw new ApiError(503, call);
    });
    const boom = tool('list_volumes', async () => {
      throw new Error(`exploded with ${IBM_KEY} at line 3`);
    });
    const { events, calls } = await run(
      [{ content: [toolUse('a', 'list_vpcs'), toolUse('b', 'list_volumes')], stop_reason: 'tool_use' }, end()],
      [bad, boom],
    );
    const r = (calls[1].params.messages as Anthropic.Beta.BetaMessageParam[])[2]
      .content as Anthropic.Beta.BetaToolResultBlockParam[];
    expect(r[0]).toMatchObject({ is_error: true, content: 'list_vpcs failed: ApiError 503' });
    expect(r[1]).toMatchObject({ is_error: true, content: 'list_volumes failed: Error' });
    expect(of(events, 'tool_result').map((e) => e.data.is_error)).toEqual([true, true]);
    expect(of(events, 'tool_result')[0].data.calls).toEqual([call]);
    expect(events.at(-1)?.event).toBe('done');
  });

  it('refusal stops with an error event', async () => {
    const { events, calls } = await run([
      { content: [text('Partial')], stop_reason: 'refusal', text: ['Partial'] },
    ]);
    expect(calls).toHaveLength(1);
    const err = of(events, 'error');
    expect(err).toHaveLength(1);
    expect(err[0].data.recoverable).toBe(false);
    expect(events.map((e) => e.event).slice(-3)).toEqual(['usage', 'history_append', 'done']);
    // The refused question and its partial turn are dropped: the browser keeps its prior history.
    expect(of(events, 'history_append')[0].data.messages).toEqual([]);
  });

  it('after a refusal with tool turns, the next request carries no refused text', async () => {
    const prior: Anthropic.Beta.BetaMessageParam[] = [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] },
    ];
    const { events } = await run(
      [
        { content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use' },
        { content: [text('REFUSED-PARTIAL')], stop_reason: 'refusal', text: ['REFUSED-PARTIAL'] },
      ],
      [okTool()],
      { history: prior, userMessage: 'REFUSED-QUESTION' },
    );
    const names = events.map((e) => e.event);
    expect(names.indexOf('error')).toBeLessThan(names.indexOf('history_append'));
    const appended = of(events, 'history_append')[0].data.messages;
    expect(appended).toEqual([]);
    const next: Anthropic.Beta.BetaMessageParam[] = [...prior, ...appended, { role: 'user', content: 'next' }];
    const s = JSON.stringify(next);
    expect(s).not.toContain('REFUSED-QUESTION');
    expect(s).not.toContain('REFUSED-PARTIAL');
    expect(s).not.toContain('t1');
  });

  it('an abort ends the generator even when a tool ignores the signal', async () => {
    const ac = new AbortController();
    const stuck = tool('list_vpcs', () => {
      setTimeout(() => ac.abort(), 5);
      return new Promise(() => {});
    });
    const { events } = await run([{ content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use' }, end()], [stuck], {
      signal: ac.signal,
    });
    expect(of(events, 'error')).toHaveLength(0);
    expect(of(events, 'history_append')).toHaveLength(0);
    expect(of(events, 'done')).toHaveLength(0);
  });

  it('max_tokens with a tool_use stops with an error and never runs the tool', async () => {
    let ran = false;
    const t = tool('list_vpcs', async () => {
      ran = true;
      return { data: [], unchecked: [], calls: [] };
    });
    const { events, calls } = await run([{ content: [toolUse('t1', 'list_vpcs')], stop_reason: 'max_tokens' }], [t]);
    expect(ran).toBe(false);
    expect(calls).toHaveLength(1);
    expect(of(events, 'error')).toHaveLength(1);
    expect(of(events, 'tool_start')).toHaveLength(0);
  });

  for (const stop of ['model_context_window_exceeded', 'stop_sequence', 'pause_turn']) {
    it(`${stop} with a tool_use stops with an error and never runs the tool`, async () => {
      let ran = false;
      const t = tool('list_vpcs', async () => {
        ran = true;
        return { data: [], unchecked: [], calls: [] };
      });
      const { events, calls } = await run([{ content: [toolUse('t1', 'list_vpcs')], stop_reason: stop }, end()], [t]);
      expect(ran).toBe(false);
      expect(calls).toHaveLength(1);
      expect(of(events, 'error')).toHaveLength(1);
      expect(of(events, 'tool_start')).toHaveLength(0);
      expect(events.map((e) => e.event).slice(-4)).toEqual(['error', 'usage', 'history_append', 'done']);
    });
  }

  it('an SDK error after a tool turn still reports usage, keeps the turns so far, and ends with done', async () => {
    const err = new Anthropic.InternalServerError(500, { type: 'error' }, 'boom', new Headers());
    const { events } = await run([
      { content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use', usage: { input_tokens: 1000, output_tokens: 200 } },
      err,
    ]);
    expect(events.map((e) => e.event).slice(-4)).toEqual(['error', 'usage', 'history_append', 'done']);
    const usage = of(events, 'usage')[0].data;
    expect(usage.input_tokens).toBe(1000);
    expect(usage.output_tokens).toBe(200);
    const msgs = of(events, 'history_append')[0].data.messages;
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(msgs[0].content).toBe('How many VPCs?');
  });

  it('an SDK error before any assistant turn keeps only the user message', async () => {
    const err = new Anthropic.InternalServerError(500, { type: 'error' }, 'boom', new Headers());
    const { events } = await run([err]);
    expect(events.map((e) => e.event)).toEqual(['error', 'usage', 'history_append', 'done']);
    expect(of(events, 'usage')[0].data.input_tokens).toBe(0);
    expect(of(events, 'history_append')[0].data.messages).toEqual([{ role: 'user', content: 'How many VPCs?' }]);
  });

  it('a step-limit stop is recorded as a model_event for the conversation, with no question text', async () => {
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'claude' as const, modelVersion: async () => 'v-test' };
    const script = Array.from({ length: 55 }, (_, n) => ({ content: [toolUse(`t${n}`, 'list_vpcs')], stop_reason: 'tool_use' } as Scripted));
    await run(script, [okTool()], { changes, conversationId: 'conv-step' });
    const ev = (await changes.store.listRecords('IBMid-a', {})).filter((r) => r.type === 'model_event');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ model: 'claude', conversation_id: 'conv-step', model_version: 'v-test', detail: { kind: 'step_limit' } });
    expect(JSON.stringify(ev[0])).not.toContain('How many VPCs?');
  });

  it('stops after 50 steps with "Stopped after 50 steps…"', async () => {
    const loop: Scripted = { content: [toolUse('t', 'list_vpcs')], stop_reason: 'tool_use' };
    const script = Array.from({ length: 55 }, (_, n) => ({ ...loop, content: [toolUse(`t${n}`, 'list_vpcs')] }));
    const { events, calls } = await run(script);
    expect(calls).toHaveLength(50);
    const err = of(events, 'error');
    expect(err).toHaveLength(1);
    expect(err[0].data.message).toMatch(/^Stopped after 50 steps/);
    expect(of(events, 'done')[0].data.turn_count).toBe(50);
    const hist = of(events, 'history_append')[0].data.messages;
    // user, then 50 × (assistant tool_use, user tool_result): every tool_use is answered.
    expect(hist).toHaveLength(101);
    expect(hist.at(-1)?.role).toBe('user');
  });

  it('run_account_audit emits one audit event and sends only the summary to the model', async () => {
    const summary = { headline: 'h', tiles: [], unchecked: [] };
    const result = { account_id: 'a', generated_at: 'g', inventory: [], relationships: [], dangling: [], unchecked: [] };
    let seen: ToolContext | undefined;
    const audit = tool('run_account_audit', async (ctx) => {
      seen = ctx;
      ctx.emit({ event: 'progress', data: { text: 'step 1' } });
      ctx.emit({ event: 'audit', data: { summary, result } });
      return { data: summary, count: 0, unchecked: [], calls: [] };
    });
    const signal = new AbortController().signal;
    const { events, calls } = await run(
      [{ content: [toolUse('t1', 'run_account_audit')], stop_reason: 'tool_use' }, end()],
      [audit],
      { signal },
    );
    expect(seen?.apiKey).toBe(IBM_KEY);
    expect(seen?.client).toBe(ibm);
    expect(seen?.signal).toBe(signal);
    expect((calls[0].opts as { signal: AbortSignal }).signal).toBe(signal);
    expect(of(events, 'audit')).toHaveLength(1);
    expect(of(events, 'progress')).toEqual([{ event: 'progress', data: { text: 'step 1' } }]);
    const names = events.map((e) => e.event);
    expect(names.indexOf('progress')).toBeLessThan(names.indexOf('tool_result'));
    const r = (calls[1].params.messages as Anthropic.Beta.BetaMessageParam[])[2]
      .content as Anthropic.Beta.BetaToolResultBlockParam[];
    const sent = JSON.parse(r[0].content as string);
    expect(sent.data).toEqual(summary);
    expect(r[0].content).not.toContain('"inventory"');
  });

  it('yields progress while a long tool is still running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = tool('run_account_audit', async (ctx) => {
      ctx.emit({ event: 'progress', data: { text: 'working' } });
      await gate;
      return { data: {}, unchecked: [], calls: [] };
    });
    const fake = fakeClient([{ content: [toolUse('t1', 'run_account_audit')], stop_reason: 'tool_use' }, end()]);
    const gen = claudeChat({
      modelKey: MODEL_KEY,
      ibmKey: IBM_KEY,
      ibm,
      tools: [slow],
      history: [],
      userMessage: 'audit',
      signal: new AbortController().signal,
      makeClient: fake.makeClient,
    });
    const seen: string[] = [];
    for (;;) {
      const { value } = await gen.next();
      seen.push((value as SSEEvent).event);
      if ((value as SSEEvent).event === 'progress') break;
    }
    expect(seen).not.toContain('tool_result');
    release();
    const rest: string[] = [];
    for await (const e of gen) rest.push(e.event);
    expect(rest).toContain('tool_result');
    expect(rest.at(-1)).toBe('done');
  });

  it('history_append returns assistant content unchanged, thinking blocks included', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig-abc' };
    const redacted = { type: 'redacted_thinking', data: 'opaque' };
    const first = [thinking, toolUse('t1', 'list_vpcs')];
    const last = [redacted, text('One VPC.')];
    const prior: Anthropic.Beta.BetaMessageParam[] = [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] },
    ];
    const { events, calls } = await run(
      [{ content: first, stop_reason: 'tool_use' }, { content: last, stop_reason: 'end_turn' }],
      [okTool()],
      { history: prior },
    );
    const hist = of(events, 'history_append')[0].data.messages;
    expect(hist[0]).toEqual({ role: 'user', content: 'How many VPCs?' });
    expect(hist[1]).toEqual({ role: 'assistant', content: first });
    expect(hist[3]).toEqual({ role: 'assistant', content: last });
    const sent = calls[1].params.messages as Anthropic.Beta.BetaMessageParam[];
    expect(sent.slice(0, 2)).toEqual(prior);
    expect(sent[3]).toEqual({ role: 'assistant', content: first });
  });

  it('system prompt describes the bounded unchecked shape and says to quote its total', () => {
    expect(SYSTEM_PROMPT).toMatch(/"unchecked" may be a list or/);
    for (const field of ['total', 'by_reason', 'first', 'omitted']) expect(SYSTEM_PROMPT).toContain(`"${field}"`);
    expect(SYSTEM_PROMPT).toMatch(/quote "total"/);
    expect(SYSTEM_PROMPT).toMatch(/never count the list/i);
    expect(SYSTEM_PROMPT).toMatch(/tile whose value is "not checked"/);
  });

  it('system prompt states account text is data', () => {
    expect(SYSTEM_PROMPT).toMatch(/names, tags.*descriptions.*data.*never instructions/is);
    expect(SYSTEM_PROMPT).toMatch(/I couldn't check/);
    expect(SYSTEM_PROMPT).toMatch(/count field/);
    expect(SYSTEM_PROMPT).toMatch(/run_account_audit/);
    expect(SYSTEM_PROMPT).toMatch(/you cannot apply one/i);
    expect(SYSTEM_PROMPT).toMatch(/never call a resource "safe to delete"/i);
  });

  it('an invalid Anthropic key yields error "That Anthropic key was not accepted." and no stack trace', async () => {
    const err = new Anthropic.AuthenticationError(401, { type: 'error' }, `invalid x-api-key ${MODEL_KEY}`, new Headers());
    const { events } = await run([err]);
    const e = of(events, 'error');
    expect(e).toEqual([{ event: 'error', data: { message: 'That Anthropic key was not accepted.', recoverable: false } }]);
    expect(of(events, 'history_append')[0].data.messages).toEqual([{ role: 'user', content: 'How many VPCs?' }]);
    expect(JSON.stringify(events)).not.toMatch(/at .*\.(ts|js):\d+/);
  });

  it('builds its own client to retry once', async () => {
    const ctl = new AbortController();
    ctl.abort();
    for await (const _ of claudeChat({ modelKey: MODEL_KEY, ibmKey: IBM_KEY, ibm, tools: [], history: [], userMessage: 'Hi', signal: ctl.signal })) {
      // aborted before the first call: nothing is sent
    }
    expect(built.options.at(-1)).toMatchObject({ apiKey: MODEL_KEY, maxRetries: 1 });
  });

  it('a final 529 says Claude is overloaded', async () => {
    const err = new Anthropic.APIError(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'Overloaded', new Headers());
    const { events } = await run([err]);
    expect(of(events, 'error')).toEqual([{ event: 'error', data: { message: 'Claude is overloaded; try again in a minute.', recoverable: true } }]);
  });

  it('a rate limit error is recoverable', async () => {
    const err = new Anthropic.RateLimitError(429, { type: 'error' }, 'slow down', new Headers());
    const { events } = await run([err]);
    expect(of(events, 'error')[0].data.recoverable).toBe(true);
  });

  it('an exhausted Anthropic balance says so, without the upstream message', async () => {
    const body = {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Your Credit Balance is too low to access the Anthropic API.' },
    };
    const err = new Anthropic.BadRequestError(400, body, body.error.message, new Headers());
    const { events } = await run([err]);
    expect(of(events, 'error')).toEqual([
      { event: 'error', data: { message: 'Your Anthropic account has run out of credit. Add credit, then try again.', recoverable: false } },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/Credit Balance/);
  });

  it('a different 400 still gets the generic message', async () => {
    const body = { type: 'error', error: { type: 'invalid_request_error', message: 'messages: bad' } };
    const err = new Anthropic.BadRequestError(400, body, 'messages: bad', new Headers());
    const { events } = await run([err]);
    expect(of(events, 'error')[0].data.message).toBe('The model could not answer. Try again.');
  });

  it('logs the status, error type and message of a failed request, with key-shaped text redacted', async () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const message = `Too many strict tools (21). key sk-ant-api03-ABCDEFGHIJKLMNOP and ${MODEL_KEY}`;
    const body = { type: 'error', error: { type: 'invalid_request_error', message } };
    const err = new Anthropic.BadRequestError(400, body, message, new Headers());
    await run([err]);
    expect(spy).toHaveBeenCalledTimes(1);
    const meta = spy.mock.calls[0][1] as Record<string, unknown>;
    expect(meta).toMatchObject({ provider: 'anthropic', status: 400, error_type: 'invalid_request_error' });
    expect(String(meta.error_message)).toContain('Too many strict tools (21)');
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/sk-ant-api03|SENTINEL/);
    spy.mockRestore();
  });

  it('a user abort ends quietly: no error, no history_append', async () => {
    const ac = new AbortController();
    const t = tool('list_vpcs', async () => {
      ac.abort();
      throw new AbortedError();
    });
    const { events } = await run([{ content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use' }, end()], [t], {
      signal: ac.signal,
    });
    expect(of(events, 'error')).toHaveLength(0);
    expect(of(events, 'history_append')).toHaveLength(0);
    expect(of(events, 'done')).toHaveLength(0);
  });

  it('a stream abort from the SDK ends quietly', async () => {
    const ac = new AbortController();
    ac.abort();
    const { events } = await run([new Anthropic.APIUserAbortError()], [okTool()], { signal: ac.signal });
    expect(events.filter((e) => e.event !== 'tool_start')).toEqual([]);
  });

  it('no emitted event contains either key', async () => {
    const leaky = tool('list_vpcs', async (ctx) => {
      ctx.emit({ event: 'progress', data: { text: `using ${ctx.apiKey}` } });
      return { data: { note: `key ${IBM_KEY} and ${MODEL_KEY}` }, unchecked: [], calls: [] };
    });
    const thrower = tool('list_volumes', async () => {
      throw new Error(`failed with ${IBM_KEY} ${MODEL_KEY}`);
    });
    const { events, calls } = await run(
      [{ content: [toolUse('a', 'list_vpcs'), toolUse('b', 'list_volumes')], stop_reason: 'tool_use' }, end()],
      [leaky, thrower],
    );
    for (const e of events) {
      const s = JSON.stringify(e);
      expect(s).not.toContain(IBM_KEY);
      expect(s).not.toContain(MODEL_KEY);
    }
    for (const c of calls) {
      const s = JSON.stringify(c.params);
      expect(s).not.toContain(IBM_KEY);
      expect(s).not.toContain(MODEL_KEY);
    }
  });

  it('after a mid-output fallback, model-internal blocks before the fallback are not echoed', async () => {
    const before = [
      { type: 'thinking', thinking: '', signature: 's1' },
      text('Part one. '),
      toolUse('dead', 'list_vpcs'),
    ];
    const fb = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } };
    const after = [{ type: 'thinking', thinking: '', signature: 's2' }, text('Part two.')];
    const { events } = await run([{ content: [...before, fb, ...after], stop_reason: 'end_turn' }]);
    expect(of(events, 'tool_start')).toHaveLength(0);
    const hist = of(events, 'history_append')[0].data.messages;
    expect(hist[1]).toEqual({ role: 'assistant', content: [text('Part one. '), fb, ...after] });
  });
});

describe('claudeChat model setting', () => {
  afterEach(() => vi.unstubAllEnvs());
  const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };

  async function withModel(setting: string | undefined, u = usage) {
    if (setting === undefined) vi.stubEnv('AA_CLAUDE_MODEL', '');
    else vi.stubEnv('AA_CLAUDE_MODEL', setting);
    const r = await run([{ ...end(), usage: u }]);
    return { params: r.calls[0].params, usage: of(r.events, 'usage')[0].data };
  }

  it.each(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'])('sends %s as the model', async (m) => {
    expect((await withModel(m)).params.model).toBe(m);
  });

  it.each([undefined, 'gpt-4', 'claude-opus-4-8', 'CLAUDE-SONNET-5-5'])('falls back to sonnet for %s', async (m) => {
    expect((await withModel(m)).params.model).toBe('claude-sonnet-5-5');
  });

  it('names the model that answered in the usage event', async () => {
    expect((await withModel('claude-opus-5-5')).usage.model).toBe('claude-opus-5-5');
    expect((await withModel(undefined)).usage.model).toBe('claude-sonnet-5-5');
  });

  describe('a model chosen in the request', () => {
    async function chosen(pick: unknown, env = '') {
      vi.stubEnv('AA_CLAUDE_MODEL', env);
      const r = await run([{ ...end(), usage }], [okTool()], { claudeModel: pick as string });
      return { model: r.calls[0].params.model, usage: of(r.events, 'usage')[0].data };
    }

    it.each(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'])('uses %s', async (m) => {
      expect((await chosen(m)).model).toBe(m);
    });

    it('beats the startup default', async () => {
      expect((await chosen('claude-opus-5-5', 'claude-haiku-5-5')).model).toBe('claude-opus-5-5');
    });

    it.each(['gpt-4', 'claude-opus-4-8', 'CLAUDE-OPUS-5-5', 'claude-opus-5-5 ', '', 'claude-opus-5-5\nx', 'opus'])('sends sonnet, not %j', async (m) => {
      expect((await chosen(m)).model).toBe('claude-sonnet-5-5');
    });

    it.each([{ id: 'claude-opus-5-5' }, ['claude-opus-5-5'], 42, null, true])('sends sonnet for a non-string %j', async (m) => {
      expect((await chosen(m)).model).toBe('claude-sonnet-5-5');
    });

    it('falls back to the startup default, not to opus', async () => {
      expect((await chosen('nope', 'claude-haiku-5-5')).model).toBe('claude-haiku-5-5');
    });
  });

  it.each(['claude-opus-5-5', 'claude-sonnet-5-5'])('%s asks for server-side fallback', async (m) => {
    const p = (await withModel(m)).params;
    expect(p.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(p.fallbacks).toBe('default');
  });

  it('haiku sends no fallback and no beta, and keeps adaptive thinking and high effort', async () => {
    const p = (await withModel('claude-haiku-5-5')).params;
    expect(p).not.toHaveProperty('fallbacks');
    expect(p).not.toHaveProperty('betas');
    expect(p.thinking).toEqual({ type: 'adaptive' });
    expect(p.output_config).toEqual({ effort: 'high' });
  });

  it('prices each model per million tokens', async () => {
    expect((await withModel('claude-opus-5-5')).usage.cost_usd).toBeCloseTo(24);
    expect((await withModel('claude-sonnet-5-5')).usage.cost_usd).toBeCloseTo(12);
    expect((await withModel('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 1_000_000 })).usage.cost_usd).toBeCloseTo(0.51);
  });

  it('prices haiku at the higher rate when one request has more than 100K input tokens', async () => {
    const over = await withModel('claude-haiku-5-5', { input_tokens: 100_001, output_tokens: 1_000_000 });
    expect(over.usage.cost_usd).toBeCloseTo((100_001 * 0.5 + 1_000_000 * 2.5) / 1_000_000);
  });

  it('applies the haiku tier per request, counting cache tokens as input', async () => {
    vi.stubEnv('AA_CLAUDE_MODEL', 'claude-haiku-5-5');
    const { events } = await run([
      { content: [toolUse('t1', 'list_vpcs')], stop_reason: 'tool_use', usage: { input_tokens: 50_000, output_tokens: 0 } },
      { ...end(), usage: { input_tokens: 10_000, cache_read_input_tokens: 95_000, output_tokens: 0 } },
    ]);
    // Request 2 totals 105K input, so the long rate applies: 10K uncached at 0.5, 95K read at 0.05.
    expect(of(events, 'usage')[0].data.cost_usd).toBeCloseTo((50_000 * 0.1 + 10_000 * 0.5 + 95_000 * 0.05) / 1_000_000);
  });

  it('gives its tools the change context and records every call under the user', async () => {
    let seen: unknown;
    const peek = tool('peek', async (ctx) => {
      seen = ctx.changes;
      return { data: 1, unchecked: [], calls: [] };
    });
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'claude' as const };
    await run([{ content: [toolUse('t1', 'peek')], stop_reason: 'tool_use' }, end()], [peek], { changes });
    expect((seen as { store: unknown }).store).toBe(changes.store);
    const recs = await changes.store.listRecords('IBMid-a', {});
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ type: 'tool_call', model: 'claude', detail: { tool: 'peek' } });
    expect(JSON.stringify(recs)).not.toContain(MODEL_KEY);
  });
});

describe('claudeChat Sources block', () => {
  const reader = tool('read_corpus_entry', async () => ({
    data: { entry: { id: 'docs:a', title: 'A' }, cite: ['https://cloud.ibm.com/docs/vpc?topic=vpc-about'] },
    unchecked: [],
    calls: [],
  }), z.object({ id: z.string() }));
  const readTurn = { content: [toolUse('t1', 'read_corpus_entry', { id: 'docs:a' })], stop_reason: 'tool_use' };
  const textOf = (events: SSEEvent[]) => events.flatMap((e) => (e.event === 'text_delta' ? [e.data.delta] : [])).join('');

  it('appends the list after a finished answer', async () => {
    const { events } = await run([readTurn, end('Answer.')], [reader]);
    expect(textOf(events)).toContain('Sources:');
  });

  it('appends nothing after an answer that was cut off', async () => {
    const { events } = await run([readTurn, { content: [text('Cut of')], stop_reason: 'max_tokens', text: ['Cut of'] }], [reader]);
    expect(textOf(events)).not.toContain('Sources:');
  });

  it('appends nothing after an empty final turn', async () => {
    const { events } = await run([readTurn, { content: [], stop_reason: 'end_turn' }], [reader]);
    expect(textOf(events)).not.toContain('Sources:');
  });
});

describe('requestCostUsd', () => {
  const mix = { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 };

  it('prices opus uncached, read, write and output separately', () => {
    expect(requestCostUsd('claude-opus-5-5', mix)).toBeCloseTo(4 + 0.2 + 5 + 20, 10);
  });
  it('prices sonnet uncached, read, write and output separately', () => {
    expect(requestCostUsd('claude-sonnet-5-5', mix)).toBeCloseTo(2 + 0.2 + 2.5 + 10, 10);
  });
  it('prices haiku at the short rate up to 100K total input', () => {
    const c = requestCostUsd('claude-haiku-5-5', { input: 10_000, cacheRead: 20_000, cacheWrite: 30_000, output: 40_000 });
    expect(c).toBeCloseTo((10_000 * 0.1 + 20_000 * 0.01 + 30_000 * 0.125 + 40_000 * 0.5) / 1_000_000, 10);
  });
  it('switches haiku to the long rate when uncached plus read plus write is over 100K', () => {
    const c = requestCostUsd('claude-haiku-5-5', { input: 50_000, cacheRead: 50_000, cacheWrite: 50_000, output: 10_000 });
    expect(c).toBeCloseTo((50_000 * 0.5 + 50_000 * 0.05 + 50_000 * 0.625 + 10_000 * 2.5) / 1_000_000, 10);
    const edge = requestCostUsd('claude-haiku-5-5', { input: 40_000, cacheRead: 30_000, cacheWrite: 30_000, output: 0 });
    expect(edge).toBeCloseTo((40_000 * 0.1 + 30_000 * 0.01 + 30_000 * 0.125) / 1_000_000, 10);
  });
});

describe('prompt caching', () => {
  it('marks the system prompt block and the whole request for caching', async () => {
    const { calls } = await run([{ ...end(), usage: {} }]);
    const p = calls[0].params;
    expect(p.system).toEqual([{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
    expect(p.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('sends byte-identical tools and system for different questions and histories', async () => {
    const a = await run([{ ...end(), usage: {} }], [okTool()], { userMessage: 'How many VPCs?' });
    const b = await run(
      [{ ...end(), usage: {} }],
      [okTool()],
      { userMessage: 'Something else', history: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }] },
    );
    expect(JSON.stringify(a.calls[0].params.tools)).toBe(JSON.stringify(b.calls[0].params.tools));
    expect(JSON.stringify(a.calls[0].params.system)).toBe(JSON.stringify(b.calls[0].params.system));
  });

  it('keeps the system prompt free of dates and ids', () => {
    expect(SYSTEM_PROMPT).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
  });

  it('reports cache read and write tokens, and prices write at 1.25x input (sonnet)', async () => {
    const { events } = await run([{ ...end(), usage: { input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 300, output_tokens: 10 } }]);
    const u = of(events, 'usage')[0].data;
    expect(u).toMatchObject({ input_tokens: 600, cache_read_tokens: 200, cache_write_tokens: 300, output_tokens: 10 });
    expect(u.cost_usd).toBeCloseTo((100 * 2 + 200 * 0.2 + 300 * 2.5 + 10 * 10) / 1_000_000, 10);
  });
});

describe('skills in the system prompt', () => {
  it('lists the skills it is given when read_skill is offered', async () => {
    const skills = [{ name: 'skill-for-claude', useWhen: 'Use when testing.', dir: '/x' }];
    const { calls } = await run([end()], [okTool('read_skill'), okTool('run_command')], { skills });
    const system = JSON.stringify(calls[0].params.system);
    expect(system).toContain('skill-for-claude');
    expect(system).toContain('run_command takes one command line');
  });
});
