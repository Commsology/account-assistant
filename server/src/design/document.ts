// The design document (plan 8, Task 22): Overview, Requirements, Diagram, Parts, Settings, Security and operations, Cost,
// What is tested, Caveats and Decisions. Every total and count is computed here from the lists, never taken from the model.

import { SEC_ITEMS, type Adr, type Design, type Sizing } from '../deploy/design.js';
import { ICON_BY_CRN_TYPE } from '../deploy/scenes.js';
import { layout } from '../docs/diagram/layout.js';
import type { Group, Item, Scene } from '../docs/diagram/scene.js';
import type { Block, DocModel } from '../docs/model.js';
import { decisionFor, viewsOf } from './views.js';

export type Level = 'tested' | 'documented' | 'untested';
export type DesignPart = { name: string; kind: string; count: number; group?: string; role: string; corpus_entry?: string };
/** A cost: the price of one unit of a part, found in the output of a command that ran. The monthly figure is counted here. */
export type DesignCost = { item: string; part: string; unit_price_usd: number; price_field: string; period: 'hour' | 'month'; command: string };

/** Hours in a month, the one figure used to turn an hourly price into a monthly one. */
export const HOURS_PER_MONTH = 730;
export type DesignInput = {
  title: string;
  design: Design;
  parts: DesignPart[];
  costs: DesignCost[];
  caveats: string[];
  tested: { part: string; level: Level }[];
  /** The decision records. Every part is covered by one. */
  adrs: Adr[];
  /** The sizing assumptions. Every costed part has one. */
  sizing: Sizing[];
};

/** The level of each part. A part nobody said anything about is untested: a part is never tested by default. */
export function levelsOf(input: DesignInput): { part: string; level: Level }[] {
  const said = new Map(input.tested.map((t) => [t.part, t.level]));
  return input.parts.map((p) => ({ part: p.name, level: said.get(p.name) ?? 'untested' }));
}

export function levelCounts(input: DesignInput): Record<Level, number> {
  const out: Record<Level, number> = { tested: 0, documented: 0, untested: 0 };
  for (const l of levelsOf(input)) out[l.level] += 1;
  return out;
}

/** The monthly amount of one cost: price x count of the part (x 730 for an hourly price), to four decimals. */
export function monthlyOf(cost: DesignCost, parts: DesignPart[]): number {
  const count = parts.find((p) => p.name === cost.part)?.count ?? 0;
  return Math.round(cost.unit_price_usd * count * (cost.period === 'hour' ? HOURS_PER_MONTH : 1) * 1e4) / 1e4;
}

/** The sum of the monthly amounts, counted in ten-thousandths of a dollar so the figure does not drift. */
export function totalMonthly(costs: DesignCost[], parts: DesignPart[]): number {
  return costs.reduce((n, c) => n + Math.round(monthlyOf(c, parts) * 1e4), 0) / 1e4;
}

/** Two decimals; an amount under one cent keeps its digits, so a non-zero price is never shown as 0.00. */
const usd = (n: number): string => (n > 0 && n < 0.01 ? n.toFixed(4).replace(/0+$/, '') : n.toFixed(2));
/** A unit price as given: small prices keep their digits. */
const unit = (n: number): string => (n >= 0.01 ? n.toFixed(2) : n.toFixed(6).replace(/0+$/, ''));

const icon = (key: string): string | undefined => (Object.hasOwn(ICON_BY_CRN_TYPE, key) ? ICON_BY_CRN_TYPE[key] : undefined);

/** The diagram of the parts, grouped by the group each part names. It draws only the parts in the design. */
export function designScene(input: DesignInput): Scene {
  const item = (p: DesignPart, i: number): Item => ({ id: `p:${i}`, label: p.count > 1 ? `${p.name} x${p.count}` : p.name, icon: icon(p.kind) });
  const groups = new Map<string, Item[]>();
  const loose: Item[] = [];
  input.parts.forEach((p, i) => {
    if (p.group === undefined || p.group === '') loose.push(item(p, i));
    else groups.set(p.group, [...(groups.get(p.group) ?? []), item(p, i)]);
  });
  const children: (Group | Item)[] = [...[...groups].map(([name, kids], i): Group => ({ id: `g:${i}`, label: name, children: kids })), ...loose];
  const root: Group = { id: 'design', label: input.title, children };
  return layout({
    title: `Design: ${input.title}`,
    status: 'Planned',
    root,
    alt: `Design diagram of ${input.title}: ${input.parts.length} parts, drawn from the design as written. A text description follows.`,
  });
}

