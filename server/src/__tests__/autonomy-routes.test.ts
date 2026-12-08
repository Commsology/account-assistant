import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { AccessLists } from '../access.js';
import { RECORDS_READ, autonomyRouter } from '../routes/autonomy.js';
import { recordsRouter } from '../routes/records.js';
import { createMemoryStore } from '../store/memory.js';
import { createCosStore } from '../store/cos.js';
import { StoreUnavailable, type RecordEvent, type Store } from '../store/types.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const key = makeKey('k1');
const access: AccessLists = { users: [], accounts: [], appAccount: 'acc' };
const ME = 'IBMid-a';
const bearer = (user = 'a') => `Bearer ${mintToken(key, { claims: { iam_id: `IBMid-${user}` } })}`;
const DAY = 86_400_000;

function appFor(store: Store) {
  const jwks = jwksFetch(() => [key]);
  const fetchFn = (async (input: string | URL | Request) => {
    if (String(input) === KEYS_URL) return jwks.fetch(String(input));
    throw new Error('unexpected');
  }) as unknown as typeof fetch;
  const deps = { store, secret: Buffer.alloc(32), fetch: fetchFn, access };
  const app = express();
  app.use(express.json());
  app.use('/api', recordsRouter(deps));
  app.use('/api', autonomyRouter(deps));
  return app;
}

/** The four records of one one-line card, as the laptop writes them. */
function card(id: string, line: string, ms: number, o: { decision?: string; readback?: string; ok?: boolean; iam?: string } = {}): RecordEvent[] {
  const base = { iam_id: o.iam ?? ME, model: 'claude' as const, conversation_id: 'c', model_version: 'v' };
  const t = (d: number) => new Date(ms + d).toISOString();
  const decision = o.decision ?? 'approve';
  return [
    { ...base, time: t(0), type: 'proposal', detail: { card_id: id, lines: [line], preview: 'p' } },
    { ...base, time: t(1000), type: 'decision', detail: { card_id: id, decision, lines: [line] } },
    ...(decision === 'approve'
      ? ([
          { ...base, time: t(2000), type: 'apply', detail: { card_id: id, results: [{ line, ok: o.ok ?? true }] } },
          { ...base, time: t(3000), type: 'readback', detail: { card_id: id, results: [{ line, status: o.readback ?? 'shown' }] } },
        ] as RecordEvent[])
      : []),
  ];
}

const STOP = 'ibmcloud is instance-stop i-1';

/** `count` good cards for `line`, spread over `days` days, ending a day ago. */
async function seedRun(store: Store, line: string, count = 20, days = 14, o: { iam?: string; prefix?: string } = {}) {
  const start = Date.now() - (days + 1) * DAY;
  const step = count > 1 ? (days * DAY) / (count - 1) : 0;
  for (let i = 0; i < count; i++) for (const r of card(`${o.prefix ?? 'g'}-${i}`, line, start + Math.round(i * step), { iam: o.iam })) await store.appendRecord(r);
}

const moves = async (store: Store) => (await store.listRecords(ME, { limit: 5000 })).filter((r) => r.type === 'autonomy');
const promote = (store: Store, body: unknown) => request(appFor(store)).post('/api/autonomy/promote').set('Authorization', bearer()).send(body as object);
const rowOf = async (store: Store, action: string) =>
  ((await request(appFor(store)).get('/api/autonomy').set('Authorization', bearer())).body.actions as { action: string; level: number; eligible_for_next: boolean; proposal: string | null; missing: string[] }[]).find((a) => a.action === action)!;

describe('GET /api/autonomy', () => {
  it('needs a signed-in caller', async () => {
    expect((await request(appFor(createMemoryStore())).get('/api/autonomy')).status).toBe(401);
  });

  it('with no records, every action is at level 1 and nothing is offered', async () => {
    const r = await request(appFor(createMemoryStore())).get('/api/autonomy').set('Authorization', bearer());
    expect(r.status).toBe(200);
    expect(r.body.actions.every((a: { level: number; eligible_for_next: boolean }) => a.level === 1 && !a.eligible_for_next)).toBe(true);
    expect(r.body.levels).toMatchObject({ 1: expect.any(String), 2: expect.any(String), 3: expect.any(String) });
    expect(r.body.note).toMatch(/every change still gets a card/i);
  });

  it('with 20 good runs over 14 days, offers the next level in a plain sentence', async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP);
    const row = await rowOf(store, 'is instance-stop');
    expect(row).toMatchObject({ level: 1, eligible_for_next: true });
    expect(row.proposal).toMatch(/aa autonomy promote is instance-stop --yes/);
  });

  it('answers 503 when the records cannot be read', async () => {
    const store = { ...createMemoryStore(), listRecords: async () => { throw new StoreUnavailable(); } } as Store;
    expect((await request(appFor(store)).get('/api/autonomy').set('Authorization', bearer())).status).toBe(503);
  });
});

