import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccessLists } from '../access.js';
import { logger } from '../logger.js';
import { recordsRouter } from '../routes/records.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const key = makeKey('k1');
const access: AccessLists = { users: [], accounts: [], appAccount: 'acc' };

function appFor(store: Store) {
  const jwks = jwksFetch(() => [key]);
  const fetchFn = (async (input: string | URL | Request) => {
    if (String(input) === KEYS_URL) return jwks.fetch(String(input));
    throw new Error('unexpected');
  }) as unknown as typeof fetch;
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', recordsRouter({ store, secret: Buffer.alloc(32), fetch: fetchFn, access }));
  return app;
}
const bearer = () => `Bearer ${mintToken(key)}`;
const good = { type: 'command', model: 'claude', detail: { line: 'ibmcloud is vpcs' } };

afterEach(() => vi.restoreAllMocks());

describe('POST /api/records', () => {
  it('iam_id comes from the token, never the body', async () => {
    const store = createMemoryStore();
    const r = await request(appFor(store)).post('/api/records').set('Authorization', bearer()).send({ ...good, iam_id: 'IBMid-evil' });
    expect(r.status).toBe(204);
    expect(await store.listRecords('IBMid-evil', {})).toEqual([]);
    expect((await store.listRecords('IBMid-a', {}))[0]).toMatchObject({ iam_id: 'IBMid-a', type: 'command', model: 'claude' });
  });

  it('time is set by the service', async () => {
    const store = createMemoryStore();
    await request(appFor(store)).post('/api/records').set('Authorization', bearer()).send({ ...good, time: '1999-01-01T00:00:00.000Z' });
    const [rec] = await store.listRecords('IBMid-a', {});
    expect(rec!.time).not.toBe('1999-01-01T00:00:00.000Z');
    expect(Math.abs(Date.parse(rec!.time) - Date.now())).toBeLessThan(10_000);
  });

  it('key-like text in a record is replaced and logged', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const store = createMemoryStore();
    const r = await request(appFor(store)).post('/api/records').set('Authorization', bearer()).send({ ...good, detail: { line: `x sk-ant-${'a'.repeat(30)}` } });
    expect(r.status).toBe(204);
    const [rec] = await store.listRecords('IBMid-a', {});
    expect(JSON.stringify(rec)).not.toContain('sk-ant-');
    expect(JSON.stringify(rec!.detail)).toContain('[redacted]');
    expect(JSON.stringify(warn.mock.calls)).toContain('anthropic');
  });

  it('the caller token is removed from a record', async () => {
    const token = mintToken(key);
    const store = createMemoryStore();
    await request(appFor(store)).post('/api/records').set('Authorization', `Bearer ${token}`).send({ ...good, detail: { echoed: token } });
    expect(JSON.stringify(await store.listRecords('IBMid-a', {}))).not.toContain(token);
  });

  it('an unknown type is 400', async () => {
    const r = await request(appFor(createMemoryStore())).post('/api/records').set('Authorization', bearer()).send({ ...good, type: 'nonsense' });
    expect(r.status).toBe(400);
  });

  it('the retired record types and the retired settings-page model are 400', async () => {
    const a = appFor(createMemoryStore());
    for (const type of ['verify', 'setting']) {
      expect((await request(a).post('/api/records').set('Authorization', bearer()).send({ ...good, type })).status, type).toBe(400);
    }
    expect((await request(a).post('/api/records').set('Authorization', bearer()).send({ ...good, model: 'settings page' })).status).toBe(400);
  });

  it('an unknown model is 400, and a missing token is 401', async () => {
    const a = appFor(createMemoryStore());
    expect((await request(a).post('/api/records').set('Authorization', bearer()).send({ ...good, model: 'x' })).status).toBe(400);
    expect((await request(a).post('/api/records').send(good)).status).toBe(401);
  });

  it('a record over 64 KB is 413', async () => {
    const r = await request(appFor(createMemoryStore())).post('/api/records').set('Authorization', bearer()).send({ ...good, detail: { big: 'x'.repeat(70_000) } });
    expect(r.status).toBe(413);
  });

  it('the 64 KB limit counts bytes, not characters', async () => {
    const r = await request(appFor(createMemoryStore())).post('/api/records').set('Authorization', bearer()).send({ ...good, detail: { big: 'é'.repeat(40_000) } });
    expect(r.status).toBe(413);
  });

  it('timings are kept beside the detail', async () => {
    const store = createMemoryStore();
    await request(appFor(store)).post('/api/records').set('Authorization', bearer()).send({ ...good, type: 'apply', timings: { recheck_ms: 3, verify_ms: 4 } });
    expect((await store.listRecords('IBMid-a', {}))[0]!.timings).toEqual({ recheck_ms: 3, verify_ms: 4 });
  });

  it('the store down is 503', async () => {
    const store = createMemoryStore();
    store.appendRecord = async () => {
      throw new StoreUnavailable();
    };
    const r = await request(appFor(store)).post('/api/records').set('Authorization', bearer()).send(good);
    expect(r.status).toBe(503);
  });
});

describe('a record sent twice (issue 284)', () => {
  const post = (app: express.Express, detail: Record<string, unknown>, type = 'tool_call') =>
    request(app).post('/api/records').set('Authorization', bearer()).send({ type, model: 'claude', detail });

  it('is listed once, the oldest copy, on every records view', async () => {
    const store = createMemoryStore();
    const app = appFor(store);
    await post(app, { record_id: 'r-1', copy: 'first' });
    await new Promise((r) => setTimeout(r, 5));
    await post(app, { record_id: 'r-2' });
    await new Promise((r) => setTimeout(r, 5));
    await post(app, { record_id: 'r-1', copy: 'repeat' });
    const r = await request(app).get('/api/records').set('Authorization', bearer());
    expect(r.status).toBe(200);
    expect(r.body.records.map((x: { detail: { record_id: string; copy?: string } }) => [x.detail.record_id, x.detail.copy])).toEqual([['r-2', undefined], ['r-1', 'first']]);
    const costs = await request(app).get('/api/records/costs').set('Authorization', bearer());
    expect(costs.status).toBe(200);
  });

  it('is scoped to one user: the same record_id from another user does not hide this user\'s record', async () => {
    const store = createMemoryStore();
    await store.appendRecord({ time: '2026-01-01T00:00:00.000Z', iam_id: 'IBMid-b', type: 'tool_call', model: 'claude', detail: { record_id: 'r-1', who: 'b' } });
    const app = appFor(store);
    await post(app, { record_id: 'r-1', who: 'a' });
    const r = await request(app).get('/api/records').set('Authorization', bearer());
    expect(r.body.records.map((x: { detail: { who: string } }) => x.detail.who)).toEqual(['a']);
  });

  it('records with no record_id, or a record_id that is not text, are never merged', async () => {
    const store = createMemoryStore();
    const app = appFor(store);
    await post(app, { line: 'a' });
    await post(app, { line: 'a' });
    await post(app, { record_id: 7 });
    await post(app, { record_id: 7 });
    const r = await request(app).get('/api/records').set('Authorization', bearer());
    expect(r.body.records).toHaveLength(4);
  });
});
