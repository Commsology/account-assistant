import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startLocalService } from '../local/localService.js';
import type { Express } from 'express';
import { createApp } from '../app.js';
import { createMemoryStore } from '../store/memory.js';
import { localCaller, runTokenGate } from '../local/runToken.js';
import { createServiceClient } from '../local/service.js';
import { setLogOutput } from '../logger.js';
import { makeKey, mintToken } from './iam-token-helper.js';

const realFetch = globalThis.fetch;
const key = makeKey('run-token');
const ACCOUNT = 'acct-1';
const OWNER = { iamId: 'IBMid-u', account: ACCOUNT };

/** IAM answers only a key exchange. A call to the key list would be a per-request check of the user's IAM token. */
function iam(calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
    if (url.includes('/identity/token')) {
      return new Response(JSON.stringify({ access_token: mintToken(key, { claims: { iam_id: 'IBMid-u', account: { bss: ACCOUNT } } }), expiration: 9999999999 }), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
}

const homes: string[] = [];
afterEach(() => {
  setLogOutput(undefined);
  vi.restoreAllMocks();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});
async function start(f: typeof fetch = iam()) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-tok-'));
  homes.push(h);
  return startLocalService({ home: h, owner: OWNER, secret: randomBytes(32), key: 'test-key', fetch: f });
}
const get = (url: string, authorization?: string) => realFetch(`${url}/api/records?limit=1`, authorization === undefined ? {} : { headers: { Authorization: authorization } });

describe('the per-run token on the local service', () => {
  it('refuses no token, a wrong token and a malformed header with 401, and accepts the right one', async () => {
    const svc = await start();
    try {
      expect(svc.token).toMatch(/^[0-9a-f]{64}$/);
      const refusals = [await get(svc.url), await get(svc.url, 'Bearer wrong'), await get(svc.url, 'Bearer ' + 'a'.repeat(64)), await get(svc.url, svc.token), await get(svc.url, `Basic ${svc.token}`), await get(svc.url, `Bearer ${svc.token} extra`)];
      for (const r of refusals) {
        expect(r.status).toBe(401);
        expect(((await r.json()) as { error: string }).error).toMatch(/^This service answers only to the app that started it\./);
      }
      expect((await get(svc.url, `Bearer ${svc.token}`)).status).toBe(200);
    } finally {
      await svc.close();
    }
  });

  it('does not ask IAM to verify anything per request, and refuses a real IAM token', async () => {
    const calls: string[] = [];
    const svc = await start(iam(calls));
    try {
      const iamToken = mintToken(key, { claims: { iam_id: 'IBMid-u', account: { bss: ACCOUNT } } });
      expect((await get(svc.url, `Bearer ${iamToken}`)).status).toBe(401);
      const before = calls.length;
      expect((await get(svc.url, `Bearer ${svc.token}`)).status).toBe(200);
      expect(calls.slice(before).filter((u) => u.includes('iam.cloud.ibm.com'))).toEqual([]);
    } finally {
      await svc.close();
    }
  });

  it('a token from an earlier start is refused by a later one, and each start makes a new token', async () => {
    const first = await start();
    const old = first.token;
    await first.close();
    const second = await start();
    try {
      expect(second.token).not.toBe(old);
      expect((await get(second.url, `Bearer ${old}`)).status).toBe(401);
      expect((await get(second.url, `Bearer ${second.token}`)).status).toBe(200);
    } finally {
      await second.close();
    }
  });

  it('the service client sends the token as its bearer', async () => {
    const f = iam();
    const svc = await start(f);
    try {
      const client = createServiceClient({ baseUrl: svc.url, ibmKey: 'fake-ibm-key', serviceToken: svc.token, fetch: f });
      await client.appendRecord({ type: 'command', model: 'claude', detail: { line: 'oc get pods' } });
      expect(await client.listRecords({ limit: 1 })).toHaveLength(1);
      const wrong = createServiceClient({ baseUrl: svc.url, ibmKey: 'fake-ibm-key', serviceToken: 'f'.repeat(64), fetch: f });
      await expect(wrong.listRecords({ limit: 1 })).rejects.toThrow();
    } finally {
      await svc.close();
    }
  });

  it('records carry the key owner\'s IAM ID, and the token is removed from a record that mentions it', async () => {
    const f = iam();
    const svc = await start(f);
    try {
      const client = createServiceClient({ baseUrl: svc.url, ibmKey: 'fake-ibm-key', serviceToken: svc.token, fetch: f });
      await client.appendRecord({ type: 'command', model: 'claude', detail: { line: `echo ${svc.token}` } });
      const [rec] = await client.listRecords({ limit: 1 });
      expect(rec!.iam_id).toBe(OWNER.iamId);
      expect(JSON.stringify(rec)).not.toContain(svc.token);
    } finally {
      await svc.close();
    }
  });

  it('the token is not in the log, in standard error or in any refusal body', async () => {
    const lines: string[] = [];
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((s: string | Uint8Array) => (lines.push(String(s)), true));
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => (lines.push(String(s)), true));
    const svc = await start();
    const bodies: string[] = [];
    try {
      for (const a of [undefined, 'Bearer wrong', `Bearer ${svc.token}`, `Bearer ${svc.token.slice(0, 63)}`]) bodies.push(await (await get(svc.url, a)).text());
      bodies.push(await (await realFetch(`${svc.url}/api/nothing-here`, { headers: { Authorization: `Bearer ${svc.token}` } })).text());
      bodies.push(await (await realFetch(`${svc.url}/health`)).text());
    } finally {
      await svc.close();
    }
    err.mockRestore();
    out.mockRestore();
    expect([...lines, ...bodies].filter((s) => s.includes(svc.token))).toEqual([]);
    expect(fs.readdirSync(homes[0]!, { recursive: true }).length).toBeGreaterThan(0);
    for (const f of fs.readdirSync(homes[0]!, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
      expect(fs.readFileSync(path.join(f.parentPath, f.name), 'utf-8')).not.toContain(svc.token);
    }
  });
});

describe('runTokenGate', () => {
  const token = 'a'.repeat(64);
  function run(header: () => string | undefined) {
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    runTokenGate(token)({ header: header } as never, res as never, next);
    return { next, res };
  }

  it('calls next only for the exact token', () => {
    expect(run(() => `Bearer ${token}`).next).toHaveBeenCalledTimes(1);
  });

  it('does not call next when the header is missing, shorter, longer or different', () => {
    for (const h of [undefined, '', 'Bearer ', `Bearer ${token.slice(1)}`, `Bearer ${token}b`, `Bearer ${'b'.repeat(64)}`, token]) {
      const { next, res } = run(() => h);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
    }
  });

  it('does not call next when reading the header throws', () => {
    const { next, res } = run(() => {
      throw new Error('boom');
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });
});

/** Every method and path mounted under /api, found by walking the app's router. */
function apiRoutes(app: Express): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  const walk = (stack: any[], prefix: string): void => {
    for (const l of stack) {
      if (l.route) for (const m of Object.keys(l.route.methods)) out.push({ method: m.toUpperCase(), path: prefix + String(l.route.path) });
      else if (l.handle?.stack) walk(l.handle.stack, prefix + (l.regexp.source.startsWith('^\\/api') ? '/api' : ''));
    }
  };
  walk((app as any)._router.stack, '');
  return out.filter((r) => r.path.startsWith('/api/'));
}

describe('every /api route', () => {
  const concrete = (p: string): string => p.replace(/:[A-Za-z]+/g, 'x');
  const mk = () => createApp({ store: createMemoryStore(), fetch: iam(), requestLogging: false, secret: randomBytes(32) });

  it('answers 401 without the run token (the gate)', async () => {
    const routes = apiRoutes(mk());
    expect(routes.length).toBeGreaterThan(15);
    const svc = await start();
    try {
      for (const r of routes) {
        const res = await realFetch(`${svc.url}${concrete(r.path)}`, { method: r.method, headers: { 'Content-Type': 'application/json' }, ...(r.method === 'GET' ? {} : { body: '{}' }) });
        expect([r.method, r.path, res.status]).toEqual([r.method, r.path, 401]);
      }
    } finally {
      await svc.close();
    }
  });

  it('is still refused by the caller check alone when the service is built without the gate', async () => {
    const token = 'c'.repeat(64);
    const access = { users: [OWNER.iamId.toLowerCase()], accounts: [], appAccount: ACCOUNT };
    const caller = localCaller({ owner: { iamId: OWNER.iamId, accountId: ACCOUNT }, access, runToken: token, iamToken: async () => 'iam' });
    const app = createApp({ store: createMemoryStore(), fetch: iam(), requestLogging: false, secret: randomBytes(32), access, caller });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const got: number[] = [];
      for (const r of apiRoutes(app).filter((x) => /records|autonomy|deployments|approve|tools/.test(x.path))) {
        got.push((await realFetch(`${url}${concrete(r.path)}`, { method: r.method, headers: { 'Content-Type': 'application/json' }, ...(r.method === 'GET' ? {} : { body: '{}' }) })).status);
      }
      expect(got.length).toBeGreaterThan(10);
      expect(new Set(got)).toEqual(new Set([401]));
    } finally {
      server.close();
    }
  });
});

describe('the user\'s IBM Cloud token', () => {
  it('is fetched for /api/Tools/x and /api/approve/ as for the lowercase paths', async () => {
    const iamToken = vi.fn(async () => 'iam-token-value');
    const caller = localCaller({ owner: { iamId: OWNER.iamId, accountId: ACCOUNT }, access: { users: [OWNER.iamId.toLowerCase()], accounts: [], appAccount: ACCOUNT }, runToken: 'a'.repeat(64), iamToken });
    for (const path of ['/tools/x', '/Tools/x', '/tools/x/', '/approve', '/approve/', '/APPROVE']) {
      iamToken.mockClear();
      const res = { locals: {} as Record<string, unknown>, status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();
      await caller({ path, header: () => `Bearer ${'a'.repeat(64)}` } as never, res as never, next);
      expect([path, iamToken.mock.calls.length, res.locals.token]).toEqual([path, 1, 'iam-token-value']);
    }
    iamToken.mockClear();
    await caller({ path: '/records', header: () => `Bearer ${'a'.repeat(64)}` } as never, { locals: {} } as never, vi.fn());
    expect(iamToken).not.toHaveBeenCalled();
  });

  it('is removed from a record, wherever it sits in the text, once the service has used it', async () => {
    const inner = iam();
    const issued: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const r = await inner(input, init);
      if (String(input).includes('/identity/token')) issued.push(((await r.clone().json()) as { access_token: string }).access_token);
      return r;
    }) as typeof fetch;
    const svc = await start(f);
    try {
      const auth = { Authorization: `Bearer ${svc.token}`, 'Content-Type': 'application/json' };
      // A tool call makes the service fetch the user's IBM Cloud token.
      await realFetch(`${svc.url}/api/tools/plan_deployment`, { method: 'POST', headers: auth, body: JSON.stringify({ model: 'claude', input: { entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] } }) });
      const ibmToken = issued[0]!;
      expect(ibmToken.length).toBeGreaterThan(20);
      const post = await realFetch(`${svc.url}/api/records`, { method: 'POST', headers: auth, body: JSON.stringify({ type: 'command', model: 'claude', detail: { line: `see ${ibmToken} here` } }) });
      expect(post.status).toBe(204);
      const rec = (await (await realFetch(`${svc.url}/api/records?limit=1`, { headers: auth })).json()) as { records: unknown[] };
      expect(JSON.stringify(rec)).not.toContain(ibmToken);
    } finally {
      await svc.close();
    }
  });
});