describe('POST /api/autonomy/promote', () => {
  it('with no recorded run, an attempt to move an action up is refused and nothing is recorded', async () => {
    const store = createMemoryStore();
    const r = await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/more approved use/);
    expect(await moves(store)).toEqual([]);
  });

  it('with 20 good runs over 14 days, promotes with confirm and records who confirmed and the cards counted', async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP);
    const r = await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ action: 'is instance-stop', level: 2, previous_level: 1 });
    const [m] = await moves(store);
    expect(m).toMatchObject({ iam_id: ME, type: 'autonomy', model: 'app', detail: { action: 'is instance-stop', kind: 'promote', from_level: 1, to_level: 2, confirmed_by: ME } });
    expect(m!.detail.evidence).toHaveLength(20);
    expect(typeof m!.detail.reason).toBe('string');
    expect((await rowOf(store, 'is instance-stop')).level).toBe(2);
  });

  it('one failed read-back afterwards moves it back to level 1, recorded once with why', async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP);
    expect((await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(200);
    for (const r of card('bad', STOP, Date.now() + 1000, { readback: 'unchanged' })) await store.appendRecord(r);
    expect((await rowOf(store, 'is instance-stop')).level).toBe(1);
    expect((await rowOf(store, 'is instance-stop')).level).toBe(1);
    const demoted = (await moves(store)).filter((m) => m.detail.kind === 'demote');
    expect(demoted).toHaveLength(1);
    expect(demoted[0]!.detail).toMatchObject({ from_level: 2, to_level: 1, evidence: ['bad'], automatic: true });
  });

  it('refuses deletes, IAM, keys, secrets and billable creates even with 20 good runs', async () => {
    for (const line of ['ibmcloud is vpc-delete v-1', 'ibmcloud is vpc-create v1', 'ibmcloud is floating-ip-reserve f', 'ibmcloud iam user-policy-update u p', 'ibmcloud kp key-rotate k', 'ibmcloud secrets-manager secret-update --id s']) {
      const store = createMemoryStore();
      await seedRun(store, line);
      const action = line.split(' ').slice(1, 3).join(' ').replace('secrets-manager', 'sm');
      const r = await promote(store, { action, to_level: 2, confirm: true });
      expect(r.status, line).toBe(403);
      expect(r.body.error, line).toMatch(/never leaves level 1/);
      expect(await moves(store)).toEqual([]);
    }
  });

  it('refuses an action with no read-back even with 20 good runs', async () => {
    const store = createMemoryStore();
    await seedRun(store, 'ibmcloud is instance-update i-1 --name n');
    const r = await promote(store, { action: 'is instance-update', to_level: 2, confirm: true });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/no read-back/);
  });

  it('refuses a skip of levels', async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP);
    const r = await promote(store, { action: 'is instance-stop', to_level: 3, confirm: true });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/one level at a time/);
    expect(await moves(store)).toEqual([]);
  });

  it('refuses without the confirm flag set to true', async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP);
    for (const body of [{ action: 'is instance-stop', to_level: 2 }, { action: 'is instance-stop', to_level: 2, confirm: false }, { action: 'is instance-stop', to_level: 2, confirm: 'true' }]) {
      expect((await promote(store, body)).status).toBe(400);
    }
    expect(await moves(store)).toEqual([]);
  });

  it('ignores a forged claim of eligibility: extra fields are refused, and the server counts the records itself', async () => {
    const store = createMemoryStore();
    const forged = await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true, eligible_for_next: true, evidence: Array.from({ length: 20 }, (_, i) => `g-${i}`), from_level: 1 });
    expect(forged.status).toBe(400);
    expect((await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(403);
    expect(await moves(store)).toEqual([]);
  });

  it('the laptop cannot write an autonomy record itself', async () => {
    const store = createMemoryStore();
    const r = await request(appFor(store))
      .post('/api/records')
      .set('Authorization', bearer())
      .send({ type: 'autonomy', model: 'claude', detail: { action: 'is instance-stop', from_level: 1, to_level: 3 } });
    expect(r.status).toBe(400);
    expect(await moves(store)).toEqual([]);
    expect((await rowOf(store, 'is instance-stop')).level).toBe(1);
  });

  it('refuses 19 runs, or 13 days', async () => {
    const few = createMemoryStore();
    await seedRun(few, STOP, 19, 14);
    expect((await promote(few, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(403);
    const short = createMemoryStore();
    await seedRun(short, STOP, 20, 13);
    expect((await promote(short, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(403);
  });

  it('a single declined card blocks', async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP);
    for (const r of card('no', STOP, Date.now() - 3 * DAY, { decision: 'decline' })) await store.appendRecord(r);
    const r = await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/declined/);
  });

  it("another user's good runs do not count for the caller", async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP, 20, 14, { iam: 'IBMid-other' });
    expect((await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(403);
  });

  it('refuses when the records read reach the read limit, as some may be missing', async () => {
    const mem = createMemoryStore();
    await seedRun(mem, STOP);
    const filler = (await mem.listRecords(ME, { limit: 1 }))[0]!;
    const store = { ...mem, listRecords: async (id: string, o: { limit?: number }) => {
      const real = await mem.listRecords(id, o);
      return [...real, ...Array.from({ length: (o.limit ?? 0) - real.length }, () => ({ ...filler, type: 'tool_call' as const, detail: {} }))];
    } } as Store;
    expect(RECORDS_READ).toBeGreaterThan(80);
    const r = await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/too many records/);
  });

  it('answers 503 and records nothing when the store is down', async () => {
    const store = { ...createMemoryStore(), listRecords: async () => { throw new StoreUnavailable(); } } as Store;
    expect((await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(503);
  });
});

describe('POST /api/autonomy/demote', () => {
  it('moves an action down one level when the user asks, and records why', async () => {
    const store = createMemoryStore();
    await seedRun(store, STOP);
    await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true });
    const r = await request(appFor(store)).post('/api/autonomy/demote').set('Authorization', bearer()).send({ action: 'is instance-stop' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ action: 'is instance-stop', level: 1, previous_level: 2 });
    const last = (await moves(store)).find((m) => m.detail.kind === 'demote')!;
    expect(last.detail).toMatchObject({ from_level: 2, to_level: 1, confirmed_by: ME, reason: expect.stringMatching(/asked/) });
  });

  it('answers 409 for an action already at level 1, and 400 for a body that is not an action', async () => {
    const store = createMemoryStore();
    expect((await request(appFor(store)).post('/api/autonomy/demote').set('Authorization', bearer()).send({ action: 'is instance-stop' })).status).toBe(409);
    expect((await request(appFor(store)).post('/api/autonomy/demote').set('Authorization', bearer()).send({ action: 'rm -rf /' })).status).toBe(400);
    expect((await request(appFor(store)).post('/api/autonomy/demote').set('Authorization', bearer()).send({ action: 'is instance-stop', level: 0 })).status).toBe(400);
    expect(await moves(store)).toEqual([]);
  });
});

