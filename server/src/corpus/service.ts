import { applyCaveats, loadCaveats, loadCurated, type CaveatRule } from './curated.js';
import { fetchCatalogEntries } from './catalog.js';
import { fetchArchCenterEntries, fetchRefArchEntries } from './refarch.js';
import { SourceRefused, SourceUnavailable, type SourceDeps } from './fetch.js';
import { buildIndex, search, type Hit, type Index } from './search.js';
import { entrySchema, type Entry, type EntryType, type PartResult } from './types.js';
import type { Snapshot, Store } from '../store/types.js';

export type { Snapshot } from '../store/types.js';

export type Part = 'catalog' | 'refarch' | 'archcenter' | 'curated';
type Refreshed = Exclude<Part, 'curated'>;
type Unchecked = { scope: string; reason: string };

export type CorpusStatus = {
  parts: { part: Part; count: number | null; refreshed_at: string | null; last_error: string | null }[];
  total: number;
};

export interface Corpus {
  /** Load the curated entries and read the saved copy. Starts no fetch and no timer. */
  load(): Promise<void>;
  /** Refresh stale parts in the background, then check hourly. Loads first if needed. Never waits for the network. */
  startRefresh(): Promise<void>;
  /** load, then startRefresh. Resolves once curated entries are loaded and the saved copy has been read. It does not wait for the network. */
  ready(): Promise<void>;
  search(q: string, opts: { types?: EntryType[]; limit?: number }): { hits: Hit[]; unchecked: Unchecked[] };
  get(id: string): Entry | undefined;
  status(): CorpusStatus;
  /** Refetch every part older than 24 hours (or with no copy). Calls made while a refresh runs share it. */
  refreshIfStale(): Promise<void>;
  /** For a source fetch. Holds the plain fetch, never an IBM key. */
  sourceDeps(signal: AbortSignal): SourceDeps;
  /** Stop the hourly check. */
  stop(): void;
}

export type PartFetchers = Record<Refreshed, (deps: SourceDeps, now?: Date) => Promise<PartResult>>;

export type CorpusDeps = {
  store: Store;
  /** The plain fetch. It must never be a client that adds IBM credentials. */
  fetchFn: typeof fetch;
  curatedDir: string;
  now?: () => Date;
  /** Replaceable so tests need no network. */
  fetchers?: PartFetchers;
};

const REFRESHED: Refreshed[] = ['catalog', 'refarch', 'archcenter'];
const MAX_AGE_MS = 24 * 3600_000;
const CHECK_EVERY_MS = 3600_000;

type Copy = { entries: Entry[]; refreshed_at: string };

const defaultFetchers: PartFetchers = {
  catalog: fetchCatalogEntries,
  refarch: fetchRefArchEntries,
  archcenter: fetchArchCenterEntries,
};

/** Only text this code wrote itself: a fetch error's message is never from the source's body. */
function reasonOf(e: unknown): string {
  if (e instanceof SourceUnavailable || e instanceof SourceRefused) return e.message;
  return e instanceof Error ? e.constructor.name : 'unknown error';
}

function validCopy(raw: unknown): Copy | undefined {
  const c = raw as { entries?: unknown; refreshed_at?: unknown } | null | undefined;
  if (!c || !Array.isArray(c.entries) || typeof c.refreshed_at !== 'string' || Number.isNaN(Date.parse(c.refreshed_at))) {
    return undefined;
  }
  const entries: Entry[] = [];
  for (const item of c.entries) {
    const parsed = entrySchema.safeParse(item);
    if (!parsed.success) return undefined;
    entries.push(parsed.data);
  }
  return { entries, refreshed_at: c.refreshed_at };
}

