import { describe, expect, it, vi } from 'vitest';
import { auditTool, createAuditStore, rememberAudit } from '../tools/audit.js';
import { queryAuditTool } from '../tools/queryAudit.js';
import { toAnthropicTools } from '../tools/registry.js';
import type { AuditResult, InventoryRow } from '../audit/types.js';
import type { ToolContext } from '../tools/types.js';

const CID = 'conv-q-1';
const FAKE_KEY = 'fake-ibm-key-for-tests-0000000000000000';
const ctx = (conversationId = CID): ToolContext => ({ client: {} as never, apiKey: '', signal: new AbortController().signal, emit: () => {}, conversationId });

const row = (o: Partial<InventoryRow> & Record<string, unknown>): InventoryRow =>
  ({ account: 'a', type: 'vpc', service: 'is', name: 'n', resource_group: 'default', region: 'us-south', created_by: 'u', owner: 'o', project: '', flags: '', created_at: '2026-01-10T00:00:00Z', crn: 'crn:x', iam_id: 'i', tags: [], created_by_source: 'resource-controller', ...o }) as InventoryRow;

const audit = (o: Partial<AuditResult> = {}): AuditResult => ({ account_id: 'acc1', generated_at: '', inventory: [], relationships: [], dangling: [], unchecked: [], ...o });
const run = (store: Map<string, AuditResult>, input: unknown, c = ctx(), exact: string[] = []) => queryAuditTool(store, exact).run(c, input);
const withAudit = (a: AuditResult, id = CID) => new Map([[id, a]]);

