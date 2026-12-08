import { MAY_HAVE_DISCOUNT, PRICE_UNREAD } from './cluster/check.js';
import { priceWords } from './custom/words.js';
import type { Deployment } from './types.js';

/** One price line of a design, as IBM's plan estimate gives it. */
/** `priced` is false for a line computed from others (a total) or a plain count; only a priced line needs a decision. */
export type PriceLine = { item: string; value: string; priced: boolean };

export { MAY_HAVE_DISCOUNT };
export const LIST_PRICE_NOTE = `These are list prices; ${MAY_HAVE_DISCOUNT}.`;

const listed = (n: number): string => `${n} USD list price`;

/**
 * The price lines a design shows for a deployment, taken from the plan and never from the model: a catalog plan has one
 * monthly estimate, a ROVS cluster has the worker part, the licence part and the totals, a custom build has the gateway price.
 * When IBM gave no price, `lines` is empty and `note` says so.
 */
export function priceLinesOf(d: Deployment): { lines: PriceLine[]; note?: string } {
  if (d.engine === 'cluster' && d.cluster) {
    const price = d.cluster_preview?.price;
    if (!price) return { lines: [], note: d.cluster_preview?.price_note ?? PRICE_UNREAD };
    return { lines: [
      { item: 'Worker part, per worker per hour', value: listed(price.worker_part), priced: true },
      { item: 'ROVS licence part, per worker per hour', value: listed(price.licence_part), priced: true },
      { item: 'Workers', value: String(price.workers), priced: false },
      { item: 'Per hour', value: listed(price.per_hour), priced: false },
      { item: 'Per month (730 hours)', value: listed(price.per_month), priced: false },
    ] };
  }
  if (d.engine === 'custom' && d.custom) {
    const p = d.custom.price;
    return p?.connection_per_month === undefined ? { lines: [], note: PRICE_UNREAD } : { lines: [{ item: 'Gateway price', value: priceWords(p), priced: true }] };
  }
  const p = d.preview;
  return p?.monthly_cost ? { lines: [{ item: 'Monthly estimate', value: `${`${p.monthly_cost} ${p.currency ?? ''}`.trim()} list price`, priced: true }] } : { lines: [] };
}
