import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { layout } from '../docs/diagram/layout.js';
import { renderDocx, xmlSafe } from '../docs/docx.js';
import type { DocModel } from '../docs/model.js';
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

const vpcCrn = 'crn:v1:bluemix:public:is:eu-de:a/acc::vpc:v1';
const dep = {
  id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app',
  region: 'eu-de', resource_group: 'rg', inputs: { prefix: 'abc' }, state: 'deployed', config_version: 4,
  preview: { add: 1, update: 0, destroy: 0, resources: ['ibm_is_vpc.vpc'], validated_at: 't', validated_version: 4 },
  sdd: [{ version: 1, config_version: 4, written: 't', design }],
  as_built: [{ written: 'w', resources: [{ type: 'vpc', name: 'v', id: vpcCrn, crn: vpcCrn, region: 'eu-de', resource_group: 'rg', tags: ['t1'], placement: { vpc: { id: 'v1', name: 'v' } } }], missing_from_plan: [], not_in_plan: [], access: ['Public access off'], day2: ['Patch monthly'] }],
} as unknown as Deployment;

const scene = () => layout({
  title: 'Planned', status: 'Planned', alt: 'A region holding one VPC',
  root: { id: 'r', label: 'Region eu-de', children: [{ id: 'v', label: 'VPC', icon: 'vpc', children: [{ id: 'n', label: 'Server', icon: 'virtual_server' }] }] },
});

