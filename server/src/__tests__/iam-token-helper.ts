import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

export const ISS = 'https://iam.cloud.ibm.com/identity';
export const KEYS_URL = 'https://iam.cloud.ibm.com/identity/keys';

export type TestKey = { kid: string; privateKey: KeyObject; jwk: Record<string, unknown> };

export function makeKey(kid: string): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

export function mintToken(
  key: TestKey,
  over: { header?: Record<string, unknown>; claims?: Record<string, unknown>; badSignature?: boolean; junkSignature?: boolean; now?: number } = {},
): string {
  const now = over.now ?? Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid, ...over.header };
  const claims = { iss: ISS, iam_id: 'IBMid-a', account: { bss: 'acc' }, iat: now, exp: now + 3600, ...over.claims };
  const data = `${b64(header)}.${b64(claims)}`;
  const sig = over.junkSignature ? Buffer.from('junk-signature-bytes') : sign('sha256', Buffer.from(data), key.privateKey);
  if (over.badSignature) sig[0] ^= 0xff;
  return `${data}.${sig.toString('base64url')}`;
}

/** A fetch that answers the IAM key list and nothing else. `calls` counts the key-list fetches. */
export function jwksFetch(keys: () => TestKey[]) {
  const state = { calls: 0 };
  const fn = (async (input: string | URL | Request) => {
    if (String(input) !== KEYS_URL) throw new Error(`unexpected ${String(input)}`);
    state.calls++;
    return new Response(JSON.stringify({ keys: keys().map((k) => k.jwk) }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetch: fn, state };
}

/** One signing key for route tests that only need "user a is signed in": `bearer('key-a')` is the token of IBMid-a in account acc. */
const routeKey = makeKey('route-test');
export const routeJwks = jwksFetch(() => [routeKey]);
export const bearer = (user = 'key-a', account = 'acc'): string =>
  `Bearer ${mintToken(routeKey, { claims: { iam_id: `IBMid-${user.replace('key-', '')}`, account: { bss: account } } })}`;
