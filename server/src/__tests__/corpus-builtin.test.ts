import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCurated } from '../corpus/curated.js';
import { buildIndex, search } from '../corpus/search.js';
import { entrySchema, referenceAllowed, type Entry } from '../corpus/types.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/curated-builtin');
const [fixture] = loadCurated(FIXTURE_DIR);

const body = (n: number) => 'x'.repeat(n);
const ref = { title: 'Page', url: 'https://cloud.ibm.com/docs/vpc?topic=vpc-about' };
const builtIn = (over: Record<string, unknown> = {}) => ({ ...fixture, ...over });
const docs = (over: Record<string, unknown> = {}) => ({
  id: 'd:1', title: 't', summary: 's', when_to_use: 'w', type: 'doc', tags: [],
  source: { kind: 'docs', url: 'https://cloud.ibm.com/docs/vpc?topic=vpc-about' },
  verification: 'documented', last_checked: '2026-10-30', ...over,
});
const ok = (x: unknown) => entrySchema.safeParse(x).success;

describe('built-in entries: schema', () => {
  it('the fixture loads as a built-in entry', () => {
    expect(fixture.source).toEqual({ kind: 'built-in' });
    expect(fixture.body!.length).toBeGreaterThanOrEqual(300);
    expect(fixture.references).toHaveLength(1);
  });

  it('body must be 300 to 4000 characters', () => {
    expect(ok(builtIn({ body: body(299) }))).toBe(false);
    expect(ok(builtIn({ body: body(300) }))).toBe(true);
    expect(ok(builtIn({ body: body(4000) }))).toBe(true);
    expect(ok(builtIn({ body: body(4001) }))).toBe(false);
  });

  it('references must number 1 to 6 and sit on the allow-list', () => {
    expect(ok(builtIn({ references: [] }))).toBe(false);
    expect(ok(builtIn({ references: Array(6).fill(ref) }))).toBe(true);
    expect(ok(builtIn({ references: Array(7).fill(ref) }))).toBe(false);
    expect(ok(builtIn({ references: [{ title: 'x', url: 'https://github.com/example-user/vsa/blob/main/a.md' }] }))).toBe(false);
    expect(ok(builtIn({ references: [{ title: 'x', url: 'https://example.com/docs/' }] }))).toBe(false);
    expect(ok(builtIn({ references: [{ title: 'x', url: 'http://cloud.ibm.com/docs/vpc' }] }))).toBe(false);
  });

  it('a built-in entry has no source.url, and needs body and references', () => {
    expect(ok(builtIn({ source: { kind: 'built-in', url: 'https://cloud.ibm.com/docs/vpc' } }))).toBe(false);
    expect(ok(builtIn({ body: undefined }))).toBe(false);
    expect(ok(builtIn({ references: undefined }))).toBe(false);
  });

  it('other kinds need source.url and may not carry body or references', () => {
    expect(ok(docs())).toBe(true);
    expect(ok(docs({ source: { kind: 'docs' } }))).toBe(false);
    expect(ok(docs({ body: body(400) }))).toBe(false);
    expect(ok(docs({ references: [ref] }))).toBe(false);
  });

  it('the github kind and its fields are gone', () => {
    expect(ok(docs({ source: { kind: 'github', url: 'https://github.com/IBM/x/blob/a/b.md' } }))).toBe(false);
    expect(ok(docs({ source: { kind: 'docs', url: 'https://cloud.ibm.com/docs/vpc?topic=a', repo: 'a/b' } }))).toBe(false);
  });
});

describe('referenceAllowed', () => {
  it.each([
    'https://cloud.ibm.com/docs/vpc?topic=vpc-about',
    'https://www.ibm.com/docs/en/x',
    'https://www.ibm.com/think/architectures/patterns/x',
    'https://cm.globalcatalog.cloud.ibm.com/api/v1-beta/offering/x',
    'https://github.com/terraform-ibm-modules/x',
    'https://github.com/IBM-Cloud/x',
    'https://github.com/IBM/x',
    'https://github.com/Cloud-Schematics/x',
    'https://docs.redhat.com/en/x',
    'https://access.redhat.com/documentation/en-us/x',
    'https://kubevirt.io/user-guide/',
    'https://kubernetes.io/docs/concepts/',
    'https://helpcenter.veeam.com/docs/x',
    'https://docs.cohesity.com/x',
    'https://docs.fortinet.com/x',
    'https://www.juniper.net/documentation/x',
  ])('allows %s', (u) => expect(referenceAllowed(u)).toBe(true));

  it.each([
    'https://github.com/example-user/vsa/blob/main/a.md',
    'https://github.com/IBMx/x',
    'https://github.ibm.com/a/b',
    'https://cloud.ibm.com/login',
    'https://www.ibm.com/think/other',
    'https://cloud.ibm.com.evil.com/docs/x',
    'https://user@cloud.ibm.com/docs/x',
    'not a url',
  ])('refuses %s', (u) => expect(referenceAllowed(u)).toBe(false));
});

describe('built-in entries: search and loader', () => {
  const entry = (over: Partial<Entry> & { id: string }): Entry => ({ ...(fixture as Entry), ...over });

  it('words that appear only in the body are found, weighted like the summary', () => {
    const plain = { title: 'A', summary: 'zebra', when_to_use: 'w', tags: [] };
    const inBody = entry({ id: 'b', ...plain, summary: 's', body: `${'filler '.repeat(50)} zebra` });
    const inSummary = entry({ id: 's', ...plain, body: 'filler '.repeat(50) });
    const hits = search(buildIndex([inBody, inSummary]), 'zebra', {});
    expect(hits.map((h) => h.entry.id).sort()).toEqual(['b', 's']);
  });

  it('loadCurated reads every json file but caveats.json', () => {
    expect(loadCurated(FIXTURE_DIR).map((e) => e.id)).toEqual(['kb:fixture:transit-gateway-two-vpcs']);
  });
});
