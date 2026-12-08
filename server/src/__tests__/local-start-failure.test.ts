import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalConfig } from '../local/config.js';
import { makeKey, mintToken } from './iam-token-helper.js';

const started: string[] = [];
vi.mock('../local/app.js', () => ({
  createLocalApp: () => {
    throw new Error('app could not be built');
  },
}));
vi.mock('../local/localService.js', async () => {
  const real = await vi.importActual<typeof import('../local/localService.js')>('../local/localService.js');
  return {
    startLocalService: async (opts: Parameters<typeof real.startLocalService>[0]) => {
      const svc = await real.startLocalService(opts);
      started.push(svc.url);
      return svc;
    },
  };
});

const key = makeKey('fail-test');
const homes: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

describe('startLocal when the app cannot be built', () => {
  it('closes the local service it started before rethrowing', async () => {
    const { startLocal } = await import('../local/start.js');
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-fail-'));
    homes.push(h);
    vi.stubGlobal('fetch', async (_u: unknown, init: RequestInit = {}) => {
      const read = new URLSearchParams(String(init.body)).get('apikey') === 'fake-read-key-0001';
      const claims = read ? { iam_id: 'iam-ServiceId-r', sub_type: 'ServiceId', account: { bss: 'a1' } } : { iam_id: 'IBMid-u', account: { bss: 'a1' } };
      return new Response(JSON.stringify({ access_token: mintToken(key, { claims }), expiration: 9999999999 }), { status: 200 });
    });
    const config = loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' }, { home: h });
    await expect(startLocal(config, { open: false })).rejects.toThrow('app could not be built');
    expect(started).toHaveLength(1);
    vi.unstubAllGlobals();
    await expect(fetch(`${started[0]}/health`)).rejects.toThrow();
  });
});