const table = (head: string[], rows: string[][], mono: number[] = []): Block => ({ t: 'table', head, rows, mono });

const COST_INTRO = 'Unit price found in the output of the command shown, in the field named beside it, a command that ran in this conversation; monthly = unit price x count of the part (x 730 for an hourly price), counted by the app. The period (hour or month) was stated by the assistant and not checked; the app did not check that the price is current. These are list prices; your account may have a discount.';

export function designDocModel(input: DesignInput): DocModel {
  const { design } = input;
  const counts = levelCounts(input);
  const cited = input.parts.filter((p) => p.corpus_entry).length;
  const blocks: Block[] = [
    { t: 'h', level: 1, text: input.title },
    { t: 'h', level: 2, text: 'Overview' },
    { t: 'p', text: design.intent },
    {
      t: 'p',
      text: `This is a design. It deploys nothing. It has ${input.parts.length} ${input.parts.length === 1 ? 'part' : 'parts'}; ${cited === 0 ? 'none comes from a corpus entry' : `${cited} come from a corpus entry read in this conversation`}.`,
    },
    { t: 'h', level: 2, text: 'Requirements' },
    design.requirements.length ? { t: 'ul', items: design.requirements } : { t: 'p', text: 'No requirements were given.' },
    { t: 'h', level: 2, text: 'Settings explained' },
    design.settings_explained.length ? table(['Setting', 'Value', 'Why'], design.settings_explained.map((s) => [s.name, s.value, s.why]), [1]) : { t: 'p', text: 'No settings were given.' },
    { t: 'h', level: 2, text: 'Security and operations' },
    { t: 'p', text: `All ${SEC_ITEMS.length} security items are covered. An item that is left out says why.` },
    {
      t: 'table',
      head: ['Item', 'Provided', 'Note', 'Decision'],
      rows: SEC_ITEMS.map((item) => {
        const o = design.security_ops.find((x) => x.item === item)!;
        return [item, o.provided, o.note, o.adr ?? ''];
      }),
      refs: [3],
    },
    ...(design.operations.length ? [{ t: 'h', level: 3, text: 'Operations' } as Block, { t: 'ul', items: design.operations } as Block] : []),
  ];
  const countOf = (c: DesignCost): number => input.parts.find((p) => p.name === c.part)?.count ?? 0;
  const costRows = input.costs.map((c) => [c.item, c.part, unit(c.unit_price_usd), c.period, c.price_field, String(countOf(c)), usd(monthlyOf(c, input.parts)), decisionFor(input.sizing, c.part), c.command]);
  blocks.push(
    { t: 'h', level: 2, text: 'What is tested' },
    { t: 'p', text: `${counts.tested} tested, ${counts.documented} documented, ${counts.untested} untested. Tested: the design says the part was built and checked, and it names a corpus entry read in this conversation; the app did not check that claim. Documented: described in documentation, not built. Untested: neither. A part with no entry here is untested.` },
    table(['Part', 'Level'], levelsOf(input).map((l) => [l.part, l.level])),
    { t: 'h', level: 2, text: 'Caveats' },
    input.caveats.length ? { t: 'ul', items: input.caveats } : { t: 'p', text: 'No caveats were given.' },
    { t: 'h', level: 2, text: 'Decisions I made for you' },
    { t: 'ul', items: design.decisions },
    ...viewsOf({
      parts: input.parts,
      adrs: input.adrs,
      sizing: input.sizing,
      costHead: ['Item', 'Part', 'Unit price USD', 'Period', 'Field', 'Count', 'Monthly USD', 'Decision', 'Command'],
      costRows: costRows.length ? [...costRows, ['Total', '-', '-', '-', '-', '-', usd(totalMonthly(input.costs, input.parts)), '', '-']] : [],
      costMono: [4, 6, 8],
      costIntro: COST_INTRO,
      security: design.security_ops,
      diagram: { t: 'diagram', scene: designScene(input), caption: `Design diagram of ${input.title}` },
    }),
  );
  return { title: input.title, blocks };
}
