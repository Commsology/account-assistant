import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import { describeScene } from '../docs/diagram/describe.js';
import { layout, wrapLabel } from '../docs/diagram/layout.js';
import { sceneToMxfile, scenesToMxfile } from '../docs/diagram/mxfile.js';
import { LEGEND_W, MARGIN, type Box, type Group, type Item } from '../docs/diagram/scene.js';
import { sceneToSvg } from '../docs/diagram/svg.js';

const icons = { vpc: 'data:image/svg+xml;base64,PHN2Zy8+' };
const node = (id: string, label: string, icon?: string): Item => ({ id, label, icon });

function small(): Group {
  return {
    id: 'region',
    label: 'Region us-south',
    children: [
      {
        id: 'vpc1',
        label: 'VPC one',
        icon: 'vpc',
        children: [
          { id: 'z1', label: 'Zone 1', children: [node('a', 'Server a', 'vpc'), node('b', 'Server b')] },
          { id: 'z2', label: 'Zone 2', dashed: true, children: [node('c', 'Server c')] },
        ],
      },
    ],
  };
}

function big(): Group {
  const subnets: Group[] = [];
  for (let s = 0; s < 20; s++) {
    const kids: Item[] = [];
    for (let n = 0; n < (s < 10 ? 8 : 7); n++) kids.push(node(`n${s}-${n}`, `Server ${s}-${n}`, 'vpc'));
    subnets.push({ id: `s${s}`, label: `Subnet ${s}`, icon: 'vpc', children: kids });
  }
  return { id: 'region', label: 'Region', children: [{ id: 'vpc', label: 'VPC', icon: 'vpc', children: subnets }] };
}

const inside = (c: Box, p: Box): boolean => c.x >= p.x && c.y >= p.y && c.x + c.w <= p.x + p.w && c.y + c.h <= p.y + p.h;
const overlap = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function checkTree(root: Group): void {
  const t0 = performance.now();
  const scene = layout({ title: 't', status: 'Planned', root, alt: 'a' });
  expect(performance.now() - t0, 'a hang guard, not a speed test').toBeLessThan(30_000);
  expect(scene.width).toBeLessThanOrEqual(2048);
  const byId = new Map(scene.boxes.map((b) => [b.id, b]));
  const bySibling = new Map<string, Box[]>();
  for (const b of scene.boxes) {
    for (const v of [b.x, b.y, b.w, b.h]) expect(Number.isInteger(v)).toBe(true);
    if (b.parent) {
      expect(inside(b, byId.get(b.parent)!)).toBe(true);
      bySibling.set(b.parent, [...(bySibling.get(b.parent) ?? []), b]);
    }
  }
  for (const sibs of bySibling.values()) {
    for (let i = 0; i < sibs.length; i++) for (let j = i + 1; j < sibs.length; j++) expect(overlap(sibs[i], sibs[j])).toBe(false);
  }
}

function flat(n: number): Group {
  const kids: Item[] = [];
  for (let i = 0; i < n; i++) kids.push(node(`k${i}`, `Server ${i}`, 'vpc'));
  return { id: 'r', label: 'Region', children: [{ id: 'g', label: 'Group', children: kids }] };
}

