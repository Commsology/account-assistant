// GET /api/session on the laptop: how the app's own key is looked up, and what it says when that fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';
import { stubService } from './service-stub.js';

const PORT = 47133;
const HOST = { Host: `127.0.0.1:${PORT}` };
const KEY = 'fake-ibm-key-for-session-tests';
const READ_KEY = 'fake-read-key-for-session-tests';
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function stub(opts: { details?: Response; token?: Response; account?: Response; readToken?: Response } = {}) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/v1/apikeys/details')) return opts.details ?? json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'k' });
    if (url.includes('/identity/token') && new URLSearchParams(String(init?.body)).get('apikey') === READ_KEY) {
      return opts.readToken ?? json(200, { access_token: jwt({ iam_id: 'iam-ServiceId-r1', name: 'aa-reader', sub_type: 'ServiceId', account: { bss: 'acc1' } }) });
    }
    if (url.includes('/identity/token')) return opts.token ?? json(200, { access_token: 'tok-123' });
    if (url === 'https://accounts.cloud.ibm.com/coe/v2/accounts/acc1') return opts.account ?? json(200, { entity: { name: 'Acme Prod' } });
    throw new Error(`unexpected ${url}`);
  });
}

async function session(f: ReturnType<typeof stub>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-session-'));
  homes.push(home);
  const app = createLocalApp({
    config: loadLocalConfig({ IC_API_KEY: KEY, IC_API_KEY_READ: READ_KEY, ANTHROPIC_API_KEY: 'fake-ant-key' }, { home }),
    fetch: f as never,
    staticDir: '/nonexistent',
    chatByModel: {} as never,
    runAudit: vi.fn() as never,
    runTidy: vi.fn() as never,
    service: stubService(),
    secret: randomBytes(32),
    runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
  });
  app.locals.port = PORT;
  const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set(HOST);
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
  return request(app).get('/api/session').set(HOST).set('Cookie', cookie).set('X-AA-Session', token);
}

describe('GET /api/session: the app\'s own key', () => {
  it('returns identity and account name, looked up with the configured key', async () => {
    const f = stub();
    const res = await session(f);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ identity: { iamId: 'iam-u1', accountId: 'acc1', keyName: 'k' }, accountName: 'Acme Prod' });
    const det = f.mock.calls.find((c) => String(c[0]).includes('/v1/apikeys/details'))! as unknown as [string, RequestInit];
    const dh = det[1].headers as Record<string, string>;
    expect(dh['IAM-Apikey']).toBe(KEY);
    expect(dh.Authorization).toBe('Bearer tok-123');
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it("names the read identity the model's commands use (issue 218), never a key", async () => {
    const res = await session(stub());
    expect(res.status).toBe(200);
    expect(res.body.read_identity).toEqual({ key: 'IC_API_KEY_READ', iam_id: 'iam-ServiceId-r1', name: 'aa-reader', service_id: true });
    expect(JSON.stringify(res.body)).not.toContain(READ_KEY);
  });

  it('a read key IBM Cloud does not accept is a 401 that names IC_API_KEY_READ', async () => {
    const res = await session(stub({ readToken: json(400, {}) }));
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/IC_API_KEY_READ/);
  });

  it('falls back to the account id when entity.name is missing', async () => {
    const res = await session(stub({ account: json(200, { entity: {} }) }));
    expect(res.status).toBe(200);
    expect(res.body.accountName).toBe('acc1');
  });

  it('maps a token-exchange 400 to 401 "That IBM Cloud key was not accepted."', async () => {
    const res = await session(stub({ token: json(400, {}) }));
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'That IBM Cloud key was not accepted.' });
  });

  it.each([400, 401])('maps an IAM %i to 401 "That IBM Cloud key was not accepted."', async (status) => {
    const res = await session(stub({ details: json(status, { errorMessage: 'secret' }) }));
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'That IBM Cloud key was not accepted.' });
  });

  it('maps another upstream failure to 502 without leaking the body or the key', async () => {
    const res = await session(stub({ details: json(500, { detail: 'secret-body' }) }));
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toMatch(/secret-body/);
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });
});

describe('issue 244: the app shares its conversation lock through its home', () => {
  it('makes the lock folder under the app home, private to the user', async () => {
    await session(stub());
    const home = homes[homes.length - 1]!;
    const st = fs.lstatSync(path.join(home, 'locks'));
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o077).toBe(0);
  });
});
