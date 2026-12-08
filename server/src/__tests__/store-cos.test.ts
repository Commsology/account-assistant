import { describe, expect, it } from 'vitest';
import { createCosStore } from '../store/cos.js';
import { StoreUnavailable, type RecordEvent } from '../store/types.js';

const ev = (iam_id: string, n: number): RecordEvent => ({
  time: new Date(Date.UTC(2026, 9, 30, 12, 0, n)).toISOString(),
  iam_id,
  type: 'proposal',
  model: 'bob',
  detail: { n },
});

type Req = { method: string; url: string; auth: string | null; body?: string };

function fake(handler: (r: Req) => Response | Promise<Response>) {
  const seen: Req[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const r: Req = { method: init.method ?? 'GET', url, auth: headers.get('Authorization'), body: init.body as string | undefined };
    seen.push(r);
    return handler(r);
  }) as unknown as typeof fetch;
  return { seen, fetchFn };
}

const cfg = (fetchFn: typeof fetch, credential = async () => 'tok') => ({
  endpoint: 'https://s3.eu-de.cloud-object-storage.appdomain.cloud',
  bucket: 'recs',
  credential,
  fetchFn,
});

const listXml = (keys: string[]) =>
  `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${keys
    .map((k) => `<Contents><Key>${k}</Key></Contents>`)
    .join('')}</ListBucketResult>`;

