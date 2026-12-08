import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { signProposal, type Proposal } from '../changes/proposal.js';
import { DeployRefusal, type DeployService } from '../deploy/service.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const secret = Buffer.alloc(32, 5);
const key = makeKey('k1');
const jwks = jwksFetch(() => [key]);
/** The caller's own IAM token: user 'a' is IBMid-a. The service takes no API key. */
const bearer = (user = 'a') => `Bearer ${mintToken(key, { claims: { iam_id: `IBMid-${user}` } })}`;

/** The network the service sees: the IAM key list, and nothing else. Any other call is a failure of the test. */
const net = {
  f: vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === KEYS_URL) return jwks.fetch(url);
    throw new Error(`unexpected ${url}`);
  }),
};
/** The deployment service: starting a deployment is "attempted" once it reads the deployment. It stops there. */
let refresh: ReturnType<typeof vi.fn>;
const attempts = () => refresh.mock.calls.length;
const deployStub = () => ({ get: async () => undefined, refresh } as unknown as DeployService);

const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: 'p-1',
  model: 'bob',
  kind: 'deploy_package',
  resource_id: 'd-1',
  resource_crn: '',
  resource_name: 'My app',
  region: 'eu-de',
  account_id: 'acc',
  iam_id: 'IBMid-a',
  params: { deployment_id: 'd-1', sdd_version: 1, config_version: 2 },
  risk: 'high',
  summary: 'Deploy My app',
  exp: Date.now() + 60_000,
  ...over,
});
const token = (p = proposal()) => signProposal(p, secret);

let store: Store;
const app = (s: Store = store) =>
  createApp({ staticDir: '/nonexistent', fetch: net.f as unknown as typeof fetch, store: s, secret, deploy: deployStub() });
const post = (a: ReturnType<typeof app>, body: unknown, user = 'a') =>
  request(a).post('/api/approve').set('Authorization', bearer(user)).send(body as object);

beforeEach(() => {
  store = createMemoryStore();
  net.f.mockClear();
  refresh = vi.fn(async () => {
    throw new DeployRefusal('stopped for the test');
  });
});

describe('the autonomy ladder on the service', () => {
  it('is served for the signed-in caller, and refuses a move with no recorded run', async () => {
    const a = app();
    const list = await request(a).get('/api/autonomy').set('Authorization', bearer());
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.actions)).toBe(true);
    const r = await request(a).post('/api/autonomy/promote').set('Authorization', bearer()).send({ action: 'is instance-stop', to_level: 2, confirm: true });
    expect(r.status).toBe(403);
  });
});

describe('POST /api/approve: records name the conversation and model version', () => {
  it('the decision record takes both from the proposal, and says "unknown" for an older proposal', async () => {
    await post(app(), { token: token(proposal({ id: 'p-a', conversation_id: 'conv-9', model_version: '2.1.0' })), decision: 'decline' });
    await post(app(), { token: token(proposal({ id: 'p-b' })), decision: 'decline' });
    const recs = await store.listRecords('IBMid-a', {});
    expect(recs.find((r) => r.detail.proposal_id === 'p-a')).toMatchObject({ conversation_id: 'conv-9', model_version: '2.1.0' });
    expect(recs.find((r) => r.detail.proposal_id === 'p-b')).toMatchObject({ conversation_id: 'unknown', model_version: 'unknown' });
  });
});

