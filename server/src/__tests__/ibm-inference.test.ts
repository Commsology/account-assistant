import { describe, expect, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { claudeChat } from '../model/claude.js';
import { ibmChatFor, ibmClient } from '../model/ibmInference.js';
import { DEFAULT_IBM_MODEL, IBM_INFERENCE_HOST, inferenceBaseUrl, parseInferenceSettings } from '../model/ibmSettings.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { ReadTool } from '../tools/types.js';
import type { IbmClient } from '../ibm/client.js';

const PROJECT = '0b8f6a52-1c3d-4e7a-9f21-3a5c7d9e1b44';
const KEY = 'ibm-inference-SENTINEL-KEY-0001';
const ibm = { fake: 'ibm' } as unknown as IbmClient;

describe('IBM inference settings', () => {
  it('uses the default model and builds the address on the fixed IBM host', () => {
    const s = parseInferenceSettings(PROJECT, undefined);
    expect(s).toEqual({ ok: true, settings: { project: PROJECT, model: DEFAULT_IBM_MODEL } });
    expect(DEFAULT_IBM_MODEL).toBe('llama-3-3-70b-instruct');
    expect(IBM_INFERENCE_HOST).toBe('us-east.rhai.ibm.com');
    expect(inferenceBaseUrl(PROJECT)).toBe(`https://us-east.rhai.ibm.com/v1/projects/${PROJECT}/inference`);
  });

  it('takes the model from the setting', () => {
    expect(parseInferenceSettings(PROJECT, 'gpt-oss-120b')).toEqual({ ok: true, settings: { project: PROJECT, model: 'gpt-oss-120b' } });
  });

  it('rejects a project that is not a UUID, so the key cannot be sent to a made-up address', () => {
    for (const bad of ['evil.example.com/x', `${PROJECT}/../x`, 'not-a-uuid', `${PROJECT}?x=1`, '']) {
      expect(parseInferenceSettings(bad, undefined).ok).toBe(false);
      expect(() => inferenceBaseUrl(bad)).toThrow();
    }
  });

  it('rejects a model id with characters outside a-z, 0-9, dot and dash', () => {
    for (const bad of ['GPT-oss', 'a/b', 'a b', 'a?b=1', '../x']) expect(parseInferenceSettings(PROJECT, bad).ok).toBe(false);
  });
});

describe('IBM inference client', () => {
  it('sends the key as a Bearer token to the messages route on the IBM host, and sends no x-api-key', async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fetchStub = (async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const client = ibmClient(KEY, PROJECT, fetchStub);
    await client.messages.create({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url.startsWith(`https://us-east.rhai.ibm.com/v1/projects/${PROJECT}/inference/v1/messages`)).toBe(true);
    expect(seen[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.headers.get('x-api-key')).toBeNull();
  });
});

type Scripted = { content: Record<string, unknown>[]; stop_reason: string; text?: string[]; usage?: Record<string, number> };

function fakeClient(script: Scripted[]) {
  const calls: Record<string, unknown>[] = [];
  let i = 0;
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, unknown>) {
          calls.push(structuredClone(params));
          const step = script[i++]!;
          const listeners: ((d: string) => void)[] = [];
          return {
            on(ev: string, fn: (d: string) => void) {
              if (ev === 'text') listeners.push(fn);
              return this;
            },
            async finalMessage() {
              for (const t of step.text ?? []) listeners.forEach((l) => l(t));
              return { id: 'm', type: 'message', role: 'assistant', model: 'x', content: step.content, stop_reason: step.stop_reason, usage: { input_tokens: 1000, output_tokens: 500, ...step.usage } };
            },
          };
        },
      },
    },
  };
  return { calls, makeClient: () => client as unknown as Anthropic, keys: [] as string[] };
}

const tool = (name: string, run: ReadTool['run']): ReadTool => ({ name, description: `${name} tool`, input: z.object({}), run });
const okTool = tool('list_vpcs', async () => ({ data: [{ id: 'v1' }], count: 1, unchecked: [], calls: [{ method: 'GET', url: 'https://eu-de.iaas.cloud.ibm.com/v1/vpcs', status: 200 }] }));

