/** Deployments being started, changed or removed by this process, keyed `${iam_id}/${deployment_id}`. */
export const inflight = new Set<string>();

export const BUSY = 'This deployment is already being changed.';

/** Takes the guard for a key, waiting up to `waitMs` for the holder to finish. False when it stayed held. */
export async function acquire(key: string, waitMs = 5_000): Promise<boolean> {
  const until = Date.now() + waitMs;
  while (inflight.has(key)) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 5));
  }
  inflight.add(key);
  return true;
}
