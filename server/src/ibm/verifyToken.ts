import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { UpstreamError } from './errors.js';
import { USER_AGENT } from './userAgent.js';

export const IAM_KEYS_URL = 'https://iam.cloud.ibm.com/identity/keys';
const IAM_ISSUER = 'https://iam.cloud.ibm.com/identity';
const KEYS_TTL_MS = 60 * 60_000;
/** An unknown key id may trigger a refetch, but not more often than this, so a flood of bad tokens cannot flood IBM. */
const REFETCH_MIN_MS = 10_000;
const TIMEOUT_MS = 10_000;

/** The token is not one IBM Cloud issued, or it has expired. Carries no part of the token. */
export class TokenRejectedError extends Error {
  constructor() {
    super('That IBM Cloud token was not accepted.');
  }
}

const SKEW_MS = 60_000;
/** Old keys stay usable this long past their hour, if IBM cannot be reached for new ones. */
const STALE_MS = 60 * 60_000;

type KeyState = {
  keys: Map<string, KeyObject>;
  /** When the keys were last fetched successfully; 0 when never. */
  fetchedAt: number;
  /** When a fetch was last tried, successful or not. */
  attemptedAt: number;
  inflight: Promise<void> | null;
};
// One key state per fetch function: the service has one, and tests each bring their own.
const states = new WeakMap<typeof fetch, KeyState>();

async function fetchKeys(fetchFn: typeof fetch): Promise<Map<string, KeyObject>> {
  let res: Response;
  try {
    res = await fetchFn(IAM_KEYS_URL, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new UpstreamError(0);
  }
  if (!res.ok) throw new UpstreamError(res.status);
  let body: { keys?: Array<Record<string, unknown>> };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new UpstreamError(res.status);
  }
  const keys = new Map<string, KeyObject>();
  for (const jwk of Array.isArray(body.keys) ? body.keys : []) {
    if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
    try {
      keys.set(jwk.kid, createPublicKey({ key: jwk as never, format: 'jwk' }));
    } catch {
      // a key that cannot be read is simply not usable
    }
  }
  return keys;
}

/** One fetch at a time per fetch function; callers that arrive meanwhile wait for it. */
function refresh(fetchFn: typeof fetch, st: KeyState, nowMs: number): Promise<void> {
  if (st.inflight) return st.inflight;
  st.attemptedAt = nowMs;
  st.inflight = fetchKeys(fetchFn)
    .then((keys) => {
      st.keys = keys;
      st.fetchedAt = nowMs;
    })
    .finally(() => {
      st.inflight = null;
    });
  return st.inflight;
}

async function keyFor(fetchFn: typeof fetch, kid: string, nowMs: number): Promise<KeyObject | undefined> {
  let st = states.get(fetchFn);
  if (!st) states.set(fetchFn, (st = { keys: new Map(), fetchedAt: 0, attemptedAt: 0, inflight: null }));
  const never = st.fetchedAt === 0;
  const expired = !never && nowMs - st.fetchedAt >= KEYS_TTL_MS;
  const floorOpen = nowMs - st.attemptedAt >= REFETCH_MIN_MS;
  if (never || st.inflight || (expired && floorOpen)) {
    try {
      await refresh(fetchFn, st, nowMs);
    } catch (e) {
      // Old keys keep working for a while when IBM cannot be reached; with none, say so.
      if (never || nowMs - st.fetchedAt >= KEYS_TTL_MS + STALE_MS) throw e;
    }
  }
  // However the refresh went (or was skipped by the floor), keys older than the stale window are never used.
  if (nowMs - st.fetchedAt >= KEYS_TTL_MS + STALE_MS) throw new UpstreamError(0);
  let key = st.keys.get(kid);
  if (!key && !never && nowMs - st.attemptedAt >= REFETCH_MIN_MS) {
    // A key id we do not know: IBM may have rotated. Try once, within the floor.
    try {
      await refresh(fetchFn, st, nowMs);
    } catch {
      // keep what we have
    }
    key = st.keys.get(kid);
  }
  return key;
}

function part(s: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(Buffer.from(s, 'base64url').toString('utf-8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new TokenRejectedError();
}

/**
 * Checks an IAM access token against the keys IBM Cloud publishes: RS256 signature, issuer and expiry.
 * Returns who it is for. Decoding alone proves nothing, so nothing here trusts a claim before the
 * signature has verified. Throws TokenRejectedError, or UpstreamError when IBM's keys cannot be read.
 */
export async function verifyIamToken(
  token: string,
  deps: { fetch: typeof fetch; now?: () => number },
): Promise<{ iamId: string; accountId: string }> {
  const nowMs = (deps.now ?? Date.now)();
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) throw new TokenRejectedError();
  const header = part(parts[0]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new TokenRejectedError();
  const kid = header.kid;

  const key = await keyFor(deps.fetch, kid, nowMs);
  if (!key) throw new TokenRejectedError();

  let signature: Buffer;
  try {
    signature = Buffer.from(parts[2], 'base64url');
  } catch {
    throw new TokenRejectedError();
  }
  if (!verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), key, signature)) throw new TokenRejectedError();

  const claims = part(parts[1]);
  const account = claims.account as { bss?: unknown } | undefined;
  if (claims.iss !== IAM_ISSUER) throw new TokenRejectedError();
  if (typeof claims.exp !== 'number' || claims.exp * 1000 + SKEW_MS <= nowMs) throw new TokenRejectedError();
  if (typeof claims.nbf === 'number' && claims.nbf * 1000 > nowMs + SKEW_MS) throw new TokenRejectedError();
  if (typeof claims.iam_id !== 'string' || claims.iam_id === '') throw new TokenRejectedError();
  if (typeof account?.bss !== 'string' || account.bss === '') throw new TokenRejectedError();
  return { iamId: claims.iam_id, accountId: account.bss };
}
