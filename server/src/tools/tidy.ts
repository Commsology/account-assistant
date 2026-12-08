import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RunTidy, TidyFinding, TidyResult } from '../audit/types.js';
import { kindOf } from '../tidy/classes.js';
import type { ReadTool, ToolContext, ToolResult } from './types.js';

const input = z.object({
  class: z.string().optional(),
  region: z.string().optional(),
  verdict: z.enum(['yes', 'unverified']).optional(),
  name: z.string().min(1).max(200).optional(),
  resource_group: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
  refresh: z.boolean().optional(),
});

const DEFAULT_LIMIT = 25;
const CACHE_MS = 30 * 60 * 1000;

/** The sweep may still be running: a second call waits on the same promise. */
export type Cached = { at: number; result: Promise<TidyResult> };
type Counts = { yes: number; no: number; unverified: number; proposable: number };

/** Last result per user, in memory. Keyed by IAM id (or a hash of the key); the key itself is never stored. */
export const sharedCache = new Map<string, Cached>();

/** The cache key for a signed-in user. */
const userCacheKey = (iamId: string, accountId: string): string => `iam:${iamId}:${accountId}`;

async function cacheKey(ctx: ToolContext): Promise<string> {
  try {
    if (ctx.changes) {
      const me = await ctx.changes.identity();
      return userCacheKey(me.iamId, me.accountId);
    }
  } catch {
    // fall through to the key hash
  }
  return `key:${createHash('sha256').update(ctx.apiKey).digest('hex')}`;
}

const canPropose = (f: TidyFinding): boolean =>
  f.verdict === 'yes' && kindOf(f.class) !== null && (f.class !== 'owner-tag-missing' || !!f.suggested_owner);

export function tidyTool(
  runTidy: RunTidy,
  opts: { cache?: Map<string, Cached>; now?: () => number } = {},
): ReadTool {
  const cache = opts.cache ?? sharedCache;
  const now = opts.now ?? Date.now;
  return {
    name: 'find_tidy_ups',
    description:
      'Find resources that look unused or untidy: unattached volumes, unbound floating IPs, empty groups, inert service IDs, resources missing an owner tag, and more. Each finding has a verdict from a per-resource check: "yes" (the check found nothing using it), "no" (in use, counted but never listed) or "unverified" (a person must decide; the reason says why). A fresh sweep takes about six minutes; the result is reused for 30 minutes, so follow-up calls with filters are quick. by_class gives account-wide counts (its proposable is the account-wide number of findings that can get a card); count is the proposable findings matching your filters, before the per-class cap; findings are capped per class (limit, default 25, max 100) and "more" says how many were left out after this page; offset skips that many findings of each class, to read the next page. name keeps findings whose name contains it (any case), for questions about named resources. resource_group keeps findings in the resource group with that name (any case); "not known" keeps findings with no group. Set refresh to true only when the user asks for a new sweep.',
    input,
    async run(ctx, raw): Promise<ToolResult> {
      const q = input.parse(raw);
      const key = await cacheKey(ctx);
      let entry = cache.get(key);
      if (q.refresh || !entry || now() - entry.at > CACHE_MS) {
        for (const [k, e] of cache) if (now() - e.at > CACHE_MS) cache.delete(k);
        const fresh: Cached = {
          at: now(),
          result: runTidy(ctx.apiKey, {
            signal: ctx.signal,
            onProgress: (text) => ctx.emit({ event: 'progress', data: { text } }),
          }),
        };
        cache.set(key, fresh);
        entry = fresh;
        // A failed run, or one where the key was unusable, is not kept for the next call.
        const drop = () => {
          if (cache.get(key) === fresh) cache.delete(key);
        };
        fresh.result.then((r) => (r.account_id ? undefined : drop()), drop);
      }
      const result = await entry.result;
      const { findings, unchecked } = result;

      const by_class: Record<string, Counts> = {};
      for (const f of findings) {
        const c = (by_class[f.class] ??= { yes: 0, no: 0, unverified: 0, proposable: 0 });
        c[f.verdict] += 1;
        if (canPropose(f)) c.proposable += 1;
      }

      const limit = q.limit ?? DEFAULT_LIMIT;
      const offset = q.offset ?? 0;
      const name = q.name?.toLowerCase();
      const group = q.resource_group?.toLowerCase();
      const seen = new Map<string, number>();
      const shown = new Map<string, number>();
      const more: Record<string, number> = {};
      let proposable = 0;
      const listed: (TidyFinding & { finding_id: string; can_propose: boolean })[] = [];
      for (const f of findings) {
        if (f.verdict === 'no') continue;
        if (q.class && f.class !== q.class) continue;
        if (q.region && f.region !== q.region) continue;
        if (q.verdict && f.verdict !== q.verdict) continue;
        if (name && !f.name.toLowerCase().includes(name)) continue;
        if (group && (f.resource_group || 'not known').toLowerCase() !== group) continue;
        if (canPropose(f)) proposable += 1;
        const at = seen.get(f.class) ?? 0;
        seen.set(f.class, at + 1);
        if (at < offset) continue;
        const n = shown.get(f.class) ?? 0;
        if (n >= limit) {
          more[f.class] = (more[f.class] ?? 0) + 1;
          continue;
        }
        shown.set(f.class, n + 1);
        listed.push({ ...f, finding_id: `${f.class}:${f.region}:${f.id}`, can_propose: canPropose(f) });
      }

      return {
        data: { checked_at: new Date(entry.at).toISOString(), by_class, findings: listed, more },
        count: proposable,
        unchecked,
        calls: [],
      };
    },
  };
}
