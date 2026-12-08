import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadLocalConfig } from '../local/config.js';
import { makeKey, mintToken } from './iam-token-helper.js';

// Test switches: what the mocked file system and corpus do.
const fault = { chmodEperm: false, corpusBroken: false };

vi.mock('node:fs', async () => {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  const isService = (p: unknown): boolean => String(p).endsWith(`service`);
  const chmodSync = (p: fs.PathLike, mode: fs.Mode): void => {
    if (fault.chmodEperm && isService(p)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    real.chmodSync(p, mode);
  };
  const statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    const st = (real.statSync as (...a: unknown[]) => fs.Stats)(p, ...rest);
    return fault.chmodEperm && isService(p) ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: (process.getuid?.() ?? 0) + 1 }) : st;
  }) as typeof real.statSync;
  return { ...real, default: { ...real, chmodSync, statSync }, chmodSync, statSync };
});
vi.mock('../corpus/curated.js', async () => {
  const real = await vi.importActual<typeof import('../corpus/curated.js')>('../corpus/curated.js');
  return {
    ...real,
    loadCurated: (dir: string) => {
      if (fault.corpusBroken) throw new SyntaxError('Unexpected token } in JSON at position 12');
      return real.loadCurated(dir);
    },
  };
});

const key = makeKey('start-errors');
const homes: string[] = [];
afterEach(() => {
  fault.chmodEperm = false;
  fault.corpusBroken = false;
  vi.unstubAllGlobals();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

async function start() {
  const { startLocal } = await import('../local/start.js');
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-err-'));
  homes.push(h);
  vi.stubGlobal('fetch', async (_u: unknown, init: RequestInit = {}) => {
    const read = new URLSearchParams(String(init.body)).get('apikey') === 'fake-read-key-0001';
    const claims = read ? { iam_id: 'iam-ServiceId-r', sub_type: 'ServiceId', account: { bss: 'a1' } } : { iam_id: 'IBMid-u', account: { bss: 'a1' } };
    return new Response(JSON.stringify({ access_token: mintToken(key, { claims }), expiration: 9999999999 }), { status: 200 });
  });
  const config = loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' }, { home: h });
  return { run: () => startLocal(config, { open: false }), home: h };
}

describe('startLocal start failures say what is wrong', () => {
  it('names the service folder, its owner and the doctor, with the chown advice, when another user owns it', async () => {
    const s = await start();
    fault.chmodEperm = true;
    const err = await s.run().then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    const dir = path.join(s.home, 'service');
    const message = (err as Error).message;
    expect(message).toContain(dir);
    expect(message).toMatch(/owned by another user \(user ID \d+\)/);
    expect(message).toContain('aa doctor');
    expect(message).toContain(`sudo chown -R "$USER" '${dir}'`);
  });

  it('says the installed copy is damaged and how to reinstall when the curated corpus cannot be read', async () => {
    const s = await start();
    fault.corpusBroken = true;
    const err = await s.run().then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(/installed copy of aa is damaged/);
    expect((err as Error).message).toMatch(/aa update/);
    expect((err as Error).message).not.toMatch(/JSON/);
  });
});
