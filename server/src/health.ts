import type { Store } from './store/types.js';

type Check = 'ok' | 'failed';
export interface Readiness {
  ready: boolean;
  checks: Record<'store' | 'iam' | 'ibm_api', Check>;
}

const IAM_URL = 'https://iam.cloud.ibm.com/identity/.well-known/openid-configuration';
const IBM_API_URL = 'https://resource-controller.cloud.ibm.com/v2/resource_instances';

/** Runs one check, capped at `ms`. Any throw, timeout or false counts as failed. */
async function guarded(run: () => Promise<boolean>, ms: number): Promise<Check> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return (await Promise.race([run().catch(() => false), timeout])) ? 'ok' : 'failed';
  } finally {
    clearTimeout(timer);
  }
}

/** Can this copy of the server do its job: reach its store, IAM and the IBM Cloud API. No keys needed. */
export async function readiness(deps: {
  store: Pick<Store, 'ping'>;
  fetch: typeof fetch;
  timeoutMs?: number;
}): Promise<Readiness> {
  const ms = deps.timeoutMs ?? 5000;
  const get = (url: string, accept: (status: number) => boolean) => async () => {
    const res = await deps.fetch(url, { signal: AbortSignal.timeout(ms) });
    await res.body?.cancel();
    return accept(res.status);
  };
  const [store, iam, ibm_api] = await Promise.all([
    guarded(async () => (await deps.store.ping(AbortSignal.timeout(ms)), true), ms),
    guarded(get(IAM_URL, (s) => s === 200), ms),
    // 401 is expected: no token is sent. Only a server error means IBM is down.
    guarded(get(IBM_API_URL, (s) => s < 500), ms),
  ]);
  const checks = { store, iam, ibm_api };
  return { ready: Object.values(checks).every((c) => c === 'ok'), checks };
}

/** Shares one result for `ttlMs` and runs one check at a time, so repeated hits on this open route cost the backends nothing extra. */
export function cachedReadiness(
  deps: Parameters<typeof readiness>[0],
  ttlMs = 10_000,
  now: () => number = Date.now,
): () => Promise<Readiness> {
  let current: { at: number; result: Promise<Readiness> } | undefined;
  return () => {
    if (!current || now() - current.at >= ttlMs) {
      const at = now();
      current = { at, result: readiness(deps) };
    }
    return current.result;
  };
}
