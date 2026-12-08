import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';
import { callerRedact, requireCaller } from '../middleware/caller.js';
import { IbmClient } from '../ibm/client.js';
import { KeyRejectedError } from '../ibm/errors.js';
import { signProposal, type Proposal } from '../changes/proposal.js';
import { KINDS } from '../changes/kinds.js';
import { createMemoryStore } from '../store/memory.js';
import type { AccessLists } from '../access.js';
import type { DeployService } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';

const key = makeKey('k1');
const access = (over: Partial<AccessLists> = {}): AccessLists => ({ users: [], accounts: [], appAccount: 'acc', ...over });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function netWith(seen: { url: string; auth?: string }[] = []) {
  const jwks = jwksFetch(() => [key]);
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === KEYS_URL) return jwks.fetch(url);
    seen.push({ url, auth: (init.headers as Record<string, string> | undefined)?.Authorization });
    if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
    if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'IBMid-k', account_id: 'acc', name: 'k' });
    return json(200, {});
  }) as unknown as typeof fetch;
  return fn;
}

function gate(a: AccessLists) {
  const app = express();
  app.get('/who', requireCaller({ fetch: netWith(), access: a }), (_req, res) =>
    res.json({ id: res.locals.identity, hasToken: typeof res.locals.token === 'string' }),
  );
  return app;
}

