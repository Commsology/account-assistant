import { decodeEntities } from './html.js';
import { SourceUnavailable, sourceFetch, type SourceDeps } from './fetch.js';
import type { Entry, PartResult } from './types.js';

const docsSearch = (q: string) => `https://cloud.ibm.com/docs/api/search?q=${q}&locale=en&types=reference-architecture`;
// q=* pages unreliably (duplicates, gaps); q=architecture returns every reference architecture. Both run and are merged.
const DOCS_QUERIES = ['architecture', '*'];
const DOCS_PAGE = 10;
const MAX_DOCS_PAGES = 100;
const SITEMAP_URL = 'https://www.ibm.com/content/sitemap/href-sitemap-en-us.xml';
const ARCH_BASE = 'https://www.ibm.com/think/architectures';
const WELL_ARCHITECTED = `${ARCH_BASE}/well-architected/`;
const PAGE_BATCH = 6;

const reason = (e: unknown) => (e instanceof Error ? e.message : 'The source failed.');

const decode = (s: string) => decodeEntities(s).replace(/\s+/g, ' ').trim();

type Topic = { href?: string; title?: string; description?: string; subcollection?: string };

function docsEntry(t: Topic, lastChecked: string): Entry | undefined {
  const m = /^\/docs\/([^?/]+)\?topic=([^&#]+)$/.exec(t.href ?? '');
  if (!m || !t.title) return undefined;
  const desc = (t.description ?? '').trim();
  const summary = desc && !desc.includes('{{') ? desc : t.title;
  return {
    id: `docs:${m[1]}:${m[2]}`,
    title: t.title.trim(),
    summary,
    when_to_use: `Use when designing or explaining: ${t.title.trim()}.`,
    type: 'reference-architecture',
    tags: [...new Set(['reference-architecture', m[1], t.subcollection ?? ''].filter(Boolean))],
    source: { kind: 'docs', url: `https://cloud.ibm.com${t.href}` },
    verification: 'documented',
    last_checked: lastChecked,
  };
}

/** One paged query. A failed first page throws; a later failure is named in `unchecked`. Topics are merged into `byHref`. */
async function listDocsQuery(q: string, deps: SourceDeps, lastChecked: string, byHref: Map<string, Entry>, unchecked: PartResult['unchecked']) {
  for (let page = 0; page < MAX_DOCS_PAGES; page++) {
    const offset = page * DOCS_PAGE;
    let topics: Topic[];
    try {
      const { text } = await sourceFetch(`${docsSearch(q)}&offset=${offset}`, deps, 'application/json');
      let body: { topics?: unknown };
      try {
        body = JSON.parse(text);
      } catch {
        throw new SourceUnavailable('The docs search answered with something that is not JSON.');
      }
      if (!Array.isArray(body.topics)) throw new SourceUnavailable('The docs search answer had no topic list.');
      topics = body.topics as Topic[];
    } catch (e) {
      if (page === 0 && q === DOCS_QUERIES[0]) throw e;
      unchecked.push({ scope: `docs reference architectures, q=${q} from offset ${offset}`, reason: reason(e) });
      return;
    }
    for (const t of topics) {
      const entry = docsEntry(t, lastChecked);
      if (entry && t.href && !byHref.has(t.href)) byHref.set(t.href, entry);
    }
    if (topics.length < DOCS_PAGE) return;
  }
}

/** Reference architectures in IBM Cloud docs, from q=architecture and q=*, merged on href. A failed first page of the first query throws; any other failure is named in `unchecked`. */
export async function fetchRefArchEntries(deps: SourceDeps, now: Date = new Date()): Promise<PartResult> {
  const lastChecked = now.toISOString();
  const byHref = new Map<string, Entry>();
  const unchecked: PartResult['unchecked'] = [];
  for (const q of DOCS_QUERIES) await listDocsQuery(q, deps, lastChecked, byHref, unchecked);
  return { entries: [...byHref.values()], unchecked };
}

function archUrls(sitemap: string): string[] {
  const urls = new Set<string>();
  for (const m of sitemap.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)) {
    const u = decode(m[1]);
    if (u === ARCH_BASE || u.startsWith(`${ARCH_BASE}/`)) urls.add(u);
  }
  return [...urls];
}

function metaDescription(html: string): string {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if (!/\bname\s*=\s*["']description["']/i.test(tag)) continue;
    const c = /\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i.exec(tag);
    if (c) return decode(c[1] ?? c[2] ?? '');
  }
  return '';
}

/** IBM Architecture Center pages, listed by the sitemap. A page that cannot be read goes in `unchecked`. */
export async function fetchArchCenterEntries(deps: SourceDeps, now: Date = new Date()): Promise<PartResult> {
  const lastChecked = now.toISOString();
  const { text: sitemap } = await sourceFetch(SITEMAP_URL, deps, 'application/xml');
  const urls = archUrls(sitemap);
  const entries: Entry[] = [];
  const unchecked: PartResult['unchecked'] = [];

  for (let i = 0; i < urls.length; i += PAGE_BATCH) {
    const results = await Promise.all(
      urls.slice(i, i + PAGE_BATCH).map(async (url) => {
        try {
          const { text } = await sourceFetch(url, deps, 'text/html');
          const rawTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1];
          const title = rawTitle ? decode(rawTitle).replace(/\s*\|\s*IBM$/, '') : '';
          if (!title) throw new SourceUnavailable('The page has no title.');
          const slug = url.slice(ARCH_BASE.length).replace(/^\//, '') || 'home';
          const summary = metaDescription(text) || title;
          const entry: Entry = {
            id: `archcenter:${slug}`,
            title,
            summary,
            when_to_use: `Use when designing or explaining: ${title}.`,
            type: url.startsWith(WELL_ARCHITECTED) ? 'practice' : 'reference-architecture',
            tags: ['architecture-center', ...slug.split('/')],
            source: { kind: 'web', url },
            verification: 'documented',
            last_checked: lastChecked,
          };
          return { entry };
        } catch (e) {
          return { gap: { scope: url, reason: reason(e) } };
        }
      }),
    );
    for (const r of results) {
      if ('entry' in r && r.entry) entries.push(r.entry);
      else if ('gap' in r && r.gap) unchecked.push(r.gap);
    }
  }
  return { entries, unchecked };
}