describe('layout', () => {
  it('a 40-node group really wraps: width stays within 2048 and passes 1056', () => {
    const s = layout({ title: 't', status: 'Planned', root: flat(40), alt: 'a' });
    expect(s.width).toBeLessThanOrEqual(2048);
    expect(s.width).toBeGreaterThan(1056);
    const ys = new Set(s.boxes.filter((b) => b.kind === 'node').map((b) => b.y));
    expect(ys.size).toBeGreaterThan(1);
    checkTree(flat(40));
  });

  it('duplicate box ids throw', () => {
    const root: Group = { id: 'r', label: 'R', children: [node('x', 'A'), node('x', 'B')] };
    expect(() => layout({ title: 't', status: 'Planned', root, alt: 'a' })).toThrow(/duplicate/);
  });

  it('a self edge and an edge with an unknown id are dropped', () => {
    const root: Group = { id: 'r', label: 'R', children: [node('a', 'A'), node('b', 'B')] };
    const s = layout({ title: 't', status: 'Planned', root, edges: [{ from: 'a', to: 'a' }, { from: 'a', to: 'zz' }, { from: 'a', to: 'b' }], alt: 'a' });
    expect(s.edges).toEqual([{ from: 'a', to: 'b' }]);
  });

  it('a 500-character group label keeps width <= 2048 and children inside, and is cut when drawn', () => {
    const root: Group = { id: 'r', label: 'R'.repeat(500), children: [{ id: 'g', label: 'G'.repeat(500), icon: 'vpc', children: [node('a', 'A')] }] };
    checkTree(root);
    const s = layout({ title: 't', status: 'Planned', root, alt: 'a' });
    const svg = sceneToSvg(s, icons);
    expect(svg).not.toContain('R'.repeat(500));
    expect(svg).toContain('…');
  });

  it('column flow stacks children, dashed groups draw dashed', () => {
    const root: Group = { id: 'r', label: 'R', children: [{ id: 'g', label: 'G', flow: 'column', dashed: true, children: [node('a', 'A'), node('b', 'B')] }] };
    const s = layout({ title: 't', status: 'Planned', root, alt: 'a' });
    const a = s.boxes.find((b) => b.id === 'a')!;
    const b = s.boxes.find((x) => x.id === 'b')!;
    expect(b.y).toBeGreaterThan(a.y);
    expect(b.x).toBe(a.x);
    expect(sceneToSvg(s, icons)).toContain('stroke-dasharray');
    expect(sceneToMxfile(s, icons)).toContain('dashed=1');
  });

  it('width is at least 1056 and a multiple of 8, height fits the content (last child bottom + group padding + margin, rounded to 8)', () => {
    const s = layout({ title: 't', status: 'Planned', root: small(), alt: 'a' });
    expect(s.width).toBeGreaterThanOrEqual(1056);
    expect(s.width % 8).toBe(0);
    expect(s.height % 8).toBe(0);
    const root = s.boxes.find((b) => !b.parent)!;
    const bottom = Math.max(...s.boxes.filter((b) => b.parent).map((b) => b.y + b.h));
    const needed = bottom + 24 + 24;
    expect(s.height).toBeGreaterThanOrEqual(needed);
    expect(s.height - needed).toBeLessThan(8);
    expect(root.y + root.h + 24).toBe(s.height);
  });

  it('every child box lies inside its parent, siblings never overlap, every number is an integer', () => {
    checkTree(small());
    checkTree(big());
  });

  it('long labels are cut to three lines of at most 16 characters', () => {
    const lines = wrapLabel('an extraordinarily long server name that keeps going and going and going');
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(16);
    expect(lines[2].endsWith('…')).toBe(true);
    expect(wrapLabel('Server a')).toEqual(['Server a']);
    expect(wrapLabel('x'.repeat(20))).toEqual(['x'.repeat(16), 'xxxx']);
  });

  it('cuts by code points: an emoji at the cut point is never split', () => {
    const lines = wrapLabel(`${'a'.repeat(15)}😀😀😀😀😀`);
    for (const l of lines) expect(l).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    const long = wrapLabel('😀'.repeat(60));
    expect(long).toHaveLength(3);
    expect(Array.from(long[2])).toHaveLength(16);
    expect(long[2].endsWith('…')).toBe(true);
  });
});

