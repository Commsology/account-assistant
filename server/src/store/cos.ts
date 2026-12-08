import { randomBytes } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import type { Deployment } from '../deploy/types.js';
import { StoreUnavailable, type EntryMark, type RecordEvent, type Snapshot, type Store } from './types.js';

export type CosConfig = {
  endpoint: string;
  bucket: string;
  /** An IAM bearer token. Called for every request, so expiry is the caller's concern. */
  credential: () => Promise<string>;
  fetchFn?: typeof fetch;
  /** Longest wait for the credential and for one request. Default 15 s. A store that does not answer is down. */
  timeoutMs?: number;
  /** How appendRecord tries again: the overall limit and the pause between attempts. Only tests change them. */
  recordRetry?: { deadlineMs?: number; pauseMs?: number };
};

/**
 * appendRecord is tried at most this many times, all within RECORD_RETRY_DEADLINE_MS (issue 284). The limit stays well
 * under the laptop's 15-second wait for POST /api/records, so a slow store does not make the laptop give up and send
 * the record again while the service is still trying.
 */
const RECORD_ATTEMPTS = 3;
export const RECORD_RETRY_DEADLINE_MS = 8_000;
const RECORD_RETRY_PAUSE_MS = 250;

const SAFE_ID = /^[A-Za-z0-9_.:-]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_KEYS = 5000;
/** Outside records/, so it is never expired with them. */
const SNAPSHOT_KEY = 'corpus/snapshot.json';

function safeId(iamId: string): string {
  if (!SAFE_ID.test(iamId) || iamId.includes('..')) throw new Error('Not a valid IAM ID.');
  return iamId;
}

/** Path-safe, but keeps ":" so the time in a record's name stays readable. */
const encodePath = (key: string): string =>
  key.split('/').map((s) => encodeURIComponent(s).replaceAll('%3A', ':')).join('/');