describe('requireCaller', () => {
  it('a listed caller passes, with the identity from the token', async () => {
    const r = await request(gate(access())).get('/who').set('Authorization', `Bearer ${mintToken(key)}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: { iamId: 'IBMid-a', accountId: 'acc' }, hasToken: true });
  });
  it('an unlisted caller is 403 not_listed', async () => {
    const r = await request(gate(access({ appAccount: 'other' }))).get('/who').set('Authorization', `Bearer ${mintToken(key)}`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('not_listed');
  });
  it('the account is the token\'s, not anything the caller sends', async () => {
    const r = await request(gate(access({ accounts: ['acc'], appAccount: undefined }))).get('/who')
      .set('Authorization', `Bearer ${mintToken(key, { claims: { account: { bss: 'zzz' } } })}`)
      .set('X-Account-Id', 'acc');
    expect(r.status).toBe(403);
  });
  it('a token that does not verify is 401, and the reply does not hold it', async () => {
    const bad = mintToken(key, { badSignature: true });
    const r = await request(gate(access())).get('/who').set('Authorization', `Bearer ${bad}`);
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).not.toContain(bad);
  });
  it('an Authorization header that is not Bearer is 401, not a fall back to the key', async () => {
    const r = await request(gate(access())).get('/who').set('Authorization', 'Basic abc').set('X-IBM-API-Key', 'key-a');
    expect(r.status).toBe(401);
  });
  it('a bad token is 401 even when a key is also sent', async () => {
    const r = await request(gate(access())).get('/who').set('Authorization', `Bearer ${mintToken(key, { badSignature: true })}`).set('X-IBM-API-Key', 'key-a');
    expect(r.status).toBe(401);
  });
  it('with no Authorization header the X-IBM-API-Key path is gone: 401, and no key is looked up', async () => {
    const seen: { url: string }[] = [];
    const app = express();
    app.get('/who', requireCaller({ fetch: netWith(seen), access: access() }), (_req, res) => res.json({}));
    const r = await request(app).get('/who').set('X-IBM-API-Key', 'key-a');
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: 'Sign in again: the token is missing or not valid.' });
    expect(seen).toEqual([]);
  });
  it('with neither it is 401', async () => {
    expect((await request(gate(access())).get('/who')).status).toBe(401);
  });
  it('never logs the token', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const bad = mintToken(key, { badSignature: true });
    const good = mintToken(key);
    await request(gate(access())).get('/who').set('Authorization', `Bearer ${bad}`);
    await request(gate(access())).get('/who').set('Authorization', `Bearer ${good}`);
    const logged = spies.flatMap((s) => s.mock.calls).map((c) => c.map(String).join(' ')).join('\n');
    spies.forEach((s) => s.mockRestore());
    expect(logged).not.toContain(bad.split('.')[2]);
    expect(logged).not.toContain(good.split('.')[2]);
  });
});

const dep: Deployment = {
  id: 'd-1', iam_id: 'IBMid-a', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'rg', inputs: {}, state: 'validated', config_version: 2, sdd: [],
} as unknown as Deployment;

describe('routes with a Bearer token', () => {
  it('GET /api/deployments answers for that user', async () => {
    const store = createMemoryStore();
    await store.putDeployment(dep);
    await store.putDeployment({ ...dep, id: 'd-2', iam_id: 'IBMid-b' });
    const corpus = { ready: async () => undefined, get: () => undefined };
    const app = createApp({ staticDir: '/nonexistent', fetch: netWith(), store, secret: Buffer.alloc(32, 5), access: access(), corpus: corpus as never, deploy: { get: async () => undefined, listLive: async (iam: string) => store.listDeployments(iam) } as unknown as DeployService });
    const r = await request(app).get('/api/deployments').set('Authorization', `Bearer ${mintToken(key)}`);
    expect(r.status).toBe(200);
    expect(r.body.deployments.map((d: { id: string }) => d.id)).toEqual(['d-1']);
  });

  it('POST /api/approve approves a deploy card, and the rights check carries the user\'s token', async () => {
    const secret = Buffer.alloc(32, 5);
    const seen: { url: string; auth?: string }[] = [];
    const net = netWith(seen);
    const store = createMemoryStore();
    const seenByRefusal: string[] = [];
    const deploy = {
      get: async () => ({ engine: 'custom' }),
      createRefusal: async (ctx: { client: IbmClient }) => {
        await ctx.client.get('https://us-south.iaas.cloud.ibm.com/v1/vpcs');
        seenByRefusal.push('called');
        return 'stopped for the test';
      },
    } as unknown as DeployService;
    const card: Proposal = {
      id: 'p-1', model: 'bob', kind: 'deploy_package', resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
      account_id: 'acc', iam_id: 'IBMid-a', params: { deployment_id: 'd-1', sdd_version: 1, config_version: 2 },
      risk: KINDS.deploy_package.risk, summary: 's', exp: Date.now() + 60_000,
    };
    const app = createApp({ staticDir: '/nonexistent', fetch: net, store, secret, access: access(), deploy });
    const bearer = mintToken(key);
    const r = await request(app).post('/api/approve').set('Authorization', `Bearer ${bearer}`).send({ token: signProposal(card, secret), decision: 'approve' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: false, reason: 'stopped for the test' });
    expect(seenByRefusal).toEqual(['called']);
    const call = seen.find((s) => s.url.endsWith('/v1/vpcs'));
    expect(call?.auth).toBe(`Bearer ${bearer}`);
    expect(seen.some((s) => s.url.includes('/identity/token'))).toBe(false);
    // The record of the decision must not hold the token.
    const records = JSON.stringify(await store.listRecords('IBMid-a', {}));
    expect(records).not.toContain(bearer);
  });
});

describe('a read-only service ID token alone (issue 243)', () => {
  const READ = 'iam-ServiceId-1234abcd-0000-4000-8000-000000000001';
  const readBearer = () => `Bearer ${mintToken(key, { claims: { iam_id: READ, sub_type: 'ServiceId' } })}`;
  const app = () => createApp({ staticDir: '/nonexistent', fetch: netWith(), store: createMemoryStore(), secret: Buffer.alloc(32, 5), access: access({ accounts: ['acc'] }), corpus: { ready: async () => undefined, get: () => undefined } as never, deploy: { get: async () => undefined, listLive: async () => [] } as unknown as DeployService });
  it('cannot approve, write records, plan or propose, even with its account on the list', async () => {
    const a = app();
    const calls = [
      request(a).post('/api/approve').set('Authorization', readBearer()).send({ token: 'x', decision: 'approve' }),
      request(a).post('/api/records').set('Authorization', readBearer()).send({ type: 'tool_call', model: 'claude', detail: {} }),
      request(a).post('/api/tools/plan_deployment').set('Authorization', readBearer()).send({ input: {}, model: 'claude' }),
      request(a).post('/api/tools/propose_deployment').set('Authorization', readBearer()).send({ input: {}, model: 'claude' }),
      request(a).post('/api/tools/search_corpus').set('Authorization', readBearer()).send({ input: { query: 'x' }, model: 'claude' }),
    ];
    for (const r of await Promise.all(calls)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('not_listed');
    }
  });
});

describe('callerRedact', () => {
  it('throws when the caller was not checked, so has no token', () => {
    expect(() => callerRedact({ locals: {} } as never)).toThrow();
  });
});

describe('IbmClient.withToken', () => {
  it('allows 60 seconds of clock skew on exp', async () => {
    const ok = mintToken(key, { claims: { exp: Math.floor(Date.now() / 1000) - 30 } });
    await expect(IbmClient.withToken(ok, netWith()).get('https://us-south.iaas.cloud.ibm.com/v1/vpcs')).resolves.toBeTruthy();
  });
  it('sends that token and never calls the IAM token URL', async () => {
    const seen: { url: string; auth?: string }[] = [];
    const token = mintToken(key);
    const c = IbmClient.withToken(token, netWith(seen));
    await c.get('https://us-south.iaas.cloud.ibm.com/v1/vpcs');
    expect(seen).toEqual([{ url: 'https://us-south.iaas.cloud.ibm.com/v1/vpcs', auth: `Bearer ${token}` }]);
    expect(await c.accountId()).toBe('acc');
  });
  it('throws KeyRejectedError once the token has expired', async () => {
    const old = mintToken(key, { claims: { exp: Math.floor(Date.now() / 1000) - 90 } });
    const seen: { url: string }[] = [];
    await expect(IbmClient.withToken(old, netWith(seen)).get('https://us-south.iaas.cloud.ibm.com/v1/vpcs')).rejects.toBeInstanceOf(KeyRejectedError);
    expect(seen).toEqual([]);
  });
});
