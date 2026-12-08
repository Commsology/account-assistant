// Task 22 (plan 8): the design SDD. Every cost comes from a read line that ran in this conversation; every cited corpus
// entry was read in this conversation; the totals are counted in code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliSession } from '../command/cliSession.js';
import { SEC_ITEMS } from '../deploy/design.js';
import type { SSEEvent } from '../model/sse-types.js';
import { createCorpusReads, type CorpusReads } from '../tools/remote.js';
import { createRanReads, type RanReads } from '../tools/runCommand.js';
import { toAnthropicTools } from '../tools/registry.js';
import { writeDesignDocumentTool } from '../tools/designDoc.js';
import type { ToolContext } from '../tools/types.js';

const CID = 'conv-1234';
const LINE = 'ibmcloud billing resource-instances-usage --output json';
const OUT = JSON.stringify([
  { name: 'web-server', price: 50.25, memory: 16, count: 3, port_min: 443, id: 'r006-1234-abcd', zone: 'us-south-2', profile: 'bx2-2x8' },
  { name: 'dr-vpc', price: '20.25' },
  { hourly_cost: 0.0042, unitPrice: 1.5, price_usd: '1,234.50', nested: { items: [{ amount: 7.77 }] } },
]);
const design = {
  intent: 'Disaster recovery for two web servers',
  requirements: ['Recover in 4 hours'],
  settings_explained: [{ name: 'zones', value: '2', why: 'survive one zone failing' }],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'added' as const, note: `${item} is on`, adr: 'ADR-1' })),
  operations: ['Check the backup report each week'],
  decisions: ['Chose two zones'],
};
const ADR1 = {
  number: 'ADR-1', title: 'Two zones for recovery', parts: ['web-server', 'dr-vpc'], chosen: 'Two zones', why: 'Survives one zone failing',
  alternatives: [{ option: 'One zone', reason: 'A zone failure stops the service' }], trade_off: 'Pays for two servers', risks: [],
  basis: "the assistant's judgement", status: 'proposed' as const,
};
const base = {
  title: 'DR for web servers',
  design,
  parts: [
    { name: 'web-server', kind: 'instance', count: 2, group: 'Zone 1', corpus_entry: 'entry-1', role: 'Serves the web pages.' },
    { name: 'dr-vpc', kind: 'vpc', count: 1, role: 'The recovery network.' },
  ],
  adrs: [ADR1],
  sizing: [
    { assumption: 'Web servers: 2', part: 'web-server', value: '2', basis: 'given by you' as const, why: 'Two zones', adr: 'ADR-1' },
    { assumption: 'One recovery VPC', part: 'dr-vpc', value: '1', basis: 'assumption, not measured' as const, why: 'One is enough', adr: 'ADR-1' },
  ],
  costs: [{ item: 'web-server', part: 'web-server', unit_price_usd: 50.25, price_field: 'price', period: 'month', command: LINE }, { item: 'dr-vpc', part: 'dr-vpc', unit_price_usd: 20.25, price_field: 'price', period: 'month', command: LINE }],
  caveats: ['The price is a list price'],
  tested: [{ part: 'web-server', level: 'tested' as const }, { part: 'dr-vpc', level: 'documented' as const }],
};

