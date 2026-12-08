import { describe, expect, it } from 'vitest';
import { layout } from '../docs/diagram/layout.js';
import { renderHtml } from '../docs/html.js';
import { sectionsOf, type DocModel } from '../docs/model.js';
import { SEC_ITEMS, type Design } from '../deploy/design.js';
import { asBuiltModel } from '../deploy/asbuilt.js';
import { sddModel } from '../deploy/sdd.js';
import type { Deployment } from '../deploy/types.js';
import type { Entry } from '../corpus/types.js';

const entry = {
  id: 'cat-1', title: 'Three-tier app', type: 'deployable', deploys_with: 'projects', verification: 'plan-tested',
  source: { kind: 'catalog', url: 'https://api.example/offering', page_url: 'https://cloud.ibm.com/catalog/x' },
  flavors: [{ name: 'standard', label: 'Standard', version: '1.2.3', version_locator: 'l', inputs: [] }],
} as unknown as Entry;

const design: Design = {
  intent: 'Host the app', requirements: ['Must survive a zone loss'],
  settings_explained: [{ name: 'prefix', value: 'abc', why: 'Keeps names unique' }],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'built in' })),
  operations: ['Patch monthly'], decisions: ['Chose eu-de for latency'],
};

const dep = {
  id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app',
  region: 'eu-de', resource_group: 'rg', inputs: { prefix: 'abc' }, state: 'validated', config_version: 4,
  sdd: [{ version: 1, config_version: 4, written: 't', design }],
} as unknown as Deployment;

const scene = () => layout({
  title: 'Planned', status: 'Planned', alt: 'A region holding one VPC',
  root: { id: 'r', label: 'Region eu-de', children: [{ id: 'v', label: 'VPC', icon: 'vpc', children: [{ id: 'n', label: 'Server', icon: 'virtual_server' }] }] },
});

const HOSTILE = '<script>alert(1)</script>';

describe('document model', () => {
  it('lists the SDD section headings, in order', () => {
    expect(sectionsOf(sddModel(dep, 1, entry))).toEqual(['Intent and requirements', 'The chosen package', 'Settings', 'What will be created', 'Architecture diagram',
      'Cost estimate', 'Compliance scan result', 'Security and operations', 'Day-2 operations', 'Decisions I made for you']);
  });
  it('throws for an unknown design version', () => {
    expect(() => sddModel(dep, 9, entry)).toThrow(/no design version 9/);
  });
  it('renders a diagram block as one data-URI image with alt text and a text equivalent', () => {
    const html = renderHtml({ title: 't', blocks: [{ t: 'diagram', scene: scene(), caption: 'Planned design' }] });
    expect(html.match(/<img /g)?.length).toBe(1);
    expect(html).toMatch(/<img alt="A region holding one VPC" src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+">/);
    expect(html.match(/src=/g)?.length).toBe(1);
    expect(html).toContain('<figcaption>Planned design</figcaption>');
    expect(html).toContain('<h3>Text equivalent of the diagram</h3>\n<ul><li>');
  });
  it('escapes every block kind', () => {
    const s = scene();
    s.alt = HOSTILE;
    const m: DocModel = { title: HOSTILE, blocks: [
      { t: 'h', level: 2, text: HOSTILE }, { t: 'p', text: HOSTILE }, { t: 'ul', items: [HOSTILE] },
      { t: 'table', head: [HOSTILE], rows: [[HOSTILE]], mono: [0] }, { t: 'diagram', scene: s, caption: HOSTILE },
    ] };
    const html = renderHtml(m);
    expect(html).not.toContain('<script');
    expect(html.match(/&lt;script&gt;alert\(1\)&lt;\/script&gt;/g)?.length).toBeGreaterThanOrEqual(8);
  });
  it('has no script, link, import or url() in its output', () => {
    const html = renderHtml({ title: 't', blocks: [{ t: 'h', level: 1, text: 'x' }, { t: 'diagram', scene: scene(), caption: 'c' }] });
    expect(html).not.toMatch(/<script|<link|@import|url\(/i);
  });
  it('renders mono table columns as code', () => {
    const html = renderHtml({ title: 't', blocks: [{ t: 'table', head: ['A', 'B'], rows: [['a', 'b']], mono: [1] }] });
    expect(html).toContain('<td>a</td><td><code>b</code></td>');
  });
  it('shows a link only when it is https', () => {
    const html = renderHtml({ title: 't', blocks: [{ t: 'p', text: 'See', link: 'javascript:alert(1)' }, { t: 'p', text: 'See', link: 'https://x.test/a' }] });
    expect(html).not.toContain('javascript:');
    expect(html).toContain('<a href="https://x.test/a">');
  });
  it('escapes quotes and ampersands in a link href', () => {
    const html = renderHtml({ title: 't', blocks: [{ t: 'p', text: 'See', link: 'https://x.test/a?b=1&c="2"' }] });
    expect(html).toContain('<a href="https://x.test/a?b=1&amp;c=&quot;2&quot;">');
    expect(html).not.toContain('c="2"');
  });
  it('keeps an apostrophe literal in text but escapes it in alt and href', () => {
    const s = scene();
    s.alt = "Neil's region";
    const html = renderHtml({ title: "It's", blocks: [{ t: 'p', text: "IBM's", link: "https://x.test/a'b" }, { t: 'diagram', scene: s, caption: "Neil's" }] });
    expect(html).toContain("<p>IBM's <a href=\"https://x.test/a&#39;b\">");
    expect(html).toContain('alt="Neil&#39;s region"');
    expect(html).toContain("<figcaption>Neil's</figcaption>");
  });
  it('puts the as-built catalog link in its own paragraph', () => {
    const d = { ...dep, state: 'deployed', as_built: [{ written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] }] } as unknown as Deployment;
    const blocks = asBuiltModel(d, entry).blocks;
    expect(blocks[1]).toMatchObject({ t: 'p', text: expect.stringMatching(/Package: Three-tier app\.$/) });
    expect(blocks[1]).not.toHaveProperty('link');
    expect(blocks[2]).toEqual({ t: 'p', text: 'Catalog page:', link: 'https://cloud.ibm.com/catalog/x' });
  });
});
