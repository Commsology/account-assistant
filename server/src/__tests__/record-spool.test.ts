import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spooledStore, SPOOL_DIR } from '../local/recordSpool.js';
import { RecordRefused, StoreUnavailable, type RecordEvent, type Store } from '../store/types.js';

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});
const newHome = (): string => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-spool-'));
  homes.push(h);
  return h;
};

/** A store whose appendRecord fails while `down` is true. Every record it stored is kept. */
function fakeInner() {
  const state = { down: false, refuse: (_e: RecordEvent) => false, sent: [] as RecordEvent[], calls: 0 };
  const inner = {
    async appendRecord(e: RecordEvent) {
      state.calls++;
      if (state.refuse(e)) throw new RecordRefused();
      if (state.down) throw new StoreUnavailable();
      state.sent.push(e);
    },
  } as unknown as Store;
  return { inner, state };
}

/** When `rec` records are written. A test of held records sets its clock to this: they expire after 7 days. */
const WRITTEN = '2026-12-04T10:00:00.000Z';

const rec = (type: RecordEvent['type'], detail: Record<string, unknown> = {}, iam = 'IBMid-A'): RecordEvent => ({
  time: WRITTEN,
  iam_id: iam,
  type,
  model: 'claude',
  conversation_id: 'c1',
  model_version: 'v1',
  detail,
});

const spoolText = (home: string): string => {
  const dir = path.join(home, SPOOL_DIR);
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('');
};
const spoolFiles = (home: string): string[] => {
  const dir = path.join(home, SPOOL_DIR);
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => path.join(dir, f)) : [];
};

const base = (home: string, extra: Partial<Parameters<typeof spooledStore>[1]> = {}) => ({
  home,
  exact: ['fake-ibm-key-0001'],
  identity: async () => ({ iamId: 'IBMid-A' }),
  retryMs: [],
  everyMs: 0,
  ...extra,
});

