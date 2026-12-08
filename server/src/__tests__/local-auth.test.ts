import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalConfig } from '../local/config.js';
import { createLocalApp, type LocalAppDeps } from '../local/app.js';
import { accessLists, isAllowed } from '../access.js';
import { startLocal } from '../local/start.js';
import { stubService } from './service-stub.js';

const PORT = 47123;
const RUN_TOKEN = 'fake-run-token-0000';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
  if (url.includes('/coe/v2/accounts/acc1')) return json(200, { entity: { name: 'Acme Prod' } });
  throw new Error(`unexpected ${url}`);
});

const homes: string[] = [];
function home(): string {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-auth-'));
  homes.push(h);
  return h;
}
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function deps(): LocalAppDeps {
  return {
    config: loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' }, { home: home() }),
    fetch: ibmFetch as never,
    staticDir: '/nonexistent',
    chatByModel: {} as never,
    runAudit: vi.fn() as never,
    runTidy: vi.fn() as never,
    service: stubService(),
    secret: randomBytes(32),
    runToken: RUN_TOKEN,
    newCode: () => randomBytes(32).toString('hex'),
  };
}

function setup() {
  const app = createLocalApp(deps());
  app.locals.port = PORT;
  return { app, code: () => app.locals.code as string };
}
const HOST = { Host: `127.0.0.1:${PORT}` };

