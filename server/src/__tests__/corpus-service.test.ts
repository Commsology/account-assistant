import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createCorpus, type Corpus, type PartFetchers } from '../corpus/service.js';
import { SourceUnavailable } from '../corpus/fetch.js';
import type { Entry, PartResult } from '../corpus/types.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type Snapshot, type Store } from '../store/types.js';

const CURATED = join(dirname(fileURLToPath(import.meta.url)), '../../../corpus/curated');
const T0 = new Date('2026-10-30T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(T0.getTime() - h * 3600_000).toISOString();

const entry = (id: string, title: string, over: Partial<Entry> = {}): Entry => ({
  id,
  title,
  summary: `${title} summary`,
  when_to_use: `use ${title}`,
  type: 'reference-architecture',
  tags: [],
  source: { kind: 'web', url: 'https://www.ibm.com/think/architectures/x' },
  verification: 'documented',
  last_checked: T0.toISOString(),
  ...over,
});

const snapshot = (age: number): Snapshot => ({
  version: 3,
  parts: {
    catalog: { entries: [entry('catalog:old', 'Zebra catalog')], refreshed_at: hoursAgo(age) },
    refarch: { entries: [entry('docs:old', 'Zebra docs')], refreshed_at: hoursAgo(age) },
    archcenter: { entries: [entry('web:old', 'Zebra center')], refreshed_at: hoursAgo(age) },
  },
});

const ok = (id: string, title: string): PartResult => ({ entries: [entry(id, title)], unchecked: [] });

function fetchers(over: Partial<Record<keyof PartFetchers, PartFetchers['catalog']>> = {}) {
  const calls = { catalog: 0, refarch: 0, archcenter: 0 };
  const f: PartFetchers = {
    catalog: over.catalog ?? (async () => ok('catalog:new', 'Yak catalog')),
    refarch: over.refarch ?? (async () => ok('docs:new', 'Yak docs')),
    archcenter: over.archcenter ?? (async () => ok('web:new', 'Yak center')),
  };
  const counted = Object.fromEntries(
    (Object.keys(f) as (keyof PartFetchers)[]).map((k) => [k, (d: never, n?: Date) => (calls[k]++, f[k](d, n))]),
  ) as PartFetchers;
  return { calls, fetchers: counted };
}

const made: Corpus[] = [];
function make(store: Store, f: PartFetchers) {
  const c = createCorpus({ store, fetchFn: fetch, curatedDir: CURATED, now: () => T0, fetchers: f });
  made.push(c);
  return c;
}
afterEach(() => {
  made.splice(0).forEach((c) => c.stop());
  vi.restoreAllMocks();
});

async function seeded(age: number) {
  const store = createMemoryStore();
  await store.putCorpusSnapshot(snapshot(age));
  return store;
}

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

describe('corpus service', () => {
  it('start loads the snapshot and does not fetch when every part is under 24 hours old', async () => {
    const { calls, fetchers: f } = fetchers();
    const c = make(await seeded(1), f);
    await c.ready();
    await c.refreshIfStale();
    expect(calls).toEqual({ catalog: 0, refarch: 0, archcenter: 0 });
    expect(c.search('zebra', {}).hits.length).toBe(3);
    expect(c.search('zebra', {}).unchecked).toEqual([]);
  });

  it('a version 2 snapshot is not used: all three parts are fetched fresh and saved as version 3', async () => {
    const store = createMemoryStore();
    await store.putCorpusSnapshot({ ...snapshot(1), version: 2 } as unknown as Snapshot);
    const { calls, fetchers: f } = fetchers();
    const c = make(store, f);
    await c.ready();
    await c.refreshIfStale();
    expect(calls).toEqual({ catalog: 1, refarch: 1, archcenter: 1 });
    expect(c.search('zebra', {}).hits.length).toBe(0);
    expect((await store.getCorpusSnapshot())?.version).toBe(3);
  });

  it('a part older than 24 hours is refetched in the background and the snapshot is written back', async () => {
    const store = await seeded(25);
    const put = vi.spyOn(store, 'putCorpusSnapshot');
    const { calls, fetchers: f } = fetchers();
    const c = make(store, f);
    await c.ready();
    await c.refreshIfStale();
    expect(calls).toEqual({ catalog: 1, refarch: 1, archcenter: 1 });
    expect(c.search('yak', {}).hits.length).toBe(3);
    expect(c.search('zebra', {}).hits.length).toBe(0);
    expect(put).toHaveBeenCalledTimes(1);
    const saved = await store.getCorpusSnapshot();
    expect(saved?.parts.catalog?.refreshed_at).toBe(T0.toISOString());
    expect(Object.keys(saved?.parts ?? {}).sort()).toEqual(['archcenter', 'catalog', 'refarch']);
  });

  it('ready resolves from the snapshot without waiting for a slow refresh', async () => {
    const gate = deferred<PartResult>();
    const { fetchers: f } = fetchers({ catalog: () => gate.promise });
    const c = make(await seeded(25), f);
    await c.ready();
    expect(c.search('zebra', {}).hits.length).toBe(3);
    gate.resolve(ok('catalog:new', 'Yak catalog'));
    await c.refreshIfStale();
  });

  it('searching while a refresh runs uses the old copy', async () => {
    const gate = deferred<PartResult>();
    const { fetchers: f } = fetchers({ catalog: () => gate.promise });
    const c = make(await seeded(25), f);
    await c.ready();
    const running = c.refreshIfStale();
    expect(c.search('zebra catalog', {}).hits.map((h) => h.entry.id)).toContain('catalog:old');
    gate.resolve(ok('catalog:new', 'Yak catalog'));
    await running;
    const ids = c.search('catalog', {}).hits.map((h) => h.entry.id);
    expect(ids).toContain('catalog:new');
    expect(ids).not.toContain('catalog:old');
  });

  it('a failed refresh keeps the old part, sets last_error and says so in unchecked', async () => {
    const { fetchers: f } = fetchers({
      catalog: async () => {
        throw new SourceUnavailable('The source could not be reached.');
      },
    });
    const c = make(await seeded(25), f);
    await c.ready();
    await c.refreshIfStale();
    const cat = c.status().parts.find((p) => p.part === 'catalog');
    expect(cat).toMatchObject({ count: 1, refreshed_at: hoursAgo(25), last_error: 'The source could not be reached.' });
    const r = c.search('zebra', {});
    expect(r.hits.map((h) => h.entry.id)).toContain('catalog:old');
    expect(r.unchecked).toEqual([
      { scope: 'corpus part catalog', reason: `refresh failed; using copy from ${hoursAgo(25)}` },
    ]);
    expect(c.search('yak', {}).hits.map((h) => h.entry.id)).toContain('docs:new');
  });

  it('a part with no copy and a failed fetch is reported as unchecked with count null, never 0', async () => {
    const down = async (): Promise<PartResult> => {
      throw new SourceUnavailable('The source timed out.');
    };
    const { fetchers: f } = fetchers({ catalog: down, refarch: down, archcenter: down });
    const store = createMemoryStore();
    const put = vi.spyOn(store, 'putCorpusSnapshot');
    const c = make(store, f);
    await c.ready();
    await c.refreshIfStale();
    const parts = c.status().parts;
    for (const name of ['catalog', 'refarch', 'archcenter']) {
      expect(parts.find((p) => p.part === name)).toEqual({
        part: name,
        count: null,
        refreshed_at: null,
        last_error: 'The source timed out.',
      });
    }
    expect(c.search('anything', {}).unchecked.map((u) => u.scope)).toEqual([
      'corpus part catalog',
      'corpus part refarch',
      'corpus part archcenter',
    ]);
    expect(c.search('anything', {}).unchecked[0].reason).toBe('The source timed out.');
    expect(await store.getCorpusSnapshot()).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it('before any refresh has run, a part with no copy says not loaded yet', async () => {
    const gate = deferred<PartResult>();
    const { fetchers: f } = fetchers({ catalog: () => gate.promise });
    const c = make(createMemoryStore(), f);
    await c.ready();
    expect(c.search('x', {}).unchecked.find((u) => u.scope === 'corpus part catalog')?.reason).toBe('not loaded yet');
    gate.resolve(ok('catalog:new', 'Yak catalog'));
    await c.refreshIfStale();
  });

  it('a store that throws StoreUnavailable on read still lets the service start by fetching', async () => {
    const store = createMemoryStore();
    store.getCorpusSnapshot = async () => {
      throw new StoreUnavailable();
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { calls, fetchers: f } = fetchers();
    const c = make(store, f);
    await c.ready();
    await c.refreshIfStale();
    expect(calls).toEqual({ catalog: 1, refarch: 1, archcenter: 1 });
    expect(warn).toHaveBeenCalledWith('corpus snapshot not read:', 'StoreUnavailable');
  });

  it('a snapshot that cannot be saved does not lose the fresh parts', async () => {
    const store = createMemoryStore();
    store.putCorpusSnapshot = async () => {
      throw new StoreUnavailable();
    };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const c = make(store, fetchers().fetchers);
    await c.ready();
    await c.refreshIfStale();
    expect(c.search('yak', {}).hits.length).toBe(3);
  });

  it('a damaged snapshot part is ignored and refetched', async () => {
    const store = createMemoryStore();
    const bad = snapshot(1);
    (bad.parts.catalog as { entries: unknown[] }).entries = [{ id: 'x' }];
    await store.putCorpusSnapshot(bad);
    const { calls, fetchers: f } = fetchers();
    const c = make(store, f);
    await c.ready();
    await c.refreshIfStale();
    expect(calls).toEqual({ catalog: 1, refarch: 0, archcenter: 0 });
  });

  it('two refreshes at once make one fetch per part', async () => {
    const { calls, fetchers: f } = fetchers();
    const c = make(await seeded(25), f);
    await c.ready();
    await Promise.all([c.refreshIfStale(), c.refreshIfStale()]);
    expect(calls).toEqual({ catalog: 1, refarch: 1, archcenter: 1 });
  });

  it('caveat rules are applied to refreshed parts and curated entries', async () => {
    const lz = entry('catalog:lz', 'Landing zone for applications with virtual servers', {
      type: 'deployable',
      source: { kind: 'catalog', url: 'https://cm.globalcatalog.cloud.ibm.com/x' },
    });
    const { fetchers: f } = fetchers({ catalog: async () => ({ entries: [lz], unchecked: [] }) });
    const c = make(createMemoryStore(), f);
    await c.ready();
    await c.refreshIfStale();
    expect(c.get('catalog:lz')?.caveats?.join(' ')).toMatch(/Cloud foundation for VPC/);
    expect(c.status().parts.find((p) => p.part === 'curated')?.count).toBeGreaterThan(0);
  });

  describe('a refresh that shrinks a part', () => {
    const many = (prefix: string, n: number, over: Partial<Entry> = {}): Entry[] =>
      Array.from({ length: n }, (_, i) => entry(`${prefix}:${i}`, `Zebra ${prefix} ${i}`, over));
    const bigSnapshot = (): Snapshot => ({
      version: 3,
      parts: {
        catalog: { entries: many('catalog', 4), refreshed_at: hoursAgo(25) },
        refarch: { entries: many('docs', 10), refreshed_at: hoursAgo(25) },
        archcenter: {
          entries: many('web', 10, { source: { kind: 'web', url: 'https://www.ibm.com/think/architectures/p' } }).map((e, i) => ({
            ...e,
            source: { kind: 'web' as const, url: `https://www.ibm.com/think/architectures/p${i}` },
          })),
          refreshed_at: hoursAgo(25),
        },
      },
    });
    const run = async (over: Parameters<typeof fetchers>[0]) => {
      const store = createMemoryStore();
      await store.putCorpusSnapshot(bigSnapshot());
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const c = make(store, fetchers(over).fetchers);
      await c.ready();
      await c.refreshIfStale();
      return { c, store };
    };
    const part = (c: Corpus, name: string) => c.status().parts.find((p) => p.part === name)!;

    it('all pages fail: zero entries keeps the old copy and sets last_error', async () => {
      const gaps = Array.from({ length: 10 }, (_, i) => ({ scope: `https://www.ibm.com/think/architectures/p${i}`, reason: 'The source timed out.' }));
      const { c, store } = await run({ archcenter: async () => ({ entries: [], unchecked: gaps }) });
      expect(part(c, 'archcenter')).toMatchObject({ count: 10, refreshed_at: hoursAgo(25), last_error: 'refresh returned 0 of 10 entries; kept the last copy' });
      expect((await store.getCorpusSnapshot())?.parts.archcenter?.entries.length).toBe(10);
      expect(c.search('zebra', {}).unchecked.map((u) => u.scope)).toContain('corpus part archcenter');
    });

    it('first page returns an empty list: the old copy is kept', async () => {
      const { c } = await run({ refarch: async () => ({ entries: [], unchecked: [] }) });
      expect(part(c, 'refarch')).toMatchObject({ count: 10, refreshed_at: hoursAgo(25), last_error: 'refresh returned 0 of 10 entries; kept the last copy' });
    });

    it('a result under 50% of the old copy keeps the old copy', async () => {
      const { c } = await run({ refarch: async () => ({ entries: many('docs', 4), unchecked: [] }) });
      expect(part(c, 'refarch')).toMatchObject({ count: 10, last_error: 'refresh returned 4 of 10 entries; kept the last copy' });
    });

    it('exactly 50% is accepted', async () => {
      const { c } = await run({ refarch: async () => ({ entries: many('docs', 5), unchecked: [] }) });
      expect(part(c, 'refarch')).toMatchObject({ count: 5, refreshed_at: T0.toISOString(), last_error: null });
    });

    it('per-page gap keeps that page\'s old entry', async () => {
      const kept = 'https://www.ibm.com/think/architectures/p3';
      const fresh = Array.from({ length: 5 }, (_, i) =>
        entry(`web:n${i}`, `Yak p${i}`, { source: { kind: 'web', url: `https://www.ibm.com/think/architectures/p${i}` } }),
      );
      const { c } = await run({
        archcenter: async () => ({ entries: fresh, unchecked: [{ scope: kept, reason: 'The source timed out.' }] }),
      });
      expect(c.get('web:3')).toBeDefined();
      expect(c.get('web:n0')?.title).toBe('Yak p0');
      expect(c.get('web:3')?.title).toBe('Zebra web 3');
      expect(c.get('web:7')).toBeUndefined();
      expect(c.search('zebra', {}).unchecked).toContainEqual({ scope: kept, reason: 'The source timed out.' });
    });

    it('with no previous copy, a non-empty partial result is accepted and its gaps stay unchecked', async () => {
      const gap = { scope: 'https://www.ibm.com/think/architectures/z', reason: 'The source timed out.' };
      const { fetchers: f } = fetchers({ archcenter: async () => ({ entries: [entry('web:a', 'Yak center')], unchecked: [gap] }) });
      const c = make(createMemoryStore(), f);
      await c.ready();
      await c.refreshIfStale();
      expect(part(c, 'archcenter')).toMatchObject({ count: 1, last_error: null });
      expect(c.search('yak', {}).unchecked).toEqual([gap]);
    });

    it('with no previous copy, an empty result is a failed refresh (count null)', async () => {
      const { fetchers: f } = fetchers({ catalog: async () => ({ entries: [], unchecked: [] }) });
      const c = make(createMemoryStore(), f);
      await c.ready();
      await c.refreshIfStale();
      expect(part(c, 'catalog')).toMatchObject({ count: null, last_error: 'refresh returned 0 entries; nothing to keep' });
    });
  });

  describe('caveats come from the current rules', () => {
    const lz = (): Entry =>
      entry('catalog:lz', 'Landing zone for applications with virtual servers', {
        type: 'deployable',
        source: { kind: 'catalog', url: 'https://cm.globalcatalog.cloud.ibm.com/x' },
      });
    const snapWith = (e: Entry): Snapshot => {
      const s = snapshot(1);
      s.parts.catalog = { entries: [e], refreshed_at: hoursAgo(1) };
      return s;
    };

    it('a snapshot copy gets a caveat from the current rules', async () => {
      const store = createMemoryStore();
      await store.putCorpusSnapshot(snapWith(lz()));
      const c = make(store, fetchers().fetchers);
      await c.ready();
      expect(c.get('catalog:lz')?.caveats?.join(' ')).toMatch(/Cloud foundation for VPC/);
    });

    it('the saved snapshot holds the entry without caveats, so a removed rule leaves no trace', async () => {
      const store = createMemoryStore();
      const { fetchers: f } = fetchers({ catalog: async () => ({ entries: [lz()], unchecked: [] }) });
      const c = make(store, f);
      await c.ready();
      await c.refreshIfStale();
      expect(c.get('catalog:lz')?.caveats?.length).toBeGreaterThan(0);
      const saved = (await store.getCorpusSnapshot())?.parts.catalog?.entries.find((e) => e.id === 'catalog:lz');
      expect(saved?.caveats).toBeUndefined();
    });
  });

  it('gaps a part reports are passed on in unchecked', async () => {
    const gap = { scope: 'Architecture Center page /x', reason: 'The source timed out.' };
    const { fetchers: f } = fetchers({ archcenter: async () => ({ entries: [entry('web:a', 'Yak center')], unchecked: [gap] }) });
    const c = make(createMemoryStore(), f);
    await c.ready();
    await c.refreshIfStale();
    expect(c.search('yak', {}).unchecked).toEqual([gap]);
  });

  it('sourceDeps carries the plain fetch and the signal, nothing else', async () => {
    const c = make(createMemoryStore(), fetchers().fetchers);
    await c.ready();
    const signal = new AbortController().signal;
    const d = c.sourceDeps(signal);
    expect(Object.keys(d).sort()).toEqual(['fetchFn', 'signal']);
    expect(d.fetchFn).toBe(fetch);
    expect(d.signal).toBe(signal);
  });

  it('the hourly timer is unref\'d so tests and shutdown are not held', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const c = make(createMemoryStore(), fetchers().fetchers);
    await c.ready();
    const hourly = spy.mock.results.find((_, i) => spy.mock.calls[i][1] === 3600_000);
    expect(hourly).toBeDefined();
    expect((hourly!.value as NodeJS.Timeout).hasRef()).toBe(false);
  });

  it('load reads curated entries and the saved copy without fetching or starting the timer', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const f = fetchers();
    const c = make(await seeded(30), f.fetchers);
    await c.load();
    expect(c.status().parts.find((p) => p.part === 'curated')!.count).toBeGreaterThan(0);
    expect(c.status().parts.find((p) => p.part === 'catalog')!.count).toBe(1);
    expect(spy.mock.calls.filter((a) => a[1] === 3600_000)).toEqual([]);
    await c.refreshIfStale();
    expect(f.calls).toEqual({ catalog: 1, refarch: 1, archcenter: 1 });
    expect(spy.mock.calls.filter((a) => a[1] === 3600_000)).toEqual([]);
  });

  it('startRefresh refreshes stale parts in the background and starts the hourly timer', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const f = fetchers();
    const c = make(await seeded(30), f.fetchers);
    await c.load();
    await c.startRefresh();
    await vi.waitFor(() => expect(f.calls.catalog).toBe(1));
    expect(spy.mock.calls.filter((a) => a[1] === 3600_000)).toHaveLength(1);
  });

  it('with every fetch rejecting and no saved copy, the curated entries still search and nothing is unhandled', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const c = createCorpus({ store: createMemoryStore(), fetchFn: () => Promise.reject(new Error('offline')), curatedDir: CURATED, now: () => T0 });
    made.push(c);
    await c.load();
    await c.startRefresh();
    await vi.waitFor(() => expect(c.status().parts.find((p) => p.part === 'catalog')!.last_error).not.toBeNull());
    expect(c.search('IBM Cloud', {}).hits.length).toBeGreaterThan(0);
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('the status route returns per-part counts and no entry text', async () => {
    const c = make(await seeded(1), fetchers().fetchers);
    await c.ready();
    const res = await request(createApp({ staticDir: '/nonexistent', corpus: c })).get('/api/corpus/status');
    expect(res.status).toBe(200);
    expect(res.body.parts.map((p: { part: string }) => p.part)).toEqual(['curated', 'catalog', 'refarch', 'archcenter']);
    expect(res.body.parts.find((p: { part: string }) => p.part === 'catalog')).toEqual({
      part: 'catalog',
      count: 1,
      refreshed_at: hoursAgo(1),
      last_error: null,
    });
    expect(res.body.total).toBe(c.status().total);
    expect(JSON.stringify(res.body)).not.toMatch(/Zebra|summary/);
  });
});
