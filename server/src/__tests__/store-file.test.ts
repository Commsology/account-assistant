import { chmodSync, mkdtempSync, mkdirSync, readdirSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFileStore } from '../store/file.js';
import { createStoreFromEnv } from '../store/index.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type RecordEvent } from '../store/types.js';
import { storeContract } from './store-contract.js';

const folder = (): string => mkdtempSync(join(tmpdir(), 'aa-store-'));
const ev = (n: number): RecordEvent => ({ time: new Date(Date.UTC(2026, 9, 30, 12, 0, n)).toISOString(), iam_id: 'IBMid-a', type: 'tool_call', model: 'claude', detail: { n } });

describe('memory store', () => storeContract(() => createMemoryStore()));
describe('folder store (shared contract)', () => storeContract(() => createFileStore(folder())));

describe('folder store', () => {
  it('two stores on one folder let exactly one claim a proposal', async () => {
    const dir = folder();
    const a = createFileStore(dir);
    const b = createFileStore(dir);
    const got = await Promise.all([a.claimProposal('IBMid-a', 'p-1'), b.claimProposal('IBMid-a', 'p-1')]);
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it('two stores on one folder see each other\'s records', async () => {
    const dir = folder();
    await createFileStore(dir).appendRecord(ev(1));
    expect(await createFileStore(dir).listRecords('IBMid-a', {})).toHaveLength(1);
  });

  it('never reads a half-written file as a record, and leaves no temp file behind', async () => {
    const dir = folder();
    const s = createFileStore(dir);
    await s.appendRecord(ev(1));
    const day = join(dir, 'records', 'IBMid-a', '2026-10-30');
    expect(readdirSync(day).every((f) => f.endsWith('.json'))).toBe(true);
    writeFileSync(join(day, '2026-10-30T12:00:09.000Z-ffff.json.tmp'), '{"time":"2026-10-30T12:00:');
    expect((await s.listRecords('IBMid-a', {})).map((e) => e.detail.n)).toEqual([1]);
  });

  it('a lenient read skips a damaged record; a strict read fails', async () => {
    const dir = folder();
    const s = createFileStore(dir);
    await s.appendRecord(ev(1));
    const day = join(dir, 'records', 'IBMid-a', '2026-10-30');
    writeFileSync(join(day, '2026-10-30T12:00:09.000Z-ffff.json'), '{"time":');
    expect(await s.listRecords('IBMid-a', {})).toHaveLength(1);
    await expect(s.listRecords('IBMid-a', { strict: true })).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('ping rejects when the folder is missing', async () => {
    const dir = folder();
    const s = createFileStore(dir);
    rmdirSync(dir);
    await expect(s.ping()).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('refuses an iam id that is not path-safe', async () => {
    const s = createFileStore(folder());
    await expect(s.listRecords('../x', {})).rejects.toThrow('Not a valid ID.');
  });

  it('creates its sub-folders on first write', async () => {
    const dir = join(folder(), 'nested');
    mkdirSync(dir);
    await createFileStore(dir).putEntryMark({ entry_id: 'e-1', date: '2026-11-01', deployment_id: 'd' });
    expect(readdirSync(join(dir, 'entry-marks'))).toEqual(['e-1.json']);
  });

  it('createStoreFromEnv returns the folder store when AA_STORE_DIR is set', async () => {
    const dir = folder();
    await createStoreFromEnv({ AA_STORE_DIR: dir }, fetch).appendRecord(ev(1));
    expect(readdirSync(join(dir, 'records'))).toEqual(['IBMid-a']);
  });

  it('makes the folder and every sub-folder private (0700) and every file 0600', async () => {
    const dir = folder();
    chmodSync(dir, 0o755);
    const s = createFileStore(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    await s.appendRecord(ev(1));
    await s.claimProposal('IBMid-a', 'p-1');
    const day = join(dir, 'records', 'IBMid-a', '2026-10-30');
    for (const d of [join(dir, 'records'), join(dir, 'records', 'IBMid-a'), day, join(dir, 'used')]) expect(statSync(d).mode & 0o777).toBe(0o700);
    const file = join(day, readdirSync(day)[0]!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'used', 'IBMid-a', 'p-1.json')).mode & 0o777).toBe(0o600);
  });

  it('refuses a symlink in place of a record file', async () => {
    const dir = folder();
    const s = createFileStore(dir);
    await s.appendRecord(ev(1));
    const day = join(dir, 'records', 'IBMid-a', '2026-10-30');
    const outside = join(folder(), 'other.json');
    writeFileSync(outside, JSON.stringify(ev(2)));
    symlinkSync(outside, join(day, '2026-10-30T12:00:09.000Z-ffff.json'));
    expect(await s.listRecords('IBMid-a', {})).toHaveLength(1);
    await expect(s.listRecords('IBMid-a', { strict: true })).rejects.toBeInstanceOf(StoreUnavailable);
    const deps = join(dir, 'deployments', 'IBMid-a');
    mkdirSync(deps, { recursive: true });
    symlinkSync(outside, join(deps, 'd-1.json'));
    await expect(s.getDeployment('IBMid-a', 'd-1')).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('counts the deployment records of a user that cannot be read or parsed, and skips the others', async () => {
    const dir = folder();
    const s = createFileStore(dir);
    await s.putDeployment({ id: 'd-1', iam_id: 'IBMid-a' } as never);
    const deps = join(dir, 'deployments', 'IBMid-a');
    writeFileSync(join(deps, 'd-2.json'), '{"id":');
    const outside = join(folder(), 'other.json');
    writeFileSync(outside, '{}');
    symlinkSync(outside, join(deps, 'd-3.json'));
    writeFileSync(join(deps, 'notes.txt'), 'x');
    expect(await s.unreadableDeployments('IBMid-a')).toBe(2);
    expect(await s.unreadableDeployments('IBMid-b')).toBe(0);
    expect((await s.listDeployments('IBMid-a')).map((d) => d.id)).toEqual(['d-1']);
  });

  it('a bad id says so plainly, and an id may not start with a dot', async () => {
    const s = createFileStore(folder());
    await expect(s.claimProposal('IBMid-a', '.hidden')).rejects.toThrow('Not a valid ID.');
    await expect(s.listRecords('.x', {})).rejects.toThrow('Not a valid ID.');
  });
});
