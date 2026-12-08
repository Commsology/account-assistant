import { describe, expect, it } from 'vitest';
import { viewsOf, decisionFor } from '../design/views.js';
import { SEC_ITEMS, type Adr, type Sizing } from '../deploy/design.js';
import { anchorId, type Block } from '../docs/model.js';
import { renderHtml } from '../docs/html.js';
import { designDocModel, monthlyOf, totalMonthly, type DesignCost, type DesignInput, type DesignPart } from '../design/document.js';

const adr = (n: number, parts: string[]): Adr => ({
  number: `ADR-${n}`, title: `Decision ${n}`, parts, chosen: 'Option A', why: 'Fits', alternatives: [{ option: 'Option B', reason: 'Costs more' }],
  trade_off: 'Less flexible', risks: [], basis: "the assistant's judgement", status: 'proposed',
});
const sizing = (part: string, adrN: number): Sizing => ({ assumption: `${part} count`, part, value: '3', basis: 'assumption, not measured', why: 'Three zones', adr: `ADR-${adrN}` });
const parts = (n = 3): DesignPart[] => [
  { name: 'cluster', kind: 'cluster', count: n, group: 'VPC', role: 'Runs the app.' },
  { name: 'vpc', kind: 'vpc', count: 1, role: 'The network.' },
];
const costs: DesignCost[] = [{ item: 'workers', part: 'cluster', unit_price_usd: 10, price_field: 'price', period: 'month', command: 'x' }];
const input = (n = 3): DesignInput => ({
  title: 'T',
  design: {
    intent: 'i', requirements: ['r'], settings_explained: [], operations: [], decisions: ['d'],
    security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'added' as const, note: 'n', adr: 'ADR-2' })),
  },
  parts: parts(n), costs, caveats: [], tested: [],
  adrs: [adr(1, ['cluster']), adr(2, ['vpc'])],
  sizing: [sizing('cluster', 1)],
});

const tabs = (bs: Block[]) => bs.filter((b): b is Extract<Block, { t: 'tab' }> => b.t === 'tab');
const tabBlocks = (bs: Block[], id: string): Block[] => {
  const i = bs.findIndex((b) => b.t === 'tab' && b.id === id);
  const rest = bs.slice(i + 1);
  const j = rest.findIndex((b) => b.t === 'tab');
  return j < 0 ? rest : rest.slice(0, j);
};
const diagram: Block = { t: 'p', text: 'diagram stand-in' };
const call = (n = 3) => {
  const i = input(n);
  return viewsOf({
    parts: i.parts, adrs: i.adrs, sizing: i.sizing,
    costHead: ['Item', 'Part', 'Monthly USD', 'Decision'],
    costRows: [['workers', 'cluster', String(monthlyOf(costs[0], i.parts)), decisionFor(i.sizing, 'cluster')], ['Total', '-', String(totalMonthly(costs, i.parts)), '']],
    security: i.design.security_ops, diagram,
  });
};

describe('viewsOf', () => {
  it('returns the three tabs in order', () => {
    expect(tabs(call()).map((t) => t.id)).toEqual(['components', 'decisions', 'cost']);
    expect(tabs(call()).map((t) => t.title)).toEqual(['Components', 'Decisions', 'Cost']);
  });
  it('every cost decision cell is in a refs column and matches a heading id in the Decisions tab', () => {
    const bs = call();
    const cost = tabBlocks(bs, 'cost').filter((b): b is Extract<Block, { t: 'table' }> => b.t === 'table');
    const costTable = cost[cost.length - 1];
    const col = costTable.head.indexOf('Decision');
    expect(costTable.refs).toContain(col);
    const ids = tabBlocks(bs, 'decisions').flatMap((b) => (b.t === 'h' && b.id ? [b.id] : []));
    expect(costTable.rows[0][col]).toBe('ADR-1');
    expect(ids).toContain(anchorId('ADR-1'));
    expect(tabBlocks(bs, 'decisions').some((b) => b.t === 'h' && b.text === 'ADR-1: Decision 1')).toBe(true);
  });
  it('part names in a decision link to part rows in the Components tab', () => {
    const bs = call();
    const rowIds = tabBlocks(bs, 'components').flatMap((b) => (b.t === 'table' ? (b.rowIds ?? []) : []));
    expect(rowIds).toContain(anchorId('cluster'));
    expect(rowIds).toContain(anchorId('vpc'));
  });
  it('shows the sizing table above the cost table, labelled by basis', () => {
    const cost = tabBlocks(call(), 'cost');
    const tables = cost.flatMap((b, i) => (b.t === 'table' ? [{ b, i }] : []));
    expect(tables).toHaveLength(2);
    expect(tables[0].b.head).toContain('Assumption');
    expect(tables[0].b.rows[0]).toContain('assumption, not measured');
    expect(tables[1].b.head).toContain('Monthly USD');
  });
  it('the sizing row and the total follow a changed part count', () => {
    const rowOf = (n: number) => {
      const cost = tabBlocks(call(n), 'cost').filter((b): b is Extract<Block, { t: 'table' }> => b.t === 'table');
      return { size: cost[0].rows[0], total: cost[1].rows[1][2] };
    };
    const a = rowOf(3);
    const b = rowOf(5);
    expect(a.size).toContain('3');
    expect(b.size).toContain('5');
    expect(a.total).toBe('30');
    expect(b.total).toBe('50');
  });
  it('throws a clear error for a reference that points at nothing', () => {
    const i = input();
    const bad = (over: Partial<Parameters<typeof viewsOf>[0]>) => () =>
      viewsOf({ parts: i.parts, adrs: i.adrs, sizing: i.sizing, costHead: ['Item', 'Decision'], costRows: [['a', 'ADR-1']], security: i.design.security_ops, diagram, ...over });
    expect(bad({ costRows: [['a', 'ADR-9']] })).toThrow(/ADR-9/);
    expect(bad({ adrs: [adr(1, ['ghost']), adr(2, ['vpc'])] })).toThrow(/ghost/);
    expect(bad({ sizing: [sizing('ghost', 1)] })).toThrow(/ghost/);
    expect(bad({ security: [{ item: 'logging', adr: 'ADR-7' }] })).toThrow(/ADR-7/);
  });
  it('a decision with no risks says none identified', () => {
    const html = renderHtml({ title: 't', blocks: call() });
    expect(html).toContain('none identified');
  });
});