describe('query_audit', () => {
  it('no audit in this conversation says to run one first', async () => {
    const r = await run(new Map(), { section: 'inventory' });
    expect(JSON.stringify(r.data)).toContain('run_account_audit');
    expect(r.count).toBe(0);
    const other = await run(withAudit(audit(), 'someone-else'), { section: 'inventory' });
    expect(JSON.stringify(other.data)).toContain('run_account_audit');
  });

  it('filters by resource group and counts in code', async () => {
    const inv = [row({ name: 'a', resource_group: 'prod' }), row({ name: 'b', resource_group: 'dev' }), row({ name: 'c', resource_group: 'prod' })];
    const r = await run(withAudit(audit({ inventory: inv })), { section: 'inventory', filters: [{ field: 'resource_group', op: 'eq', value: 'prod' }] });
    expect(r.count).toBe(2);
    expect((r.data as { rows: InventoryRow[] }).rows.map((x) => x.name)).toEqual(['a', 'c']);
  });

  it('gt and lt work on numbers and ISO dates', async () => {
    const inv = [row({ name: 'old', created_at: '2025-12-31T23:59:59Z', size: 5 }), row({ name: 'new', created_at: '2026-03-01', size: 20 })];
    const store = withAudit(audit({ inventory: inv }));
    const names = async (f: unknown) => ((await run(store, { section: 'inventory', filters: [f] })).data as { rows: InventoryRow[] }).rows.map((x) => x.name);
    expect(await names({ field: 'created_at', op: 'gt', value: '2026-01-01' })).toEqual(['new']);
    expect(await names({ field: 'created_at', op: 'lt', value: '2026-01-01' })).toEqual(['old']);
    expect(await names({ field: 'size', op: 'gt', value: 10 })).toEqual(['new']);
    expect(await names({ field: 'size', op: 'lte', value: 5 })).toEqual(['old']);
    expect(await names({ field: 'size', op: 'gte', value: 20 })).toEqual(['new']);
  });

  it('limit cuts rows but not count', async () => {
    const inv = Array.from({ length: 30 }, (_, i) => row({ name: `n${i}` }));
    const store = withAudit(audit({ inventory: inv }));
    const r = await run(store, { section: 'inventory', limit: 5 });
    expect((r.data as { rows: unknown[] }).rows).toHaveLength(5);
    expect(r.count).toBe(30);
    expect(JSON.stringify(r.data)).toContain('Showing 5 of 30');
    for (const bad of [-3, 0, 2.5]) {
      const c = await run(store, { section: 'inventory', limit: bad });
      expect(c.count).toBe(30);
      expect((c.data as { rows: unknown[] }).rows.length).toBeGreaterThan(0);
    }
    const big = withAudit(audit({ inventory: Array.from({ length: 1500 }, (_, i) => ({ n: i }) as unknown as InventoryRow) }));
    const all = await run(big, { section: 'inventory', limit: 999999 });
    expect((all.data as { rows: unknown[] }).rows).toHaveLength(1000);
    expect(all.count).toBe(1500);
    expect((await run(big, { section: 'inventory' })).data as { rows: unknown[] }).toMatchObject({ rows: expect.any(Array) });
    expect(((await run(big, { section: 'inventory' })).data as { rows: unknown[] }).rows).toHaveLength(200);
  });

  it('compares numeric strings as numbers, ISO dates as dates, and refuses mixed types', async () => {
    const inv = [row({ name: 'ten', v: '10', d: '2026-01-10' }), row({ name: 'nine', v: '9', d: '2026-01-9' }), row({ name: 'num', v: 100, d: 5 })];
    const store = withAudit(audit({ inventory: inv }));
    const names = async (f: unknown) => ((await run(store, { section: 'inventory', filters: [f] })).data as { rows: InventoryRow[] }).rows.map((x) => x.name);
    expect(await names({ field: 'v', op: 'gt', value: '9' })).toEqual(['ten', 'num']);
    expect(await names({ field: 'v', op: 'lt', value: 50 })).toEqual(['ten', 'nine']);
    // '2026-01-9' is not ISO 8601, so it cannot be compared as a date or a number
    expect(await names({ field: 'd', op: 'gte', value: '2026-01-10' })).toEqual(['ten']);
    // a date against a number, or a number against a date, never matches
    expect(await names({ field: 'd', op: 'gt', value: 1 })).toEqual(['num']);
    const r = await run(store, { section: 'inventory', filters: [{ field: 'd', op: 'gt', value: '2026-01-01' }] });
    expect(JSON.stringify(r.data)).toMatch(/could not be compared/);
  });

  it('contains is a case-insensitive substring; present and missing ignore value', async () => {
    const inv = [row({ name: 'Web-Server', owner: '' }), row({ name: 'db', owner: 'bob', tags: ['env:Prod'] })];
    const store = withAudit(audit({ inventory: inv }));
    const names = async (f: unknown) => ((await run(store, { section: 'inventory', filters: [f] })).data as { rows: InventoryRow[] }).rows.map((x) => x.name);
    expect(await names({ field: 'name', op: 'contains', value: 'SERVER' })).toEqual(['Web-Server']);
    expect(await names({ field: 'tags', op: 'contains', value: 'prod' })).toEqual(['db']);
    expect(await names({ field: 'owner', op: 'present', value: 'ignored' })).toEqual(['db']);
    expect(await names({ field: 'owner', op: 'missing' })).toEqual(['Web-Server']);
    expect(await names({ field: 'name', op: 'ne', value: 'db' })).toEqual(['Web-Server']);
  });

  it('an unknown field: missing matches every row, other ops match nothing and say the field was not found', async () => {
    const store = withAudit(audit({ inventory: [row({ name: 'a' }), row({ name: 'b' })] }));
    expect((await run(store, { section: 'inventory', filters: [{ field: 'nope', op: 'missing' }] })).count).toBe(2);
    const r = await run(store, { section: 'inventory', filters: [{ field: 'nope', op: 'eq', value: 'x' }] });
    expect(r.count).toBe(0);
    expect((r.data as { notes: string[] }).notes.join(' ')).toContain('"nope" was not found in any row');
    expect(JSON.stringify((await run(store, { section: 'inventory', filters: [{ field: 'nope', op: 'present' }] })).data)).toContain('was not found');
  });

  it('refuses prototype keys and does not read inherited properties', async () => {
    const store = withAudit(audit({ inventory: [row({})] }));
    for (const field of ['__proto__', 'constructor', 'prototype']) {
      await expect(run(store, { section: 'inventory', filters: [{ field, op: 'missing' }] }), field).rejects.toThrow(/not allowed/);
    }
    const r = await run(store, { section: 'inventory', filters: [{ field: 'toString', op: 'present' }] });
    expect(r.count).toBe(0);
    const n = await run(store, { section: 'inventory', filters: [{ field: 'a.b', op: 'eq', value: 'x' }] });
    expect(n.count).toBe(0);
  });

  it('gives a clear error for a bad op, a missing value or a wrong value type', async () => {
    const store = withAudit(audit({ inventory: [row({})] }));
    await expect(run(store, { section: 'inventory', filters: [{ field: 'name', op: 'like', value: 'x' }] })).rejects.toThrow();
    await expect(run(store, { section: 'inventory', filters: [{ field: 'name', op: 'eq' }] })).rejects.toThrow(/needs a value/);
    await expect(run(store, { section: 'inventory', filters: [{ field: 'name', op: 'gt', value: 'abc' }] })).rejects.toThrow(/number or an ISO 8601 date/);
    await expect(run(store, { section: 'inventory', filters: [{ field: 'name', op: 'eq', value: { a: 1 } }] })).rejects.toThrow();
    await expect(run(store, { section: 'other' })).rejects.toThrow();
  });

  it('reads relationships and dangling sections', async () => {
    const a = audit({
      relationships: [{ src: 's1', rel: 'uses', dst: 'd1', note: '' }],
      dangling: [{ src: 's1', rel: 'uses', dst: 'd9', verdict: 'DELETED', why: 'gone' }, { src: 's2', rel: 'uses', dst: 'd8', verdict: 'unverified', why: '' }],
    });
    const store = withAudit(a);
    expect((await run(store, { section: 'relationships' })).count).toBe(1);
    expect((await run(store, { section: 'dangling', filters: [{ field: 'verdict', op: 'eq', value: 'DELETED' }] })).count).toBe(1);
  });

  it('removes a key from the rows it returns', async () => {
    const store = withAudit(audit({ inventory: [row({ name: 'x', flags: `api_key=${FAKE_KEY}`, owner: FAKE_KEY })] }));
    const r = await run(store, { section: 'inventory' }, ctx(), [FAKE_KEY]);
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
  });

  it('is not strict and has a description that names run_account_audit', () => {
    const t = queryAuditTool(new Map());
    expect(toAnthropicTools([t]).map((x) => x.strict)).toEqual([false]);
    expect(t.name).toBe('query_audit');
    expect(t.description).toContain('run_account_audit');
  });
});

