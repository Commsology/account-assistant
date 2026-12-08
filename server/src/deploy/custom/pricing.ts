import { USER_AGENT } from '../../ibm/userAgent.js';
import type { CustomPrice } from '../types.js';

const TIMEOUT_MS = 30_000;
/** The Transit Gateway standard plan in the Global Catalog. */
const URL = 'https://globalcatalog.cloud.ibm.com/api/v1/63d24fd0-ed32-44ff-a2eb-d2b508a895bd/pricing';

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The USD price of the metric with this exact id, when it is already in effect. */
function usd(metrics: unknown[], id: string, now: number): number | undefined {
  const metric = metrics.map(rec).find((m) => m.metric_id === id);
  if (!metric || !inEffect(metric, now)) return undefined;
  const amount = list(metric.amounts).map(rec).find((a) => a.country === 'USA' && a.currency === 'USD');
  const price = (amount ? list(amount.prices).map(rec).find((p) => p.quantity_tier === 1) : undefined)?.price;
  return typeof price === 'number' && Number.isFinite(price) ? price : undefined;
}

/** True when the object has no effective_from, or its effective_from has passed. An unreadable date counts as not in effect. */
function inEffect(o: Record<string, unknown>, now: number): boolean {
  if (o.effective_from === undefined) return true;
  const from = typeof o.effective_from === 'string' ? Date.parse(o.effective_from) : NaN;
  return !Number.isNaN(from) && from <= now;
}

/**
 * The list price of a Transit Gateway (standard plan) from the public catalog: per connection and per GB of transfer for
 * local or global routing. IBM lists no per-gateway charge, so `gateway_per_month` stays unset. A public read with no
 * sign-in. Returns undefined on any failure or when the connection or transfer price is missing (the card then says the price could not be read).
 */
export async function readTgwPrice(
  routing: 'local' | 'global',
  connections: number,
  deps: { fetch?: typeof fetch; now?: () => Date } = {},
): Promise<CustomPrice | undefined> {
  const fetchFn = deps.fetch ?? fetch;
  try {
    const res = await fetchFn(URL, { redirect: 'error', headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return undefined;
    const body = rec(await res.json());
    const now = (deps.now ?? (() => new Date()))().getTime();
    if (!inEffect(body, now)) return undefined;
    const metrics = list(body.metrics);
    const connection = usd(metrics, 'Transit_Gateway_per_Connection', now);
    const transfer = usd(metrics, routing === 'global' ? 'Transit_Gateway_Data_Transfer_Global' : 'Transit_Gateway_Data_Transfer_Local', now);
    if (connection === undefined || transfer === undefined) return undefined;
    return { connection_per_month: connection, transfer_per_gb: transfer, connections, routing, currency: 'USD' };
  } catch {
    return undefined;
  }
}