describe('POST /api/approve: retired kinds and "always"', () => {
  const retired = (kind: string) => proposal({ kind: kind as never, risk: 'low', summary: 'Add tags' });
  const called = () => net.f.mock.calls.map((c) => String(c[0])).filter((u) => u !== KEYS_URL);

  it.each(['approve', 'always'])('a retired kind with decision %s is refused with a clear message and nothing runs', async (decision) => {
    for (const kind of ['tag_resource', 'untag_resource', 'start_server', 'stop_server', 'delete_volume', 'delete_vpc']) {
      const res = await post(app(), { token: token(retired(kind)), decision });
      expect(res.status, kind).toBe(400);
      // 'always' is not a decision at all, so it is refused for its shape before the card is read.
      expect(res.body.error, kind).toMatch(decision === 'always' ? /not in the expected shape/ : /no longer makes/);
    }
    expect(called()).toEqual([]);
    expect(attempts()).toBe(0);
    expect(await store.listRecords('IBMid-a', {})).toEqual([]);
  });

  it('a retired card is not claimed, so it is refused again and not as "already used"', async () => {
    const a = app();
    const t = token(retired('tag_resource'));
    expect((await post(a, { token: t, decision: 'approve' })).status).toBe(400);
    expect((await post(a, { token: t, decision: 'approve' })).status).toBe(400);
  });

  it('"always" is not a decision: a deploy card sent with it is 400 and stays usable', async () => {
    const a = app();
    const res = await post(a, { token: token(), decision: 'always' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'The request is not in the expected shape.' });
    expect(attempts()).toBe(0);
    expect((await post(a, { token: token(), decision: 'decline' })).status).toBe(200);
  });
});

describe('POST /api/approve', () => {
  it('starts a valid deploy card once and records the decision', async () => {
    const res = await post(app(), { token: token(), decision: 'approve' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, reason: 'stopped for the test' });
    expect(attempts()).toBe(1);
    const decision = (await store.listRecords('IBMid-a', {})).find((e) => e.type === 'decision')!;
    expect(decision).toMatchObject({ model: 'bob', detail: { decision: 'approve', proposal_id: 'p-1', kind: 'deploy_package' } });
  });

  it('refuses a second approve of the same token and starts nothing more', async () => {
    const a = app();
    expect((await post(a, { token: token(), decision: 'approve' })).status).toBe(200);
    expect((await post(a, { token: token(), decision: 'approve' })).status).toBe(409);
    expect(attempts()).toBe(1);
  });

  it('refuses a replay on another server instance because the claim is in the store', async () => {
    expect((await post(app(), { token: token(), decision: 'approve' })).status).toBe(200);
    expect((await post(app(), { token: token(), decision: 'approve' })).status).toBe(409);
    expect(attempts()).toBe(1);
  });

  it('refuses an expired token with 400', async () => {
    const res = await post(app(), { token: token(proposal({ exp: Date.now() - 1 })), decision: 'approve' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/expired/i);
    expect(attempts()).toBe(0);
  });

  it('refuses another user\'s token with 403, starts nothing, and records it for the caller', async () => {
    const res = await post(app(), { token: token(), decision: 'approve' }, 'b');
    expect(res.status).toBe(403);
    expect(attempts()).toBe(0);
    const mine = await store.listRecords('IBMid-b', {});
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: 'decision', detail: { decision: 'refused', reason: 'not the user the proposal was made for' } });
    expect(await store.listRecords('IBMid-a', {})).toEqual([]);
  });

  it('refuses an edited token with 400', async () => {
    const [body, mac] = token().split('.');
    const edited = Buffer.from(JSON.stringify({ ...proposal(), resource_id: 'd-other' })).toString('base64url');
    expect(edited).not.toBe(body);
    const res = await post(app(), { token: `${edited}.${mac}`, decision: 'approve' });
    expect(res.status).toBe(400);
    expect(attempts()).toBe(0);
  });

  it('decline records the decision and starts nothing', async () => {
    const res = await post(app(), { token: token(), decision: 'decline' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, declined: true });
    expect(attempts()).toBe(0);
    expect((await store.listRecords('IBMid-a', {})).map((e) => e.detail.decision)).toEqual(['decline']);
  });

  it('with the store down, nothing starts and the user is told', async () => {
    const down: Store = { ...createMemoryStore(), appendRecord: async () => { throw new StoreUnavailable(); }, listRecords: async () => { throw new StoreUnavailable(); } };
    const res = await post(app(down), { token: token(), decision: 'approve' });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/records are unavailable/i);
    expect(attempts()).toBe(0);
  });

  it('rejects a body that is not a token and a decision', async () => {
    expect((await post(app(), { token: 5, decision: 'approve' })).status).toBe(400);
    expect((await post(app(), { token: token(), decision: 'yes please' })).status).toBe(400);
  });

  it('401 without a token', async () => {
    const res = await request(app()).post('/api/approve').send({ token: token(), decision: 'approve' });
    expect(res.status).toBe(401);
  });
});

