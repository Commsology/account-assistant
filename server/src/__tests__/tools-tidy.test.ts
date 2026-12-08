import { describe, expect, it, vi } from 'vitest';
import { AbortedError } from '../ibm/errors.js';
import { readTools } from '../tools/registry.js';
import { tidyTool } from '../tools/tidy.js';
import type { TidyFinding, TidyResult } from '../audit/types.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { ToolContext } from '../tools/types.js';

const f = (cls: string, id: string, verdict: TidyFinding['verdict'], extra: Partial<TidyFinding> = {}): TidyFinding => ({
  class: cls, id, crn: null, region: 'us-south', name: id, resource_group: 'not known', verdict, reason: 'r', ...extra,
});
const result = (findings: TidyFinding[], unchecked: TidyResult['unchecked'] = []): TidyResult => ({ account_id: 'acc1', findings, unchecked });

function setup(res: TidyResult, iam: string | null = 'IBMid-1') {
  const runTidy = vi.fn(async (_k: string, o: { onProgress(t: string): void }) => {
    o.onProgress('hi');
    return res;
  });
  let t = 1_000_000;
  const tool = tidyTool(runTidy as never, { cache: new Map(), now: () => t });
  const events: SSEEvent[] = [];
  const ac = new AbortController();
  const ctx = {
    client: {}, apiKey: 'k', signal: ac.signal, emit: (e: SSEEvent) => events.push(e),
    ...(iam ? { changes: { identity: async () => ({ iamId: iam, accountId: 'a' }) } } : {}),
  } as unknown as ToolContext;
  const call = (input: unknown = {}) => tool.run(ctx, tool.input.parse(input));
  return { runTidy, call, events, advance: (ms: number) => (t += ms) };
}
type Data = {
  checked_at: string;
  by_class: Record<string, { yes: number; no: number; unverified: number; proposable: number }>;
  findings: (TidyFinding & { finding_id: string; can_propose: boolean })[];
  more: Record<string, number>;
};

