import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalConfig } from '../local/config.js';
import { startLocal } from '../local/start.js';
import { startLocalService } from '../local/localService.js';
import { createServiceClient } from '../local/service.js';
import type { Store } from '../store/types.js';
import { KINDS } from '../changes/kinds.js';
import { signProposal } from '../changes/proposal.js';
import { makeKey, mintToken } from './iam-token-helper.js';
import { logger } from '../logger.js';

// The real laptop app, kept so the test can write a record through it.
let laptopApp: { locals: Record<string, unknown> } | undefined;
vi.mock('../local/app.js', async () => {
  const real = await vi.importActual<typeof import('../local/app.js')>('../local/app.js');
  return {
    ...real,
    createLocalApp: (deps: Parameters<typeof real.createLocalApp>[0]) => (laptopApp = real.createLocalApp(deps)),
  };
});

const realFetch = globalThis.fetch;
const key = makeKey('local-test');
const ACCOUNT = 'acct-1';
const OWNER = { iamId: 'IBMid-u', account: ACCOUNT };

/** IAM answers: the key list, and a token for each key. Anything else is an outbound call that was not expected. */
function iam(calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
    if (url === 'https://iam.cloud.ibm.com/identity/keys') return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
    if (url.includes('/identity/token')) {
      const read = new URLSearchParams(String(init.body)).get('apikey') === 'fake-read-key-0001';
      const claims = read ? { iam_id: 'iam-ServiceId-r', sub_type: 'ServiceId', account: { bss: ACCOUNT } } : { iam_id: 'IBMid-u', account: { bss: ACCOUNT } };
      return new Response(JSON.stringify({ access_token: mintToken(key, { claims }), expiration: 9999999999 }), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
}

const homes: string[] = [];
function home(): string {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-svc-'));
  homes.push(h);
  return h;
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const files = (dir: string): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : [];

describe('startLocalService', () => {
  it('listens on 127.0.0.1, keeps records under <home>/service/records, and checks the run token', async () => {
    const h = home();
    const f = iam();
    const svc = await startLocalService({ home: h, owner: OWNER, secret: randomBytes(32), key: 'test-key', fetch: f });
    try {
      expect(svc.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const client = createServiceClient({ baseUrl: svc.url, ibmKey: 'fake-ibm-key', serviceToken: svc.token, fetch: f });
      await client.appendRecord({ type: 'command', model: 'claude', detail: { line: 'oc get pods' } });
      expect(files(path.join(h, 'service', 'records')).length).toBe(1);
      expect(await client.listRecords({ limit: 1 })).toHaveLength(1);
      const noToken = await realFetch(`${svc.url}/api/records?limit=1`);
      expect(noToken.status).toBe(401);
    } finally {
      await svc.close();
    }
  });

  it('searches the shipped corpus with no network, and a failed refresh is only a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = iam();
    const svc = await startLocalService({ home: home(), owner: OWNER, secret: randomBytes(32), key: 'test-key', fetch: f });
    try {
      const status = (await (await realFetch(`${svc.url}/api/corpus/status`, { headers: { Authorization: `Bearer ${svc.token}` } })).json()) as { parts: { part: string; count: number | null; last_error: string | null }[] };
      expect(status.parts.find((p) => p.part === 'curated')!.count).toBeGreaterThan(0);
      await vi.waitFor(async () => {
        const again = (await (await realFetch(`${svc.url}/api/corpus/status`, { headers: { Authorization: `Bearer ${svc.token}` } })).json()) as typeof status;
        expect(again.parts.find((p) => p.part === 'catalog')!.last_error).not.toBeNull();
      });
      expect(warn).toHaveBeenCalled();
    } finally {
      await svc.close();
    }
  });

  it('a card signed in one run is refused in the next run', async () => {
    const h = home();
    const f = iam();
    const card = (secret: Buffer, id: string): string =>
      signProposal(
        { id, model: 'claude', kind: 'deploy_package', resource_id: 'd-1', resource_crn: '', resource_name: 'App', region: 'eu-de', account_id: ACCOUNT, iam_id: 'IBMid-u', params: {}, risk: KINDS.deploy_package.risk, summary: 's', exp: Date.now() + 60_000 },
        secret,
      );
    const firstSecret = randomBytes(32);
    const first = await startLocalService({ home: h, owner: OWNER, secret: firstSecret, key: 'test-key', fetch: f });
    await first.close();
    const secondSecret = randomBytes(32);
    const second = await startLocalService({ home: h, owner: OWNER, secret: secondSecret, key: 'test-key', fetch: f });
    try {
      const client = createServiceClient({ baseUrl: second.url, ibmKey: 'fake-ibm-key', serviceToken: second.token, fetch: f });
      await expect(client.approve(card(firstSecret, 'p-old'), 'decline')).rejects.toThrow(/signature/);
      expect(await client.approve(card(secondSecret, 'p-new'), 'decline')).toMatchObject({ declined: true });
    } finally {
      await second.close();
    }
  });
});

describe('local service caller', () => {
  it('answers 401 in plain words to any IAM token, even the key owner\'s own: only the run token gets in', async () => {
    const f = iam();
    const svc = await startLocalService({ home: home(), owner: OWNER, secret: randomBytes(32), key: 'test-key', fetch: f });
    try {
      const get = (claims: Record<string, unknown>) => realFetch(`${svc.url}/api/records?limit=1`, { headers: { Authorization: `Bearer ${mintToken(key, { claims })}` } });
      const otherUser = await get({ iam_id: 'IBMid-someone-else', account: { bss: ACCOUNT } });
      expect(otherUser.status).toBe(401);
      expect(((await otherUser.json()) as { error: string }).error).toMatch(/answers only to the app that started it/);
      expect((await get({ iam_id: 'IBMid-u', account: { bss: 'another-account' } })).status).toBe(401);
      expect((await get({ iam_id: 'IBMid-u', account: { bss: ACCOUNT } })).status).toBe(401);
      const own = await realFetch(`${svc.url}/api/records?limit=1`, { headers: { Authorization: `Bearer ${svc.token}` } });
      expect(own.status).toBe(200);
    } finally {
      await svc.close();
    }
  });
});

describe('startLocal', () => {
  it('starts the service, points the client at it, and calls no Code Engine address', async () => {
    const h = home();
    const calls: string[] = [];
    vi.stubGlobal('fetch', iam(calls));
    const config = loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' }, { home: h });
    expect(config.serviceUrl).toBeUndefined();
    let serviceOrigin = '';
    const local = await startLocal(config, { open: false });
    try {
      const host = { Host: `127.0.0.1:${local.port}` };
      const login = await realFetch(local.url, { redirect: 'manual', headers: host });
      const cookie = String(login.headers.get('set-cookie')).split(';')[0]!;
      const tok = await realFetch(`http://127.0.0.1:${local.port}/auth/token`, { method: 'POST', headers: { ...host, Cookie: cookie } });
      const session = ((await tok.json()) as { token: string }).token;
      const res = await realFetch(`http://127.0.0.1:${local.port}/api/records?limit=1`, { headers: { ...host, Cookie: cookie, 'X-AA-Session': session } });
      expect(res.status).toBe(200);
      const store = laptopApp!.locals.recordStore as Store;
      await store.appendRecord({ time: new Date().toISOString(), iam_id: 'IBMid-u', type: 'decision', model: 'claude', detail: { line: 'oc get pods' } });
      expect(files(path.join(h, 'service', 'records')).length).toBe(1);
      expect(calls.filter((u) => u.includes('codeengine'))).toEqual([]);
      const serviceUrl = calls.find((u) => u.startsWith('http://127.0.0.1:') && !u.startsWith(`http://127.0.0.1:${local.port}/`))!;
      serviceOrigin = new URL(serviceUrl).origin;
    } finally {
      await local.close();
    }
    await expect(realFetch(`http://127.0.0.1:${local.port}/health`)).rejects.toThrow();
    await expect(realFetch(`${serviceOrigin}/health`)).rejects.toThrow();
  });
});

describe('local service output', () => {
  it('writes nothing to stdout for an API request, and logs no request line on the laptop', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => (out.push(String(c)), true));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => (err.push(String(c)), true));
    const f = iam();
    const svc = await startLocalService({ home: home(), owner: OWNER, secret: randomBytes(32), key: 'test-key', fetch: f });
    try {
      expect((await realFetch(`${svc.url}/api/records?limit=1`)).status).toBe(401);
      logger.warn('probe');
      expect(out.join('')).not.toContain('"msg"');
      expect(err.join('')).toContain('"msg":"probe"');
      expect(err.join('')).not.toContain('"msg":"request"');
    } finally {
      await svc.close();
      stdout.mockRestore();
      stderr.mockRestore();
    }
    const after: string[] = [];
    const again = vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => (after.push(String(c)), true));
    logger.info('hosted');
    again.mockRestore();
    expect(after.join('')).toContain('"msg":"hosted"');
  });
});