describe('svg', () => {
  const scene = layout({ title: 't', status: 'Planned', root: small(), edges: [{ from: 'a', to: 'c' }], alt: 'a' });

  it('root has width, height, viewBox, a white background rect, and no content attribute by default', () => {
    const svg = sceneToSvg(scene, icons);
    expect(svg).toContain(`width="${scene.width}"`);
    expect(svg).toContain(`height="${scene.height}"`);
    expect(svg).toContain(`viewBox="0 0 ${scene.width} ${scene.height}"`);
    expect(svg).toMatch(/<rect x="0" y="0"[^>]*fill="#FFFFFF"/);
    expect(svg).not.toContain('content=');
  });

  it('source true adds content, and decoding the attribute gives the mxfile for the same scene', () => {
    const svg = sceneToSvg(scene, icons, { source: true });
    expect(XMLValidator.validate(svg)).toBe(true);
    const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseAttributeValue: false }).parse(svg);
    expect(parsed.svg['@_content']).toBe(sceneToMxfile(scene, icons));
  });

  it('a node whose icon key is missing draws a square with its first two letters and no <image>', () => {
    const s = layout({ title: 't', status: 'Planned', root: { id: 'r', label: 'R', children: [node('x', 'Zebra', 'nope')] }, alt: 'a' });
    const svg = sceneToSvg(s, icons);
    expect(svg).not.toContain('<image');
    expect(svg).toContain('>Ze</text>');
  });

  it('hostile labels are escaped', () => {
    const s = layout({
      title: 't',
      status: 'Planned',
      root: { id: 'r', label: 'R', children: [node('x', '<script>alert(1)</script>"&'), { id: 'g', label: ']]>', children: [] }] },
      alt: 'a',
    });
    const svg = sceneToSvg(s, icons);
    expect(sceneToSvg(s, icons, { source: true })).not.toContain('<script');
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('onload=');
    expect(svg.match(/&lt;script&gt;/g)).toHaveLength(1);
    expect(XMLValidator.validate(svg)).toBe(true);
    expect(XMLValidator.validate(sceneToMxfile(s, icons))).toBe(true);
  });

  it('hostile control characters, U+FFFE and lone surrogates still give valid XML', () => {
    const bad = `a\u0001b\uFFFEc\uD800d\uFFFFe`;
    const s = layout({ title: bad, status: 'Planned', root: { id: 'r', label: bad, children: [node('x', bad)] }, alt: bad });
    expect(XMLValidator.validate(sceneToSvg(s, icons, { source: true }))).toBe(true);
    expect(XMLValidator.validate(sceneToMxfile(s, icons))).toBe(true);
  });

  it('title and alt are escaped', () => {
    const s = layout({ title: '<b>t</b>', status: 'Planned', root: { id: 'r', label: 'R', children: [] }, alt: '"x" & <y>' });
    const svg = sceneToSvg(s, icons);
    expect(svg).toContain('<title>&lt;b&gt;t&lt;/b&gt;</title>');
    expect(svg).toContain('<desc>&quot;x&quot; &amp; &lt;y&gt;</desc>');
  });

  it('an icon value that is not clean base64 svg counts as missing in both outputs', () => {
    const bad = { vpc: 'data:image/svg+xml;base64,AAA"onload="x', http: 'https://example.com/a.svg' };
    const root: Group = { id: 'r', label: 'R', children: [node('a', 'Alpha', 'vpc'), node('b', 'Beta', 'http'), node('c', 'Gamma', 'vpc'), node('d', 'Delta', 'constructor')] };
    const s = layout({ title: 't', status: 'Planned', root, alt: 'a' });
    const svg = sceneToSvg(s, bad);
    expect(svg).not.toContain('<image');
    expect(svg).toContain('>Al</text>');
    expect(sceneToMxfile(s, bad)).not.toContain('image=');
    expect(sceneToSvg(s, bad, { source: true })).not.toContain('onload');
    expect((sceneToSvg(s, icons).match(/<image/g) ?? []).length).toBe(2);
  });

  it('text is real text', () => {
    const svg = sceneToSvg(scene, icons);
    expect((svg.match(/<path/g) ?? []).length).toBe(scene.edges.length);
    expect(svg).toContain('<text');
  });
});

function cellsOf(xml: string): Record<string, string>[] {
  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(xml);
  return parsed.mxfile.diagram.mxGraphModel.root.mxCell as Record<string, string>[];
}

const styleOf = (style: string): Record<string, string> =>
  Object.fromEntries(style.split(';').filter(Boolean).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));