describe('find_tidy_ups', () => {
  const rows = [
    f('volume-unattached', 'v1', 'yes'),
    f('volume-unattached', 'v2', 'no'),
    f('volume-unattached', 'v3', 'unverified'),
    f('instance', 'i1', 'yes'),
    f('owner-tag-missing', 'o1', 'yes', { suggested_owner: 'bob' }),
    f('owner-tag-missing', 'o2', 'yes', { suggested_owner: null }),
    f('in-default-group', 'd1', 'unverified', { advice: 'Leave it.' }),
  ];

  it('maps the child output, counts "no" rows and never lists them', async () => {
    const { call, events } = setup(result(rows, [{ scope: 'region x', reason: '503' }]));
    const r = await call();
    const d = r.data as Data;
    expect(d.by_class['volume-unattached']).toEqual({ yes: 1, no: 1, unverified: 1, proposable: 1 });
    expect(d.findings.map((x) => x.id)).not.toContain('v2');
    const v1 = d.findings.find((x) => x.id === 'v1')!;
    expect(v1.finding_id).toBe('volume-unattached:us-south:v1');
    expect(v1.can_propose).toBe(true);
    expect(d.findings.find((x) => x.id === 'i1')!.can_propose).toBe(false);
    expect(d.findings.find((x) => x.id === 'v3')!.can_propose).toBe(false);
    expect(d.findings.find((x) => x.id === 'o1')!.can_propose).toBe(true);
    expect(d.findings.find((x) => x.id === 'o2')!.can_propose).toBe(false);
    expect(d.findings.find((x) => x.id === 'd1')!.advice).toBe('Leave it.');
    expect(r.count).toBe(2);
    expect(r.unchecked).toEqual([{ scope: 'region x', reason: '503' }]);
    expect(r.calls).toEqual([]);
    expect(events).toContainEqual({ event: 'progress', data: { text: 'hi' } });
    expect(typeof d.checked_at).toBe('string');
  });

  it('filters by class, region and verdict, and caps per class with a "more" count', async () => {
    const many = Array.from({ length: 30 }, (_, i) => f('volume-unattached', `v${i}`, 'yes', { region: i < 20 ? 'us-south' : 'eu-de' }));
    const { call } = setup(result([...many, f('vpc', 'p1', 'unverified')]));
    const all = (await call()).data as Data;
    expect(all.findings.filter((x) => x.class === 'volume-unattached')).toHaveLength(25);
    expect(all.more).toEqual({ 'volume-unattached': 5 });
    expect(all.by_class['volume-unattached'].yes).toBe(30);
    expect(all.by_class['volume-unattached'].proposable).toBe(30);
    expect((await call()).count).toBe(30);
    const two = (await call({ class: 'volume-unattached', limit: 2 })).data as Data;
    expect(two.findings).toHaveLength(2);
    expect(two.more).toEqual({ 'volume-unattached': 28 });
    expect((await call({ class: 'volume-unattached', limit: 2 })).count).toBe(30);
    expect((await call({ region: 'eu-de' })).count).toBe(10);
    expect((await call({ verdict: 'unverified' })).count).toBe(0);
    const eu = (await call({ region: 'eu-de' })).data as Data;
    expect(eu.findings).toHaveLength(10);
    expect(eu.more).toEqual({});
    const un = (await call({ verdict: 'unverified' })).data as Data;
    expect(un.findings.map((x) => x.id)).toEqual(['p1']);
    expect(un.by_class['volume-unattached'].yes).toBe(30);
  });

  it('by_class proposable counts account-wide, whatever the filters: only "yes" in a class with a card, and owner tags with an owner', async () => {
    const { call } = setup(result([
      f('volume-unattached', 'a', 'yes'), f('volume-unattached', 'b', 'unverified'), f('instance', 'i', 'yes'),
      f('owner-tag-missing', 'o1', 'yes', { suggested_owner: 'bob' }), f('owner-tag-missing', 'o2', 'yes', { suggested_owner: null }),
    ]));
    const d = (await call({ class: 'instance', region: 'eu-de' })).data as Data;
    expect(d.by_class['volume-unattached'].proposable).toBe(1);
    expect(d.by_class['instance'].proposable).toBe(0);
    expect(d.by_class['owner-tag-missing'].proposable).toBe(1);
  });

  it('filters by part of the name, ignoring case, so any finding can be reached however many there are', async () => {
    const many = Array.from({ length: 300 }, (_, i) => f('owner-tag-missing', `r${i}`, 'yes', { name: `team-${i}`, suggested_owner: 'bob' }));
    const { call } = setup(result([...many, f('owner-tag-missing', 'x', 'yes', { name: 'AA-Test-VSI', suggested_owner: 'ann' })]));
    const r = await call({ name: 'aa-test-' });
    const d = r.data as Data;
    expect(d.findings.map((x) => x.id)).toEqual(['x']);
    expect(d.more).toEqual({});
    expect(r.count).toBe(1);
    expect(d.by_class['owner-tag-missing'].yes).toBe(301);
  });

  it('filter by resource group is case-insensitive', async () => {
    const { call } = setup(result([
      f('volume-unattached', 'a', 'yes', { resource_group: 'Team-A' }),
      f('volume-unattached', 'b', 'yes', { resource_group: 'team-b' }),
      f('volume-unattached', 'c', 'yes'),
    ]));
    const d = (await call({ resource_group: 'TEAM-a' })).data as Data;
    expect(d.findings.map((x) => x.id)).toEqual(['a']);
  });

  it('not known filter returns only findings with no group', async () => {
    const { call } = setup(result([
      f('volume-unattached', 'a', 'yes', { resource_group: 'Team-A' }),
      f('volume-unattached', 'c', 'yes'),
      f('instance', 'd', 'unverified', { resource_group: '' }),
    ]));
    const d = (await call({ resource_group: 'not known' })).data as Data;
    expect(d.findings.map((x) => x.id).sort()).toEqual(['c', 'd']);
  });

  it('skips the first "offset" findings of each class, so a long class can be read page by page', async () => {
    const many = Array.from({ length: 30 }, (_, i) => f('volume-unattached', `v${i}`, 'yes'));
    const { call } = setup(result(many));
    const page2 = (await call({ limit: 10, offset: 10 })).data as Data;
    expect(page2.findings.map((x) => x.id)).toEqual(Array.from({ length: 10 }, (_, i) => `v${i + 10}`));
    expect(page2.more).toEqual({ 'volume-unattached': 10 });
    const last = (await call({ limit: 25, offset: 25 })).data as Data;
    expect(last.findings).toHaveLength(5);
    expect(last.more).toEqual({});
  });

  it('rejects a limit above 100 and a verdict of no', () => {
    const { call } = setup(result([]));
    expect(() => call({ limit: 101 })).toThrow();
    expect(() => call({ verdict: 'no' })).toThrow();
  });

  it('reuses the last result for 30 minutes, then runs again; refresh forces a run', async () => {
    const { call, runTidy, advance } = setup(result(rows));
    await call();
    await call({ class: 'vpc' });
    expect(runTidy).toHaveBeenCalledTimes(1);
    advance(29 * 60_000);
    await call();
    expect(runTidy).toHaveBeenCalledTimes(1);
    advance(2 * 60_000);
    await call();
    expect(runTidy).toHaveBeenCalledTimes(2);
    await call({ refresh: true });
    expect(runTidy).toHaveBeenCalledTimes(3);
  });

  it('never shares a cached result between users', async () => {
    const cache = new Map();
    const runTidy = vi.fn(async () => result([f('vpc', 'p1', 'yes')]));
    const tool = tidyTool(runTidy as never, { cache, now: () => 1 });
    const mk = (iamId: string) => ({ client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => {}, changes: { identity: async () => ({ iamId, accountId: 'a' }) } }) as unknown as ToolContext;
    await tool.run(mk('u1'), {});
    await tool.run(mk('u2'), {});
    await tool.run(mk('u1'), {});
    expect(runTidy).toHaveBeenCalledTimes(2);
  });

  it('does not cache a result for a key that could not be used', async () => {
    const bad: TidyResult = { account_id: '', findings: [], unchecked: [{ scope: 'account', reason: 'The API key could not be used, so nothing was checked.' }] };
    const { call, runTidy } = setup(bad);
    const r = await call();
    expect(r.unchecked).toEqual(bad.unchecked);
    await call();
    expect(runTidy).toHaveBeenCalledTimes(2);
  });

  it('works without an identity lookup', async () => {
    const { call, runTidy } = setup(result(rows), null);
    await call();
    await call();
    expect(runTidy).toHaveBeenCalledTimes(1);
  });

  it('passes an abort through', async () => {
    const runTidy = vi.fn(async () => {
      throw new AbortedError();
    });
    const tool = tidyTool(runTidy as never, { cache: new Map() });
    const ctx = { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => {} } as unknown as ToolContext;
    await expect(tool.run(ctx, {})).rejects.toBeInstanceOf(AbortedError);
  });

  it('is registered', () => {
    expect(readTools({ runAudit: vi.fn() as never, runTidy: vi.fn() as never }).map((t) => t.name)).toContain('find_tidy_ups');
  });

  it('does not share a result between two accounts of one person', async () => {
    const runTidy = vi.fn(async () => result([f('vpc', 'p1', 'yes')]));
    const tool = tidyTool(runTidy as never, { cache: new Map(), now: () => 1 });
    const mk = (accountId: string) => ({ client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => {}, changes: { identity: async () => ({ iamId: 'u1', accountId }) } }) as unknown as ToolContext;
    await tool.run(mk('A'), {});
    await tool.run(mk('B'), {});
    await tool.run(mk('A'), {});
    expect(runTidy).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['identity absent', undefined],
    ['identity rejecting', { identity: async () => { throw new Error('nope'); } }],
  ])('falls back to the key hash when %s: separate keys, separate runs, no key text in the cache', async (_n, changes) => {
    const cache = new Map();
    const runTidy = vi.fn(async () => result([f('vpc', 'p1', 'yes')]));
    const tool = tidyTool(runTidy as never, { cache, now: () => 1 });
    const mk = (apiKey: string) => ({ client: {}, apiKey, signal: new AbortController().signal, emit: () => {}, changes }) as unknown as ToolContext;
    await tool.run(mk('SECRET-KEY-ONE'), {});
    await tool.run(mk('SECRET-KEY-TWO'), {});
    await tool.run(mk('SECRET-KEY-ONE'), {});
    expect(runTidy).toHaveBeenCalledTimes(2);
    const dump = JSON.stringify([...cache.keys()]);
    expect(dump).not.toContain('SECRET-KEY');
    expect(cache.size).toBe(2);
  });

  it('starts one sweep for two calls at once from one user', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const runTidy = vi.fn(async () => {
      await gate;
      return result([f('vpc', 'p1', 'yes')]);
    });
    const tool = tidyTool(runTidy as never, { cache: new Map(), now: () => 1 });
    const ctx = { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => {} } as unknown as ToolContext;
    const a = tool.run(ctx, {});
    const b = tool.run(ctx, {});
    release();
    await Promise.all([a, b]);
    expect(runTidy).toHaveBeenCalledTimes(1);
  });

  it('removes expired entries from other users when it writes', async () => {
    const cache = new Map();
    let t = 0;
    const runTidy = vi.fn(async () => result([]));
    const tool = tidyTool(runTidy as never, { cache, now: () => t });
    const mk = (apiKey: string) => ({ client: {}, apiKey, signal: new AbortController().signal, emit: () => {} }) as unknown as ToolContext;
    await tool.run(mk('a'), {});
    t = 31 * 60_000;
    await tool.run(mk('b'), {});
    expect(cache.size).toBe(1);
  });
});