describe('write_design_document', () => {
  let root: string;
  let session: CliSession;
  let ran: RanReads;
  let reads: CorpusReads;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-design-'));
    session = { workDir: path.join(root, 'work', CID), appHome: root, sessionHome: path.join(root, 'sessions', CID) } as unknown as CliSession;
    fs.mkdirSync(session.workDir, { recursive: true });
    ran = createRanReads();
    reads = createCorpusReads();
    ran.note(CID, LINE, OUT);
    reads.note(CID, 'entry-1');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const rawTool = (r = ran) => writeDesignDocumentTool({ session: () => session, ran: r, reads });
  /** Fixtures that change the parts or costs get the roles, a decision and sizing rows they need; nothing is added when the call already covers them. */
  const complete = (raw: any): any => {
    if (!raw || !Array.isArray(raw.parts) || !raw.parts.every((p: any) => p && typeof p.name === 'string')) return raw;
    const parts = raw.parts.map((p: any) => ({ role: 'Does its job.', ...p }));
    const here = new Set(parts.map((p: any) => p.name));
    const adrs = (raw.adrs ?? []).map((a: any) => ({ ...a, parts: a.parts.filter((n: string) => here.has(n)) }));
    const covered = new Set(adrs.flatMap((a: any) => a.parts));
    const rest = parts.map((p: any) => p.name).filter((n: string) => !covered.has(n));
    if (rest.length) adrs.push({ ...ADR1, number: 'ADR-99', title: 'Filler', parts: rest });
    const sizing = (raw.sizing ?? []).filter((r: any) => here.has(r.part));
    for (const c of raw.costs ?? []) if (parts.some((p: any) => p.name === c.part) && !sizing.some((r: any) => r.part === c.part)) sizing.push({ assumption: 'n', part: c.part, value: '1', basis: 'assumption, not measured', why: 'w', adr: (adrs.find((a: any) => a.parts.includes(c.part)) ?? adrs[0]).number });
    const design = raw.design && Array.isArray(raw.design.security_ops) ? { ...raw.design, security_ops: raw.design.security_ops.map((o: any) => ({ adr: adrs[0].number, ...o })) } : raw.design;
    return { ...raw, parts, adrs, sizing, design };
  };
  const tool = () => {
    const t = rawTool();
    return { ...t, run: (c: ToolContext, raw: unknown) => t.run(c, complete(raw)) };
  };
  const ctx = (events: SSEEvent[] = [], conversationId = CID): ToolContext => ({ client: {} as never, apiKey: '', signal: new AbortController().signal, emit: (e) => events.push(e), conversationId });
  const written = (r: { data: unknown }) => r.data as { status: string; reason?: string; files?: { html: string; docx: string; drawio: string }; version?: number; total_monthly_usd?: number };
  const html = (v = 1) => fs.readFileSync(path.join(session.workDir, `design-dr-for-web-servers-v${v}.html`), 'utf8');

  it('carries only the list-price label: the files sit where model commands can read them, and a Word file is handed on', async () => {
    expect(written(await rawTool().run(ctx(), complete(base))).status).toBe('written');
    expect(html()).toContain('These are list prices; your account may have a discount.');
    expect(html()).not.toContain('Expected bill');
  });

  it('is named write_design_document and is not strict', () => {
    const t = tool();
    expect(t.name).toBe('write_design_document');
    expect(toAnthropicTools([t])[0].strict).toBe(false);
  });

  it('a cost whose command did not run in this conversation is refused with its item name', async () => {
    const r = await tool().run(ctx(), { ...base, costs: [base.costs[0], { item: 'dr-vpc', part: 'dr-vpc', unit_price_usd: 20.25, price_field: 'price', period: 'month', command: 'ibmcloud is vpcs --output json' }] });
    expect(written(r).status).toBe('refused');
    expect(written(r).reason).toContain('dr-vpc');
    expect(written(r).reason).not.toContain('web-server');
    expect(fs.readdirSync(session.workDir)).toEqual([]);
  });

  it('a command that ran in another conversation does not count', async () => {
    const other = createRanReads();
    other.note('conv-other', LINE);
    const t = writeDesignDocumentTool({ session: () => session, ran: other, reads });
    const r = await t.run(ctx(), complete(base));
    expect(written(r).status).toBe('refused');
    expect(written(r).reason).toContain('web-server');
  });

  it('a cost is matched to the command after the outer spaces are removed', async () => {
    const r = await tool().run(ctx(), { ...base, costs: [{ item: 'web-server', part: 'web-server', unit_price_usd: 50.25, price_field: 'price', period: 'month', command: `  ${LINE}  ` }] });
    expect(written(r).status).toBe('written');
  });

  it('a unit price that is not a plain positive amount is refused', async () => {
    for (const bad of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = await tool().run(ctx(), { ...base, costs: [{ item: 'web-server', part: 'web-server', unit_price_usd: bad, price_field: 'price', period: 'month', command: LINE }] });
      expect(written(r).status, String(bad)).toBe('refused');
    }
  });

  it('a part citing a corpus entry that was not read is refused', async () => {
    const r = await tool().run(ctx(), { ...base, parts: [{ name: 'web-server', kind: 'instance', count: 1, corpus_entry: 'entry-9' }, base.parts[1]] });
    expect(written(r).status).toBe('refused');
    expect(written(r).reason).toContain('web-server');
    expect(written(r).reason).toContain('entry-9');
  });

  it('a part citing a corpus entry read in this conversation is written, with its source shown', async () => {
    reads.note(CID, 'entry-9');
    const r = await tool().run(ctx(), { ...base, parts: [{ name: 'web-server', kind: 'instance', count: 1, corpus_entry: 'entry-9' }, base.parts[1]] });
    expect(written(r).status).toBe('written');
    expect(html()).toContain('entry-9');
  });

  it('a design with no corpus entry at all is written', async () => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctx(events), base);
    expect(written(r).status).toBe('written');
    expect(written(r).files).toEqual({
      html: `/api/work/${CID}/design-dr-for-web-servers-v1.html`,
      docx: `/api/work/${CID}/design-dr-for-web-servers-v1.docx`,
      drawio: `/api/work/${CID}/design-dr-for-web-servers-v1.drawio`,
    });
    const ev = events.find((e) => e.event === 'local_document') as Extract<SSEEvent, { event: 'local_document' }>;
    expect(ev.data.kind).toBe('design');
    expect(ev.data.files).toEqual(written(r).files);
    expect(fs.readFileSync(path.join(session.workDir, 'design-dr-for-web-servers-v1.docx')).subarray(0, 2).toString()).toBe('PK');
    expect(html()).toContain('no corpus entry');
  });

  it('the next call for the same title is version 2', async () => {
    await tool().run(ctx(), base);
    const r = await tool().run(ctx(), base);
    expect(written(r).version).toBe(2);
    expect(fs.existsSync(path.join(session.workDir, 'design-dr-for-web-servers-v2.drawio'))).toBe(true);
  });

  it('the document says which parts are tested', async () => {
    reads.note(CID, 'entry-1');
    await tool().run(ctx(), { ...base, parts: [{ ...base.parts[0], corpus_entry: 'entry-1' }, base.parts[1], { name: 'extra', kind: 'subnet', count: 1 }] });
    const h = html();
    expect(h).toMatch(/web-server<\/td><td>tested/);
    expect(h).toMatch(/dr-vpc<\/td><td>documented/);
    // A part nobody said anything about is untested, never tested by default.
    expect(h).toMatch(/extra<\/td><td>untested/);
    expect(h).toContain('1 tested, 1 documented, 1 untested');
  });

  it('a tested entry for a part that is not in the design is refused', async () => {
    const r = await tool().run(ctx(), { ...base, tested: [{ part: 'ghost', level: 'tested' }] });
    expect(written(r).status).toBe('refused');
    expect(written(r).reason).toContain('ghost');
  });

  it('the document carries all 14 security items (K22)', async () => {
    await tool().run(ctx(), base);
    const h = html();
    expect(SEC_ITEMS).toHaveLength(14);
    for (const item of SEC_ITEMS) expect(h).toContain(item);
    expect(h).toContain('Chose two zones');
  });

  it('a design that leaves out a security item, or has no decisions, is refused', async () => {
    const r = await tool().run(ctx(), { ...base, design: { ...design, security_ops: design.security_ops.slice(1) } });
    expect(written(r).status).toBe('refused');
    expect(written(r).reason).toContain(SEC_ITEMS[0]);
    const r2 = await tool().run(ctx(), { ...base, design: { ...design, decisions: [] } });
    expect(written(r2).status).toBe('refused');
  });

  it('an invalid design is rejected with a message that names the field', async () => {
    const r = await tool().run(ctx(), { ...base, design: { ...design, intent: 7 } });
    expect(written(r).status).toBe('refused');
    expect(written(r).reason).toMatch(/design.*intent/);
    const r2 = await tool().run(ctx(), { ...base, parts: [] , title: '' });
    expect(written(r2).status).toBe('refused');
  });

  it('the totals are counted from the cost list, never taken from the model', async () => {
    const r = await tool().run(ctx(), { ...base, total_monthly_usd: 1 });
    expect(written(r).total_monthly_usd).toBe(120.75);
    expect(html()).toContain('120.75');
    expect(html()).toMatch(/[Uu]nit price found in the output of the command shown.*monthly = unit price x count/);
    expect(html()).not.toMatch(/>1\.00</);
  });

  it('every model string is escaped in the page, the diagram and the Word file, and hidden characters are removed', async () => {
    const evil = '<script>alert(1)</script>';
    const r = await tool().run(ctx(), {
      ...base,
      parts: [{ name: `${evil}\u0000‮evil`, kind: 'instance', count: 1, group: '<b>g</b>' }, base.parts[1]],
      costs: [{ item: `${evil}\u0000‮evil`, part: `${'<script>alert(1)</script>'}\u0000‮evil`, unit_price_usd: 1.5, price_field: 'unitPrice', period: 'month', command: LINE }],
      tested: [{ part: `${evil}\u0000‮evil`, level: 'documented' }],
    });
    expect(written(r).status).toBe('written');
    const h = html();
    expect(h).not.toContain('<script>alert');
    expect(h).toContain('&lt;script&gt;');
    expect(h).not.toMatch(/[\u0000‮]/);
    const d = fs.readFileSync(path.join(session.workDir, 'design-dr-for-web-servers-v1.drawio'), 'utf8');
    expect(d).not.toContain('<script>');
    expect(d).not.toMatch(/[\u0000‮]/);
    const zip = await JSZip.loadAsync(fs.readFileSync(path.join(session.workDir, 'design-dr-for-web-servers-v1.docx')));
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).not.toContain('<script>');
    expect(xml).toContain('&lt;script&gt;');
  });

  describe('roles, decision records and sizing', () => {
    const refusedBy = async (over: Record<string, unknown>) => written(await rawTool().run(ctx(), { ...base, ...over }));

    it('a part with a blank role is refused, naming the part', async () => {
      const r = await refusedBy({ parts: [{ ...base.parts[0], role: '   ' }, base.parts[1]] });
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('web-server');
      expect(r.reason).toContain('role');
    });
    it('a part with no role at all is refused, naming the field', async () => {
      const r = await refusedBy({ parts: [{ name: 'web-server', kind: 'instance', count: 2 }, base.parts[1]] });
      expect(r.status).toBe('refused');
      expect(r.reason).toMatch(/role/);
    });
    it('a role longer than 300 characters is refused', async () => {
      expect((await refusedBy({ parts: [{ ...base.parts[0], role: 'x'.repeat(301) }, base.parts[1]] })).status).toBe('refused');
    });
    it('a part covered by no decision is refused, naming it', async () => {
      const r = await refusedBy({ adrs: [{ ...ADR1, parts: ['web-server'] }] });
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('dr-vpc');
    });
    it('a costed part with no sizing row is refused, naming it', async () => {
      const r = await refusedBy({ sizing: [base.sizing[0]] });
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('dr-vpc');
    });
    it('a missing adrs or sizing list is refused', async () => {
      const { adrs: _a, ...noAdrs } = base;
      const { sizing: _s, ...noSizing } = base;
      expect(written(await rawTool().run(ctx(), noAdrs)).status).toBe('refused');
      expect(written(await rawTool().run(ctx(), noSizing)).status).toBe('refused');
    });
    it('two decisions with the same number are refused', async () => {
      const r = await refusedBy({ adrs: [ADR1, { ...ADR1, title: 'Other' }] });
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('ADR-1');
    });
    it('a good call writes a page with all three tabs and every ADR title, and is written', async () => {
      const r = await refusedBy({});
      expect(r.status).toBe('written');
      const h = html();
      for (const id of ['components', 'decisions', 'cost']) expect(h).toContain(`id="panel-${id}"`);
      expect(h).toContain('ADR-1: Two zones for recovery');
      expect(h).toContain('given by you');
      expect(h).toContain('assumption, not measured');
      expect(h).not.toMatch(/<script/i);
      expect(h.indexOf('Sizing assumptions')).toBeLessThan(h.indexOf('Unit price found in the output'));
    });
    it('a status of accepted from the model is shown as proposed', async () => {
      const r = await refusedBy({ adrs: [{ ...ADR1, status: 'accepted' }] });
      expect(r.status).toBe('written');
      const h = html();
      expect(h).not.toContain('accepted');
      expect(h).toContain('proposed');
    });
    it('a decision citing a corpus entry that was not read is refused, naming the decision and the entry', async () => {
      const r = await refusedBy({ adrs: [{ ...ADR1, corpus_entry: 'entry-unread' }] });
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('ADR-1');
      expect(r.reason).toContain('entry-unread');
    });
    it('a decision citing a corpus entry read in this conversation is written, with the entry shown beside its basis', async () => {
      reads.note(CID, 'entry-2');
      const r = await refusedBy({ adrs: [{ ...ADR1, corpus_entry: 'entry-2' }] });
      expect(r.status).toBe('written');
      expect(html()).toContain('corpus entry entry-2');
    });
    it('the sizing row and the total follow the count of the part', async () => {
      const r = await refusedBy({ parts: [{ ...base.parts[0], count: 4 }, base.parts[1]] });
      expect(r.total_monthly_usd).toBe(221.25);
      expect(html()).toMatch(/Web servers: 2<\/td>.*?<td>4<\/td>/s);
    });
  });

  it('refuses outside a conversation', async () => {
    const r = await tool().run(ctx([], ''), base);
    expect(written(r).status).toBe('refused');
  });

  it('two parts with the same name are refused', async () => {
    const r = await tool().run(ctx(), { ...base, parts: [base.parts[0], base.parts[0]] });
    expect(written(r).status).toBe('refused');
    expect(written(r).reason).toContain('web-server');
  });

  describe('a cost comes only from a command', () => {
    const cost = (over: Record<string, unknown>) => ({ costs: [{ item: 'web-server', part: 'web-server', unit_price_usd: 50.25, price_field: 'price', period: 'month', command: LINE, ...over }] });
    const refusal = async (over: Record<string, unknown>, extra: Record<string, unknown> = {}) => written(await tool().run(ctx(), { ...base, ...cost(over), ...extra }));

    it('a made-up figure next to a real line is refused with the item name', async () => {
      const r = await refusal({ unit_price_usd: 987654.32 });
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('web-server');
      expect(r.reason).toMatch(/not found in a field called price/);
    });
    it('a price is accepted from a price-named key in any form, nested or in a string', async () => {
      for (const [field, price] of [['price', 50.25], ['hourly_cost', 0.0042], ['unitPrice', 1.5], ['price_usd', 1234.5], ['amount', 7.77]] as const) {
        expect((await refusal({ unit_price_usd: price, price_field: field })).status, `${field} ${price}`).toBe('written');
      }
      expect((await refusal({ part: 'dr-vpc', unit_price_usd: 20.25 })).status).toBe('written');
    });
    it('a number from another field is not a price: memory, count, port, id segment, zone', async () => {
      for (const price of [16, 3, 443, 1234, 2]) {
        const r = await refusal({ unit_price_usd: price });
        expect(r.status, String(price)).toBe('refused');
        expect(r.reason).toContain('web-server');
      }
    });
    it('the two halves of a thousands separator are not prices', async () => {
      for (const price of [1, 234.5, 234]) expect((await refusal({ unit_price_usd: price, price_field: 'price_usd' })).status, String(price)).toBe('refused');
    });
    it('a price key that holds a different value is refused', async () => {
      expect((await refusal({ unit_price_usd: 51 })).status).toBe('refused');
      expect((await refusal({ unit_price_usd: 50.25, price_field: 'unitPrice' })).status).toBe('refused');
    });
    it('price_field must be a price word, and it must be the key that holds the number', async () => {
      expect((await refusal({ unit_price_usd: 16, price_field: 'memory' })).status).toBe('refused');
    });
    it('text output: a price word and the number on the same line', async () => {
      ran.note(CID, 'ibmcloud text', 'web-server  Price: 12.5 USD\nmemory 16\nzone us-south-2');
      expect((await refusal({ command: 'ibmcloud text', unit_price_usd: 12.5, price_field: 'price' })).status).toBe('written');
      expect((await refusal({ command: 'ibmcloud text', unit_price_usd: 16, price_field: 'price' })).status).toBe('refused');
      expect((await refusal({ command: 'ibmcloud text', unit_price_usd: 2, price_field: 'price' })).status).toBe('refused');
    });
    it('JSON lines and output cut off at the size limit are read as far as they parse', async () => {
      ran.note(CID, 'jl', '{"a":1}\n{"price":4.5,"x":1}\n');
      expect((await refusal({ command: 'jl', unit_price_usd: 4.5 })).status).toBe('written');
      ran.note(CID, 'cut', '[{"name":"a","price":9.25},{"name":"b","pri');
      expect((await refusal({ command: 'cut', unit_price_usd: 9.25 })).status).toBe('written');
      expect((await refusal({ command: 'cut', unit_price_usd: 99 })).status).toBe('refused');
    });
    it('text: only the number right after the label is the price', async () => {
      ran.note(CID, 'tx', 'Price: 12.5 USD memory 16');
      expect((await refusal({ command: 'tx', unit_price_usd: 12.5 })).status).toBe('written');
      expect((await refusal({ command: 'tx', unit_price_usd: 16 })).status).toBe('refused');
      ran.note(CID, 'tx2', 'unit price = $1,234.50 per month');
      expect((await refusal({ command: 'tx2', unit_price_usd: 1234.5 })).status).toBe('written');
    });
    it('a banner before the JSON does not turn the strict check into a text check', async () => {
      ran.note(CID, 'bn', 'WARNING x\n{"memory":16,"price":3}');
      expect((await refusal({ command: 'bn', unit_price_usd: 3 })).status).toBe('written');
      expect((await refusal({ command: 'bn', unit_price_usd: 16 })).status).toBe('refused');
      ran.note(CID, 'bn2', 'WARNING price 16\n{"memory":16,"price":3}');
      expect((await refusal({ command: 'bn2', unit_price_usd: 16 })).status).toBe('refused');
    });
    it('only a key whose last word is a price word is a price', async () => {
      const bad = ['cost_center', 'rate_limit', 'charge_code', 'generated_at', 'charge_unit_quantity', 'rateable_quantity'];
      for (const k of bad) {
        ran.note(CID, `k-${k}`, JSON.stringify({ [k]: 7 }));
        expect((await refusal({ command: `k-${k}`, unit_price_usd: 7, price_field: k })).status, k).toBe('refused');
      }
      for (const k of ['unitPrice', 'hourly_cost', 'price_usd', 'cost_usd', 'amount', 'Rate']) {
        ran.note(CID, `g-${k}`, JSON.stringify({ [k]: 7 }));
        expect((await refusal({ command: `g-${k}`, unit_price_usd: 7, price_field: k })).status, k).toBe('written');
      }
    });
    it('one cost per part: a part priced twice is refused', async () => {
      const c = { item: 'a', part: 'web-server', unit_price_usd: 50.25, price_field: 'price', period: 'month', command: LINE };
      const r = written(await tool().run(ctx(), { ...base, costs: [c, { ...c, item: 'b' }] }));
      expect(r.status).toBe('refused');
      expect(r.reason).toMatch(/web-server.*twice|twice.*web-server/);
    });
    it('an hourly price is multiplied by 730 in code and the page says the period was not checked', async () => {
      const r = await refusal({ unit_price_usd: 0.0042, price_field: 'hourly_cost', period: 'hour' });
      expect(r.total_monthly_usd).toBe(6.132);
      expect(html()).toMatch(/period.*stated by the assistant.*not checked/i);
    });
    it('a small non-zero total is never shown as 0.00', async () => {
      ran.note(CID, 'tiny', '{"price":0.0004}');
      const r = await refusal({ command: 'tiny', unit_price_usd: 0.0004, price_field: 'price' });
      expect(r.status).toBe('written');
      expect(html()).not.toMatch(/>0\.00</);
    });
    it('the monthly figure is the unit price times the count of the named part', async () => {
      const r = await refusal({ unit_price_usd: 50.25 });
      expect(r.total_monthly_usd).toBe(100.5);
      expect(html()).toMatch(/web-server<\/td><td>web-server<\/td><td>50\.25<\/td><td>month<\/td><td>(<code>)?price(<\/code>)?<\/td><td>2<\/td><td>(<code>)?100\.50/);
    });
    it('a digit inside an id is not a price', async () => {
      expect((await refusal({ unit_price_usd: 2 })).status).toBe('refused');
      expect((await refusal({ unit_price_usd: 8 })).status).toBe('refused');
    });
    it('a price that is only in another command output is refused', async () => {
      ran.note(CID, 'ibmcloud is vpcs --output json', '[{"name":"x","cost":777.77}]');
      expect((await refusal({ unit_price_usd: 777.77, price_field: 'cost' })).status).toBe('refused');
      expect((await refusal({ unit_price_usd: 777.77, price_field: 'cost', command: 'ibmcloud is vpcs --output json' })).status).toBe('written');
    });
    it('a near-identical command is refused', async () => {
      expect((await refusal({ command: `${LINE} -q` })).status).toBe('refused');
    });
    it('a command that failed is refused, and so is one from another conversation', async () => {
      const t = writeDesignDocumentTool({ session: () => session, ran: createRanReads(), reads });
      const r = written(await t.run(ctx(), complete(base)));
      expect(r.status).toBe('refused');
      expect(r.reason).toMatch(/no longer holds|does not hold/);
    });
    it('many items may cite one command, each checked against its own price', async () => {
      const parts = [...base.parts, { name: 'cache', kind: 'instance', count: 1 }];
      const mk = (item: string, part: string, p: number, f: string) => ({ item, part, unit_price_usd: p, price_field: f, period: 'month', command: LINE });
      const costs = [mk('i0', 'web-server', 50.25, 'price'), mk('i1', 'dr-vpc', 20.25, 'price'), mk('i2', 'cache', 1.5, 'unitPrice')];
      expect(written(await tool().run(ctx(), { ...base, parts, costs })).status).toBe('written');
      const r = written(await tool().run(ctx(), { ...base, parts, costs: [costs[0], costs[1], mk('liar', 'cache', 3.33, 'unitPrice')] }));
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('liar');
      expect(r.reason).not.toContain('i0');
    });
    it('a cost for a part that is not in the design is refused', async () => {
      const r = await refusal({ part: 'ghost' });
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('web-server');
      expect(r.reason).toContain('ghost');
    });
    it('output that was dropped gives a clear message to run the command again', async () => {
      const small = createRanReads();
      small.note(CID, LINE, OUT);
      for (let i = 0; i < 40; i++) small.note(CID, `ibmcloud is big${i}`, 'x'.repeat(60_000));
      const t = writeDesignDocumentTool({ session: () => session, ran: small, reads });
      const r = written(await t.run(ctx(), complete(base)));
      expect(r.status).toBe('refused');
      expect(r.reason).toMatch(/output is no longer available/);
      expect(r.reason).toMatch(/run .*again/i);
    });
    it('a command the app does not hold says so, not that it did not run', async () => {
      const r = await refusal({ command: 'ibmcloud never --output json' });
      expect(r.reason).toMatch(/does not hold|no longer holds/);
      expect(r.reason).toMatch(/restart/);
    });
  });

  describe('tested needs a corpus entry read in this conversation', () => {
    it('is refused for a part with no entry, by part name', async () => {
      const r = written(await tool().run(ctx(), { ...base, parts: [{ name: 'web-server', kind: 'instance', count: 2 }, base.parts[1]], tested: [{ part: 'web-server', level: 'tested' }] }));
      expect(r.status).toBe('refused');
      expect(r.reason).toContain('web-server');
    });
    it('is accepted for a part whose entry was read; documented and untested need none', async () => {
      reads.note(CID, 'entry-1');
      const parts = [{ ...base.parts[0], corpus_entry: 'entry-1' }, base.parts[1]];
      expect(written(await tool().run(ctx(), { ...base, parts, tested: [{ part: 'web-server', level: 'tested' }, { part: 'dr-vpc', level: 'documented' }] })).status).toBe('written');
    });
    it('the page does not say built for real', async () => {
      expect(written(await tool().run(ctx(), base)).status).toBe('written');
      expect(html()).not.toMatch(/built and checked for real/);
    });
  });
});
