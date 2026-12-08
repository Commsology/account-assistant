import { describe, expect, it } from 'vitest';
import { readLive } from '../corpus/live.js';
import type { SourceDeps } from '../corpus/fetch.js';
import type { Entry } from '../corpus/types.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCurated } from '../corpus/curated.js';
import { AbortedError } from '../ibm/errors.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/curated-builtin');

type Seen = { url: string; headers: Record<string, string> };

function deps(routes: (url: string) => Response | undefined, seen: Seen[] = [], extra: Partial<SourceDeps> = {}): SourceDeps {
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return routes(String(url)) ?? new Response('missing', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchFn, signal: new AbortController().signal, ...extra };
}

const entry = (source: Entry['source'], id = 'test:entry'): Entry => ({
  id,
  title: 'T',
  summary: 's',
  when_to_use: 'w',
  type: 'doc',
  tags: [],
  source,
  verification: 'documented',
  last_checked: '2026-10-30',
});

const docsEntry = entry({ kind: 'docs', url: 'https://cloud.ibm.com/docs/vpc?topic=vpc-about' });

const tocJson = JSON.stringify({ topics: { 'vpc-about': { content: '/docs-content/v4/content/abc/vpc-about.html' } } });
const docsRoutes = (html: string) => (url: string) => {
  if (url === 'https://cloud.ibm.com/docs/api/docs-content/v4/toc/vpc?locale=en') return new Response(tocJson);
  if (url === 'https://cloud.ibm.com/docs/api/docs-content/v4/content/abc/vpc-about.html') return new Response(html);
  return undefined;
};

