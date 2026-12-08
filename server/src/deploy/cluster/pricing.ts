import { USER_AGENT } from '../../ibm/userAgent.js';
import type { ClusterPrice } from '../types.js';

const TIMEOUT_MS = 30_000;

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const round = (n: number, places: number): number => Math.round(n * 10 ** places) / 10 ** places;

/** The USD price of one metric, or undefined. */
function usd(entry: Record<string, unknown>, metricId: string): number | undefined {
  const metric = list(entry.metrics).map(rec).find((m) => m.metric_id === metricId);
  if (!metric) return undefined;
  const amount = list(metric.amounts).map(rec).find((a) => a.country === 'USA' && a.currency === 'USD');
  const tier = amount ? list(amount.prices).map(rec).find((p) => p.quantity_tier === 1) : undefined;
  const price = tier?.price;
  return typeof price === 'number' && Number.isFinite(price) ? price : undefined;
}

/**
 * The list price of a ROVS cluster: the Kubernetes Service worker part plus the ROVS licence part, per worker per hour.
 * A public read with no sign-in. Returns undefined on any failure or when either part is missing for the region.
 */
export async function readClusterPrice(
  flavor: string,
  region: string,
  workers: number,
  deps: { fetch?: typeof fetch; now?: () => Date } = {},
): Promise<ClusterPrice | undefined> {
  const fetchFn = deps.fetch ?? fetch;
  try {
    const res = await fetchFn(`https://globalcatalog.cloud.ibm.com/api/v1/containers.kubernetes.vpc.${encodeURIComponent(flavor)}.roks/pricing/deployment`, {
      redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const body = rec(await res.json());
    const now = (deps.now ?? (() => new Date()))().getTime();
    const from = (r: Record<string, unknown>): number => (typeof r.effective_from === 'string' && !Number.isNaN(Date.parse(r.effective_from)) ? Date.parse(r.effective_from) : 0);
    // Only entries already in effect count; the latest of them is the price today.
    const entry = list(body.resources)
      .map(rec)
      .filter((r) => (r.deployment_region === region || r.deployment_location === region) && from(r) <= now)
      .sort((a, b) => from(b) - from(a))[0];
    if (!entry) return undefined;
    const worker = usd(entry, `part-roks.vpc.${flavor}`);
    const licence = usd(entry, 'part-roks.rove.instance');
    if (worker === undefined || licence === undefined) return undefined;
    const perWorker = worker + licence;
    return {
      worker_part: round(worker, 4),
      licence_part: round(licence, 4),
      per_worker_hour: round(perWorker, 4),
      workers,
      per_hour: round(perWorker * workers, 2),
      per_month: round(perWorker * workers * 730, 2),
      currency: 'USD',
    };
  } catch {
    return undefined;
  }
}
