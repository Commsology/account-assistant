import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { AccessLists } from '../access.js';
import { recordsRouter } from '../routes/records.js';
import { createMemoryStore } from '../store/memory.js';
import type { RecordEvent, Store } from '../store/types.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const key = makeKey('k1');
const access: AccessLists = { users: [], accounts: [], appAccount: 'acc' };
const bearer = () => `Bearer ${mintToken(key)}`;
const ME = 'IBMid-a';

function appFor(store: Store) {
  const jwks = jwksFetch(() => [key]);
  const fetchFn = (async (input: string | URL | Request) => {
    if (String(input) === KEYS_URL) return jwks.fetch(String(input));
    throw new Error('unexpected');
  }) as unknown as typeof fetch;
  const app = express();
  app.use(express.json());
  app.use('/api', recordsRouter({ store, secret: Buffer.alloc(32), fetch: fetchFn, access }));
  return app;
}

let n = 0;
/** A record with a fixed time, one second after the one before it. */
const rec = (type: RecordEvent['type'], detail: Record<string, unknown>, over: Partial<RecordEvent> = {}): RecordEvent => ({
  time: new Date(Date.UTC(2026, 11, 3, 10, 0, n++)).toISOString(),
  iam_id: ME,
  type,
  model: 'bob',
  conversation_id: 'conv-X',
  model_version: '2.1.0',
  detail,
  ...over,
});

const PLACE = { account: { id: 'acc-1', name: 'Lab' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } };

/** One full approval of one card in conversation X, then noise: another conversation, another user, an old record. */
async function seed(store: Store) {
  n = 0;
  const all: RecordEvent[] = [
    rec('tool_call', { tool: 'run_command' }),
    rec('command', { command: 'ibmcloud is vpcs', exit_code: 0 }),
    rec('tool_call', { tool: 'run_command' }, { conversation_id: 'conv-Y' }),
    rec('proposal', { card_id: 'card-1', lines: ['ibmcloud is vpc-create v1'], targets: ['IBM Cloud account'], place: PLACE, preview: 'no preview available', risk: 'medium' }),
    rec('decision', { card_id: 'card-1', decision: 'approve', lines: ['ibmcloud is vpc-create v1'] }),
    rec('apply', { card_id: 'card-1', write_identity: ME, started_at: '2026-12-03T10:00:04.000Z', ended_at: '2026-12-03T10:00:09.000Z', results: [{ line: 'ibmcloud is vpc-create v1', ok: true, exit_code: 0 }] }),
    rec('readback', { card_id: 'card-1', results: [{ line: 'ibmcloud is vpc-create v1', status: 'shown', command: 'ibmcloud is vpcs' }] }),
    rec('tool_call', { tool: 'run_command' }, { iam_id: 'IBMid-other' }),
    // A record stored before issue 225: only the detail names the conversation.
    rec('command', { command: 'ibmcloud target', exit_code: 0, conversation_id: 'conv-X' }, { conversation_id: undefined, model_version: undefined }),
  ];
  // Written out of order, as they might be read back from the store.
  for (const r of [...all].reverse()) await store.appendRecord(r);
}

describe('GET /api/records?conversation=: the chain of one conversation', () => {
  it('returns every tool call, card, decision, apply and read-back of the conversation, oldest first', async () => {
    const store = createMemoryStore();
    await seed(store);
    const r = await request(appFor(store)).get('/api/records?conversation=conv-X').set('Authorization', bearer());
    expect(r.status).toBe(200);
    const rows = r.body.records as RecordEvent[];
    expect(rows.map((x) => x.type)).toEqual(['tool_call', 'command', 'proposal', 'decision', 'apply', 'readback', 'command']);
    expect(rows.slice(0, 6).every((x) => x.conversation_id === 'conv-X')).toBe(true);
    expect(rows.map((x) => x.time)).toEqual([...rows.map((x) => x.time)].sort());
    // The card's records are in the order the card went through.
    expect(rows.filter((x) => x.detail.card_id === 'card-1').map((x) => x.type)).toEqual(['proposal', 'decision', 'apply', 'readback']);
  });

  it('a conversation with no records is an empty list, and another user\'s records never appear', async () => {
    const store = createMemoryStore();
    await seed(store);
    expect((await request(appFor(store)).get('/api/records?conversation=conv-none').set('Authorization', bearer())).body).toEqual({ records: [] });
    const other = (await request(appFor(store)).get('/api/records?conversation=conv-X').set('Authorization', bearer())).body.records as RecordEvent[];
    expect(other.every((x) => x.iam_id === ME)).toBe(true);
  });

  it('refuses a conversation value that is not a plain id', async () => {
    const r = await request(appFor(createMemoryStore())).get(`/api/records?conversation=${encodeURIComponent('a b\nc')}`).set('Authorization', bearer());
    expect(r.status).toBe(400);
  });

  it('without the query, the list is unchanged: newest first, all conversations', async () => {
    const store = createMemoryStore();
    await seed(store);
    const rows = (await request(appFor(store)).get('/api/records').set('Authorization', bearer())).body.records as RecordEvent[];
    expect(rows).toHaveLength(8);
    expect(rows.map((x) => x.time)).toEqual([...rows.map((x) => x.time)].sort().reverse());
  });
});

