import { expect, it } from 'vitest';
import type { Deployment } from '../deploy/types.js';
import type { RecordEvent, Store } from '../store/types.js';

const ev = (iam_id: string, n: number, extra: Partial<RecordEvent> = {}): RecordEvent => ({
  time: new Date(Date.UTC(2026, 9, 30, 12, 0, n)).toISOString(),
  iam_id,
  type: 'tool_call',
  model: 'claude',
  detail: { n },
  ...extra,
});

const dep = (iam_id: string, id: string): Deployment =>
  ({ id, iam_id, created: '2026-11-01T00:00:00.000Z', entry_id: 'e-1', flavor: 'f', locator: 'l', name: 'n', region: 'eu-de', resource_group: 'rg', inputs: {}, state: 'planned' }) as unknown as Deployment;

/** The behaviour every Store must have. Call it inside a describe block. */
export function storeContract(make: () => Store): void {
  it('lists only the caller\'s records, newest first', async () => {
    const s = make();
    await s.appendRecord(ev('IBMid-a', 1));
    await s.appendRecord(ev('IBMid-a', 2));
    await s.appendRecord(ev('IBMid-b', 3));
    expect((await s.listRecords('IBMid-a', {})).map((e) => e.detail.n)).toEqual([2, 1]);
    expect(await s.listRecords('IBMid-c', {})).toEqual([]);
  });

  it('filters records by day and respects limit, strict or not', async () => {
    const s = make();
    await s.appendRecord(ev('IBMid-a', 1));
    await s.appendRecord(ev('IBMid-a', 2, { time: '2026-10-29T10:00:00.000Z' }));
    expect((await s.listRecords('IBMid-a', { day: '2026-10-29' })).map((e) => e.detail.n)).toEqual([2]);
    expect(await s.listRecords('IBMid-a', { limit: 1 })).toHaveLength(1);
    expect(await s.listRecords('IBMid-a', { strict: true })).toHaveLength(2);
  });

  it('claimProposal is true once per user and proposal, then false', async () => {
    const s = make();
    expect(await s.claimProposal('IBMid-a', 'p-1')).toBe(true);
    expect(await s.claimProposal('IBMid-a', 'p-1')).toBe(false);
    expect(await s.claimProposal('IBMid-b', 'p-1')).toBe(true);
  });

  it('releaseProposal lets a claimed proposal be claimed again, and is harmless when nothing is claimed', async () => {
    const s = make();
    await s.releaseProposal('IBMid-a', 'p-0');
    await s.claimProposal('IBMid-a', 'p-1');
    await s.releaseProposal('IBMid-a', 'p-1');
    expect(await s.claimProposal('IBMid-a', 'p-1')).toBe(true);
  });

  it('keeps deployments private to their user', async () => {
    const s = make();
    await s.putDeployment(dep('IBMid-a', 'd-1'));
    await s.putDeployment(dep('IBMid-b', 'd-2'));
    expect((await s.getDeployment('IBMid-a', 'd-1'))?.id).toBe('d-1');
    expect(await s.getDeployment('IBMid-b', 'd-1')).toBeUndefined();
    expect((await s.listDeployments('IBMid-a')).map((d) => d.id)).toEqual(['d-1']);
    expect((await s.listAllDeployments()).map((d) => d.id).sort()).toEqual(['d-1', 'd-2']);
  });

  it('counts no unreadable deployment records when every record reads', async () => {
    const s = make();
    await s.putDeployment(dep('IBMid-a', 'd-1'));
    expect(await s.unreadableDeployments('IBMid-a')).toBe(0);
  });

  it('keeps only the first entry mark', async () => {
    const s = make();
    await s.putEntryMark({ entry_id: 'e-1', date: '2026-11-01', deployment_id: 'd-A' });
    await s.putEntryMark({ entry_id: 'e-1', date: '2026-11-02', deployment_id: 'd-B' });
    expect(await s.listEntryMarks()).toEqual([{ entry_id: 'e-1', date: '2026-11-01', deployment_id: 'd-A' }]);
  });

  it('getCorpusSnapshot is null until put', async () => {
    const s = make();
    expect(await s.getCorpusSnapshot()).toBeNull();
    const snap = { version: 3 as const, parts: { catalog: { entries: [], refreshed_at: '2026-10-30T00:00:00.000Z' }, refarch: undefined, archcenter: undefined } };
    await s.putCorpusSnapshot(snap);
    expect((await s.getCorpusSnapshot())?.parts.catalog?.refreshed_at).toBe('2026-10-30T00:00:00.000Z');
  });

  it('ping resolves when the store is there', async () => {
    await expect(make().ping()).resolves.toBeUndefined();
  });
}
