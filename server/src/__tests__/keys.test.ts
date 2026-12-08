import { describe, expect, it, vi } from 'vitest';
import { getIdentity } from '../ibm/identity.js';
import { KeyRejectedError, UpstreamError } from '../ibm/errors.js';

describe('getIdentity', () => {
  it('sends the key in IAM-Apikey and maps iam_id, account_id, name', async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ iam_id: 'iam-u1', account_id: 'acc1', name: 'my-key', extra: 1 }), {
        status: 200,
      }),
    );
    const id = await getIdentity('secret', 'tok-1', fetchFn as unknown as typeof fetch);
    expect(id).toEqual({ iamId: 'iam-u1', accountId: 'acc1', keyName: 'my-key' });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://iam.cloud.ibm.com/v1/apikeys/details');
    const h = init.headers as Record<string, string>;
    expect(h['IAM-Apikey']).toBe('secret');
    expect(h.Authorization).toBe('Bearer tok-1');
  });

  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = (claims: object) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`;

  it('a service ID cannot read its own key details (403), so the IAM ID comes from the token IBM just issued', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 403 }));
    const token = jwt({ iam_id: 'iam-ServiceId-abc', account: { bss: 'acc1' }, sub: 'ServiceId-abc' });
    const id = await getIdentity('secret', token, fetchFn as unknown as typeof fetch);
    expect(id).toEqual({ iamId: 'iam-ServiceId-abc', accountId: 'acc1', keyName: '' });
  });

  it('a 403 with a token that names no one is an upstream error, never a guess', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 403 }));
    await expect(getIdentity('secret', jwt({ account: { bss: 'acc1' } }), fetchFn as unknown as typeof fetch)).rejects.toBeInstanceOf(UpstreamError);
    await expect(getIdentity('secret', 'not-a-jwt', fetchFn as unknown as typeof fetch)).rejects.toBeInstanceOf(UpstreamError);
  });

  it('a 400 or 401 is still a rejected key', async () => {
    for (const status of [400, 401]) {
      const fetchFn = vi.fn(async () => new Response('{}', { status }));
      await expect(getIdentity('secret', jwt({ iam_id: 'x', account: { bss: 'a' } }), fetchFn as unknown as typeof fetch)).rejects.toBeInstanceOf(KeyRejectedError);
    }
  });
});