describe('GET /api/records/approvals: one row per approval', () => {
  it('names who, when, lines, place, preview, result, read-back, card, conversation and model', async () => {
    const store = createMemoryStore();
    await seed(store);
    const r = await request(appFor(store)).get('/api/records/approvals').set('Authorization', bearer());
    expect(r.status).toBe(200);
    expect(r.body.approvals).toEqual([
      {
        card_id: 'card-1',
        conversation_id: 'conv-X',
        model: 'bob',
        model_version: '2.1.0',
        who: ME,
        time: new Date(Date.UTC(2026, 11, 3, 10, 0, 4)).toISOString(),
        decision: 'approve',
        lines: ['ibmcloud is vpc-create v1'],
        place: PLACE,
        preview: 'no preview available',
        result: 'succeeded',
        write_identity: ME,
        started_at: '2026-12-03T10:00:04.000Z',
        ended_at: '2026-12-03T10:00:09.000Z',
        readback: 'shown',
      },
    ]);
  });

  it('a decline, a failed line, a partly worked card and an unverified change each read plainly', async () => {
    const store = createMemoryStore();
    n = 0;
    const card = (id: string, decision: string, apply?: Record<string, unknown>, readback?: string[]) => [
      rec('proposal', { card_id: id, lines: ['a', 'b'], place: null, preview: 'p' }),
      rec('decision', { card_id: id, decision, lines: ['a', 'b'] }),
      ...(apply ? [rec('apply', { card_id: id, write_identity: ME, started_at: 's', ended_at: 'e', ...apply })] : []),
      ...(readback ? [rec('readback', { card_id: id, results: readback.map((status) => ({ line: 'a', status })) })] : []),
    ];
    const all = [
      ...card('c-decline', 'decline'),
      ...card('c-failed', 'approve', { results: [{ line: 'a', ok: false, exit_code: 1 }, { line: 'b', ok: false, exit_code: null }] }),
      ...card('c-partly', 'approve', { results: [{ line: 'a', ok: true, exit_code: 0 }, { line: 'b', ok: false, exit_code: 1 }] }, ['shown']),
      ...card('c-unverified', 'approve', { results: [{ line: 'a', ok: true, exit_code: 0 }] }, ['unchanged']),
      ...card('c-noapply', 'approve'),
    ];
    for (const x of all) await store.appendRecord(x);
    const rows = (await request(appFor(store)).get('/api/records/approvals').set('Authorization', bearer())).body.approvals as { card_id: string; result: string; readback: string; write_identity?: string }[];
    const by = Object.fromEntries(rows.map((x) => [x.card_id, x]));
    expect(by['c-decline']).toMatchObject({ result: 'declined', readback: 'none' });
    expect(by['c-decline']!.write_identity).toBeUndefined();
    expect(by['c-failed']).toMatchObject({ result: 'failed', readback: 'none' });
    expect(by['c-partly']).toMatchObject({ result: 'partly', readback: 'shown' });
    expect(by['c-unverified']).toMatchObject({ result: 'succeeded', readback: 'not_verified' });
    expect(by['c-noapply']).toMatchObject({ result: 'unknown' });
    // Newest approval first.
    expect(rows.map((x) => x.card_id)).toEqual(['c-noapply', 'c-unverified', 'c-partly', 'c-failed', 'c-decline']);
  });

  it('a card with a decision but no proposal record still has a row, with no place or preview', async () => {
    const store = createMemoryStore();
    n = 0;
    await store.appendRecord(rec('decision', { card_id: 'c-1', decision: 'approve', lines: ['a'] }, { conversation_id: undefined, model_version: undefined }));
    const [row] = (await request(appFor(store)).get('/api/records/approvals').set('Authorization', bearer())).body.approvals;
    expect(row).toMatchObject({ card_id: 'c-1', conversation_id: 'unknown', model_version: 'unknown', place: null, preview: null });
  });

  it('takes the same day and limit rules as the record list', async () => {
    const r = await request(appFor(createMemoryStore())).get('/api/records/approvals?day=nope').set('Authorization', bearer());
    expect(r.status).toBe(400);
  });
});

