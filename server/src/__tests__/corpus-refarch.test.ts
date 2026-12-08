import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SourceUnavailable, type SourceDeps } from '../corpus/fetch.js';
import { fetchArchCenterEntries, fetchRefArchEntries } from '../corpus/refarch.js';
import { entrySchema } from '../corpus/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(join(here, 'fixtures', f), 'utf8');
const docsPages = JSON.parse(read('docs-search-refarch.json')) as Array<{ topics: Array<Record<string, string>> }>;
const NOW = new Date('2026-10-30T12:00:00.000Z');

function deps(routes: (url: string) => Response | undefined, seen: string[] = []): SourceDeps {
  const fetchFn = (async (url: string | URL | Request) => {
    seen.push(String(url));
    return routes(String(url)) ?? new Response('missing', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchFn, signal: new AbortController().signal };
}

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });

describe('fetchRefArchEntries', () => {
  const qOf = (url: string) => new URL(url).searchParams.get('q');
  const routes = (url: string) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    return json(docsPages[offset / 10]);
  };

  it('runs q=architecture then q=*, each paged until a page returns fewer than 10', async () => {
    const seen: string[] = [];
    await fetchRefArchEntries(deps(routes, seen), NOW);
    expect(seen).toHaveLength(4);
    expect(seen[0]).toContain('/docs/api/search?q=architecture&locale=en&types=reference-architecture&offset=0');
    expect(seen[1]).toContain('q=architecture');
    expect(seen[1]).toContain('offset=10');
    expect(seen[2]).toContain('/docs/api/search?q=*&locale=en&types=reference-architecture&offset=0');
    expect(seen[3]).toContain('q=*');
    expect(seen[3]).toContain('offset=10');
  });

  it('entries dedupe on href', async () => {
    const { entries } = await fetchRefArchEntries(deps(routes), NOW);
    const hrefs = new Set([...docsPages[0].topics, ...docsPages[1].topics].map((t) => t.href));
    expect(entries).toHaveLength(hrefs.size);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it('merges the two queries and lists a topic found by both, or repeated across pages, once', async () => {
    const t = docsPages[0].topics;
    const arch = [{ topics: [t[0], t[1], t[0], t[2], t[3], t[4], t[5], t[6], t[7], t[8]] }, { topics: [t[1], t[9]] }];
    const star = [{ topics: [t[9], t[2], ...docsPages[1].topics.slice(0, 5), t[0], t[3], t[4]] }, { topics: [] }];
    const { entries, unchecked } = await fetchRefArchEntries(
      deps((url) => json((qOf(url) === 'architecture' ? arch : star)[Number(new URL(url).searchParams.get('offset')) / 10])),
      NOW,
    );
    const expected = new Set([...arch, ...star].flatMap((p) => p.topics).map((x) => x.href));
    expect(unchecked).toEqual([]);
    expect(entries).toHaveLength(expected.size);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it('a topic only q=architecture returns is kept', async () => {
    const only = docsPages[0].topics[0];
    const { entries } = await fetchRefArchEntries(
      deps((url) => json(qOf(url) === 'architecture' ? { topics: [only] } : { topics: [] })),
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].source.url).toBe(`https://cloud.ibm.com${only.href}`);
  });

  it('type is reference-architecture, url is https://cloud.ibm.com + href', async () => {
    const { entries, unchecked } = await fetchRefArchEntries(deps(routes), NOW);
    expect(unchecked).toEqual([]);
    const first = docsPages[0].topics[0];
    const e = entries.find((x) => x.source.url === `https://cloud.ibm.com${first.href}`);
    expect(e).toBeDefined();
    for (const x of entries) {
      expect(x.type).toBe('reference-architecture');
      expect(x.source.kind).toBe('docs');
      expect(x.verification).toBe('documented');
      expect(x.last_checked).toBe(NOW.toISOString());
      expect(() => entrySchema.parse(x)).not.toThrow();
    }
  });

  it('id is "docs:<subcollection>:<topic>", built from the path, not the subcollection field', async () => {
    const { entries } = await fetchRefArchEntries(deps(routes), NOW);
    for (const t of docsPages.flatMap((p) => p.topics)) {
      const m = /^\/docs\/([^?]+)\?topic=(.+)$/.exec(t.href)!;
      expect(entries.map((e) => e.id)).toContain(`docs:${m[1]}:${m[2]}`);
    }
    expect(docsPages.flatMap((p) => p.topics).some((t) => t.href.split('?')[0] !== `/docs/${t.subcollection}`)).toBe(true);
  });

  it('a template placeholder description falls back to the title', async () => {
    const { entries } = await fetchRefArchEntries(deps(routes), NOW);
    expect(entries.every((e) => !e.summary.includes('{{') && e.summary.length > 0)).toBe(true);
  });

  it('a failed first page of q=architecture throws', async () => {
    await expect(fetchRefArchEntries(deps(() => new Response('', { status: 503 })), NOW)).rejects.toBeInstanceOf(
      SourceUnavailable,
    );
  });

  it('a later page that fails keeps what loaded and names the gap in unchecked', async () => {
    const r = await fetchRefArchEntries(
      deps((url) => (url.includes('offset=0') ? json(docsPages[0]) : new Response('', { status: 500 }))),
      NOW,
    );
    expect(r.entries).toHaveLength(10);
    expect(r.unchecked.map((u) => u.scope)).toEqual([
      expect.stringContaining('q=architecture from offset 10'),
      expect.stringContaining('q=* from offset 10'),
    ]);
  });

  it('a q=* query that fails outright goes to unchecked and does not fail the part', async () => {
    const r = await fetchRefArchEntries(
      deps((url) => (qOf(url) === '*' ? new Response('', { status: 503 }) : routes(url))),
      NOW,
    );
    expect(r.entries).toHaveLength(new Set([...docsPages[0].topics, ...docsPages[1].topics].map((t) => t.href)).size);
    expect(r.unchecked).toHaveLength(1);
    expect(r.unchecked[0].scope).toContain('q=* from offset 0');
  });
});

describe('fetchArchCenterEntries', () => {
  const SITEMAP = 'https://www.ibm.com/content/sitemap/href-sitemap-en-us.xml';
  const BASE = 'https://www.ibm.com/think/architectures';
  const routes = (failing: string[] = []) => (url: string) => {
    if (url === SITEMAP) return new Response(read('sitemap-en-us.xml'), { status: 200 });
    if (failing.includes(url)) return new Response('', { status: 500 });
    if (url.startsWith(BASE)) return new Response(read('archcenter-page.html'), { status: 200 });
    return undefined;
  };

  it('Architecture Center keeps only /think/architectures/ urls', async () => {
    const seen: string[] = [];
    const { entries } = await fetchArchCenterEntries(deps(routes(), seen), NOW);
    expect(entries.map((e) => e.source.url).sort()).toEqual(
      [
        BASE,
        `${BASE}/patterns/genai-rag`,
        `${BASE}/rag-cookbook/storage`,
        `${BASE}/well-architected/resiliency`,
        `${BASE}/well-architected/security`,
      ].sort(),
    );
    expect(seen.filter((u) => u !== SITEMAP).every((u) => u === BASE || u.startsWith(`${BASE}/`))).toBe(true);
  });

  it('well-architected pages become practice, the rest reference-architecture', async () => {
    const { entries } = await fetchArchCenterEntries(deps(routes()), NOW);
    const type = (u: string) => entries.find((e) => e.source.url === u)?.type;
    expect(type(`${BASE}/well-architected/security`)).toBe('practice');
    expect(type(`${BASE}/well-architected/resiliency`)).toBe('practice');
    expect(type(`${BASE}/patterns/genai-rag`)).toBe('reference-architecture');
    expect(type(BASE)).toBe('reference-architecture');
  });

  it('title and description come from the page, with entities decoded', async () => {
    const { entries } = await fetchArchCenterEntries(deps(routes()), NOW);
    const e = entries.find((x) => x.source.url === `${BASE}/patterns/genai-rag`)!;
    expect(e.title).toBe('Retrieval Augmented Generation (RAG): Enhance LLMs with Factual Data');
    expect(e.summary).toContain("IBM's RAG solutions");
    expect(e.id).toBe('archcenter:patterns/genai-rag');
    expect(e.source.kind).toBe('web');
    expect(e.verification).toBe('documented');
    expect(() => entrySchema.parse(e)).not.toThrow();
  });

  it('a page that fails to load is left out and named in the returned unchecked list', async () => {
    const bad = `${BASE}/patterns/genai-rag`;
    const { entries, unchecked } = await fetchArchCenterEntries(deps(routes([bad])), NOW);
    expect(entries.map((e) => e.source.url)).not.toContain(bad);
    expect(entries).toHaveLength(4);
    expect(unchecked).toHaveLength(1);
    expect(unchecked[0].scope).toBe(bad);
    expect(unchecked[0].reason).toMatch(/500/);
  });

  it('a page with no title is left out and named in unchecked', async () => {
    const r = await fetchArchCenterEntries(
      deps((url) => (url.endsWith('/security') ? new Response('<html></html>', { status: 200 }) : routes()(url))),
      NOW,
    );
    expect(r.unchecked.map((u) => u.scope)).toEqual([`${BASE}/well-architected/security`]);
  });

  it('a failed sitemap throws', async () => {
    await expect(fetchArchCenterEntries(deps(() => undefined), NOW)).rejects.toBeInstanceOf(SourceUnavailable);
  });
});