describe('mxfile', () => {
  const scene = layout({ title: 't', status: 'Planned', root: small(), edges: [{ from: 'a', to: 'c' }], alt: 'a' });

  it("icon image style has no ;base64 and equals the key's payload", () => {
    const xml = sceneToMxfile(scene, icons);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml).not.toContain(';base64');
    const styled = cellsOf(xml).filter((c) => c.style?.includes('image='));
    expect(styled.length).toBe(2);
    for (const c of styled) expect(styleOf(c.style).image).toBe('data:image/svg+xml,PHN2Zy8+');
  });

  it('cell ids are unique, never 0 or 1 again, and edges point at existing cells', () => {
    const s = layout({
      title: 't',
      status: 'Planned',
      root: { id: 'r', label: 'R', children: [node('1', 'One', 'vpc'), node('0', 'Zero'), node('e-1', 'E'), node('x-icon', 'X'), node('x', 'Y')] },
      edges: [{ from: '1', to: '0' }, { from: 'e-1', to: 'x' }],
      alt: 'a',
    });
    const cells = cellsOf(sceneToMxfile(s, icons));
    const ids = cells.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((i) => i === '0' || i === '1')).toEqual(['0', '1']);
    for (const e of cells.filter((c) => c.edge === '1')) {
      expect(ids).toContain(e.source);
      expect(ids).toContain(e.target);
    }
  });

  it('an icon node is a framed 48 px square plus a 24 px image centred in it; no icon gives letters and no image', () => {
    const cells = cellsOf(sceneToMxfile(scene, icons));
    const g = (c: Record<string, any>) => c.mxGeometry as Record<string, string>;
    const frame = cells.find((c) => c.id === 'n-a')!;
    const img = cells.find((c) => c.id === 'i-a')!;
    const fs = styleOf(frame.style);
    expect(fs.fillColor).toBe('#FFFFFF');
    expect(fs.strokeColor).toBe('#161616');
    expect(fs.strokeWidth).toBe('1');
    expect(fs.verticalLabelPosition).toBe('bottom');
    expect(frame.parent).toBe('g-z1');
    expect([g(frame).width, g(frame).height]).toEqual(['48', '48']);
    expect([g(img).width, g(img).height]).toEqual(['24', '24']);
    expect(Number(g(img).x) - Number(g(frame).x)).toBe(12);
    expect(Number(g(img).y) - Number(g(frame).y)).toBe(12);
    const box = scene.boxes.find((b) => b.id === 'a')!;
    const z1 = scene.boxes.find((b) => b.id === 'z1')!;
    expect(Number(g(frame).x)).toBe(box.x + 40 - z1.x);
    const plain = cells.find((c) => c.id === 'i-b')!;
    expect(plain.value).toBe('Se');
    expect(plain.style).not.toContain('image=');
  });

  it('a dashed group and a group icon are in the source', () => {
    const cells = cellsOf(sceneToMxfile(scene, icons));
    expect(styleOf(cells.find((c) => c.id === 'g-z2')!.style).dashed).toBe('1');
    expect(cells.find((c) => c.id === 'i-vpc1')).toBeDefined();
  });

  it('legend cell shows the status', () => {
    for (const status of ['Planned', 'As built'] as const) {
      const s = layout({ title: 't', status, root: small(), alt: 'a' });
      const legend = cellsOf(sceneToMxfile(s, icons)).find((c) => c.id === 'legend')!;
      expect(legend.value).toBe(status);
      const g = (legend as Record<string, any>).mxGeometry as Record<string, string>;
      expect(Number(g.x)).toBeGreaterThanOrEqual(s.width - MARGIN - LEGEND_W);
      expect(Number(g.x) + Number(g.width)).toBeLessThanOrEqual(s.width);
    }
  });

  it('child geometry is relative to its group and parented to it', () => {
    const cells = cellsOf(sceneToMxfile(scene, icons));
    const g = (c: Record<string, any>) => c.mxGeometry as Record<string, string>;
    const z1 = scene.boxes.find((b) => b.id === 'z1')!;
    const vpc = scene.boxes.find((b) => b.id === 'vpc1')!;
    const cz1 = cells.find((c) => c.id === 'g-z1')!;
    expect(cz1.parent).toBe('g-vpc1');
    expect([Number(g(cz1).x), Number(g(cz1).y)]).toEqual([z1.x - vpc.x, z1.y - vpc.y]);
    const a = scene.boxes.find((b) => b.id === 'a')!;
    const na = cells.find((c) => c.id === 'n-a')!;
    const ia = cells.find((c) => c.id === 'i-a')!;
    expect(na.parent).toBe('g-z1');
    expect(ia.parent).toBe('g-z1');
    expect(Number(g(na).y)).toBe(a.y - z1.y);
    expect(cells.find((c) => c.id === 'g-region')!.parent).toBe('1');
    expect(cells.find((c) => c.edge === '1')!.parent).toBe('1');
  });

  it('escapes and wraps a hostile label', () => {
    const label = '<a&b> "quoted" ' + 'x'.repeat(60);
    const s = layout({ title: 't', status: 'Planned', root: { id: 'r', label: 'R', children: [node('h', label)] }, alt: 'a' });
    const xml = sceneToMxfile(s, icons);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml).toContain('&lt;a&amp;b&gt;');
    expect(xml).toContain('&#10;');
    // The test parser leaves numeric references as text, so turn them into newlines here.
    const value = cellsOf(xml).find((c) => c.id === 'n-h')!.value.replaceAll('&#10;', '\n');
    expect(value.split('\n').length).toBeLessThanOrEqual(3);
    expect(value).toBe(wrapLabel(label).join('\n'));
  });

  it('two pages give two diagram elements', () => {
    const a = layout({ title: 'A', status: 'Planned', root: small(), alt: 'a' });
    const xml = scenesToMxfile([{ name: 'One <&> "x"', scene: a }, { name: 'Two', scene: a }], icons);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect((xml.match(/<diagram /g) ?? []).length).toBe(2);
    expect(xml).toContain('name="One &lt;&amp;&gt; &quot;x&quot;"');
    const ids = [...xml.matchAll(/<diagram id="([^"]*)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(2);
  });

  it('node cells carry no wrap style, so only the explicit line breaks apply', () => {
    const cells = cellsOf(sceneToMxfile(scene, icons));
    for (const c of cells.filter((x) => x.id.startsWith('n-'))) expect(c.style).not.toContain('whiteSpace=wrap');
    expect(cells.find((c) => c.id === 'g-z1')!.style).toContain('whiteSpace=wrap');
  });

  it('the letters cell of an icon-less node sits in the same group as the node', () => {
    const cells = cellsOf(sceneToMxfile(scene, icons));
    const letters = cells.find((c) => c.id === 'i-b')!;
    expect(letters.parent).toBe('g-z1');
    expect(letters.parent).toBe(cells.find((c) => c.id === 'n-b')!.parent);
  });
});

