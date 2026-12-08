// Issue 218 review M1: at start the app checks who each key is, not just that the two strings differ.
import { describe, expect, it } from 'vitest';
import { checkKeyPair } from '../local/keyCheck.js';
import { loadLocalConfig } from '../local/config.js';

const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const READ = 'fake-read-key-1111';
const WRITE = 'fake-write-key-2222';
const reader = { iam_id: 'iam-ServiceId-r1', name: 'aa-reader', sub_type: 'ServiceId', account: { bss: 'acc1' } };
const user = { iam_id: 'IBMid-w1', name: 'Pat', account: { bss: 'acc1' } };

const net = (byKey: Record<string, object | number>) =>
  (async (_u: string | URL | Request, init: RequestInit = {}) => {
    const key = new URLSearchParams(String(init.body)).get('apikey') ?? '';
    const v = byKey[key];
    return typeof v === 'number' ? json(v, {}) : json(200, { access_token: jwt(v), expiration: 9999999999 });
  }) as typeof fetch;

const config = loadLocalConfig({ IC_API_KEY: WRITE, IC_API_KEY_READ: READ });

describe('checkKeyPair', () => {
  it('passes a read-only service ID and a user in the same account', async () => {
    expect(await checkKeyPair(config, net({ [READ]: reader, [WRITE]: user }))).toBeUndefined();
  });

  it('refuses the same identity under a different key string', async () => {
    expect(await checkKeyPair(config, net({ [READ]: user, [WRITE]: user }))).toMatch(/same identity/);
  });

  it('refuses a read key that is not a service ID', async () => {
    expect(await checkKeyPair(config, net({ [READ]: { ...user, iam_id: 'IBMid-other' }, [WRITE]: user }))).toMatch(/not a service ID/);
  });

  it('refuses keys from different accounts', async () => {
    expect(await checkKeyPair(config, net({ [READ]: { ...reader, account: { bss: 'acc2' } }, [WRITE]: user }))).toMatch(/different accounts/);
  });

  it('refuses a key IBM Cloud does not accept, naming which one, never its value', async () => {
    const why = await checkKeyPair(config, net({ [READ]: 400, [WRITE]: user }));
    expect(why).toMatch(/IC_API_KEY_READ/);
    expect(why).not.toContain(READ);
    // Issue 206: say what to do about it.
    expect(why).toMatch(/expired/);
    expect(why).toMatch(/aa setup/);
  });

  it('fails closed when IBM Cloud cannot be reached', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await checkKeyPair(config, down)).toMatch(/could not check/);
  });
});