async function run(script: Scripted[], over: Partial<Parameters<typeof claudeChat>[0]> = {}, tools: ReadTool[] = [okTool]) {
  const fake = fakeClient(script);
  const events: SSEEvent[] = [];
  for await (const e of ibmChatFor(() => ({ project: PROJECT, model: 'gpt-oss-120b' }))({
    modelKey: KEY, ibmKey: 'ibm-user-key', ibm, tools, history: [], userMessage: 'List the VPCs.', signal: new AbortController().signal, makeClient: fake.makeClient, ...over,
  })) events.push(e);
  return { events, calls: fake.calls };
}

const toolTurn: Scripted = { content: [{ type: 'tool_use', id: 't1', name: 'list_vpcs', input: {} }], stop_reason: 'tool_use' };
const endTurn = (t: string): Scripted => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn', text: [t] });

describe('ibmChat', () => {
  it('sends only fields IBM supports: no thinking, effort, fallback beta or cache markers', async () => {
    const { calls } = await run([endTurn('ok')]);
    const p = calls[0]!;
    expect(p.model).toBe('gpt-oss-120b');
    expect(p.max_tokens).toBe(8192);
    for (const k of ['thinking', 'output_config', 'betas', 'fallbacks', 'cache_control']) expect(p).not.toHaveProperty(k);
    expect(typeof p.system).toBe('string');
    expect(JSON.stringify(p)).not.toContain('cache_control');
    expect(p.tools).toBeDefined();
  });

  it('runs a tool and sends the result back, with the assistant turn kept in history', async () => {
    const { calls, events } = await run([toolTurn, endTurn('One VPC.')]);
    expect(calls).toHaveLength(2);
    const msgs = calls[1]!.messages as { role: string; content: unknown }[];
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(events.some((e) => e.event === 'tool_result')).toBe(true);
    const append = events.find((e) => e.event === 'history_append') as Extract<SSEEvent, { event: 'history_append' }>;
    expect(append.data.messages).toHaveLength(4);
  });

  it('reports cost as unknown, not Claude-priced and not zero', async () => {
    const { events } = await run([endTurn('ok')]);
    const usage = events.find((e) => e.event === 'usage') as Extract<SSEEvent, { event: 'usage' }>;
    expect(usage.data.cost_usd).toBeNull();
    expect(usage.data.input_tokens).toBe(1000);
    expect(usage.data.output_tokens).toBe(500);
    expect(usage.data.model).toBe('gpt-oss-120b');
  });

  it('redacts the IBM inference key from every event', async () => {
    const leaky = tool('list_vpcs', async () => ({ data: [{ name: `leak ${KEY}` }], count: 1, unchecked: [], calls: [] }));
    const { events } = await run([toolTurn, endTurn(`the key is ${KEY}`)], {}, [leaky]);
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  it('says what is missing when the project is not set', async () => {
    const events: SSEEvent[] = [];
    for await (const e of ibmChatFor(() => undefined)({ modelKey: KEY, ibmKey: 'k', ibm, tools: [], history: [], userMessage: 'x', signal: new AbortController().signal })) events.push(e);
    const err = events.find((e) => e.event === 'error') as Extract<SSEEvent, { event: 'error' }>;
    expect(err.data.message).toContain('AA_IBM_INFERENCE_PROJECT');
    expect(JSON.stringify(events)).not.toContain(KEY);
  });
});

describe('the ibm model id in the server', () => {
  const CID = 'conv-1234-abcd';
  it('a chat request may name it and send Anthropic-format history; OpenAI-format history is refused', async () => {
    const { parseChatBody } = await import('../routes/chatBody.js');
    const history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 't', name: 'x', input: {} }] }];
    expect(parseChatBody({ history, message: 'q', conversation_id: CID, model: 'ibm' })).toMatchObject({ ok: true, model: 'ibm' });
    expect(parseChatBody({ history: [{ role: 'tool', content: 'x' }], message: 'q', conversation_id: CID, model: 'ibm' }).ok).toBe(false);
  });

  it('the model version is the configured IBM model', async () => {
    const { modelVersionOf } = await import('../model/version.js');
    const { setInferenceSettings } = await import('../model/ibmInference.js');
    setInferenceSettings({ project: PROJECT, model: 'granite-4-1-30b' });
    expect(await modelVersionOf('ibm')).toBe('granite-4-1-30b');
    setInferenceSettings(undefined);
    expect(await modelVersionOf('ibm')).toBe(DEFAULT_IBM_MODEL);
  });
});