describe('link targets', () => {
  const run = (names: string[], adrs?: Adr[]) => {
    const ps: DesignPart[] = names.map((name) => ({ name, kind: 'vpc', count: 1, role: 'r' }));
    const a = adrs ?? [adr(1, names.filter((n, i) => names.indexOf(n) === i))];
    return viewsOf({ parts: ps, adrs: a, sizing: [sizing(names[0], 1)], costHead: ['Item', 'Decision'], costRows: [], security: [], diagram });
  };
  const rowIds = (bs: Block[]) => bs.flatMap((b) => (b.t === 'table' ? (b.rowIds ?? []) : []));
  it('parts that differ only in case or punctuation get distinct anchors', () => {
    expect(anchorId('Web-Server')).not.toBe(anchorId('web server'));
    const ids = rowIds(run(['Web-Server', 'web server']));
    expect(new Set(ids).size).toBe(2);
  });
  it('a genuine collision throws, naming both labels (two parts of one name, or a part named like a decision)', () => {
    expect(() => run(['dup', 'dup'])).toThrow(/"dup" and "dup"/);
    expect(() => run(['ADR-1'])).toThrow(/"ADR-1" and "ADR-1"/);
  });
  it('a part name holding HTML is escaped in the row id, every link to it, and the visible text', () => {
    const evil = `<img src=x onerror=alert(1)>"'`;
    const bs = viewsOf({ parts: [{ name: evil, kind: 'vpc', count: 1, role: 'r' }], adrs: [adr(1, [evil])], sizing: [sizing(evil, 1)], costHead: ['Item', 'Decision'], costRows: [], security: [], diagram });
    const html = renderHtml({ title: 't', blocks: bs });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    const id = anchorId(evil);
    expect(html).toContain(`<tr id="${id}">`);
    expect(html.split(`href="#${id}"`).length - 1).toBe(2);
    expect([...html.matchAll(/ id="([^"]*)"/g)].every((m) => /^[a-z0-9-]+$/.test(m[1]) || m[1].startsWith('panel-'))).toBe(true);
  });
});

describe('designDocModel with views', () => {
  it('has the three tabs, a Decision column with links in Security and operations above them, and every ADR title', () => {
    const m = designDocModel(input());
    expect(tabs(m.blocks).map((t) => t.id)).toEqual(['components', 'decisions', 'cost']);
    const firstTab = m.blocks.findIndex((b) => b.t === 'tab');
    const secIdx = m.blocks.findIndex((b) => b.t === 'h' && b.text === 'Security and operations');
    expect(secIdx).toBeGreaterThan(-1);
    expect(secIdx).toBeLessThan(firstTab);
    const sec = m.blocks.slice(secIdx).find((b) => b.t === 'table') as Extract<Block, { t: 'table' }>;
    expect(sec.head).toContain('Decision');
    expect(sec.refs).toContain(sec.head.indexOf('Decision'));
    const html = renderHtml(m);
    expect(html).toContain('ADR-1: Decision 1');
    expect(html).toContain(`href="#${anchorId('ADR-2')}"`);
    expect(html).not.toMatch(/<script/i);
  });
  it('escapes model text in decisions and sizing', () => {
    const i = input();
    i.adrs[0].title = '<script>alert(1)</script>';
    i.sizing[0].why = '<img src=x onerror=1>';
    const html = renderHtml(designDocModel(i));
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
  });
});
