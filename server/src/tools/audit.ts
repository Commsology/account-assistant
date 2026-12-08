import { z } from 'zod';
import { summarise } from '../audit/summary.js';
import type { AuditResult, RunAudit } from '../audit/types.js';
import type { ReadTool, ToolResult } from './types.js';
import { unusedLists } from './unusedLists.js';

const input = z.object({});

/** A count is only trusted when every region answered. */
const countOrNull = (r: ToolResult): number | null =>
  r.unchecked.length === 0 && typeof r.count === 'number' ? r.count : null;

/** The most conversations whose audit is kept; the oldest goes first. */
const MAX_AUDITS = 50;

/** The last audit of each conversation, for query_audit. Lives in memory only. */
export const createAuditStore = (): Map<string, AuditResult> => new Map();

/** Keeps only the latest audit for a conversation and at most MAX_AUDITS conversations. Nothing is kept without a conversation id. */
export function rememberAudit(store: Map<string, AuditResult>, conversationId: string, result: AuditResult): void {
  if (!conversationId) return;
  store.delete(conversationId);
  store.set(conversationId, result);
  while (store.size > MAX_AUDITS) store.delete(store.keys().next().value as string);
}

export function auditTool(runAudit: RunAudit, audits?: Map<string, AuditResult>): ReadTool {
  return {
    name: 'run_account_audit',
    description:
      'Audit the whole account: inventory, relationships, dangling references, tagging and unused items. Takes several minutes. Returns headline figures computed in code; the full result goes to the user as a report.',
    input,
    async run(ctx, _raw) {
      const unusedInput = { unattached_only: true };
      const [result, fips, vols] = await Promise.all([
        runAudit(ctx.apiKey, {
          signal: ctx.signal,
          onProgress: (text) => ctx.emit({ event: 'progress', data: { text } }),
        }).then((r) => {
          if (audits) rememberAudit(audits, ctx.conversationId, r);
          return r;
        }),
        unusedLists.floatingIps.run(ctx, unusedInput),
        unusedLists.volumes.run(ctx, unusedInput),
      ]);
      // Prefixed so the summary can map them to the Unused items tile.
      const unusedUnchecked = [
        ...fips.unchecked.map((u) => ({ ...u, scope: `floating IPs: ${u.scope}` })),
        ...vols.unchecked.map((u) => ({ ...u, scope: `volumes: ${u.scope}` })),
      ];
      const summary = summarise(result, {
        floatingIps: countOrNull(fips),
        volumes: countOrNull(vols),
        unchecked: unusedUnchecked,
      });
      summary.tiles[0].source +=
        ' API calls made by the Python audit are not listed; only the floating IP and volume calls are.';
      ctx.emit({ event: 'audit', data: { summary, result } });
      return {
        data: summary,
        count: result.inventory.length,
        unchecked: summary.unchecked,
        calls: [...fips.calls, ...vols.calls],
      };
    },
  };
}
