import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { AccessLists } from '../access.js';
import { modelEventSink } from '../changes/modelEvent.js';
import { createRecorder, lazyRecorder } from '../changes/recorder.js';
import { createServiceClient } from '../local/service.js';
import { remoteStore } from '../local/remoteStore.js';
import { redactor } from '../model/toolResult.js';
import { recordsRouter } from '../routes/records.js';
import { createMemoryStore } from '../store/memory.js';
import type { RecordEvent } from '../store/types.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const TYPES: RecordEvent['type'][] = ['tool_call', 'command', 'proposal', 'decision', 'apply', 'readback', 'model_event'];

describe('every record names its conversation, model and version', () => {
  it('each record type carries the three fields', async () => {
    const store = createMemoryStore();
    const record = createRecorder({ store, iamId: 'IBMid-a', model: 'openrouter', conversationId: 'conv-1', modelVersion: 'deepseek/x' });
    for (const t of TYPES) await record(t, { a: 1 });
    const rows = await store.listRecords('IBMid-a', {});
    expect(rows).toHaveLength(TYPES.length);
    for (const r of rows) expect(r).toMatchObject({ model: 'openrouter', conversation_id: 'conv-1', model_version: 'deepseek/x' });
  });

  it('a value that is not known is recorded as "unknown", never left out', async () => {
    const store = createMemoryStore();
    await createRecorder({ store, iamId: 'IBMid-a', model: 'bob', conversationId: '' })('tool_call', {});
    const [r] = await store.listRecords('IBMid-a', {});
    expect(r).toMatchObject({ conversation_id: 'unknown', model_version: 'unknown' });
  });

  it('a secret in a new field is removed by the recorder redactor', async () => {
    const store = createMemoryStore();
    const redact = redactor(['KEY-123']);
    await createRecorder({ store, iamId: 'IBMid-a', model: 'bob', redact, conversationId: 'c-KEY-123', modelVersion: 'v KEY-123' })('command', {});
    expect(JSON.stringify(await store.listRecords('IBMid-a', {}))).not.toContain('KEY-123');
  });
});

describe('lazyRecorder', () => {
  const cc = (modelVersion?: () => Promise<string>) => ({ identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'bob' as const, modelVersion });

  it('records the conversation it was made for and the version the context gives', async () => {
    const c = cc(async () => '2.1.0');
    await lazyRecorder(c, (s) => s, 'conv-7')('tool_call', {});
    expect((await c.store.listRecords('IBMid-a', {}))[0]).toMatchObject({ conversation_id: 'conv-7', model_version: '2.1.0', model: 'bob' });
  });

  it('records "unknown" when the context has no version or cannot read it', async () => {
    for (const c of [cc(), cc(async () => Promise.reject(new Error('x')))]) {
      await lazyRecorder(c, (s) => s, 'conv-7')('tool_call', {});
      expect((await c.store.listRecords('IBMid-a', {}))[0]!.model_version).toBe('unknown');
    }
  });
});

describe('the shared service takes the new fields', () => {
  const key = makeKey('k1');
  const access: AccessLists = { users: [], accounts: [], appAccount: 'acc' };
  function appFor(store = createMemoryStore()) {
    const jwks = jwksFetch(() => [key]);
    const fetchFn = (async (input: string | URL | Request) => {
      if (String(input) === KEYS_URL) return jwks.fetch(String(input));
      throw new Error('unexpected');
    }) as unknown as typeof fetch;
    const app = express();
    app.use(express.json());
    app.use('/api', recordsRouter({ store, secret: Buffer.alloc(32), fetch: fetchFn, access }));
    return { app, store };
  }
  const post = (app: express.Express, body: object) => request(app).post('/api/records').set('Authorization', `Bearer ${mintToken(key)}`).send(body);

  it('stores conversation_id and model_version, and accepts the new types', async () => {
    const { app, store } = appFor();
    for (const type of ['readback', 'model_event']) expect((await post(app, { type, model: 'claude', detail: {}, conversation_id: 'c1', model_version: 'claude-sonnet-5-5' })).status).toBe(204);
    const rows = await store.listRecords('IBMid-a', {});
    expect(rows.map((r) => r.type).sort()).toEqual(['model_event', 'readback']);
    for (const r of rows) expect(r).toMatchObject({ conversation_id: 'c1', model_version: 'claude-sonnet-5-5' });
  });

  it('a record from a client that sends neither is stored with "unknown"', async () => {
    const { app, store } = appFor();
    await post(app, { type: 'command', model: 'claude', detail: {} });
    expect((await store.listRecords('IBMid-a', {}))[0]).toMatchObject({ conversation_id: 'unknown', model_version: 'unknown' });
  });

  it('a secret-shaped value in a new field is redacted and logged', async () => {
    const { app, store } = appFor();
    const r = await post(app, { type: 'command', model: 'claude', detail: {}, conversation_id: `sk-ant-${'a'.repeat(30)}`, model_version: `sk-ant-${'b'.repeat(30)}` });
    expect(r.status).toBe(204);
    const [rec] = await store.listRecords('IBMid-a', {});
    expect(JSON.stringify(rec)).not.toContain('sk-ant-');
    expect(rec!.conversation_id).toContain('[redacted]');
  });
});

describe('the laptop passes the fields to the service', () => {
  it('remoteStore sends conversation_id and model_version when the record has them', async () => {
    const bodies: unknown[] = [];
    const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
      if (String(input).includes('/identity/token')) return new Response(JSON.stringify({ access_token: 't', expiration: Math.floor(Date.now() / 1000) + 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
      bodies.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const s = remoteStore(createServiceClient({ baseUrl: 'http://svc', ibmKey: 'k', fetch: f }));
    await s.appendRecord({ time: 't', iam_id: 'i', type: 'model_event', model: 'bob', detail: {}, conversation_id: 'c1', model_version: '2.1.0' });
    expect(bodies[0]).toEqual({ type: 'model_event', model: 'bob', detail: {}, conversation_id: 'c1', model_version: '2.1.0' });
  });
});

describe('modelEventSink', () => {
  const cc = () => ({ identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'openrouter' as const, modelVersion: async () => 'vendor/m' });

  it('writes a model_event with kind, a short reason, and the three fields', async () => {
    const c = cc();
    await modelEventSink(c, 'conv-3')('step_limit', 'stopped after 50 steps');
    expect((await c.store.listRecords('IBMid-a', {}))[0]).toMatchObject({ type: 'model_event', model: 'openrouter', conversation_id: 'conv-3', model_version: 'vendor/m', detail: { kind: 'step_limit', reason: 'stopped after 50 steps' } });
  });

  it('cuts a long reason and removes a key from it', async () => {
    const c = cc();
    await modelEventSink(c, 'conv-3', redactor(['KEY-123']))('foreign_tool', `tool name: KEY-123 ${'x'.repeat(500)}`);
    const [r] = await c.store.listRecords('IBMid-a', {});
    expect(JSON.stringify(r)).not.toContain('KEY-123');
    expect((r!.detail.reason as string).length).toBeLessThanOrEqual(200);
  });

  it('never throws: a store that is down, or no change context, is skipped', async () => {
    const down = { ...cc(), store: { ...createMemoryStore(), appendRecord: async () => { throw new Error('down'); } } };
    await expect(modelEventSink(down, 'c')('cost_cap', 'x')).resolves.toBeUndefined();
    await expect(modelEventSink(undefined, 'c')('cost_cap', 'x')).resolves.toBeUndefined();
  });
});
