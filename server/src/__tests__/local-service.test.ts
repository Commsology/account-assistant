import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalConfig } from '../local/config.js';
import { createLocalApp } from '../local/app.js';
import { remoteStore } from '../local/remoteStore.js';
import { createServiceClient, iamTokenSource, ServiceUnavailable } from '../local/service.js';
import { readIamToken } from '../local/app.js';
import { RecordRefused, StoreUnavailable, type Store } from '../store/types.js';
import { SPOOL_DIR } from '../local/recordSpool.js';
import { stubService } from './service-stub.js';

const BASE = 'https://svc.test';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The IAM token URL plus a shared service. `serve` answers the service; every call is kept. */
function net(serve: (url: string, init: RequestInit) => Response | Promise<Response> = () => new Response(null, { status: 204 }), expiresIn = 3600) {
  const exchanges: number[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  let clock = 1_000_000;
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url.includes('/identity/token')) {
      exchanges.push(clock);
      return json(200, { access_token: `tok-${exchanges.length}`, expiration: Math.floor(clock / 1000) + expiresIn });
    }
    calls.push({ url, init });
    return serve(url, init);
  }) as unknown as typeof fetch;
  return { f, exchanges, calls, advance: (ms: number) => (clock += ms), now: () => clock };
}
const client = (n: ReturnType<typeof net>) => createServiceClient({ baseUrl: BASE, ibmKey: 'fake-ibm-key', fetch: n.f, now: n.now });
const fast = (n: ReturnType<typeof net>) => createServiceClient({ baseUrl: BASE, ibmKey: 'fake-ibm-key', fetch: n.f, now: n.now, timeoutMs: 30 });
const hang = (init: RequestInit) => new Promise<Response>((_r, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
const auth = (init: RequestInit) => (init.headers as Record<string, string>).Authorization;

describe('remoteStore', () => {
  it('appendRecord posts with a Bearer token and leaves out the user and time', async () => {
    const n = net();
    await remoteStore(client(n)).appendRecord({ time: 't', iam_id: 'IBMid-x', type: 'command', model: 'claude', detail: { line: 'a' } });
    expect(n.calls).toHaveLength(1);
    expect(n.calls[0]!.url).toBe(`${BASE}/api/records`);
    expect(n.calls[0]!.init.method).toBe('POST');
    expect(auth(n.calls[0]!.init)).toBe('Bearer tok-1');
    expect(JSON.parse(String(n.calls[0]!.init.body))).toEqual({ type: 'command', model: 'claude', detail: { line: 'a' } });
  });

  it('unreachable service throws StoreUnavailable', async () => {
    const down = net(() => {
      throw new TypeError('fetch failed');
    });
    await expect(remoteStore(client(down)).appendRecord({ time: '', iam_id: '', type: 'tool_call', model: 'bob', detail: {} })).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('a 5xx, a refusal or no token also throw StoreUnavailable: no record, no change', async () => {
    for (const status of [500, 503, 401, 403, 413, 200, 201]) {
      const s = remoteStore(client(net(() => json(status, {}))));
      await expect(s.appendRecord({ time: '', iam_id: '', type: 'decision', model: 'bob', detail: {} })).rejects.toBeInstanceOf(StoreUnavailable);
    }
    const noToken = createServiceClient({ baseUrl: BASE, ibmKey: 'k', fetch: (async () => json(400, {})) as unknown as typeof fetch });
    await expect(remoteStore(noToken).appendRecord({ time: '', iam_id: '', type: 'decision', model: 'bob', detail: {} })).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('a record the service refuses as not valid or too large is a RecordRefused, still a StoreUnavailable', async () => {
    for (const status of [400, 413]) {
      const e = await remoteStore(client(net(() => json(status, {})))).appendRecord({ time: '', iam_id: '', type: 'cost', model: 'bob', detail: {} }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RecordRefused);
      expect(e).toBeInstanceOf(StoreUnavailable);
    }
    for (const status of [500, 503, 401, 403, 408, 429]) {
      const e = await remoteStore(client(net(() => json(status, {})))).appendRecord({ time: '', iam_id: '', type: 'cost', model: 'bob', detail: {} }).catch((x: unknown) => x);
      expect(e).not.toBeInstanceOf(RecordRefused);
    }
  });

  it('a service that never answers is StoreUnavailable, and the next call works', async () => {
    let hung = true;
    const n = net((_u, init) => (hung ? hang(init) : new Response(null, { status: 204 })));
    const svc = remoteStore(fast(n));
    const rec = { time: '', iam_id: '', type: 'decision', model: 'bob', detail: {} } as const;
    await expect(svc.appendRecord(rec)).rejects.toBeInstanceOf(StoreUnavailable);
    hung = false;
    await expect(svc.appendRecord(rec)).resolves.toBeUndefined();
  });

  it('a hung IAM exchange is StoreUnavailable, is not kept, and the next call works', async () => {
    let hung = true;
    let exchanges = 0;
    const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
      if (String(input).includes('/identity/token')) {
        exchanges++;
        return hung ? hang(init) : json(200, { access_token: 'tok-ok', expiration: Math.floor(Date.now() / 1000) + 3600 });
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const svc = remoteStore(createServiceClient({ baseUrl: BASE, ibmKey: 'k', fetch: f, timeoutMs: 30 }));
    const rec = { time: '', iam_id: '', type: 'decision', model: 'bob', detail: {} } as const;
    await expect(svc.appendRecord(rec)).rejects.toBeInstanceOf(StoreUnavailable);
    hung = false;
    await expect(svc.appendRecord(rec)).resolves.toBeUndefined();
    expect(exchanges).toBe(2);
  });

  it('listRecords asks the service and unwraps the rows; a failure is StoreUnavailable', async () => {
    const rows = [{ time: 't', iam_id: 'i', type: 'command', model: 'claude', detail: {} }];
    const n = net(() => json(200, { records: rows }));
    expect(await remoteStore(client(n)).listRecords('ignored', { day: '2026-11-08', limit: 5 })).toEqual(rows);
    expect(n.calls[0]!.url).toBe(`${BASE}/api/records?day=2026-11-08&limit=5`);
    await expect(remoteStore(client(net(() => json(500, {})))).listRecords('x', {})).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('claimProposal is true once, and true again after a release', async () => {
    const s = remoteStore(client(net()));
    expect(await s.claimProposal('u', 'p1')).toBe(true);
    expect(await s.claimProposal('u', 'p1')).toBe(false);
    expect(await s.claimProposal('u', 'p2')).toBe(true);
    await s.releaseProposal('u', 'p1');
    expect(await s.claimProposal('u', 'p1')).toBe(true);
  });

  it('corpus and deployments are not here', async () => {
    const s = remoteStore(client(net()));
    await expect(s.getCorpusSnapshot()).rejects.toThrow('not on the laptop');
    await expect(s.listDeployments('u')).rejects.toThrow('not on the laptop');
    await expect(s.listEntryMarks()).rejects.toThrow('not on the laptop');
  });
});

describe('service client', () => {
  it('refreshes the service token five minutes before it expires', async () => {
    const n = net(undefined, 3600);
    const svc = client(n);
    expect(await svc.token()).toBe('tok-1');
    n.advance(3600_000 - 5 * 60_000 - 1000);
    expect(await svc.token()).toBe('tok-1');
    expect(n.exchanges).toHaveLength(1);
    n.advance(2000);
    expect(await svc.token()).toBe('tok-2');
    expect(n.exchanges).toHaveLength(2);
  });

  it('shares one exchange between calls made together', async () => {
    const n = net();
    const svc = client(n);
    await Promise.all([svc.token(), svc.token(), svc.token()]);
    expect(n.exchanges).toHaveLength(1);
  });

  it('status: ok, not_listed, unreachable', async () => {
    expect(await client(net(() => json(200, { records: [] }))).status()).toBe('ok');
    expect(await client(net(() => json(403, { code: 'not_listed' }))).status()).toBe('not_listed');
    expect(await client(net(() => json(403, {}))).status()).toBe('unreachable');
    expect(await client(net(() => json(502, {}))).status()).toBe('unreachable');
    expect(await client(net(() => Promise.reject(new TypeError('x')))).status()).toBe('unreachable');
  });

  it('callTool posts the input and model and returns result and events', async () => {
    const n = net(() => json(200, { result: { content: '{}', isError: false }, events: [{ event: 'x', data: {} }] }));
    const r = await client(n).callTool('search_corpus', { q: 'a' }, 'claude');
    expect(n.calls[0]!.url).toBe(`${BASE}/api/tools/search_corpus`);
    expect(JSON.parse(String(n.calls[0]!.init.body))).toEqual({ input: { q: 'a' }, model: 'claude' });
    expect(r.events).toHaveLength(1);
    await expect(client(net(() => Promise.reject(new TypeError('x')))).callTool('t', {}, 'bob')).rejects.toBeInstanceOf(ServiceUnavailable);
  });

  it('callTool passes the conversation and model version when it has them', async () => {
    const n = net(() => json(200, { result: { content: '{}', isError: false }, events: [] }));
    await client(n).callTool('search_corpus', { q: 'a' }, 'bob', { conversation_id: 'c1', model_version: '2.1.0' });
    expect(JSON.parse(String(n.calls[0]!.init.body))).toEqual({ input: { q: 'a' }, model: 'bob', conversation_id: 'c1', model_version: '2.1.0' });
  });

  it('callTool and approve fail on a non-2xx answer', async () => {
    await expect(client(net(() => json(500, { error: 'boom' }))).callTool('t', {}, 'bob')).rejects.toThrow('boom');
    await expect(client(net(() => json(404, {}))).callTool('t', {}, 'bob')).rejects.toThrow();
    await expect(client(net(() => json(500, { error: 'boom' }))).approve('c', 'approve')).rejects.toThrow();
    await expect(client(net(() => json(403, {}))).approve('c', 'approve')).rejects.toThrow();
  });

  it('approve posts the card and decision and returns the answer', async () => {
    const n = net(() => json(200, { ok: true }));
    expect(await client(n).approve('card-token', 'decline')).toEqual({ ok: true });
    expect(JSON.parse(String(n.calls[0]!.init.body))).toEqual({ token: 'card-token', decision: 'decline' });
  });

  it('forward passes the path with the user token, drops the browser credentials, and streams the answer', async () => {
    const n = net(() => new Response('hello', { status: 201, headers: { 'content-type': 'text/plain' } }));
    const svc = client(n);
    const app = express();
    app.use(express.json());
    app.post('/api/deployments/x', (req, res) => svc.forward(req, res));
    const r = await request(app)
      .post('/api/deployments/x?a=1')
      .set('Cookie', 'aa_session=secret')
      .set('X-AA-Session', 'secret2')
      .set('X-IBM-API-Key', 'secret3')
      .send({ k: 1 });
    expect(r.status).toBe(201);
    expect(r.text).toBe('hello');
    const c = n.calls[0]!;
    expect(c.url).toBe(`${BASE}/api/deployments/x?a=1`);
    expect(JSON.stringify(c.init.headers)).not.toMatch(/secret/);
    expect(auth(c.init)).toBe('Bearer tok-1');
    expect(JSON.parse(String(c.init.body))).toEqual({ k: 1 });
  });

  it('forward gives up on a service that never answers', async () => {
    const svc = createServiceClient({ baseUrl: BASE, ibmKey: 'k', fetch: net((_u, init) => hang(init)).f, timeoutMs: 30 });
    const app = express();
    app.get('/api/records', (req, res) => svc.forward(req, res));
    const r = await request(app).get('/api/records');
    expect(r.status).toBe(502);
  });

  it('forward says 502 when the service cannot be reached', async () => {
    const svc = client(net(() => Promise.reject(new TypeError('x'))));
    const app = express();
    app.get('/api/records', (req, res) => svc.forward(req, res));
    const r = await request(app).get('/api/records');
    expect(r.status).toBe(502);
    expect(r.body.error).toContain('could not be reached');
  });
});

describe('records and approvals on the laptop', () => {
  const PORT = 47125;
  const HOST = { Host: `127.0.0.1:${PORT}` };
  const homes: string[] = [];
  afterEach(() => {
    for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
  });
  const ibm = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'k' });
    if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
    if (url.includes('/coe/v2/accounts/acc1')) return json(200, { entity: { name: 'Acme' } });
    throw new Error(`unexpected ${url}`);
  });
  async function localApp(service = stubService()) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-svc-'));
    homes.push(home);
    const app = createLocalApp({
      config: loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' }, { home }),
      fetch: ibm as never,
      staticDir: '/nonexistent',
      chatByModel: {} as never,
      runAudit: vi.fn() as never,
      runTidy: vi.fn() as never,
      service,
      secret: randomBytes(32),
      runToken: 'fake-run-token-0000',
      newCode: () => randomBytes(32).toString('hex'),
    });
    app.locals.port = PORT;
    const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set(HOST);
    const cookie = String(first.headers['set-cookie']).split(';')[0]!;
    const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
    return { app, home, authed: (r: request.Test) => r.set(HOST).set('Cookie', cookie).set('X-AA-Session', token) };
  }

  it('a background record the service cannot take is kept under the app home, and still reported as failed', async () => {
    const service = stubService();
    vi.mocked(service.appendRecord).mockRejectedValue(new StoreUnavailable());
    const { app, home } = await localApp(service);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = app.locals.recordStore as Store;
    await expect(store.appendRecord({ time: '2026-12-04T10:00:00.000Z', iam_id: 'iam-u1', type: 'cost', model: 'claude', detail: { usd: 1, line: 'login fake-ibm-key then fake-read-key-0001' } })).rejects.toBeInstanceOf(StoreUnavailable);
    const kept = fs.readdirSync(path.join(home, SPOOL_DIR));
    expect(kept).toHaveLength(1);
    const text = fs.readFileSync(path.join(home, SPOOL_DIR, kept[0]!), 'utf8');
    expect(text).toContain('"usd":1');
    // The app passes its own key values to the spool, so they are masked even where no key rule matches them.
    expect(text).not.toContain('fake-ibm-key');
    expect(text).not.toContain('fake-read-key-0001');
    vi.mocked(console.error).mockRestore();
  });

  it('GET /api/records on the laptop returns the service\'s rows', async () => {
    const rows = [{ time: 't', iam_id: 'i', type: 'tool_call', model: 'claude', detail: { tool: 'x' } }];
    const n = net(() => json(200, { records: rows }));
    const { app, authed } = await localApp(client(n));
    const r = await authed(request(app).get('/api/records?limit=5'));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ records: rows });
    expect(n.calls[0]!.url).toBe(`${BASE}/api/records?limit=5`);
    expect(auth(n.calls[0]!.init)).toBe('Bearer tok-1');
  });

  it('/api/records needs the laptop session', async () => {
    const { app } = await localApp();
    expect((await request(app).get('/api/records').set(HOST)).status).toBe(401);
  });

  it('the session says whether the service answers', async () => {
    for (const s of ['ok', 'unreachable', 'not_listed'] as const) {
      const { app, authed } = await localApp(stubService({ status: async () => s }));
      const r = await authed(request(app).get('/api/session'));
      expect(r.body.service).toBe(s);
    }
  });
});

describe('issue 218: IAM tokens for curl', () => {
  const exchanged = () => {
    const keys: string[] = [];
    const f = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      keys.push(new URLSearchParams(String(init.body)).get('apikey') ?? '');
      return json(200, { access_token: `tok-${keys.length}`, expiration: Math.floor(Date.now() / 1000) + 3600 });
    }) as unknown as typeof fetch;
    return { f, keys };
  };

  it('iamTokenSource exchanges the key it is given, once, and keeps the token', async () => {
    const x = exchanged();
    const t = iamTokenSource('fake-some-key', x.f);
    expect(await t()).toBe('tok-1');
    expect(await t()).toBe('tok-1');
    expect(x.keys).toEqual(['fake-some-key']);
  });

  it("the token the model's curl lines get is the read key's, never the write key's", async () => {
    const x = exchanged();
    const config = loadLocalConfig({ IC_API_KEY: 'fake-write-key', IC_API_KEY_READ: 'fake-read-key' });
    await readIamToken(config, x.f)();
    expect(x.keys).toEqual(['fake-read-key']);
  });
});

describe('service client: deployment', () => {
  it("reads one of the user's deployments with the user's token; 404 is none; other failures throw", async () => {
    const n = net((url) => (url.endsWith('/d-1') ? json(200, { id: 'd-1', name: 'n' }) : url.endsWith('/d-2') ? json(404, { error: 'No such deployment.' }) : json(500, {})));
    const c = client(n);
    expect(await c.deployment('d-1')).toEqual({ id: 'd-1', name: 'n' });
    expect(n.calls[0]!.url).toBe(`${BASE}/api/deployments/d-1`);
    expect(auth(n.calls[0]!.init)).toBe('Bearer tok-1');
    expect(await c.deployment('d-2')).toBeUndefined();
    await expect(c.deployment('d-3')).rejects.toThrow();
    const down = net(() => { throw new TypeError('fetch failed'); });
    await expect(client(down).deployment('d-1')).rejects.toBeInstanceOf(ServiceUnavailable);
  });
});
