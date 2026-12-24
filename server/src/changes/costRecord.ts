import type { ModelId, SSEEvent } from '../model/sse-types.js';

/** Bob's cost cap, in Bobcoins (`--max-cost` in model/bob.ts). */
export const BOB_CAP_BOBCOINS = 3;

type Usage = Extract<SSEEvent, { event: 'usage' }>['data'];

/**
 * The detail of the cost record written after each question. Bob's cost is in Bobcoins and is never turned into
 * dollars (its dollar cost is not known); IBM Cloud inference's dollar cost is not known either, so its `cost_usd` is null
 * and it never reaches a spending limit; the other models' cost is in US dollars. `cap_hit` is true when Bob
 * reported its cap, or when the web app's own spending limit, which it sends with the question, was reached.
 */
export function costDetail(model: ModelId, usage: Usage, asked: { spendLimitUsd?: number; spentUsd?: number }): Record<string, unknown> {
  if (model === 'bob') return { bobcoins: usage.bobcoins ?? 0, cap_hit: usage.cap_hit === true, cap_bobcoins: BOB_CAP_BOBCOINS };
  const limit = asked.spendLimitUsd;
  return {
    cost_usd: usage.cost_usd,
    cap_hit: limit !== undefined && usage.cost_usd !== null && (asked.spentUsd ?? 0) + usage.cost_usd >= limit,
    ...(limit !== undefined && { spend_limit_usd: limit }),
  };
}
