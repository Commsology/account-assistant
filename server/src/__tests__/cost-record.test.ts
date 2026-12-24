import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { localOpenAccess } from '../local/openAccess.js';
import type { SSEEvent } from '../model/sse-types.js';
import { localChatRouter, type ChatDeps } from '../routes/chat.js';
import { createMemoryStore } from '../store/memory.js';

const CID = 'conv-1234-abcd';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
  throw new Error(`unexpected ${url}`);
});
const KEYS = { ibm: 'fake-ibm-key', ibmRead: 'fake-read-key-0001', anthropic: 'fake-ant-key', openrouter: 'fake-or-key-001', bob: 'fake-bob-key-001', ibmInference: 'fake-inf-key-001' };

type Usage = Extract<SSEEvent, { event: 'usage' }>['data'];

/** Asks one question of a model that reports the given usage (or none), and returns the user's cost records. */
async function ask(model: 'claude' | 'openrouter' | 'bob' | 'ibm', usage: Usage | undefined, extra: Record<string, unknown> = {}) {
  const store = createMemoryStore();
  const fake = vi.fn(async function* (): AsyncGenerator<SSEEvent> {
    yield { event: 'text_delta', data: { delta: 'hello' } };
    if (usage) yield { event: 'usage', data: usage };
    yield { event: 'history_append', data: { messages: [] } };
    yield { event: 'done', data: { turn_count: 1 } };
  });
  const deps = { chatByModel: { claude: fake, openrouter: fake, bob: fake, ibm: fake }, fetch: ibmFetch, access: localOpenAccess(), store, secret: Buffer.alloc(32), runAudit: vi.fn(), runTidy: vi.fn() } as unknown as ChatDeps;
  const app = express();
  app.use(express.json());
  app.use('/api', localChatRouter(deps, KEYS));
  await request(app).post('/api/chat').send({ history: [], message: 'How many VPCs?', conversation_id: CID, model, ...extra }).buffer(true);
  return (await store.listRecords('iam-u1', {})).filter((r) => r.type === 'cost');
}

describe('a cost record is written for each question', () => {
  it('Claude: dollars, no Bobcoins, with the conversation and model', async () => {
    const [r] = await ask('claude', { input_tokens: 10, output_tokens: 5, cost_usd: 0.25, model: 'claude-sonnet-5-5' });
    expect(r).toMatchObject({ model: 'claude', conversation_id: CID, detail: { cost_usd: 0.25, cap_hit: false } });
    expect(r!.detail).not.toHaveProperty('bobcoins');
  });

  it('OpenRouter: dollars', async () => {
    const [r] = await ask('openrouter', { input_tokens: 1, output_tokens: 1, cost_usd: 0.02 });
    expect(r).toMatchObject({ model: 'openrouter', detail: { cost_usd: 0.02, cap_hit: false } });
  });

  it('IBM Cloud inference: the cost is recorded as unknown (null), never as zero, and no spending limit is reached', async () => {
    const [r] = await ask('ibm', { input_tokens: 1000, output_tokens: 500, cost_usd: null, model: 'gpt-oss-120b' }, { spend_limit_usd: 0.01, spent_usd: 5 });
    expect(r).toMatchObject({ model: 'ibm', detail: { cost_usd: null, cap_hit: false } });
    expect(r!.detail).not.toHaveProperty('bobcoins');
  });

  it('Bob: Bobcoins in their own field, never dollars', async () => {
    const [r] = await ask('bob', { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 0.37 });
    expect(r).toMatchObject({ model: 'bob', detail: { bobcoins: 0.37, cap_hit: false } });
    expect(r!.detail).not.toHaveProperty('cost_usd');
  });

  it('Bob: a run that hit the 3 Bobcoin cap says so', async () => {
    const [r] = await ask('bob', { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 3, cap_hit: true });
    expect(r!.detail).toMatchObject({ bobcoins: 3, cap_hit: true, cap_bobcoins: 3 });
  });

  it('Claude: the conversation reaching the spending limit the app sent counts as a cap hit', async () => {
    const [r] = await ask('claude', { input_tokens: 1, output_tokens: 1, cost_usd: 0.3 }, { spend_limit_usd: 0.5, spent_usd: 0.25 });
    expect(r!.detail).toMatchObject({ cap_hit: true, spend_limit_usd: 0.5 });
  });

  it('writes nothing when the model reported no usage', async () => {
    expect(await ask('claude', undefined)).toEqual([]);
  });

  it('holds no key material', async () => {
    const rows = await ask('claude', { input_tokens: 1, output_tokens: 1, cost_usd: 0.1 });
    const text = JSON.stringify(rows);
    for (const k of Object.values(KEYS)) expect(text).not.toContain(k);
  });
});
