import { describe, expect, it } from 'vitest';
import { UpstreamError } from '../ibm/errors.js';
import { TokenRejectedError, verifyIamToken } from '../ibm/verifyToken.js';
import { jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const key = makeKey('k1');
const setup = (keys = [key]) => jwksFetch(() => keys);

describe('verifyIamToken', () => {
  it('a valid token gives the IAM ID and account', async () => {
    const { fetch } = setup();
    expect(await verifyIamToken(mintToken(key), { fetch })).toEqual({ iamId: 'IBMid-a', accountId: 'acc' });
  });

  it.each([
    ['bad signature', () => mintToken(key, { badSignature: true })],
    ['expired', () => mintToken(key, { claims: { exp: Math.floor(Date.now() / 1000) - 120 } })],
    ['wrong iss', () => mintToken(key, { claims: { iss: 'https://evil.example/identity' } })],
    ['alg none', () => mintToken(key, { header: { alg: 'none' }, junkSignature: true })],
    ['nbf too far ahead', () => mintToken(key, { claims: { nbf: Math.floor(Date.now() / 1000) + 90 } })],
    ['alg HS256', () => mintToken(key, { header: { alg: 'HS256' } })],
    ['missing account.bss', () => mintToken(key, { claims: { account: {} } })],
    ['missing iam_id', () => mintToken(key, { claims: { iam_id: undefined } })],
    ['not a token', () => 'abc'],
  ])('rejects %s', async (_n, make) => {
    const { fetch } = setup();
    await expect(verifyIamToken(make(), { fetch })).rejects.toBeInstanceOf(TokenRejectedError);
  });

  it('an unknown kid refetches the keys once, then rejects', async () => {
    const { fetch, state } = setup();
    let t = 1_000_000;
    const deps = { fetch, now: () => t };
    await verifyIamToken(mintToken(key, { now: t / 1000 }), deps);
    expect(state.calls).toBe(1);
    t += 11_000;
    const stranger = makeKey('k2');
    await expect(verifyIamToken(mintToken(stranger, { now: t / 1000 }), deps)).rejects.toBeInstanceOf(TokenRejectedError);
    expect(state.calls).toBe(2);
  });

  it('a new key IBM has just published is found by the refetch', async () => {
    const k2 = makeKey('k2');
    let published = [key];
    const { fetch, state } = jwksFetch(() => published);
    let t = 1_000_000;
    const deps = { fetch, now: () => t };
    await verifyIamToken(mintToken(key, { now: t / 1000 }), deps);
    published = [key, k2];
    t += 11_000;
    expect(await verifyIamToken(mintToken(k2, { now: t / 1000 }), deps)).toEqual({ iamId: 'IBMid-a', accountId: 'acc' });
    expect(state.calls).toBe(2);
  });

  it('unknown kids cannot force a refetch on every request', async () => {
    const { fetch, state } = setup();
    const t = 1_000_000;
    const deps = { fetch, now: () => t };
    for (let i = 0; i < 5; i++) await expect(verifyIamToken(mintToken(makeKey(`x${i}`), { now: t / 1000 }), deps)).rejects.toBeInstanceOf(TokenRejectedError);
    expect(state.calls).toBe(1);
  });

  it('keys are fetched once for two tokens', async () => {
    const { fetch, state } = setup();
    await verifyIamToken(mintToken(key), { fetch });
    await verifyIamToken(mintToken(key, { claims: { iam_id: 'IBMid-b' } }), { fetch });
    expect(state.calls).toBe(1);
  });

  it('keys are fetched again after an hour', async () => {
    const { fetch, state } = setup();
    let t = 1_000_000;
    const deps = { fetch, now: () => t };
    await verifyIamToken(mintToken(key, { now: t / 1000 }), deps);
    t += 3_600_001;
    await verifyIamToken(mintToken(key, { now: t / 1000 }), deps);
    expect(state.calls).toBe(2);
  });

  it('the error never holds the token', async () => {
    const { fetch } = setup();
    const bad = mintToken(key, { badSignature: true });
    const e = await verifyIamToken(bad, { fetch }).catch((x: Error) => x);
    expect(String((e as Error).message)).not.toContain(bad.split('.')[1]);
  });

  it('allows 60 seconds of clock skew on exp and nbf, and no more', async () => {
    const { fetch } = setup();
    const n = Math.floor(Date.now() / 1000);
    expect(await verifyIamToken(mintToken(key, { claims: { exp: n - 30 } }), { fetch })).toBeTruthy();
    await expect(verifyIamToken(mintToken(key, { claims: { exp: n - 90 } }), { fetch })).rejects.toBeInstanceOf(TokenRejectedError);
    expect(await verifyIamToken(mintToken(key, { claims: { nbf: n + 30 } }), { fetch })).toBeTruthy();
  });

  it('20 concurrent verifications on a cold cache make one fetch', async () => {
    const { fetch, state } = setup();
    const t = mintToken(key);
    await Promise.all(Array.from({ length: 20 }, () => verifyIamToken(t, { fetch })));
    expect(state.calls).toBe(1);
  });

  it('concurrent unknown-kid refetches share one fetch', async () => {
    const k2 = makeKey('k2');
    let published = [key];
    const { fetch, state } = jwksFetch(() => published);
    let t = 1_000_000;
    const deps = { fetch, now: () => t };
    await verifyIamToken(mintToken(key, { now: t / 1000 }), deps);
    published = [key, k2];
    t += 11_000;
    const tok = mintToken(k2, { now: t / 1000 });
    await Promise.all(Array.from({ length: 20 }, () => verifyIamToken(tok, deps)));
    expect(state.calls).toBe(2);
  });

  it('a failed refresh still verifies with the old keys, and the 10 s floor holds', async () => {
    let down = false;
    let calls = 0;
    const inner = jwksFetch(() => [key]).fetch;
    const fetch = (async (u: string) => {
      calls++;
      if (down) return new Response('x', { status: 503 });
      return inner(u);
    }) as unknown as typeof globalThis.fetch;
    let t = 1_000_000;
    const deps = { fetch, now: () => t };
    await verifyIamToken(mintToken(key, { now: t / 1000 }), deps);
    down = true;
    t += 3_600_001;
    expect(await verifyIamToken(mintToken(key, { now: t / 1000 }), deps)).toBeTruthy();
    expect(calls).toBe(2);
    // IBM still down, 5 s later: no new fetch, unknown kid is rejected, known kid still passes.
    t += 5_000;
    expect(await verifyIamToken(mintToken(key, { now: t / 1000 }), deps)).toBeTruthy();
    await expect(verifyIamToken(mintToken(makeKey('zz'), { now: t / 1000 }), deps)).rejects.toBeInstanceOf(TokenRejectedError);
    expect(calls).toBe(2);
  });

  it('old keys stop working after the stale window even when the 10 s floor skips the refresh', async () => {
    let down = false;
    const inner = jwksFetch(() => [key]).fetch;
    const fetch = (async (u: string) => (down ? new Response('x', { status: 503 }) : inner(u))) as unknown as typeof globalThis.fetch;
    let t = 1_000_000;
    const deps = { fetch, now: () => t };
    await verifyIamToken(mintToken(key, { now: t / 1000 }), deps);
    down = true;
    // A failed refresh 5 s before the window ends: old keys still pass.
    t += 2 * 3_600_000 - 5_000;
    expect(await verifyIamToken(mintToken(key, { now: t / 1000 }), deps)).toBeTruthy();
    // 6 s later the window has ended; the floor stops a refetch, but the old keys must not be used.
    t += 6_000;
    await expect(verifyIamToken(mintToken(key, { now: t / 1000 }), deps)).rejects.toBeInstanceOf(UpstreamError);
  });

  it('with no old keys a failed fetch is an upstream error', async () => {
    const fetch = (async () => new Response('x', { status: 503 })) as unknown as typeof globalThis.fetch;
    await expect(verifyIamToken(mintToken(key), { fetch })).rejects.toBeInstanceOf(UpstreamError);
  });
});
