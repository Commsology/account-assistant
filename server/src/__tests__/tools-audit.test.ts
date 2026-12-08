import { describe, expect, it, vi } from 'vitest';
import { AbortedError } from '../ibm/errors.js';
import { readTools } from '../tools/registry.js';
import { unusedLists } from '../tools/unusedLists.js';
import type { AuditResult } from '../audit/types.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { ToolContext } from '../tools/types.js';

const result: AuditResult = {
  account_id: 'acc1', generated_at: 'now',
  inventory: [
    { account: 'acc1', type: 'vpc', service: 'is', name: 'n', resource_group: '', region: 'us-south',
      created_by: '', owner: '', project: '', flags: '', created_at: '', crn: 'c', iam_id: '',
      tags: [], created_by_source: 'unknown' },
  ],
  relationships: [], dangling: [], unchecked: [{ scope: 'py', reason: 'r' }],
};

function setup(runAudit = vi.fn(async (_k: string, o: { onProgress(t: string): void }) => { o.onProgress('hi'); return result; })) {
  const tools = readTools({ runTidy: vi.fn() as never, runAudit: runAudit as never });
  const audit = tools.find((t) => t.name === 'run_account_audit')!;
  const events: SSEEvent[] = [];
  const ac = new AbortController();
  const ctx = { client: {}, apiKey: 'k', signal: ac.signal, emit: (e: SSEEvent) => events.push(e) } as unknown as ToolContext;
  return { tools, audit, events, ctx, runAudit };
}

describe('run_account_audit', () => {
  it('emits one audit event, forwards progress, returns summary only', async () => {
    const { audit, events, ctx } = setup();
    const empty = { data: [], count: 2, unchecked: [], calls: [] };
    const f = vi.spyOn(unusedLists.floatingIps, 'run').mockResolvedValue(empty);
    const v = vi
      .spyOn(unusedLists.volumes, 'run')
      .mockResolvedValue({ ...empty, count: 3, unchecked: [{ scope: 'region x', reason: '503' }] });
    const r = await audit.run(ctx, {});
    expect(f).toHaveBeenCalledWith(ctx, { unattached_only: true });
    expect(v).toHaveBeenCalledWith(ctx, { unattached_only: true });
    expect(events.filter((e) => e.event === 'audit')).toHaveLength(1);
    expect(events).toContainEqual({ event: 'progress', data: { text: 'hi' } });
    expect(r.count).toBe(1);
    expect(r.unchecked).toEqual([{ scope: 'py', reason: 'r' }, { scope: 'volumes: region x', reason: '503' }]);
    const summary = r.data as {
      tiles: { label: string; value: unknown; source: string; status: string }[];
      unchecked: { scope: string; reason: string }[];
    };
    expect(summary.tiles[3].value).toBe('not checked');
    expect(summary.tiles[3].status).toBe('not checked');
    expect(summary.unchecked).toEqual(r.unchecked);
    expect(JSON.stringify(r.data)).not.toContain('"inventory"');
    expect(summary.tiles[0].source).toMatch(/Python audit/);
  });

  it('propagates AbortedError', async () => {
    const { audit, ctx, events } = setup(vi.fn(async () => { throw new AbortedError(); }) as never);
    await expect(audit.run(ctx, {})).rejects.toBeInstanceOf(AbortedError);
    expect(events.filter((e) => e.event === 'audit')).toHaveLength(0);
  });
});