describe('cos store', () => {
  it('appendRecord PUTs to records/<iam>/<day>/..json with an IAM bearer token', async () => {
    const { seen, fetchFn } = fake(() => new Response('', { status: 200 }));
    await createCosStore(cfg(fetchFn)).appendRecord(ev('IBMid-a', 1));
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('PUT');
    expect(seen[0].url).toMatch(
      /^https:\/\/s3\.eu-de\.cloud-object-storage\.appdomain\.cloud\/recs\/records\/IBMid-a\/2026-10-30\/2026-10-30T12:00:01\.000Z-[0-9a-f]+\.json$/,
    );
    expect(seen[0].auth).toBe('Bearer tok');
    expect(JSON.parse(seen[0].body as string).detail.n).toBe(1);
  });

  it('listRecords lists under the user\'s prefix, newest first, and ignores other prefixes in the listing', async () => {
    const a1 = 'records/IBMid-a/2026-10-30/2026-10-30T12:00:01.000Z-aa.json';
    const a2 = 'records/IBMid-a/2026-10-30/2026-10-30T12:00:02.000Z-bb.json';
    const other = 'records/IBMid-b/2026-10-30/2026-10-30T12:00:03.000Z-cc.json';
    const { seen, fetchFn } = fake((r) => {
      if (r.url.includes('list-type=2')) return new Response(listXml([a1, a2, other]), { status: 200 });
      const key = decodeURIComponent(r.url.split('/recs/')[1]);
      return new Response(JSON.stringify(ev('IBMid-a', key === a1 ? 1 : 2)), { status: 200 });
    });
    const got = await createCosStore(cfg(fetchFn)).listRecords('IBMid-a', {});
    expect(got.map((e) => e.detail.n)).toEqual([2, 1]);
    expect(seen[0].url).toContain('prefix=records%2FIBMid-a%2F');
    expect(seen.some((r) => r.url.includes('IBMid-b'))).toBe(false);
  });

  it('a strict read fails as unavailable when a listed record cannot be read or is not the user\'s; a plain read skips it', async () => {
    const a1 = 'records/IBMid-a/2026-10-30/2026-10-30T12:00:01.000Z-aa.json';
    const a2 = 'records/IBMid-a/2026-10-30/2026-10-30T12:00:02.000Z-bb.json';
    for (const bad of [new Response('', { status: 404 }), new Response('', { status: 400 }), new Response(JSON.stringify(ev('IBMid-b', 2)), { status: 200 }), new Response('not json', { status: 200 })]) {
      const { fetchFn } = fake((r) => {
        if (r.url.includes('list-type=2')) return new Response(listXml([a1, a2]), { status: 200 });
        return decodeURIComponent(r.url.split('/recs/')[1]) === a2 ? bad.clone() : new Response(JSON.stringify(ev('IBMid-a', 1)), { status: 200 });
      });
      const store = createCosStore(cfg(fetchFn));
      await expect(store.listRecords('IBMid-a', { strict: true })).rejects.toBeInstanceOf(StoreUnavailable);
      if (bad.status !== 200 || (await bad.clone().text()).startsWith('{')) expect((await store.listRecords('IBMid-a', {})).map((e) => e.detail.n)).toEqual([1]);
    }
  });

  it('counts the deployment records of a user that cannot be read or parsed', async () => {
    const keys = ['d-1', 'd-2', 'd-3', 'd-4'].map((d) => `deployments/IBMid-a/${d}.json`);
    const { seen, fetchFn } = fake((r) => {
      if (r.url.includes('list-type=2')) return new Response(listXml(keys), { status: 200 });
      const key = decodeURIComponent(r.url.split('/recs/')[1]);
      if (key.endsWith('d-2.json')) return new Response('', { status: 404 });
      if (key.endsWith('d-3.json')) return new Response('not json', { status: 200 });
      return new Response(JSON.stringify({ id: 'd', iam_id: 'IBMid-a' }), { status: 200 });
    });
    expect(await createCosStore(cfg(fetchFn)).unreadableDeployments('IBMid-a')).toBe(2);
    expect(seen[0].url).toContain('prefix=deployments%2FIBMid-a%2F');
  });

  it('more than 5000 records lists the newest 5000', async () => {
    const key = (n: number) => `records/IBMid-a/2026-10-30/2026-10-30T12:00:00.${String(n).padStart(6, '0')}Z-aa.json`;
    const pages = [0, 1, 2].map((p) => Array.from({ length: p === 2 ? 1 : 3000 }, (_, i) => key(p * 3000 + i + 1)));
    const page = (p: number) =>
      `<?xml version="1.0"?><ListBucketResult><IsTruncated>${p < 2}</IsTruncated>${p < 2 ? `<NextContinuationToken>t${p + 1}</NextContinuationToken>` : ''}${pages[p]
        .map((k) => `<Contents><Key>${k}</Key></Contents>`)
        .join('')}</ListBucketResult>`;
    const { fetchFn } = fake((r) => {
      if (r.url.includes('list-type=2')) {
        const t = new URL(r.url).searchParams.get('continuation-token');
        return new Response(page(t ? Number(t.slice(1)) : 0), { status: 200 });
      }
      const k = decodeURIComponent(r.url.split('/recs/')[1]);
      return new Response(JSON.stringify(ev('IBMid-a', Number(k.match(/\.(\d{6})Z/)![1]))), { status: 200 });
    });
    const got = await createCosStore(cfg(fetchFn)).listRecords('IBMid-a', { limit: 10000 });
    expect(got).toHaveLength(5000);
    expect(got[0].detail.n).toBe(6001);
    expect(got.at(-1)!.detail.n).toBe(1002);
  });

  it('refuses an iam_id with "/" or ".."', async () => {
    const { seen, fetchFn } = fake(() => new Response('', { status: 200 }));
    const s = createCosStore(cfg(fetchFn));
    await expect(s.listRecords('a/b', {})).rejects.toThrow();
    await expect(s.listRecords('..', {})).rejects.toThrow();
    await expect(s.appendRecord(ev('x/../y', 1))).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it('a 503 throws StoreUnavailable', async () => {
    const { fetchFn } = fake(() => new Response('', { status: 503 }));
    const s = createCosStore(cfg(fetchFn));
    await expect(s.appendRecord(ev('IBMid-a', 1))).rejects.toBeInstanceOf(StoreUnavailable);
    await expect(s.listRecords('IBMid-a', {})).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('a network failure throws StoreUnavailable', async () => {
    const fetchFn = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(createCosStore(cfg(fetchFn)).appendRecord(ev('IBMid-a', 1))).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('calls the credential function for every request, not once', async () => {
    let calls = 0;
    const { fetchFn } = fake(() => new Response('', { status: 200 }));
    const s = createCosStore(cfg(fetchFn, async () => `tok${++calls}`));
    await s.appendRecord(ev('IBMid-a', 1));
    await s.appendRecord(ev('IBMid-a', 2));
    expect(calls).toBe(2);
  });

  it('claimProposal PUTs a marker when none exists and says no when it does', async () => {
    const first = fake((r) => (r.method === 'GET' ? new Response('', { status: 404 }) : new Response('', { status: 200 })));
    expect(await createCosStore(cfg(first.fetchFn)).claimProposal('IBMid-a', 'p-1')).toBe(true);
    expect(first.seen.map((r) => r.method)).toEqual(['GET', 'PUT']);
    expect(first.seen[1].url).toMatch(/\/recs\/used\/IBMid-a\/p-1\.json$/);
    const second = fake(() => new Response('{}', { status: 200 }));
    expect(await createCosStore(cfg(second.fetchFn)).claimProposal('IBMid-a', 'p-1')).toBe(false);
    expect(second.seen.map((r) => r.method)).toEqual(['GET']);
  });

  it('releaseProposal deletes the marker and ignores one that is already gone', async () => {
    const a = fake(() => new Response(null, { status: 204 }));
    await createCosStore(cfg(a.fetchFn)).releaseProposal('IBMid-a', 'p-1');
    expect(a.seen.map((r) => r.method)).toEqual(['DELETE']);
    expect(a.seen[0].url).toMatch(/\/recs\/used\/IBMid-a\/p-1\.json$/);
    const b = fake(() => new Response('', { status: 404 }));
    await expect(createCosStore(cfg(b.fetchFn)).releaseProposal('IBMid-a', 'p-1')).resolves.toBeUndefined();
  });

  it('claimProposal refuses an id with "/" and throws StoreUnavailable on 503', async () => {
    const { fetchFn } = fake(() => new Response('', { status: 503 }));
    const s = createCosStore(cfg(fetchFn));
    await expect(s.claimProposal('IBMid-a', 'a/b')).rejects.toThrow(/not a valid/i);
    await expect(s.claimProposal('IBMid-a', 'p-1')).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('a request that never answers ends as StoreUnavailable after the timeout, so nothing hangs', async () => {
    const fetchFn = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')));
      })) as unknown as typeof fetch;
    const s = createCosStore({ ...cfg(fetchFn), timeoutMs: 30 });
    const started = Date.now();
    await expect(s.listRecords('IBMid-a', {})).rejects.toBeInstanceOf(StoreUnavailable);
    expect(Date.now() - started, 'a hang guard: the 30 ms timeout must fire').toBeLessThan(30_000);
  });

  it('a credential that never answers also ends as StoreUnavailable', async () => {
    const { fetchFn } = fake(() => new Response('', { status: 200 }));
    const s = createCosStore({ ...cfg(fetchFn, () => new Promise<string>(() => {})), timeoutMs: 30 });
    await expect(s.listRecords('IBMid-a', {})).rejects.toBeInstanceOf(StoreUnavailable);
  });

  it('putCorpusSnapshot PUTs corpus/snapshot.json and getCorpusSnapshot reads it back', async () => {
    let stored = '';
    const { seen, fetchFn } = fake((r) => {
      if (r.method === 'PUT') {
        stored = r.body as string;
        return new Response('', { status: 200 });
      }
      return new Response(stored, { status: 200 });
    });
    const store = createCosStore(cfg(fetchFn));
    await store.putCorpusSnapshot({ version: 3, parts: { catalog: { entries: [], refreshed_at: 'x' }, refarch: undefined, archcenter: undefined } });
    expect(seen[0].url).toMatch(/\/recs\/corpus\/snapshot\.json$/);
    expect((await store.getCorpusSnapshot())?.parts.catalog?.refreshed_at).toBe('x');
  });

  it('getCorpusSnapshot is null on 404 and StoreUnavailable on 503', async () => {
    const gone = createCosStore(cfg(fake(() => new Response('', { status: 404 })).fetchFn));
    expect(await gone.getCorpusSnapshot()).toBeNull();
    const down = createCosStore(cfg(fake(() => new Response('', { status: 503 })).fetchFn));
    await expect(down.getCorpusSnapshot()).rejects.toBeInstanceOf(StoreUnavailable);
  });
  describe('appendRecord tries again when the store does not answer (issue 284)', () => {
    it('a failure then a success stores the record once, under the same name', async () => {
      let n = 0;
      const { seen, fetchFn } = fake(() => new Response('', { status: n++ === 0 ? 503 : 200 }));
      await createCosStore({ ...cfg(fetchFn), recordRetry: { pauseMs: 1 } }).appendRecord(ev('IBMid-a', 1));
      expect(seen.map((r) => r.method)).toEqual(['PUT', 'PUT']);
      expect(seen[1].url).toBe(seen[0].url);
    });

    it('a network failure then a success also stores it', async () => {
      let n = 0;
      const fetchFn = (async () => {
        if (n++ === 0) throw new TypeError('fetch failed');
        return new Response('', { status: 200 });
      }) as unknown as typeof fetch;
      await expect(createCosStore({ ...cfg(fetchFn), recordRetry: { pauseMs: 1 } }).appendRecord(ev('IBMid-a', 1))).resolves.toBeUndefined();
      expect(n).toBe(2);
    });

    it('stops after 3 attempts and throws StoreUnavailable', async () => {
      const { seen, fetchFn } = fake(() => new Response('', { status: 503 }));
      await expect(createCosStore({ ...cfg(fetchFn), recordRetry: { pauseMs: 1 } }).appendRecord(ev('IBMid-a', 1))).rejects.toBeInstanceOf(StoreUnavailable);
      expect(seen).toHaveLength(3);
      expect(new Set(seen.map((r) => r.url)).size).toBe(1);
    });

    it('stops at the overall time limit, even when each attempt would wait longer', async () => {
      const seen: number[] = [];
      const fetchFn = ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          seen.push(Date.now());
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')));
        })) as unknown as typeof fetch;
      const s = createCosStore({ ...cfg(fetchFn), timeoutMs: 60_000, recordRetry: { deadlineMs: 150, pauseMs: 1 } });
      const started = Date.now();
      await expect(s.appendRecord(ev('IBMid-a', 1))).rejects.toBeInstanceOf(StoreUnavailable);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(seen.length).toBeLessThanOrEqual(3);
    });

    it('the default limit keeps the whole write under the laptop\'s 15-second wait', async () => {
      const { RECORD_RETRY_DEADLINE_MS } = await import('../store/cos.js');
      expect(RECORD_RETRY_DEADLINE_MS).toBeLessThan(15_000);
    });
  });
});