describe('readLive', () => {
  it('docs entry: toc then content, HTML reduced to text, headings kept as lines', async () => {
    const seen: Seen[] = [];
    const html = '<h1>About VPC</h1><p>A VPC is &amp; isolated.</p><h2>Subnets</h2><p>Carve   them up.</p><ul><li>one</li><li>two</li></ul>';
    const r = await readLive(docsEntry, deps(docsRoutes(html), seen));
    expect(seen.map((s) => s.url)).toEqual([
      'https://cloud.ibm.com/docs/api/docs-content/v4/toc/vpc?locale=en',
      'https://cloud.ibm.com/docs/api/docs-content/v4/content/abc/vpc-about.html',
    ]);
    if (!('source_text' in r)) throw new Error('expected text');
    expect(r.url).toBe('https://cloud.ibm.com/docs/api/docs-content/v4/content/abc/vpc-about.html');
    expect(r.truncated).toBe(false);
    expect(r.fetched_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    const lines = r.source_text.split('\n');
    expect(lines).toContain('About VPC');
    expect(lines).toContain('Subnets');
    expect(r.source_text).toContain('A VPC is & isolated.');
    expect(r.source_text).toContain('Carve them up.');
    expect(r.source_text).not.toContain('<');
  });

  it('a topic missing from the toc is unchecked', async () => {
    const r = await readLive(docsEntry, deps((u) => (u.includes('/toc/') ? new Response('{"topics":{}}') : undefined)));
    expect(r).toEqual({ unchecked: { scope: 'live source test:entry', reason: 'the docs page was not found' } });
  });

  it('script and style blocks are dropped from HTML', async () => {
    const html = '<style>p{color:red}</style><script>var secret=1;</script><nav>Menu</nav><header>Top</header><p>Body</p><footer>Foot</footer>';
    const r = await readLive(docsEntry, deps(docsRoutes(html)));
    if (!('source_text' in r)) throw new Error('expected text');
    expect(r.source_text).toBe('Body');
  });

  it('web entry: main text only', async () => {
    const e = entry({ kind: 'web', url: 'https://www.ibm.com/think/architectures/patterns/x' });
    const r = await readLive(
      e,
      deps(() => new Response('<html><head><title>X</title></head><body><nav>n</nav><h1>Head</h1><p>Text</p></body></html>')),
    );
    if (!('source_text' in r)) throw new Error('expected text');
    expect(r.source_text).toBe('Head\n\nText');
    expect(r.url).toBe('https://www.ibm.com/think/architectures/patterns/x');
  });

  it('text over 20,000 characters is cut at a paragraph break with truncated true', async () => {
    const para = 'x'.repeat(900);
    const html = Array.from({ length: 40 }, () => `<p>${para}</p>`).join('');
    const r = await readLive(docsEntry, deps(docsRoutes(html)));
    if (!('source_text' in r)) throw new Error('expected text');
    expect(r.truncated).toBe(true);
    expect(r.source_text.length).toBeLessThanOrEqual(20_000);
    expect(r.source_text.endsWith(para)).toBe(true);
    expect(r.source_text.split('\n\n').every((p) => p === para)).toBe(true);
  });

  it('with no paragraph break the cut falls back to a hard cut', async () => {
    const html = `<p>${'y'.repeat(30_000)}</p>`;
    const r = await readLive(docsEntry, deps(docsRoutes(html)));
    if (!('source_text' in r)) throw new Error('expected text');
    expect(r.source_text).toHaveLength(20_000);
    expect(r.truncated).toBe(true);
  });

  it('built-in entry returns its body with a built-in url and makes no request', async () => {
    const seen: Seen[] = [];
    const [e] = loadCurated(FIXTURE_DIR);
    const r = await readLive(e, deps(() => new Response('x'), seen));
    expect(seen).toHaveLength(0);
    expect(r).toEqual({ source_text: e.body, url: `built-in:${e.id}`, fetched_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), truncated: false });
  });

  it('catalog entry reads the latest non-deprecated version', async () => {
    const url = 'https://cm.globalcatalog.cloud.ibm.com/api/v1-beta/catalogs/c/offerings/o1';
    const offering = {
      id: 'o1',
      name: 'deploy-arch-x',
      label: 'X',
      long_description: 'The long text.',
      kinds: [
        {
          install_kind: 'terraform',
          versions: [
            { version: 'v1.0.0', configuration: [{ key: 'old_input', type: 'string' }] },
            { version: 'v3.0.0', deprecated: true, configuration: [{ key: 'dep_input', type: 'string' }] },
            { version: 'v2.0.0', configuration: [{ key: 'region', type: 'string', default_value: 'us-south', required: true, description: 'Where.' }] },
          ],
        },
      ],
    };
    const e = entry({ kind: 'catalog', url, offering_id: 'o1' });
    const r = await readLive(e, deps(() => new Response(JSON.stringify(offering))));
    if (!('source_text' in r)) throw new Error('expected text');
    expect(r.url).toBe(url);
    expect(r.source_text).toContain('The long text.');
    expect(r.source_text).toContain('region');
    expect(r.source_text).toContain('us-south');
    expect(r.source_text).toContain('required');
    expect(r.source_text).toContain('Where.');
    expect(r.source_text).not.toContain('old_input');
    expect(r.source_text).not.toContain('dep_input');
  });

  it('a SourceUnavailable becomes unchecked with the status as the reason', async () => {
    const r = await readLive(docsEntry, deps(() => new Response('no', { status: 503 })));
    expect(r).toEqual({ unchecked: { scope: 'live source test:entry', reason: 'The source answered with status 503.' } });
  });

  it('a refused URL becomes unchecked', async () => {
    const e = entry({ kind: 'web', url: 'https://evil.example.com/x' });
    const r = await readLive(e, deps(() => new Response('x')));
    expect(r).toEqual({ unchecked: { scope: 'live source test:entry', reason: 'That URL is not allowed.' } });
  });

  it('an abort from the caller is rethrown', async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(readLive(docsEntry, deps(() => new Response('x'), [], { signal: ctl.signal }))).rejects.toBeInstanceOf(AbortedError);
  });

  it('malformed docs contents JSON is unchecked, not a crash', async () => {
    const r = await readLive(docsEntry, deps((url) => (url.includes('/toc/') ? new Response('<html>') : undefined)));
    expect(r).toMatchObject({ unchecked: { scope: 'live source test:entry' } });
  });

  it('malformed catalog JSON is unchecked, not a crash', async () => {
    const e = entry({ kind: 'catalog', url: 'https://cm.globalcatalog.cloud.ibm.com/api/v1-beta/offerings/x' });
    const r = await readLive(e, deps(() => new Response('<html>')));
    expect(r).toMatchObject({ unchecked: { scope: 'live source test:entry' } });
  });
});