describe('GET /api/records/costs: cost per question and per month', () => {
  const cost = (time: string, model: RecordEvent['model'], detail: Record<string, unknown>, over: Partial<RecordEvent> = {}): RecordEvent => ({
    time, iam_id: ME, type: 'cost', model, conversation_id: 'conv-X', model_version: 'v1', detail, ...over,
  });
  const seedCosts = async (store: Store) => {
    for (const r of [
      cost('2026-11-30T23:00:00.000Z', 'claude', { cost_usd: 0.5, cap_hit: false }),
      cost('2026-12-01T09:00:00.000Z', 'claude', { cost_usd: 0.25, cap_hit: false }),
      cost('2026-12-02T09:00:00.000Z', 'claude', { cost_usd: 1, cap_hit: true, spend_limit_usd: 1 }),
      cost('2026-12-02T10:00:00.000Z', 'openrouter', { cost_usd: 0.02, cap_hit: false }),
      cost('2026-12-02T11:00:00.000Z', 'bob', { bobcoins: 0.5, cap_hit: false, cap_bobcoins: 3 }),
      cost('2026-12-03T11:00:00.000Z', 'bob', { bobcoins: 3, cap_hit: true, cap_bobcoins: 3 }),
      cost('2026-12-03T12:00:00.000Z', 'claude', { cost_usd: 9, cap_hit: false }, { iam_id: 'IBMid-other' }),
    ]) await store.appendRecord(r);
  };

  it('groups by month and model: questions, total cost in the right unit, and cap hits', async () => {
    const store = createMemoryStore();
    await seedCosts(store);
    const r = await request(appFor(store)).get('/api/records/costs').set('Authorization', bearer());
    expect(r.status).toBe(200);
    expect(r.body.bob_cap_bobcoins).toBe(3);
    expect(r.body.months).toEqual([
      { month: '2026-12', model: 'claude', questions: 2, cost_usd: 1.25, cap_hits: 1 },
      { month: '2026-12', model: 'openrouter', questions: 1, cost_usd: 0.02, cap_hits: 0 },
      { month: '2026-12', model: 'bob', questions: 2, bobcoins: 3.5, cap_hits: 1 },
      { month: '2026-11', model: 'claude', questions: 1, cost_usd: 0.5, cap_hits: 0 },
    ]);
  });

  it('lists each question, newest first, for the caller only; Bob has Bobcoins and no dollars', async () => {
    const store = createMemoryStore();
    await seedCosts(store);
    const qs = (await request(appFor(store)).get('/api/records/costs').set('Authorization', bearer())).body.questions;
    expect(qs).toHaveLength(6);
    expect(qs[0]).toEqual({ time: '2026-12-03T11:00:00.000Z', conversation_id: 'conv-X', model: 'bob', model_version: 'v1', bobcoins: 3, cap_hit: true });
    expect(qs[2]).toMatchObject({ model: 'openrouter', cost_usd: 0.02 });
    expect(qs[2]).not.toHaveProperty('bobcoins');
    expect(qs.every((q: { cost_usd?: number }) => q.cost_usd !== 9)).toBe(true);
  });

  it('IBM Cloud inference has no cost figure, in a question or in a month: its cost is not known', async () => {
    const store = createMemoryStore();
    await store.appendRecord(cost('2026-12-03T13:00:00.000Z', 'ibm', { cost_usd: null, cap_hit: false }));
    const r = (await request(appFor(store)).get('/api/records/costs').set('Authorization', bearer())).body;
    expect(r.months).toEqual([{ month: '2026-12', model: 'ibm', questions: 1, cap_hits: 0 }]);
    expect(r.questions[0]).toEqual({ time: '2026-12-03T13:00:00.000Z', conversation_id: 'conv-X', model: 'ibm', model_version: 'v1', cap_hit: false });
  });

  it('is empty with no cost records, and refuses a bad limit', async () => {
    const app = appFor(createMemoryStore());
    expect((await request(app).get('/api/records/costs').set('Authorization', bearer())).body).toEqual({ months: [], questions: [], bob_cap_bobcoins: 3 });
    expect((await request(app).get('/api/records/costs?limit=0').set('Authorization', bearer())).status).toBe(400);
  });
});
