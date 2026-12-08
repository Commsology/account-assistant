import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { redactEntry } from '../keyGuard.js';
import { redactor } from '../model/toolResult.js';
import { RecordRefused, StoreUnavailable, type RecordEvent, type Store } from '../store/types.js';

/** The folder under the app home that holds records waiting to be sent. */
export const SPOOL_DIR = 'record-spool';

/** Written before a change: if one cannot be written the change does not run, so it is never kept to send later. */
const BEFORE_CHANGE: readonly RecordEvent['type'][] = ['proposal', 'decision'];
const MAX_BYTES = 5 * 1024 * 1024;
const RETRY_MS = [1_000, 5_000, 20_000];
const EVERY_MS = 60_000;
/** Records held for another user are discarded after this long. */
const HELD_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** A file not changed for this long is claimed whatever its writer's pid says (the pid may have been reused). */
const STALE_MS = 24 * 60 * 60 * 1000;
const { O_APPEND, O_CREAT, O_WRONLY, O_RDONLY, O_NOFOLLOW } = fs.constants;

export type SpoolOpts = {
  home: string;
  /** The key values to mask, as well as anything the key rules match. */
  exact: string[];
  /** The current user: a kept record is sent only as the user it was written for. */
  identity: () => Promise<{ iamId: string }>;
  maxBytes?: number;
  /** Waits before each retry after a record is kept. */
  retryMs?: number[];
  /** How often to try again while records are kept, after the retries. 0 turns it off. */
  everyMs?: number;
  pid?: number;
  alive?: (pid: number) => boolean;
  now?: () => number;
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * The laptop's records, kept when the service cannot take them. A proposal or decision is written once, as before: if
 * it fails, the change does not run. Any other record gets a stable id; if its one write fails it is redacted, appended
 * to this process's spool file, and the write still rejects, so callers report it as before. A record the service
 * refused as not valid or too large is never kept (it would fail again); it is logged as lost. Kept records are sent
 * again after short waits, on the next write that works, on a timer while any are kept, and when the app starts.
 * Each process appends only to its own file. A file is sent by the process that wrote it, or by any process once its
 * writer has stopped or the file is a day old, after an atomic rename that claims it. Records held for another user
 * expire after 7 days and keep at most a quarter of the spool. A symlink in the spool is never followed.
 */
export function spooledStore(inner: Store, opts: SpoolOpts): Store & { replay(): Promise<void> } {
  const dir = path.join(opts.home, SPOOL_DIR);
  const pid = opts.pid ?? process.pid;
  const alive = opts.alive ?? isAlive;
  const now = opts.now ?? Date.now;
  const own = path.join(dir, `${pid}.jsonl`);
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  const retryMs = opts.retryMs ?? RETRY_MS;
  const everyMs = opts.everyMs ?? EVERY_MS;
  const mask = redactor(opts.exact);
  let running: Promise<void> | undefined;
  let again = false;
  let timer: NodeJS.Timeout | undefined;

  /** True when the spool folder is a real folder, not a symlink. */
  const dirOk = (): boolean => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  const files = (): string[] => (dirOk() ? fs.readdirSync(dir) : []);
  const used = (): number => files().reduce((n, f) => n + (fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })?.size ?? 0), 0);

  function ensureDir(): void {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
    if (!dirOk()) throw new Error('the record spool folder is not a folder');
    fs.chmodSync(dir, 0o700);
  }

  function keep(e: RecordEvent): void {
    try {
      const { entry } = redactEntry(JSON.parse(mask(JSON.stringify({ ...e, detail: { ...e.detail, queued_at: e.time } }))) as Record<string, unknown>);
      const line = `${JSON.stringify(entry)}\n`;
      if (used() + Buffer.byteLength(line) > maxBytes) {
        console.error('record lost: the record spool is full');
        return;
      }
      append(line);
      console.error('record kept to send later');
    } catch (err) {
      console.error('record lost: the record spool could not be written:', err instanceof Error ? err.constructor.name : typeof err);
      return;
    }
    schedule(0);
  }

  /** Appends to this process's file. A symlink there is refused (O_NOFOLLOW), not followed. */
  function append(text: string): void {
    ensureDir();
    const fd = fs.openSync(own, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Puts records back in front of any kept since, so older records stay before newer. */
  function putBack(text: string): void {
    ensureDir();
    const st = fs.lstatSync(own, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error('the record spool file is not a file');
    const tmp = path.join(dir, `${pid}-${randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, text + (st ? readNoFollow(own) : ''), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, own);
  }

  function readNoFollow(file: string): string {
    const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
    try {
      return fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  /** The next wait: the short retries first, then the timer, while anything is kept. */
  function schedule(step: number): void {
    if (timer) return;
    const wait = step < retryMs.length ? retryMs[step] : everyMs > 0 ? everyMs : undefined;
    if (wait === undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void replay().then(() => {
        if (files().length > 0) schedule(step + 1);
      });
    }, wait);
    timer.unref();
  }

  /**
   * The regular files this process may send now, oldest kind first: its own (including a claimed file a failed run
   * left), and any whose writer has stopped or that has not changed for a day.
   */
  function claimable(): string[] {
    return files()
      .filter((f) => {
        const m = /^(\d+)(?:-[0-9a-f]+\.sending|\.jsonl)$/.exec(f);
        if (!m) return false;
        const st = fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false });
        if (!st?.isFile()) return false;
        const writer = Number(m[1]);
        return writer === pid || !alive(writer) || now() - st.mtimeMs > STALE_MS;
      })
      .sort((a, b) => Number(b.endsWith('.sending')) - Number(a.endsWith('.sending')));
  }

  async function sendAll(): Promise<void> {
    const names = claimable();
    if (names.length === 0) return;
    const me = (await opts.identity()).iamId;
    let up = true;
    let discarded = 0;
    const held: string[] = [];
    for (const name of names) {
      const claimed = path.join(dir, `${pid}-${randomBytes(4).toString('hex')}.sending`);
      try {
        fs.renameSync(path.join(dir, name), claimed);
      } catch {
        continue;
      }
      const left: string[] = [];
      const heldHere: string[] = [];
      for (const line of readNoFollow(claimed).split('\n')) {
        if (line === '') continue;
        let e: RecordEvent;
        try {
          e = JSON.parse(line) as RecordEvent;
        } catch {
          console.error('record lost: a kept record could not be read');
          continue;
        }
        if (e.iam_id !== me) {
          if (now() - Date.parse(String(e.detail?.queued_at)) > HELD_MAX_MS) discarded++;
          else heldHere.push(`${line}\n`);
          continue;
        }
        if (!up) {
          left.push(`${line}\n`);
          continue;
        }
        try {
          await inner.appendRecord(e);
        } catch (err) {
          if (err instanceof RecordRefused) {
            console.error('record lost: the service refused a kept record');
            continue;
          }
          up = false;
          left.push(`${line}\n`);
        }
      }
      // Only a file whose records are safely put back is removed; otherwise this process claims it again next run.
      try {
        if (left.length > 0) putBack(left.join(''));
        fs.unlinkSync(claimed);
        held.push(...heldHere);
      } catch (err) {
        console.error('record replay could not put records back:', err instanceof Error ? err.constructor.name : typeof err);
      }
    }
    // Held records keep the newest that fit in a quarter of the spool; the rest are discarded.
    let share = Math.floor(maxBytes / 4);
    const keepHeld: string[] = [];
    for (const line of held.reverse()) {
      share -= Buffer.byteLength(line);
      if (share >= 0) keepHeld.unshift(line);
      else discarded++;
    }
    if (keepHeld.length > 0) {
      try {
        putBack(keepHeld.join(''));
        console.error(`records held for another user: ${keepHeld.length}`);
      } catch {
        console.error(`record lost: records held for another user could not be put back: ${keepHeld.length}`);
      }
    }
    if (discarded > 0) console.error(`records discarded: held for another user: ${discarded}`);
  }

  /** Sends what is kept. One run at a time in this process; a call during a run starts one more after it. */
  function replay(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = sendAll()
      .catch((err: unknown) => console.error('record replay failed:', err instanceof Error ? err.constructor.name : typeof err))
      .then(() => {
        running = undefined;
        if (again) {
          again = false;
          return replay();
        }
      });
    return running;
  }

  if (claimable().length > 0) {
    void replay();
    schedule(0);
  }

  return {
    ...inner,
    replay,
    async appendRecord(e) {
      if (BEFORE_CHANGE.includes(e.type)) return inner.appendRecord(e);
      const withId: RecordEvent = { ...e, detail: { ...e.detail, record_id: randomUUID() } };
      try {
        await inner.appendRecord(withId);
      } catch (err) {
        if (err instanceof RecordRefused) console.error('record lost: the service refused it');
        else if (err instanceof StoreUnavailable) keep(withId);
        throw err;
      }
      if (files().length > 0) void replay();
    },
  };
}