const open = async (m: DocModel) => {
  const zip = await JSZip.loadAsync(await renderDocx(m));
  return { zip, xml: await zip.file('word/document.xml')!.async('string') };
};
const headings = (xml: string) =>
  [...xml.matchAll(/<w:p>(?:(?!<\/w:p>).)*?<w:pStyle w:val="Heading([123])"\/>(?:(?!<\/w:p>).)*?<\/w:p>/gs)].map((m) => ({
    level: Number(m[1]), text: [...m[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join(''),
  }));
const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

describe('renderDocx', () => {
  it('the file is a zip with [Content_Types].xml and word/document.xml', async () => {
    const buf = await renderDocx(sddModel(dep, 1, entry));
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    const zip = await JSZip.loadAsync(buf);
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
    expect(zip.file('word/document.xml')).not.toBeNull();
  });
  it('every h1/h2/h3 text of the model appears in word/document.xml, in order', async () => {
    for (const m of [sddModel(dep, 1, entry), asBuiltModel(dep, entry)]) {
      const want = m.blocks.flatMap((b) => (b.t === 'h' ? [{ level: b.level, text: b.text }] : b.t === 'tab' ? [{ level: 2, text: b.title }] : []));
      const got = headings((await open(m)).xml).map((h) => ({ level: h.level, text: unesc(h.text) })).filter((h) => h.text !== 'Text equivalent of the diagram');
      expect(got).toEqual(want);
    }
  });
  it('the diagram is present twice, with alt text and a text equivalent', async () => {
    const m: DocModel = { title: 't', blocks: [{ t: 'diagram', scene: scene(), caption: 'Planned design' }] };
    const { zip, xml } = await open(m);
    const media = Object.keys(zip.files).filter((f) => f.startsWith('word/media/'));
    expect(media.filter((f) => f.endsWith('.svg')).length).toBe(1);
    const png = media.filter((f) => f.endsWith('.png'));
    expect(png.length).toBe(1);
    const head = await zip.file(png[0])!.async('uint8array');
    expect([...head.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(xml).toContain('descr="A region holding one VPC"');
    expect(xml).toContain('Planned design');
    expect(headings(xml).map((h) => h.text)).toContain('Text equivalent of the diagram');
    expect(xml).toContain('contains');
    expect(await zip.file(media.find((f) => f.endsWith('.svg'))!)!.async('string')).not.toContain('content=');
  });
  it('hostile text is escaped and the zip opens again', async () => {
    const H = '<script>alert(1)</script> ]]> & "q"';
    const m: DocModel = { title: H, blocks: [
      { t: 'h', level: 2, text: H }, { t: 'p', text: H }, { t: 'ul', items: [H] },
      { t: 'table', head: [H], rows: [[H]], mono: [0] }, { t: 'diagram', scene: { ...scene(), alt: H }, caption: H },
    ] };
    const { zip, xml } = await open(m);
    expect(xml).not.toContain('<script');
    expect(unesc(xml)).toContain(H);
    expect(Object.keys((await JSZip.loadAsync(await zip.generateAsync({ type: 'nodebuffer' }))).files).length).toBeGreaterThan(3);
  });
  it('strips characters XML 1.0 forbids', async () => {
    expect(xmlSafe('a\u0000b\u0001c\u000bd￾e￿F\ud800g\udc00h\tI\nJ\u{1F600}')).toBe('abcdeFgh\tI\nJ\u{1F600}');
    const m: DocModel = { title: 'a\u0000b', blocks: [{ t: 'h', level: 1, text: 'x\u0001y\ud800' }, { t: 'p', text: 'p\u0008q', link: 'https://x.test/a' }] };
    const { xml } = await open(m);
    expect(xml).toContain('xy');
    expect(xml).toContain('pq');
    expect(xml).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/);
  });
  it('a table has a header row and the right cell count', async () => {
    const m: DocModel = { title: 't', blocks: [{ t: 'table', head: ['A', 'B', 'C'], rows: [['1', '2', '3'], ['4', '5', '6']], mono: [2] }] };
    const { xml } = await open(m);
    expect(xml.match(/<w:tr>/g)?.length).toBe(3);
    expect(xml.match(/<w:tc>/g)?.length).toBe(9);
    expect(xml).toContain('<w:tblHeader');
    expect(xml).toContain('Consolas');
    expect(xml).toMatch(/<w:b\/>/);
  });
  it('writes an https link as a hyperlink and drops any other', async () => {
    const { xml, zip } = await open({ title: 't', blocks: [{ t: 'p', text: 'See', link: 'https://x.test/a?b=1&c=2' }, { t: 'p', text: 'Bad', link: 'javascript:alert(1)' }] });
    expect(xml).toContain('<w:hyperlink');
    expect(await zip.file('word/_rels/document.xml.rels')!.async('string')).toContain('https://x.test/a?b=1&amp;c=2');
    expect(xml).not.toContain('javascript:');
  });
  it('sets the document title and creator', async () => {
    const { zip } = await open({ title: 'My title', blocks: [] });
    const core = await zip.file('docProps/core.xml')!.async('string');
    expect(core).toContain('My title');
    expect(core).toContain('Account Assistant');
  });
  it('does not throw when the diagram cannot be rendered', async () => {
    const bad = { ...scene(), width: 0, height: 0 };
    const { xml } = await open({ title: 't', blocks: [{ t: 'diagram', scene: bad, caption: 'c' }, { t: 'p', text: 'after' }] });
    expect(xml).toContain('The diagram could not be drawn for this document.');
    expect(xml).toContain('after');
  });
  it('sets Arial 11 pt as the document font and a sans heading font', async () => {
    const { zip } = await open({ title: 't', blocks: [{ t: 'h', level: 1, text: 'x' }] });
    const styles = await zip.file('word/styles.xml')!.async('string');
    expect(styles).toMatch(/<w:docDefaults>.*w:ascii="Arial".*<w:sz w:val="22"\/>.*<\/w:docDefaults>/s);
    expect(styles).toMatch(/w:styleId="Heading1".*?w:ascii="Arial"/s);
  });
  it('fits the diagram inside the A4 text width', async () => {
    const { xml } = await open({ title: 't', blocks: [{ t: 'diagram', scene: scene(), caption: 'c' }] });
    const cx = Number(/<wp:extent cx="(\d+)"/.exec(xml)![1]);
    expect(cx).toBeLessThanOrEqual(((11906 - 2 * 1440) / 20) * 12700);
    expect(cx).toBeGreaterThan(0.9 * ((11906 - 2 * 1440) / 20) * 12700);
  });
  it('writes no zero-cell row for a table without a head, and nothing for an empty table', async () => {
    const a = await open({ title: 't', blocks: [{ t: 'table', head: [], rows: [['1', '2']] }] });
    expect(a.xml.match(/<w:tr>/g)?.length).toBe(1);
    expect(a.xml).not.toContain('<w:tblHeader');
    const b = await open({ title: 't', blocks: [{ t: 'table', head: [], rows: [] }, { t: 'p', text: 'after' }] });
    expect(b.xml).not.toContain('<w:tbl>');
    expect(b.xml).toContain('after');
  });
  it('the as-built word route for version 2 has the heading "Changes since the build"', async () => {
    const v2 = { ...dep.as_built![0], written: 'w2', changes: [{ kind: 'added' as const, type: 'vpc', name: 'n', crn: 'crn:n' }] };
    const m = asBuiltModel({ ...dep, as_built: [dep.as_built![0], v2] }, entry, 2);
    expect(headings((await open(m)).xml).map((h) => h.text)).toContain('Changes since the build');
    expect(headings((await open(asBuiltModel({ ...dep, as_built: [dep.as_built![0], v2] }, entry, 1))).xml).map((h) => h.text)).not.toContain('Changes since the build');
  });
  it('does not block the event loop while the PNG fallback renders', async () => {
    const kids = Array.from({ length: 60 }, (_, i) => ({ id: `n${i}`, label: `Server ${i}`, icon: 'virtual_server' as const }));
    const big = layout({ title: 'Big', status: 'Planned', alt: 'big', root: { id: 'r', label: 'Region', children: [{ id: 'v', label: 'VPC', icon: 'vpc', children: kids }] } });
    const m: DocModel = { title: 'Big', blocks: [{ t: 'diagram', scene: big, caption: 'c' }] } as unknown as DocModel;
    let ticked = false;
    const build = renderDocx(m).then(() => ticked);
    setTimeout(() => { ticked = true; }, 0);
    expect(await build).toBe(true);
  });
  it('draws tab markers as level-2 headings in order and leaves linked cells as plain text', async () => {
    const { xml } = await open({ title: 't', blocks: [
      { t: 'tab', id: 'components', title: 'Components' }, { t: 'tab', id: 'decisions', title: 'Decisions' },
      { t: 'h', level: 3, text: 'Use eu-de', id: 'adr-4' },
      { t: 'tab', id: 'cost', title: 'Cost' },
      { t: 'table', head: ['Part', 'Decision'], rows: [['VPC', 'ADR-4']], refs: [1], rowIds: ['r1'] },
    ] });
    expect(headings(xml).filter((h) => h.level === 2).map((h) => h.text)).toEqual(['Components', 'Decisions', 'Cost']);
    expect(xml).toContain('ADR-4');
    expect(xml).not.toContain('w:hyperlink');
  });
});
