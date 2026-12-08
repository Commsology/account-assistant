import { describe, expect, it } from 'vitest';
import { createMemoryStore } from '../store/memory.js';
import type { RecordEvent } from '../store/types.js';

const ev = (iam_id: string, n: number, extra: Partial<RecordEvent> = {}): RecordEvent => ({
  time: new Date(Date.UTC(2026, 9, 30, 12, 0, n)).toISOString(),
  iam_id,
  type: 'tool_call',
  model: 'claude',
  detail: { n },
  ...extra,
});

describe('memory store', () => {
  it('appendRecord then listRecords returns only that user\'s events, newest first', async () => {
    const s = createMemoryStore();
    await s.appendRecord(ev('IBMid-a', 1));
    await s.appendRecord(ev('IBMid-a', 2));
    await s.appendRecord(ev('IBMid-b', 3));
    const got = await s.listRecords('IBMid-a', {});
    expect(got.map((e) => e.detail.n)).toEqual([2, 1]);
  });

  it('listRecords never returns another iam_id', async () => {
    const s = createMemoryStore();
    await s.appendRecord(ev('IBMid-b', 1));
    expect(await s.listRecords('IBMid-a', {})).toEqual([]);
  });

  it('listRecords filters by day and respects limit', async () => {
    const s = createMemoryStore();
    await s.appendRecord(ev('IBMid-a', 1));
    await s.appendRecord(ev('IBMid-a', 2, { time: '2026-10-29T10:00:00.000Z' }));
    expect((await s.listRecords('IBMid-a', { day: '2026-10-29' })).map((e) => e.detail.n)).toEqual([2]);
    expect(await s.listRecords('IBMid-a', { limit: 1 })).toHaveLength(1);
  });

  it('stores a record as given: redaction is the caller\'s job', async () => {
    const s = createMemoryStore();
    await s.appendRecord(ev('IBMid-a', 1, { detail: { text: 'sk-ant-xyz' } }));
    expect((await s.listRecords('IBMid-a', {}))[0].detail.text).toBe('sk-ant-xyz');
  });

  it('releaseProposal lets a claimed proposal be claimed again', async () => {
    const s = createMemoryStore();
    await s.claimProposal('IBMid-a', 'p-1');
    await s.releaseProposal('IBMid-a', 'p-1');
    expect(await s.claimProposal('IBMid-a', 'p-1')).toBe(true);
  });

  it('claimProposal is true once per user and proposal, then false', async () => {
    const s = createMemoryStore();
    expect(await s.claimProposal('IBMid-a', 'p-1')).toBe(true);
    expect(await s.claimProposal('IBMid-a', 'p-1')).toBe(false);
    expect(await s.claimProposal('IBMid-b', 'p-1')).toBe(true);
  });

  it('getCorpusSnapshot is null until put, then returns a copy', async () => {
    const s = createMemoryStore();
    expect(await s.getCorpusSnapshot()).toBeNull();
    const snap = { version: 3 as const, parts: { catalog: { entries: [], refreshed_at: '2026-10-30T00:00:00.000Z' }, refarch: undefined, archcenter: undefined } };
    await s.putCorpusSnapshot(snap);
    const got = await s.getCorpusSnapshot();
    expect(got?.parts.catalog?.refreshed_at).toBe('2026-10-30T00:00:00.000Z');
    expect(got).not.toBe(snap);
  });
});
