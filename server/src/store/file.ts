import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { link, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Deployment } from '../deploy/types.js';
import { StoreUnavailable, type EntryMark, type RecordEvent, type Snapshot, type Store } from './types.js';

const SAFE_ID = /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SNAPSHOT_PATH = 'corpus/snapshot.json';

function safeId(id: string): string {
  if (!SAFE_ID.test(id) || id.includes('..')) throw new Error('Not a valid ID.');
  return id;
}

/** A name that is safe on every file system: ":" is not allowed in a Windows file name. */
const fileName = (id: string): string => encodeURIComponent(safeId(id));

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Fails as StoreUnavailable on a file system error or an unreadable file. A bad argument still throws as it is. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    const fromDisk = e instanceof SyntaxError || typeof (e as NodeJS.ErrnoException)?.code === 'string';
    if (!fromDisk) throw e;
    console.error('record store call failed:', e instanceof Error ? e.constructor.name : typeof e);
    throw new StoreUnavailable();
  }
}

/** Per-user records in a folder on this computer. Each file is written whole under a temporary name, then renamed. */
export function createFileStore(dir: string): Store {
  // Records hold command details: only the owner may open the folder or any file in it.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tempName = (path: string): string => join(dirname(path), `.${randomBytes(6).toString('hex')}.tmp`);

  async function put(path: string, value: unknown): Promise<void> {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    const tmp = tempName(full);
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(tmp, full);
  }

  /** True if this call created the file. The file appears whole or not at all, and only one caller can create it. */
  async function putOnce(path: string, value: unknown): Promise<boolean> {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    const tmp = tempName(full);
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    try {
      await link(tmp, full);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /** The parsed file, undefined when it is missing. A file that is there but unreadable is an error. */
  async function get<T>(path: string): Promise<T | undefined> {
    try {
      const full = join(dir, path);
      // A link could point outside the folder, so only a regular file is read.
      if (!(await lstat(full)).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTFILE' });
      return JSON.parse(await readFile(full, 'utf8')) as T;
    } catch (e) {
      if (isMissing(e)) return undefined;
      throw e;
    }
  }

  async function names(path: string): Promise<string[]> {
    try {
      return (await readdir(join(dir, path))).filter((n) => !n.startsWith('.'));
    } catch (e) {
      if (isMissing(e)) return [];
      throw e;
    }
  }

  async function jsonUnder<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    for (const n of (await names(path)).filter((n) => n.endsWith('.json')).sort()) {
      const v = await get<T>(`${path}/${n}`).catch(() => undefined);
      if (v !== undefined) out.push(v);
    }
    return out;
  }

  return {
    appendRecord: (e: RecordEvent) =>
      guarded(() => put(`records/${fileName(e.iam_id)}/${e.time.slice(0, 10)}/${e.time.replaceAll(':', '-')}-${randomBytes(4).toString('hex')}.json`, e)),

    listRecords: (iamId, opts) =>
      guarded(async () => {
        const iam = safeId(iamId);
        if (opts.day && !DAY.test(opts.day)) throw new Error('Not a valid day.');
        const root = `records/${fileName(iam)}`;
        const days = opts.day ? [opts.day] : (await names(root)).sort().reverse();
        const paths: string[] = [];
        for (const day of days) {
          for (const n of (await names(`${root}/${day}`)).filter((n) => n.endsWith('.json')).sort().reverse()) paths.push(`${root}/${day}/${n}`);
          if (paths.length >= (opts.limit ?? 200)) break;
        }
        const out: RecordEvent[] = [];
        for (const path of paths.slice(0, opts.limit ?? 200)) {
          // A strict read holds every listed record or fails; so does a record that is not this user's.
          const e = await get<RecordEvent>(path).catch(() => undefined);
          if (opts.strict && e?.iam_id !== iam) throw new StoreUnavailable();
          if (e) out.push(e);
        }
        return out.filter((e) => e.iam_id === iam);
      }),

    getCorpusSnapshot: () => guarded(async () => (await get<Snapshot>(SNAPSHOT_PATH)) ?? null),

    putCorpusSnapshot: (s) => guarded(() => put(SNAPSHOT_PATH, s)),

    putDeployment: (d) => guarded(() => put(`deployments/${fileName(d.iam_id)}/${fileName(d.id)}.json`, d)),

    getDeployment: (iamId, id) =>
      guarded(async () => {
        const d = await get<Deployment>(`deployments/${fileName(iamId)}/${fileName(id)}.json`);
        return d && d.iam_id === iamId ? d : undefined;
      }),

    listDeployments: (iamId) =>
      guarded(async () => (await jsonUnder<Deployment>(`deployments/${fileName(iamId)}`)).filter((d) => d.iam_id === iamId)),

    unreadableDeployments: (iamId) =>
      guarded(async () => {
        let bad = 0;
        for (const n of (await names(`deployments/${fileName(iamId)}`)).filter((n) => n.endsWith('.json'))) {
          await get(`deployments/${fileName(iamId)}/${n}`).catch(() => void bad++);
        }
        return bad;
      }),

    listAllDeployments: () =>
      guarded(async () => {
        const out: Deployment[] = [];
        for (const user of (await names('deployments')).sort()) out.push(...(await jsonUnder<Deployment>(`deployments/${user}`)));
        return out;
      }),

    putEntryMark: (m: EntryMark) => guarded(async () => void (await putOnce(`entry-marks/${fileName(m.entry_id)}.json`, m))),

    listEntryMarks: () => guarded(() => jsonUnder<EntryMark>('entry-marks')),

    claimProposal: (iamId, proposalId) =>
      guarded(() => putOnce(`used/${fileName(iamId)}/${fileName(proposalId)}.json`, { claimed_at: new Date().toISOString() })),

    releaseProposal: (iamId, proposalId) => guarded(() => rm(join(dir, `used/${fileName(iamId)}/${fileName(proposalId)}.json`), { force: true })),

    ping: () =>
      guarded(async () => {
        if (!(await stat(dir)).isDirectory()) throw new StoreUnavailable();
      }),
  };
}