/** Per-user records in a Cloud Object Storage bucket, over its S3-compatible API. */
export function createCosStore(cfg: CosConfig): Store {
  const fetchFn = cfg.fetchFn ?? fetch;
  const base = `${cfg.endpoint.replace(/\/$/, '')}/${cfg.bucket}`;
  const xml = new XMLParser();

  const timeoutMs = cfg.timeoutMs ?? 15_000;

  async function call(method: string, url: string, body?: string, outer?: AbortSignal, waitMs = timeoutMs): Promise<Response> {
    let res: Response;
    try {
      const limit = outer ? AbortSignal.any([AbortSignal.timeout(waitMs), outer]) : AbortSignal.timeout(waitMs);
      // Both the credential and the request are held to the same limit.
      const token = await Promise.race([
        cfg.credential(),
        new Promise<never>((_, reject) => limit.addEventListener('abort', () => reject(new Error('credential timed out')), { once: true })),
      ]);
      res = await fetchFn(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body,
        signal: limit,
      });
    } catch (e) {
      // Class only: it says what failed (timeout, network, credential) without any detail from the account.
      console.error('record store call failed:', e instanceof Error ? e.constructor.name : typeof e);
      throw new StoreUnavailable();
    }
    if (res.status >= 500 || res.status === 401 || res.status === 403) {
      console.error('record store call refused: status', res.status);
      throw new StoreUnavailable();
    }
    return res;
  }

  async function put(key: string, value: unknown, waitMs?: number): Promise<void> {
    const res = await call('PUT', `${base}/${encodePath(key)}`, JSON.stringify(value), undefined, waitMs);
    if (!res.ok) throw new StoreUnavailable();
  }

  /**
   * A PUT tried again while the store does not answer: at most RECORD_ATTEMPTS times within the overall limit. The
   * name is the same each time, so an attempt that was stored but whose answer was lost is overwritten, not doubled.
   */
  async function putRetried(key: string, value: unknown): Promise<void> {
    const deadline = Date.now() + (cfg.recordRetry?.deadlineMs ?? RECORD_RETRY_DEADLINE_MS);
    const pauseMs = cfg.recordRetry?.pauseMs ?? RECORD_RETRY_PAUSE_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        await put(key, value, Math.max(1, Math.min(timeoutMs, deadline - Date.now())));
        return;
      } catch (e) {
        const pause = pauseMs * attempt;
        if (!(e instanceof StoreUnavailable) || attempt >= RECORD_ATTEMPTS || Date.now() + pause >= deadline) throw e;
        await new Promise((r) => setTimeout(r, pause));
      }
    }
  }

  async function keysUnder(prefix: string): Promise<string[]> {
    // Pages through every key but holds only the newest MAX_KEYS (names sort by time).
    let keys: string[] = [];
    let token: string | undefined;
    do {
      const q = new URLSearchParams({ 'list-type': '2', prefix });
      if (token) q.set('continuation-token', token);
      const res = await call('GET', `${base}?${q}`);
      if (!res.ok) throw new StoreUnavailable();
      const doc = xml.parse(await res.text()) as {
        ListBucketResult?: { Contents?: { Key: string } | { Key: string }[]; IsTruncated?: boolean; NextContinuationToken?: string };
      };
      const r = doc.ListBucketResult ?? {};
      const contents = r.Contents === undefined ? [] : Array.isArray(r.Contents) ? r.Contents : [r.Contents];
      // Only this prefix, whatever else the listing held.
      keys.push(...contents.map((c) => String(c.Key)).filter((k) => k.startsWith(prefix)));
      if (keys.length > MAX_KEYS) keys = keys.sort().slice(-MAX_KEYS);
      token = r.IsTruncated && r.NextContinuationToken ? r.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  return {
    async appendRecord(e: RecordEvent) {
      const iam = safeId(e.iam_id);
      const day = e.time.slice(0, 10);
      await putRetried(`records/${iam}/${day}/${e.time}-${randomBytes(4).toString('hex')}.json`, e);
    },

    async listRecords(iamId, opts) {
      const iam = safeId(iamId);
      if (opts.day && !DAY.test(opts.day)) throw new Error('Not a valid day.');
      const keys = (await keysUnder(`records/${iam}/${opts.day ? `${opts.day}/` : ''}`)).sort().reverse();
      const out: RecordEvent[] = [];
      for (const key of keys.slice(0, opts.limit ?? 200)) {
        const res = await call('GET', `${base}/${encodePath(key)}`);
        if (!opts.strict) {
          if (res.ok) out.push((await res.json()) as RecordEvent);
          continue;
        }
        // A strict read holds every listed record or fails; a 404 too (a record may expire between list and read).
        const e = res.ok ? ((await res.json().catch(() => undefined)) as RecordEvent | undefined) : undefined;
        if (e?.iam_id !== iam) throw new StoreUnavailable();
        out.push(e);
      }
      return out.filter((e) => e.iam_id === iam);
    },

    async getCorpusSnapshot() {
      const res = await call('GET', `${base}/${encodePath(SNAPSHOT_KEY)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new StoreUnavailable();
      return (await res.json()) as Snapshot;
    },

    async putCorpusSnapshot(s) {
      await put(SNAPSHOT_KEY, s);
    },

    async putDeployment(d) {
      await put(`deployments/${safeId(d.iam_id)}/${safeId(d.id)}.json`, d);
    },

    async getDeployment(iamId, id) {
      const res = await call('GET', `${base}/${encodePath(`deployments/${safeId(iamId)}/${safeId(id)}.json`)}`);
      if (res.status === 404) return undefined;
      if (!res.ok) throw new StoreUnavailable();
      const d = (await res.json()) as Deployment;
      return d.iam_id === iamId ? d : undefined;
    },

    async listDeployments(iamId) {
      const iam = safeId(iamId);
      const out: Deployment[] = [];
      for (const key of (await keysUnder(`deployments/${iam}/`)).sort()) {
        const res = await call('GET', `${base}/${encodePath(key)}`);
        if (res.ok) out.push((await res.json()) as Deployment);
      }
      return out.filter((d) => d.iam_id === iam);
    },

    async unreadableDeployments(iamId) {
      let bad = 0;
      for (const key of await keysUnder(`deployments/${safeId(iamId)}/`)) {
        const res = await call('GET', `${base}/${encodePath(key)}`);
        if (!res.ok || (await res.json().then(() => false, () => true))) bad++;
      }
      return bad;
    },

    async listAllDeployments() {
      const out: Deployment[] = [];
      for (const key of (await keysUnder('deployments/')).sort()) {
        const res = await call('GET', `${base}/${encodePath(key)}`);
        if (res.ok) out.push((await res.json()) as Deployment);
      }
      return out;
    },

    async putEntryMark(m) {
      const key = `entry-marks/${safeId(m.entry_id)}.json`;
      const seen = await call('GET', `${base}/${encodePath(key)}`);
      if (seen.ok) return;
      if (seen.status !== 404) throw new StoreUnavailable();
      await put(key, m);
    },

    async ping(signal) {
      // One list call that returns at most one key.
      const res = await call('GET', `${base}?${new URLSearchParams({ 'list-type': '2', 'max-keys': '1' })}`, undefined, signal);
      if (!res.ok) throw new StoreUnavailable();
    },

    async listEntryMarks() {
      const out: EntryMark[] = [];
      for (const key of (await keysUnder('entry-marks/')).sort()) {
        const res = await call('GET', `${base}/${encodePath(key)}`);
        if (res.ok) out.push((await res.json()) as EntryMark);
      }
      return out;
    },

    async releaseProposal(iamId, proposalId) {
      const key = `used/${safeId(iamId)}/${safeId(proposalId)}.json`;
      const res = await call('DELETE', `${base}/${encodePath(key)}`);
      if (!res.ok && res.status !== 404) throw new StoreUnavailable();
    },

    async claimProposal(iamId, proposalId) {
      const key = `used/${safeId(iamId)}/${safeId(proposalId)}.json`;
      const seen = await call('GET', `${base}/${encodePath(key)}`);
      if (seen.ok) return false;
      if (seen.status !== 404) throw new StoreUnavailable();
      await put(key, { claimed_at: new Date().toISOString() });
      return true;
    },
  };
}