export function createCorpus(deps: CorpusDeps): Corpus {
  const now = deps.now ?? (() => new Date());
  const fetchers = deps.fetchers ?? defaultFetchers;

  let curated: Entry[] = [];
  let rules: CaveatRule[] = [];
  const copies: Record<Refreshed, Copy | undefined> = { catalog: undefined, refarch: undefined, archcenter: undefined };
  const errors: Record<Refreshed, string | null> = { catalog: null, refarch: null, archcenter: null };
  const gaps: Record<Refreshed, Unchecked[]> = { catalog: [], refarch: [], archcenter: [] };
  let index: Index = buildIndex([]);
  let byId = new Map<string, Entry>();

  let loading: Promise<void> | undefined;
  let refreshing: Promise<void> | undefined;
  let round: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  function rebuild(): void {
    // The index holds the entries with caveats applied, so caveat text is searchable.
    const all = applyCaveats([...curated, ...REFRESHED.flatMap((p) => copies[p]?.entries ?? [])], rules);
    index = buildIndex(all);
    byId = new Map(all.map((e) => [e.id, e]));
  }

  const isStale = (p: Refreshed): boolean => {
    const c = copies[p];
    return !c || now().getTime() - Date.parse(c.refreshed_at) >= MAX_AGE_MS;
  };

  async function loadSnapshot(): Promise<void> {
    let snap: Snapshot | null = null;
    try {
      snap = await deps.store.getCorpusSnapshot();
    } catch (e) {
      console.warn('corpus snapshot not read:', e instanceof Error ? e.constructor.name : typeof e);
      return;
    }
    if (!snap || snap.version !== 3 || !snap.parts) return;
    for (const p of REFRESHED) copies[p] = validCopy(snap.parts[p]);
  }

  function load(): Promise<void> {
    loading ??= (async () => {
      curated = loadCurated(deps.curatedDir);
      rules = loadCaveats(deps.curatedDir);
      await loadSnapshot();
      rebuild();
    })();
    return loading;
  }

  function startRefresh(): Promise<void> {
    refreshing ??= (async () => {
      await load();
      void corpus.refreshIfStale();
      timer = setInterval(() => void corpus.refreshIfStale(), CHECK_EVERY_MS);
      timer.unref();
    })();
    return refreshing;
  }

  async function refreshPart(p: Refreshed, signal: AbortSignal): Promise<boolean> {
    try {
      const at = now();
      const result = await fetchers[p](corpus.sourceDeps(signal), at);
      const old = copies[p];
      let entries = result.entries;
      if (old && p === 'archcenter' && entries.length > 0) {
        const have = new Set(entries.map((e) => e.id));
        const gapUrls = new Set(result.unchecked.map((u) => u.scope));
        entries = [...entries, ...old.entries.filter((e) => e.source.kind !== 'built-in' && gapUrls.has(e.source.url) && !have.has(e.id))];
      }
      const before = old?.entries.length ?? 0;
      if (entries.length === 0 || entries.length * 2 < before) {
        errors[p] = before
          ? `refresh returned ${entries.length} of ${before} entries; kept the last copy`
          : 'refresh returned 0 entries; nothing to keep';
        return false;
      }
      copies[p] = { entries, refreshed_at: at.toISOString() };
      gaps[p] = result.unchecked;
      errors[p] = null;
      return true;
    } catch (e) {
      errors[p] = reasonOf(e);
      console.warn('corpus refresh failed:', p, e instanceof Error ? e.constructor.name : typeof e);
      return false;
    }
  }

  async function runRound(): Promise<void> {
    const due = REFRESHED.filter(isStale);
    if (due.length === 0) return;
    const ctl = new AbortController();
    const done = await Promise.all(due.map((p) => refreshPart(p, ctl.signal)));
    if (!done.some(Boolean)) return;
    rebuild();
    try {
      await deps.store.putCorpusSnapshot({
        version: 3,
        parts: { catalog: copies.catalog, refarch: copies.refarch, archcenter: copies.archcenter },
      });
    } catch (e) {
      console.warn('corpus snapshot not saved:', e instanceof Error ? e.constructor.name : typeof e);
    }
  }

  const corpus: Corpus = {
    load,
    startRefresh,
    ready: startRefresh,

    search(q, opts) {
      const unchecked: Unchecked[] = [];
      for (const p of REFRESHED) {
        const c = copies[p];
        if (!c) {
          unchecked.push({ scope: `corpus part ${p}`, reason: errors[p] ?? 'not loaded yet' });
        } else if (errors[p]) {
          unchecked.push({ scope: `corpus part ${p}`, reason: `refresh failed; using copy from ${c.refreshed_at}` });
        }
        unchecked.push(...gaps[p]);
      }
      const found = search(index, q, opts);
      const withCaveats = applyCaveats(found.map((h) => h.entry), rules);
      return { hits: found.map((h, i) => ({ ...h, entry: withCaveats[i]! })), unchecked };
    },

    get(id) {
      const e = byId.get(id);
      return e ? applyCaveats([e], rules)[0] : undefined;
    },

    status() {
      const parts: CorpusStatus['parts'] = [
        { part: 'curated', count: curated.length, refreshed_at: null, last_error: null },
        ...REFRESHED.map((p) => ({
          part: p as Part,
          count: copies[p]?.entries.length ?? null,
          refreshed_at: copies[p]?.refreshed_at ?? null,
          last_error: errors[p],
        })),
      ];
      return { parts, total: parts.reduce((s, x) => s + (x.count ?? 0), 0) };
    },

    async refreshIfStale() {
      await load();
      round ??= runRound().finally(() => {
        round = undefined;
      });
      return round;
    },

    sourceDeps: (signal) => ({ fetchFn: deps.fetchFn, signal }),

    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
  return corpus;
}