describe('local auth', () => {
  it('api without a session is 401', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/session').set(HOST)).status).toBe(401);
  });

  it('the one-time code sets a session cookie and is used once', async () => {
    const { app, code } = setup();
    const c = code();
    const first = await request(app).get(`/auth?code=${c}`).set(HOST);
    expect(first.status).toBe(302);
    expect(first.headers.location).toBe('/');
    const cookie = String(first.headers['set-cookie']);
    expect(cookie).toContain('aa_session=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
    const second = await request(app).get(`/auth?code=${c}`).set(HOST);
    expect(second.status).toBe(401);
    const session = cookie.split(';')[0]!;
    const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', session)).body.token as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const ok = await request(app).get('/api/session').set(HOST).set('Cookie', session).set('X-AA-Session', token);
    expect(ok.status).toBe(200);
  });

  it('the cookie alone does not open /api; the token must be the one for that session', async () => {
    const { app } = setup();
    const login = async () => {
      const c = app.locals.newCode() as string;
      const res = await request(app).get(`/auth?code=${c}`).set(HOST);
      const cookie = String(res.headers['set-cookie']).split(';')[0]!;
      const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
      return { cookie, token };
    };
    const a = await login();
    const b = await login();
    const get = (cookie: string, token?: string) => {
      const r = request(app).get('/api/session').set(HOST).set('Cookie', cookie);
      return token ? r.set('X-AA-Session', token) : r;
    };
    expect((await get(a.cookie)).status).toBe(401);
    expect((await get(a.cookie, b.token)).status).toBe(401);
    expect((await get(a.cookie, 'x')).status).toBe(401);
    expect((await get(a.cookie, a.token)).status).toBe(200);
    // The token is handed out once per login.
    expect((await request(app).post('/auth/token').set(HOST).set('Cookie', a.cookie)).status).toBe(401);
    expect((await request(app).post('/auth/token').set(HOST)).status).toBe(401);
  });

  it('a wrong code is 401 and a code is not valid after 10 minutes', async () => {
    const { app, code } = setup();
    expect((await request(app).get('/auth?code=nope').set(HOST)).status).toBe(401);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const c = code();
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
      expect((await request(app).get(`/auth?code=${c}`).set(HOST)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a wrong Host header is 403', async () => {
    const { app } = setup();
    const bearer = `Bearer ${RUN_TOKEN}`;
    expect((await request(app).get('/api/session').set('Host', `evil.example:${PORT}`).set('Authorization', bearer)).status).toBe(403);
    expect((await request(app).get('/api/session').set('Host', `127.0.0.1:${PORT}`).set('Authorization', bearer)).status).toBe(200);
    expect((await request(app).get('/api/session').set('Host', `localhost:${PORT}`).set('Authorization', bearer)).status).toBe(200);
  });

  it('a POST from another Origin is 403', async () => {
    const { app } = setup();
    const bearer = `Bearer ${RUN_TOKEN}`;
    const post = (origin: string) =>
      request(app).post('/api/nothing').set(HOST).set('Authorization', bearer).set('Origin', origin).send({});
    expect((await post('https://evil.example')).status).toBe(403);
    expect((await post(`http://127.0.0.1:${PORT}`)).status).not.toBe(403);
  });

  it('the run token works for the CLI', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/session').set(HOST).set('Authorization', `Bearer ${RUN_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body.accountName).toBe('Acme Prod');
    expect(res.body.identity.iamId).toBe('iam-u1');
    expect((await request(app).get('/api/session').set(HOST).set('Authorization', 'Bearer wrong')).status).toBe(401);
  });

  it('a key header from the caller is never used', async () => {
    const { app } = setup();
    ibmFetch.mockClear();
    await request(app).get('/api/session').set(HOST).set('Authorization', `Bearer ${RUN_TOKEN}`).set('X-IBM-API-Key', 'caller-key');
    expect(JSON.stringify(ibmFetch.mock.calls)).not.toContain('caller-key');
  });

  it('the page needs a session too', async () => {
    const { app } = setup();
    expect((await request(app).get('/').set(HOST)).status).toBe(401);
  });

  it('binds to 127.0.0.1 only', async () => {
    const config = loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' }, { home: home() });
    // startLocal checks who each key is (issue 218): IAM answers with a service ID for the read key and a user for the other.
    const jwt = (c: object) => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;
    vi.stubGlobal('fetch', async (_u: unknown, init: RequestInit = {}) => {
      const read = new URLSearchParams(String(init.body)).get('apikey') === 'fake-read-key-0001';
      const claims = read ? { iam_id: 'iam-ServiceId-r', sub_type: 'ServiceId', account: { bss: 'a1' } } : { iam_id: 'IBMid-u', account: { bss: 'a1' } };
      return new Response(JSON.stringify({ access_token: jwt(claims), expiration: 9999999999 }), { status: 200 });
    });
    const local = await startLocal(config, { open: false });
    vi.unstubAllGlobals();
    try {
      expect(local.url.startsWith('http://127.0.0.1:')).toBe(true);
      expect(local.url).toContain(`:${local.port}/`);
      expect(local.newCodeUrl()).not.toBe(local.url);
    } finally {
      await local.close();
    }
  });

  it('every path except /auth is guarded, whatever the case or encoding', async () => {
    const { app } = setup();
    for (const p of ['/API/session', '/API/health', '/Api/chat', '//api/session', '/api/../api/session', '/%61pi/session', '/api/session/', '/anything', '/assets/x.js']) {
      const res = await request(app).get(p).set(HOST);
      expect([p, res.status]).toEqual([p, 401]);
    }
    const post = await request(app).post('/Api/chat').set(HOST).send({});
    expect(post.status).toBe(401);
  });

  it('/auth takes only GET and HEAD', async () => {
    const { app, code } = setup();
    const c = code();
    expect((await request(app).post(`/auth?code=${c}`).set(HOST)).status).toBe(405);
    expect((await request(app).put(`/auth?code=${c}`).set(HOST)).status).toBe(405);
    expect((await request(app).get(`/auth?code=${c}`).set(HOST)).status).toBe(302);
  });

  it('a POST with Origin null is 403', async () => {
    const { app } = setup();
    const res = await request(app).post('/api/nothing').set(HOST).set('Authorization', `Bearer ${RUN_TOKEN}`).set('Origin', 'null').send({});
    expect(res.status).toBe(403);
  });

  it('a session ends after 12 hours, and old entries are dropped', async () => {
    const { app, code } = setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const login = await request(app).get(`/auth?code=${code()}`).set(HOST);
      const session = String(login.headers['set-cookie']).split(';')[0]!;
      const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', session)).body.token as string;
      const get = () => request(app).get('/api/session').set(HOST).set('Cookie', session).set('X-AA-Session', token);
      vi.setSystemTime(Date.now() + 12 * 3600_000 - 1000);
      expect((await get()).status).toBe(200);
      vi.setSystemTime(Date.now() + 2000);
      expect((await get()).status).toBe(401);
      expect(app.locals.authSize()).toEqual({ sessions: 0, codes: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('the shared service access list is never open', () => {
    const lists = accessLists({ AA_ALLOWED_USERS: 'open', AA_ALLOWED_ACCOUNTS: 'true', AA_OPEN: '1', open: 'true' } as never);
    expect(Object.getOwnPropertySymbols(lists)).toEqual([]);
    expect(Object.keys(lists).sort()).toEqual(['accounts', 'appAccount', 'users']);
    expect(isAllowed({ iamId: 'x', accountId: 'other' }, accessLists({}))).toBe(false);
  });
});
