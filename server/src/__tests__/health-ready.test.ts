import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { cachedReadiness, readiness } from '../health.js';
import { logger } from '../logger.js';

const okStore = { ping: async () => {} };

function fetchWith(iam: number, api: number): typeof fetch {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u === 'https://iam.cloud.ibm.com/identity/.well-known/openid-configuration') return new Response('{}', { status: iam });
    if (u === 'https://resource-controller.cloud.ibm.com/v2/resource_instances') return new Response('{}', { status: api });
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readiness', () => {
  it('is ready when every check passes', async () => {
    const r = await readiness({ store: okStore, fetch: fetchWith(200, 401) });
    expect(r).toEqual({ ready: true, checks: { store: 'ok', iam: 'ok', ibm_api: 'ok' } });
  });

  it('fails the store check when the store rejects', async () => {
    const r = await readiness({ store: { ping: () => Promise.reject(new Error('x')) }, fetch: fetchWith(200, 401) });
    expect(r.ready).toBe(false);
    expect(r.checks.store).toBe('failed');
  });

  it('fails the store check when the store hangs', async () => {
    vi.useFakeTimers();
    const p = readiness({ store: { ping: () => new Promise<void>(() => {}) }, fetch: fetchWith(200, 401), timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(60);
    const r = await p;
    expect(r.ready).toBe(false);
    expect(r.checks).toEqual({ store: 'failed', iam: 'ok', ibm_api: 'ok' });
  });

  it('fails the iam check on a 500', async () => {
    const r = await readiness({ store: okStore, fetch: fetchWith(500, 401) });
    expect(r.checks.iam).toBe('failed');
    expect(r.ready).toBe(false);
  });

  it('treats a 401 from the resource controller as ok', async () => {
    const r = await readiness({ store: okStore, fetch: fetchWith(200, 401) });
    expect(r.checks.ibm_api).toBe('ok');
  });

  it('fails the ibm_api check on a 503', async () => {
    const r = await readiness({ store: okStore, fetch: fetchWith(200, 503) });
    expect(r.checks.ibm_api).toBe('failed');
  });
});

describe('cachedReadiness', () => {
  function counting() {
    let pings = 0;
    let fetches = 0;
    const f = fetchWith(200, 401);
    return {
      deps: { store: { ping: async () => void pings++ }, fetch: ((...a: Parameters<typeof fetch>) => (fetches++, f(...a))) as typeof fetch },
      count: () => ({ pings, fetches }),
    };
  }

  it('uses ping and makes one set of backend calls for two calls within 10 s', async () => {
    const c = counting();
    let t = 1000;
    const check = cachedReadiness(c.deps, 10_000, () => t);
    await check();
    t += 9_000;
    await check();
    expect(c.count()).toEqual({ pings: 1, fetches: 2 });
    t += 1_500;
    await check();
    expect(c.count()).toEqual({ pings: 2, fetches: 4 });
  });

  it('shares one check between concurrent callers', async () => {
    const c = counting();
    const check = cachedReadiness(c.deps);
    const rs = await Promise.all([check(), check(), check()]);
    expect(rs.every((r) => r.ready)).toBe(true);
    expect(c.count()).toEqual({ pings: 1, fetches: 2 });
  });
});

describe('GET /health/ready', () => {
  it('returns 200 with the checks when ready', async () => {
    const res = await request(createApp({ fetch: fetchWith(200, 401) })).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { store: 'ok', iam: 'ok', ibm_api: 'ok' } });
  });

  it('returns 503 when a check fails', async () => {
    const res = await request(createApp({ fetch: fetchWith(500, 401) })).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('not_ready');
    expect(res.body.checks.iam).toBe('failed');
  });
});

describe('health line', () => {
  it('writes no health line for any caller (the hosted aa-health job is retired)', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const app = createApp({ fetch: fetchWith(500, 401) });
    await request(app).get('/health/ready');
    await request(app).get('/health/ready?from=aa-health');
    expect(info).not.toHaveBeenCalled();
  });
});

describe('cos ping', () => {
  it('lists at most one key', async () => {
    const { createCosStore } = await import('../store/cos.js');
    const urls: string[] = [];
    const store = createCosStore({
      endpoint: 'https://cos.example',
      bucket: 'b',
      credential: async () => 't',
      fetchFn: (async (u: string | URL | Request) => (urls.push(String(u)), new Response('<ListBucketResult/>', { status: 200 }))) as typeof fetch,
    });
    await store.ping();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('max-keys=1');
  });
});