/** An Object Storage bucket in memory, for the real store: `fail` names keys whose read answers 404. */
function bucket() {
  const objects = new Map<string, string>();
  const fail = new Set<string>();
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.searchParams.get('list-type') === '2') {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      return new Response(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`, { status: 200 });
    }
    const key = decodeURIComponent(u.pathname.replace(/^\/recs\//, ''));
    if ((init.method ?? 'GET') === 'PUT') {
      objects.set(key, init.body as string);
      return new Response('', { status: 200 });
    }
    if (fail.has(key) || !objects.has(key)) return new Response('', { status: 404 });
    return new Response(objects.get(key)!, { status: 200 });
  }) as unknown as typeof fetch;
  const store = createCosStore({ endpoint: 'https://s3.example', bucket: 'recs', credential: async () => 'tok', fetchFn });
  return { store, objects, fail };
}

describe('the ladder reads every record or none (review of PR 258)', () => {
  it('1,001 records with one unreadable: no move up and no list, rather than 1,000 that look complete', async () => {
    const { store, objects, fail } = bucket();
    await seedRun(store, STOP);
    const filler = (await store.listRecords(ME, { limit: 1 }))[0]!;
    const start = Date.now() - 40 * DAY;
    for (let i = 0; objects.size < RECORDS_READ + 1; i++) await store.appendRecord({ ...filler, time: new Date(start + i * 1000).toISOString(), type: 'tool_call', detail: {} });
    expect(objects.size).toBe(RECORDS_READ + 1);
    // All readable: the list is longer than the read limit, so nothing is offered.
    const all = await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true });
    expect(all.status).toBe(403);
    expect(all.body.error).toMatch(/too many records/);
    fail.add([...objects.keys()].sort()[5]!);
    expect((await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(503);
    expect((await request(appFor(store)).get('/api/autonomy').set('Authorization', bearer())).status).toBe(503);
  });

  it('an unreadable newest move down never shows the higher level, and refuses a move', async () => {
    const { store, objects, fail } = bucket();
    await seedRun(store, STOP);
    expect((await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    expect((await request(appFor(store)).post('/api/autonomy/demote').set('Authorization', bearer()).send({ action: 'is instance-stop' })).status).toBe(200);
    const newest = [...objects.keys()].sort().at(-1)!;
    expect(JSON.parse(objects.get(newest)!).detail.kind).toBe('demote');
    fail.add(newest);
    expect((await request(appFor(store)).get('/api/autonomy').set('Authorization', bearer())).status).toBe(503);
    expect((await promote(store, { action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(503);
  });
});