describe('routed edges', () => {
  const segs = (d: string): [number, number][] => d.replace(/^M/, '').split(' L').map((p) => p.split(',').map(Number) as [number, number]);
  const clear = (svg: string, boxes: Box[]): void => {
    for (const m of svg.matchAll(/<path d="([^"]+)"/g)) {
      const pts = segs(m[1]);
      for (let i = 1; i < pts.length; i++) {
        const [x1, x2] = [Math.min(pts[i - 1][0], pts[i][0]), Math.max(pts[i - 1][0], pts[i][0])];
        const [y1, y2] = [Math.min(pts[i - 1][1], pts[i][1]), Math.max(pts[i - 1][1], pts[i][1])];
        for (const n of boxes) expect(x1 < n.x + n.w && x2 > n.x && y1 < n.y + n.h && y2 > n.y).toBe(false);
      }
    }
  };

  it('adjacent nodes in a row get a straight horizontal line', () => {
    const root: Group = { id: 'r', label: 'R', children: [node('a', 'A', 'vpc'), node('b', 'B', 'vpc')] };
    const s = layout({ title: 't', status: 'Planned', root, edges: [{ from: 'a', to: 'b' }], alt: 'a' });
    const a = s.boxes.find((b) => b.id === 'a')!;
    const b = s.boxes.find((x) => x.id === 'b')!;
    const d = /<path d="([^"]+)"/.exec(sceneToSvg(s, icons))![1];
    expect(d).toBe(`M${a.x + 64 + 24},${a.y + 24} L${b.x + 64 - 24},${b.y + 24}`);
  });

  it('a routed edge never passes through a node that is not its source or target', () => {
    const root: Group = { id: 'r', label: 'R', children: [{ id: 'g', label: 'G', children: [node('a', 'A'), node('b', 'B'), node('c', 'C'), node('d', 'D')] }, node('e', 'E'), node('f', 'F')] };
    const edges = [{ from: 'a', to: 'c' }, { from: 'a', to: 'd' }, { from: 'd', to: 'a' }, { from: 'b', to: 'f' }, { from: 'e', to: 'c' }, { from: 'f', to: 'a' }];
    const s = layout({ title: 't', status: 'Planned', root, edges, alt: 'a' });
    const svg = sceneToSvg(s, icons);
    for (const e of edges) {
      const one = layout({ title: 't', status: 'Planned', root, edges: [e], alt: 'a' });
      clear(sceneToSvg(one, icons), one.boxes.filter((b) => b.kind === 'node' && b.id !== e.from && b.id !== e.to));
    }
    expect((svg.match(/<path/g) ?? []).length).toBe(edges.length);
  });

  it('routed edges are clear of other nodes on a wrapping 40-node group', () => {
    const edges = [{ from: 'k0', to: 'k39' }, { from: 'k5', to: 'k20' }];
    for (const e of edges) {
      const s = layout({ title: 't', status: 'Planned', root: flat(40), edges: [e], alt: 'a' });
      clear(sceneToSvg(s, icons), s.boxes.filter((b) => b.kind === 'node' && b.id !== e.from && b.id !== e.to));
    }
  });
});

describe('describe', () => {
  it('lists each group\'s children and each edge in order', () => {
    const root: Group = { id: 'r', label: 'Region', children: [{ id: 'v', label: 'VPC', children: [node('a', 'Web'), node('b', 'Db')] }] };
    const scene = layout({ title: 't', status: 'As built', root, edges: [{ from: 'a', to: 'b' }], alt: 'a' });
    expect(describeScene(scene)).toEqual(['Region contains VPC.', 'VPC contains Web and Db.', 'Web connects to Db.']);
    const e = layout({ title: 't', status: 'As built', root: { id: 'r', label: 'R', children: [{ id: 'g', label: 'G', children: [] }, node('p', 'P'), node('q', 'Q'), node('s', 'S')] }, alt: 'a' });
    expect(describeScene(e)).toEqual(['R contains G, P, Q and S.', 'G contains nothing.']);
  });
});