describe('spooledStore', () => {
  it('a proposal or decision that cannot be written fails at once and is never kept', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    const s = spooledStore(inner, base(home));
    await expect(s.appendRecord(rec('proposal'))).rejects.toBeInstanceOf(StoreUnavailable);
    await expect(s.appendRecord(rec('decision'))).rejects.toBeInstanceOf(StoreUnavailable);
    expect(state.calls).toBe(2);
    expect(spoolText(home)).toBe('');
  });

  it('a background record that cannot be written is kept, and the write still fails so the caller can say so', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home));
    for (const type of ['tool_call', 'command', 'model_event', 'cost', 'apply', 'readback'] as const) {
      await expect(s.appendRecord(rec(type, { n: type }))).rejects.toBeInstanceOf(StoreUnavailable);
    }
    // One attempt in line each: the person's answer never waits for a retry.
    expect(state.calls).toBe(6);
    const lines = spoolText(home).trim().split('\n').map((l) => JSON.parse(l) as RecordEvent);
    expect(lines.map((l) => l.type)).toEqual(['tool_call', 'command', 'model_event', 'cost', 'apply', 'readback']);
    expect(lines[0]!.detail.queued_at).toBe('2026-12-04T10:00:00.000Z');
    expect(lines[0]!.detail.record_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('the spool file is readable by its owner only', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await spooledStore(inner, base(home)).appendRecord(rec('command')).catch(() => undefined);
    const [file] = spoolFiles(home);
    expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(home, SPOOL_DIR)).mode & 0o777).toBe(0o700);
  });

  it('every background record carries a stable id; a proposal or decision does not change', async () => {
    const { inner, state } = fakeInner();
    const s = spooledStore(inner, base(newHome()));
    await s.appendRecord(rec('command', { a: 1 }));
    await s.appendRecord(rec('decision', { a: 2 }));
    expect(state.sent[0]!.detail).toEqual({ a: 1, record_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(state.sent[1]!.detail).toEqual({ a: 2 });
  });

  it('a kept record is sent later with the same id, once', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home));
    await s.appendRecord(rec('readback', { card_id: 'k1' })).catch(() => undefined);
    const kept = JSON.parse(spoolText(home)) as RecordEvent;
    state.down = false;
    await s.replay();
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]!.detail).toEqual(kept.detail);
    expect(spoolText(home)).toBe('');
    await s.replay();
    expect(state.sent).toHaveLength(1);
  });

  it('a record still failing on replay stays kept, in order', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home));
    await s.appendRecord(rec('command', { n: 1 })).catch(() => undefined);
    await s.appendRecord(rec('command', { n: 2 })).catch(() => undefined);
    await s.replay();
    const lines = spoolText(home).trim().split('\n').map((l) => (JSON.parse(l) as RecordEvent).detail.n);
    expect(lines).toEqual([1, 2]);
  });

  it('the next write that works sends the kept records too', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home));
    await s.appendRecord(rec('cost', { n: 'old' })).catch(() => undefined);
    state.down = false;
    await s.appendRecord(rec('cost', { n: 'new' }));
    await vi.waitFor(() => expect(state.sent.map((e) => e.detail.n).sort()).toEqual(['new', 'old']));
  });

  it('a kept record is retried on its own after a short wait', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home, { retryMs: [5, 10] }));
    await s.appendRecord(rec('tool_call')).catch(() => undefined);
    state.down = false;
    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
  });

  it('records kept by an earlier run are sent when the app starts', async () => {
    const home = newHome();
    const first = fakeInner();
    first.state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await spooledStore(first.inner, base(home, { pid: 111, alive: () => false })).appendRecord(rec('apply')).catch(() => undefined);
    const second = fakeInner();
    spooledStore(second.inner, base(home, { pid: 222, alive: () => false }));
    await vi.waitFor(() => expect(second.state.sent).toHaveLength(1));
    expect(spoolText(home)).toBe('');
  });

  it('keys and tokens are removed before a record reaches the disk', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eHh4eHh4eHgifQ.c2lnbmF0dXJlc2lnbmF0dXJl';
    await spooledStore(inner, base(home)).appendRecord(rec('command', { command: 'ibmcloud login --apikey fake-ibm-key-0001', token: jwt })).catch(() => undefined);
    const text = spoolText(home);
    expect(text).not.toBe('');
    expect(text).not.toContain('fake-ibm-key-0001');
    expect(text).not.toContain(jwt);
  });

  it('a full spool keeps no more and reports the record it could not keep', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home, { maxBytes: 400 }));
    await s.appendRecord(rec('command', { pad: 'x'.repeat(100) })).catch(() => undefined);
    const size = spoolText(home).length;
    await s.appendRecord(rec('command', { pad: 'y'.repeat(300) })).catch(() => undefined);
    expect(spoolText(home).length).toBe(size);
    expect(err.mock.calls.flat().join(' ')).toContain('record lost');
  });

  it('a record kept for another user is not sent as this user', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home, { identity: async () => ({ iamId: 'IBMid-B' }), now: () => Date.parse(WRITTEN) }));
    await s.appendRecord(rec('command', {}, 'IBMid-A')).catch(() => undefined);
    state.down = false;
    await s.replay();
    expect(state.sent).toHaveLength(0);
    expect(spoolText(home)).toContain('IBMid-A');
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toContain('records held for another user: 1');
  });

  it('two replays at the same time send each record once', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home));
    for (let i = 0; i < 3; i++) await s.appendRecord(rec('command', { i })).catch(() => undefined);
    state.down = false;
    await Promise.all([s.replay(), s.replay()]);
    expect(state.sent.map((e) => e.detail.i)).toEqual([0, 1, 2]);
  });

  it('another running app on the same home leaves this app\'s kept records alone', async () => {
    const home = newHome();
    const a = fakeInner();
    a.state.down = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sa = spooledStore(a.inner, base(home, { pid: 111, alive: () => true }));
    await sa.appendRecord(rec('command')).catch(() => undefined);
    const b = fakeInner();
    const sb = spooledStore(b.inner, base(home, { pid: 222, alive: (pid) => pid === 111 }));
    await sb.replay();
    expect(b.state.sent).toHaveLength(0);
    a.state.down = false;
    await sa.replay();
    expect(a.state.sent).toHaveLength(1);
  });

  it('a record the service refuses is not kept, since sending it again cannot work; it is reported', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.refuse = () => true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(spooledStore(inner, base(home)).appendRecord(rec('command'))).rejects.toBeInstanceOf(StoreUnavailable);
    expect(spoolText(home)).toBe('');
    expect(err.mock.calls.flat().join(' ')).toContain('record lost');
  });

  it('a kept record the service later refuses is dropped and reported, and does not hold up the rest', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = spooledStore(inner, base(home));
    await s.appendRecord(rec('command', { n: 1 })).catch(() => undefined);
    await s.appendRecord(rec('command', { n: 2 })).catch(() => undefined);
    state.down = false;
    state.refuse = (e) => e.detail.n === 1;
    await s.replay();
    expect(state.sent.map((e) => e.detail.n)).toEqual([2]);
    expect(spoolText(home)).toBe('');
    expect(err.mock.calls.flat().join(' ')).toContain('record lost');
  });
});