describe('the audit store', () => {
  it('run_account_audit keeps the last result for the conversation only', async () => {
    const store = createAuditStore();
    const first = audit({ account_id: 'first' });
    const second = audit({ account_id: 'second' });
    const runAudit = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const tool = auditTool(runAudit, store);
    await tool.run(ctx('c1'), {}).catch(() => undefined);
    expect(store.get('c1')?.account_id).toBe('first');
    await tool.run(ctx('c1'), {}).catch(() => undefined);
    expect(store.get('c1')?.account_id).toBe('second');
    expect(store.size).toBe(1);
  });

  it('keeps at most 50 conversations and drops the oldest', () => {
    const store = createAuditStore();
    for (let i = 0; i < 60; i++) rememberAudit(store, `c${i}`, audit({ account_id: String(i) }));
    expect(store.size).toBe(50);
    expect(store.has('c0')).toBe(false);
    expect(store.has('c59')).toBe(true);
    rememberAudit(store, 'c10', audit({ account_id: 'again' }));
    rememberAudit(store, 'new', audit());
    expect(store.has('c10')).toBe(true);
    expect(store.has('c11')).toBe(false);
  });

  it('does not keep an audit with no conversation id', () => {
    const store = createAuditStore();
    rememberAudit(store, '', audit());
    expect(store.size).toBe(0);
  });
});

// Rows as audit/vendor/build_inventory.py csv_row writes them: '-' is the audit's empty marker.
const realRow = (o: Record<string, unknown>) =>
  row({ resource_group: '-', created_by: '-', owner: '-', project: '-', flags: '-', created_at: '-', ...o });

describe('query_audit on the real audit shape', () => {
  const store = withAudit(audit({ inventory: [
    realRow({ name: 'tagged', owner: 'bob', project: 'p1', resource_group: 'prod', created_at: '2026-01-10' }),
    realRow({ name: 'bare1' }),
    realRow({ name: 'bare2', flags: 'orphan:yes' }),
  ] }));
  const names = async (f: unknown) => ((await run(store, { section: 'inventory', filters: [f] })).data as { rows: InventoryRow[] }).rows.map((x) => x.name);

  it("'-' counts as empty for missing, present and ne", async () => {
    expect(await names({ field: 'owner', op: 'missing' })).toEqual(['bare1', 'bare2']);
    expect(await names({ field: 'owner', op: 'present' })).toEqual(['tagged']);
    expect(await names({ field: 'resource_group', op: 'missing' })).toEqual(['bare1', 'bare2']);
    expect(await names({ field: 'flags', op: 'present' })).toEqual(['bare2']);
    expect(await names({ field: 'created_at', op: 'present' })).toEqual(['tagged']);
    expect(await names({ field: 'owner', op: 'ne', value: 'bob' })).toEqual(['bare1', 'bare2']);
    expect(await names({ field: 'owner', op: 'eq', value: '-' })).toEqual(['bare1', 'bare2']);
  });

  it('a date field holding the empty marker is not compared as a date', async () => {
    expect(await names({ field: 'created_at', op: 'gt', value: '2026-01-01' })).toEqual(['tagged']);
  });

  it('the description says - is the empty marker', () => {
    expect(queryAuditTool(new Map()).description).toContain("'-'");
  });
});