describe('POST /api/approve, hard cases', () => {
  it('two tabs approving at once start once, even when the store\'s claim is not atomic', async () => {
    const slow: Store = { ...createMemoryStore(), claimProposal: async () => { await new Promise((r) => setTimeout(r, 25)); return true; } };
    const a = app(slow);
    const [x, y] = await Promise.all([post(a, { token: token(), decision: 'approve' }), post(a, { token: token(), decision: 'approve' })]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect(attempts()).toBe(1);
  });

  it('one tab declining while the other approves cannot both win', async () => {
    const slow: Store = { ...createMemoryStore(), claimProposal: async () => { await new Promise((r) => setTimeout(r, 25)); return true; } };
    const a = app(slow);
    const [x, y] = await Promise.all([post(a, { token: token(), decision: 'approve' }), post(a, { token: token(), decision: 'decline' })]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
  });
});

describe('POST /api/approve, account and release', () => {
  it('card from another account refused', async () => {
    const res = await post(app(), { token: token(proposal({ account_id: 'other' })), decision: 'approve' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('This card was made for a different account. Ask for a new card.');
    expect(attempts()).toBe(0);
    expect((await store.listRecords('IBMid-a', {}))[0]).toMatchObject({ type: 'decision', detail: { decision: 'refused' } });
  });

  it('proposal with no account refused', async () => {
    const res = await post(app(), { token: token(proposal({ account_id: '' })), decision: 'approve' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('This card was made for a different account. Ask for a new card.');
    expect(attempts()).toBe(0);
    expect((await store.listRecords('IBMid-a', {}))[0]).toMatchObject({ type: 'decision', detail: { decision: 'refused' } });
  });

  it('claim released when the store fails after it', async () => {
    const real = createMemoryStore();
    let fail = true;
    const flaky: Store = { ...real, appendRecord: async (e) => { if (fail) throw new StoreUnavailable(); return real.appendRecord(e); } };
    const a = app(flaky);
    expect((await post(a, { token: token(), decision: 'approve' })).status).toBe(503);
    fail = false;
    expect((await post(a, { token: token(), decision: 'approve' })).status).toBe(200);
    expect(attempts()).toBe(1);
  });

  it('a failing release still answers 503', async () => {
    const real = createMemoryStore();
    const bad: Store = { ...real, appendRecord: async () => { throw new StoreUnavailable(); }, releaseProposal: async () => { throw new StoreUnavailable(); } };
    expect((await post(app(bad), { token: token(), decision: 'approve' })).status).toBe(503);
  });
});

describe('GET /api/records', () => {
  it('returns only the caller\'s events, newest first', async () => {
    const mk = (iam_id: string, n: number) => ({ time: new Date(Date.UTC(2026, 9, 30, 1, 0, n)).toISOString(), iam_id, type: 'tool_call' as const, model: 'claude' as const, detail: { n } });
    await store.appendRecord(mk('IBMid-a', 1));
    await store.appendRecord(mk('IBMid-a', 2));
    await store.appendRecord(mk('IBMid-b', 3));
    const res = await request(app()).get('/api/records').set('Authorization', bearer());
    expect(res.status).toBe(200);
    expect(res.body.records.map((r: { detail: { n: number } }) => r.detail.n)).toEqual([2, 1]);
  });

  it('rejects a bad day and a bad limit', async () => {
    const a = app();
    expect((await request(a).get('/api/records?day=../x').set('Authorization', bearer())).status).toBe(400);
    expect((await request(a).get('/api/records?limit=0').set('Authorization', bearer())).status).toBe(400);
  });

  it('503 when the store is down', async () => {
    const down: Store = { ...createMemoryStore(), listRecords: async () => { throw new StoreUnavailable(); } };
    expect((await request(app(down)).get('/api/records').set('Authorization', bearer())).status).toBe(503);
  });
});