describe('spooledStore, failure cases', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const logged = (err: ReturnType<typeof quiet>) => err.mock.calls.flat().join(' ');
  const DAY = 24 * 60 * 60 * 1000;

  it('a record that cannot even be prepared for the spool fails as StoreUnavailable and is reported, never as another error', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    const err = quiet();
    // JSON cannot hold a BigInt, so preparing the record for the disk throws.
    const r = await spooledStore(inner, base(home)).appendRecord(rec('command', { n: BigInt(1) })).catch((x: unknown) => x);
    expect(r).toBeInstanceOf(StoreUnavailable);
    expect(logged(err)).toContain('record lost');
  });

  it('keys deep inside the detail and inside long strings are removed before the disk', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    quiet();
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eHh4eHh4eHgifQ.c2lnbmF0dXJlc2lnbmF0dXJl';
    const long = `${'a'.repeat(20_000)} fake-ibm-key-0001 ${'b'.repeat(20_000)}`;
    await spooledStore(inner, base(home)).appendRecord(rec('tool_call', { input: { steps: [{ args: ['--apikey', 'fake-ibm-key-0001'] }, { auth: { bearer_token: jwt } }] }, out: long })).catch(() => undefined);
    const text = spoolText(home);
    expect(text).toContain('a'.repeat(100));
    expect(text).not.toContain('fake-ibm-key-0001');
    expect(text).not.toContain(jwt);
  });

  it('a corrupt or cut-off line is dropped and reported, and the rest is sent', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    const err = quiet();
    const s = spooledStore(inner, base(home));
    await s.appendRecord(rec('command', { n: 1 })).catch(() => undefined);
    const [file] = spoolFiles(home);
    fs.appendFileSync(file!, '{"type":"command","detail":{"n":\n');
    await s.appendRecord(rec('command', { n: 2 })).catch(() => undefined);
    state.down = false;
    await s.replay();
    expect(state.sent.map((e) => e.detail.n)).toEqual([1, 2]);
    expect(logged(err)).toContain('record lost: a kept record could not be read');
    expect(spoolText(home)).toBe('');
  });

  it('records held for another user expire after 7 days and are reported as discarded', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    const err = quiet();
    let clock = Date.parse('2026-12-04T10:00:00.000Z');
    const s = spooledStore(inner, base(home, { identity: async () => ({ iamId: 'IBMid-B' }), now: () => clock }));
    await s.appendRecord(rec('command', {}, 'IBMid-A')).catch(() => undefined);
    state.down = false;
    await s.replay();
    expect(spoolText(home)).toContain('IBMid-A');
    clock += 8 * DAY;
    await s.replay();
    expect(spoolText(home)).toBe('');
    expect(state.sent).toHaveLength(0);
    expect(logged(err)).toContain('records discarded: held for another user: 1');
  });

  it('records held for another user take at most a quarter of the spool, so this user\'s records still fit', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    const err = quiet();
    const s = spooledStore(inner, base(home, { identity: async () => ({ iamId: 'IBMid-B' }), maxBytes: 4000, now: () => Date.parse(WRITTEN) }));
    for (let i = 0; i < 6; i++) await s.appendRecord(rec('command', { i, pad: 'x'.repeat(300) }, 'IBMid-A')).catch(() => undefined);
    state.down = false;
    await s.replay();
    const held = spoolText(home).trim().split('\n').map((l) => (JSON.parse(l) as RecordEvent).detail.i as number);
    expect(Buffer.byteLength(spoolText(home))).toBeLessThanOrEqual(1000);
    // The newest are kept.
    expect(held[held.length - 1]).toBe(5);
    expect(logged(err)).toMatch(/records discarded: held for another user: \d+/);
    state.down = true;
    const before = logged(err).split('record lost').length;
    await s.appendRecord(rec('command', { mine: true, pad: 'y'.repeat(1500) }, 'IBMid-B')).catch(() => undefined);
    expect(logged(err).split('record lost').length).toBe(before);
    expect(spoolText(home)).toContain('"mine":true');
  });

  it('a file left by a writer whose pid now looks alive (reused or another user\'s) is claimed once it is old', async () => {
    const home = newHome();
    const a = fakeInner();
    a.state.down = true;
    quiet();
    await spooledStore(a.inner, base(home, { pid: 111, alive: () => true })).appendRecord(rec('command')).catch(() => undefined);
    const [file] = spoolFiles(home);
    const old = new Date(Date.now() - 2 * DAY);
    fs.utimesSync(file!, old, old);
    const b = fakeInner();
    await spooledStore(b.inner, base(home, { pid: 222, alive: () => true })).replay();
    expect(b.state.sent).toHaveLength(1);
  });

  it('a kept record is not lost when putting it back fails, and is sent on a later replay', async () => {
    const home = newHome();
    const { inner, state } = fakeInner();
    state.down = true;
    quiet();
    const s = spooledStore(inner, base(home));
    await s.appendRecord(rec('command', { n: 1 })).catch(() => undefined);
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await s.replay();
    write.mockRestore();
    state.down = false;
    await s.replay();
    expect(state.sent.map((e) => e.detail.n)).toEqual([1]);
    expect(spoolText(home)).toBe('');
  });

  it('records put back after a failed replay stay before records kept during it', async () => {
    const home = newHome();
    let release: (() => void) | undefined;
    let mode: 'down' | 'hold' = 'down';
    const sent: RecordEvent[] = [];
    const inner = {
      async appendRecord(e: RecordEvent) {
        if (mode === 'hold') {
          mode = 'down';
          await new Promise<void>((r) => (release = r));
          throw new StoreUnavailable();
        }
        if (mode === 'down') throw new StoreUnavailable();
        sent.push(e);
      },
    } as unknown as Store;
    quiet();
    const s = spooledStore(inner, base(home));
    await s.appendRecord(rec('command', { n: 1 })).catch(() => undefined);
    mode = 'hold';
    const replaying = s.replay();
    await vi.waitFor(() => expect(release).toBeDefined());
    await s.appendRecord(rec('command', { n: 2 })).catch(() => undefined);
    release!();
    await replaying;
    const order = spoolText(home).trim().split('\n').map((l) => (JSON.parse(l) as RecordEvent).detail.n);
    expect(order).toEqual([1, 2]);
  });

  it('a symlink in place of the spool folder is refused, not followed', async () => {
    const home = newHome();
    const elsewhere = newHome();
    fs.symlinkSync(elsewhere, path.join(home, SPOOL_DIR));
    const { inner, state } = fakeInner();
    state.down = true;
    const err = quiet();
    await spooledStore(inner, base(home)).appendRecord(rec('command')).catch(() => undefined);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(logged(err)).toContain('record lost');
  });

  it('a symlink in place of a spool file is refused, not followed, and never read', async () => {
    const home = newHome();
    const dir = path.join(home, SPOOL_DIR);
    fs.mkdirSync(dir, { mode: 0o700 });
    const outside = path.join(newHome(), 'target');
    fs.writeFileSync(outside, `${JSON.stringify(rec('command', { planted: true }))}\n`);
    fs.symlinkSync(outside, path.join(dir, '333.jsonl'));
    fs.symlinkSync(outside, path.join(dir, '444.jsonl'));
    const { inner, state } = fakeInner();
    state.down = true;
    const err = quiet();
    const s = spooledStore(inner, base(home, { pid: 444, alive: () => false }));
    await s.appendRecord(rec('command', { mine: 1 })).catch(() => undefined);
    expect(fs.readFileSync(outside, 'utf8')).not.toContain('"mine"');
    expect(logged(err)).toContain('record lost');
    state.down = false;
    await s.replay();
    expect(state.sent.some((e) => e.detail.planted)).toBe(false);
  });
});