describe('query_audit edge cases', () => {
  it('reads zone-less date-times as UTC whatever the server time zone', async () => {
    const store = withAudit(audit({ inventory: [row({ name: 'x', d: '2026-01-09T20:00:00' })] }));
    const f = { section: 'inventory', filters: [{ field: 'd', op: 'gt', value: '2026-01-10T00:00:00Z' }] };
    const old = process.env.TZ;
    try {
      const counts: number[] = [];
      for (const tz of ['UTC', 'America/Los_Angeles']) {
        process.env.TZ = tz;
        counts.push((await run(store, f)).count as number);
      }
      expect(counts).toEqual([0, 0]);
    } finally {
      if (old === undefined) delete process.env.TZ;
      else process.env.TZ = old;
    }
  });

  it("eq 'null' does not match a null field", async () => {
    const store = withAudit(audit({ inventory: [row({ nul: null })] }));
    expect((await run(store, { section: 'inventory', filters: [{ field: 'nul', op: 'eq', value: 'null' }] })).count).toBe(0);
  });

  it('a bad limit is replaced with a note, and null limit or value is accepted as absent', async () => {
    const store = withAudit(audit({ inventory: [row({ name: 'a' })] }));
    for (const limit of [0, -1, 1.5]) {
      const r = await run(store, { section: 'inventory', limit });
      expect((r.data as { notes: string[] }).notes.join(' ')).toContain('limit must be a whole number from 1 to 1000; using 200');
    }
    expect((await run(store, { section: 'inventory', limit: null })).count).toBe(1);
    expect((await run(store, { section: 'inventory', filters: [{ field: 'name', op: 'present', value: null }] })).count).toBe(1);
    await expect(run(store, { section: 'inventory', filters: [{ field: 'name', op: 'eq', value: null }] })).rejects.toThrow(/needs a value/);
  });

  it('a reply is cut to 60,000 characters, with the true count and the rows cut said', async () => {
    const inv = Array.from({ length: 1000 }, (_, i) => row({ name: `n${i}`, flags: 'x'.repeat(200) }));
    const r = await run(withAudit(audit({ inventory: inv })), { section: 'inventory', limit: 1000 });
    expect(JSON.stringify(r.data).length).toBeLessThanOrEqual(61_000);
    expect(r.count).toBe(1000);
    expect((r.data as { notes: string[] }).notes.join(' ')).toMatch(/rows cut/);
    expect((r.data as { rows: unknown[] }).rows.length).toBeLessThan(1000);
  });
});

describe('query_audit and "no creator" questions', () => {
  // After attribution (audit/run_audit.py _attribute) an unknown creator is text, not '-'.
  const store = withAudit(audit({ inventory: [
    row({ name: 'rc', created_by: 'bob@example.com', created_by_source: 'resource-controller' }),
    row({ name: 'sid', created_by: 'not recorded by IBM', created_by_source: 'not-recorded-by-ibm' }),
    row({ name: 'gone', created_by: 'unknown, no audit record', created_by_source: 'unknown' }),
  ] }));
  const names = async (value: string) =>
    ((await run(store, { section: 'inventory', filters: [{ field: 'created_by_source', op: 'eq', value }] })).data as { rows: InventoryRow[] }).rows.map((x) => x.name);

  it('created_by_source finds the rows with no known creator', async () => {
    expect(await names('unknown')).toEqual(['gone']);
    expect(await names('not-recorded-by-ibm')).toEqual(['sid']);
    expect((await run(store, { section: 'inventory', filters: [{ field: 'created_by', op: 'missing' }] })).count).toBe(0);
  });

  it('the description sends "no creator" questions to created_by_source and both values', () => {
    const d = queryAuditTool(new Map()).description;
    for (const s of ['created_by_source', "'unknown'", "'not-recorded-by-ibm'"]) expect(d).toContain(s);
  });
});
