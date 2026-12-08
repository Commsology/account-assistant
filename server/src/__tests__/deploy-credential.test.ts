import { describe, expect, it, vi } from 'vitest';
import { DEPLOY_NOT_SET_UP, createDeployerAuth } from '../deploy/credential.js';

const KEY = 'FAKE-KEY-zq7Xv9-distinctive';

function harness(opts: { iamStatus?: number; apiKey?: string | undefined } = {}) {
  let now = 1_000_000_000_000;
  const logs: string[] = [];
  const bodies: string[] = [];
  let n = 0;
  const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ''));
    if (opts.iamStatus && opts.iamStatus !== 200) return new Response(KEY, { status: opts.iamStatus });
    n += 1;
    return new Response(JSON.stringify({ access_token: `iam-${n}`, refresh_token: `refresh-${n}`, expiration: Math.floor(now / 1000) + 3600 }), { status: 200 });
  });
  const auth = createDeployerAuth({
    apiKey: 'apiKey' in opts ? opts.apiKey : KEY,
    fetch: fetchFn as unknown as typeof fetch,
    now: () => now,
    logger: { warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) },
  });
  return { auth, bodies, logs, advance: (ms: number) => (now += ms), fetchFn };
}

describe('createDeployerAuth', () => {
  it('is configured with only the user key, and gets a token and refresh token from one exchange of it', async () => {
    const auth = createDeployerAuth({ apiKey: KEY, fetch: harness().fetchFn as unknown as typeof fetch });
    expect(auth.configured()).toBe(true);
    const h = harness();
    expect(await h.auth.token()).toBe('iam-1');
    expect(await h.auth.refreshToken()).toBe('refresh-1');
    expect(h.fetchFn).toHaveBeenCalledTimes(1);
    expect(h.bodies[0]).toContain(encodeURIComponent(KEY));
  });

  it.each([undefined, '', '  '])('is not configured without a key (%j), and token() says deployments are not set up', async (apiKey) => {
    const h = harness({ apiKey });
    expect(h.auth.configured()).toBe(false);
    await expect(h.auth.token()).rejects.toThrow(DEPLOY_NOT_SET_UP);
    expect(h.fetchFn).not.toHaveBeenCalled();
  });

  it('exchanges once, then serves from cache', async () => {
    const h = harness();
    expect(await h.auth.token()).toBe('iam-1');
    expect(await h.auth.token()).toBe('iam-1');
    expect(h.fetchFn).toHaveBeenCalledTimes(1);
  });

  it('refreshes within five minutes of expiry', async () => {
    const h = harness();
    await h.auth.token();
    h.advance(3600_000 - 6 * 60_000);
    expect(await h.auth.token()).toBe('iam-1');
    h.advance(2 * 60_000);
    expect(await h.auth.token()).toBe('iam-2');
  });

  it('shares one in-flight refresh between concurrent calls', async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.auth.token(), h.auth.token()]);
    expect(a).toBe(b);
    expect(h.fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([{ iamStatus: 400 }, { iamStatus: 500 }])('never puts the key in an error or a log (%o)', async (opts) => {
    const h = harness(opts);
    const err = await h.auth.token().then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(JSON.stringify([err?.message, err?.stack, h.logs])).not.toContain(KEY);
  });

  it('apiKey returns the user key for Projects', () => {
    const h = harness();
    expect(h.auth.apiKey()).toBe(KEY);
  });
});

describe('the key reaches deployments', () => {
  it('createApp deploys only when given the user key', async () => {
    const { createApp } = await import('../app.js');
    const make = (deployKey?: string) => createApp({ fetch: vi.fn() as unknown as typeof fetch, ...(deployKey ? { deployKey } : {}) });
    expect((make(KEY).locals.deploy as { configured(): boolean }).configured()).toBe(true);
    expect((make().locals.deploy as { configured(): boolean }).configured()).toBe(false);
  });
});
