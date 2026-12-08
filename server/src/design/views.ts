// The three views of a design (Components, Decisions, Cost) as blocks of the shared document outline. Nothing here knows
// which kind of design it is drawing: the laptop designs and the shared-service designs both call viewsOf. Every link is a
// `refs` cell holding a visible label that the renderer turns into `#` + anchorId(label), so each target id is built here
// from the same label, and a link that would point at nothing is an error, never a dead link.

import type { Adr, Sizing } from '../deploy/design.js';
import { anchorId, type Block } from '../docs/model.js';

export type ViewPart = { name: string; kind: string; count: number; group?: string; role?: string; corpus_entry?: string };
export type ViewSecurity = { item: string; adr?: string };

export type ViewsInput = {
  parts: ViewPart[];
  adrs: Adr[];
  sizing: Sizing[];
  /** The head of the cost table. It must hold a column named "Decision". */
  costHead: string[];
  /** One row per cost, in the same columns as costHead. The Decision cell holds an ADR label, or is empty (the total row). */
  costRows: string[][];
  /** Columns of the cost table drawn in a fixed-width font. */
  costMono?: number[];
  /** Words above the cost table. */
  costIntro?: string;
  /** The Security and operations rows; each adr must be a decision here. */
  security: ViewSecurity[];
  /** The diagram, shown first in the Components tab. */
  diagram: Block;
  /** The Components table holds only the name and the role; for designs whose parts are listed by name, not counted. */
  plainParts?: boolean;
  /** The level-2 headings that name the diagram and the cost, where a design already has headings of its own. */
  diagramHeading?: string;
  costHeading?: string;
  /** Words shown in place of "No cost was read" when there are no cost rows, such as the reason the price could not be read. */
  costEmpty?: string;
};

const NO_ENTRY = 'no corpus entry';

const table = (head: string[], rows: string[][], extra: { mono?: number[]; refs?: number[]; rowIds?: string[] } = {}): Block => ({ t: 'table', head, rows, ...extra });

/** The id of a part's row in the Components table. */
export const partRowId = (name: string): string => anchorId(name);
/** The id of a decision's heading in the Decisions tab. */
export const adrHeadingId = (number: string): string => anchorId(number);

/** The decision a part's sizing belongs to (the first sizing row for it), or an empty string. */
export const decisionFor = (sizing: Sizing[], part: string): string => sizing.find((s) => s.part === part)?.adr ?? '';

/** The Components, Decisions and Cost tabs, in that order. */
export function viewsOf(input: ViewsInput): Block[] {
  const partNames = new Set(input.parts.map((p) => p.name));
  const numbers = new Set(input.adrs.map((a) => a.number));
  const need = (ok: boolean, what: string): void => {
    if (!ok) throw new Error(`The design points at something that is not in it: ${what}.`);
  };
  const owner = new Map<string, string>();
  for (const label of [...input.parts.map((p) => p.name), ...input.adrs.map((a) => a.number)]) {
    const id = anchorId(label);
    const other = owner.get(id);
    need(other === undefined, `"${other}" and "${label}" would share one link target`);
    owner.set(id, label);
  }
  for (const a of input.adrs) for (const p of a.parts) need(partNames.has(p), `${a.number} names the part ${p}`);
  for (const r of input.sizing) {
    need(partNames.has(r.part), `the sizing row "${r.assumption}" names the part ${r.part}`);
    need(numbers.has(r.adr), `the sizing row "${r.assumption}" points at ${r.adr || 'no decision'}`);
  }
  for (const s of input.security) if (s.adr !== undefined && s.adr !== '') need(numbers.has(s.adr), `the item ${s.item} points at ${s.adr}`);
  const decisionCol = input.costHead.indexOf('Decision');
  need(decisionCol >= 0 || input.costRows.length === 0, 'the cost table has no Decision column');
  for (const row of input.costRows) if (row[decisionCol]) need(numbers.has(row[decisionCol]), `a cost row points at ${row[decisionCol]}`);

  const components: Block[] = [
    { t: 'tab', id: 'components', title: 'Components' },
    { t: 'h', level: 2, text: input.diagramHeading ?? 'Diagram' },
    input.diagram,
    { t: 'h', level: 2, text: 'Parts' },
    input.plainParts
      ? table(['Name', 'Role'], input.parts.map((p) => [p.name, p.role ?? '-']), { rowIds: input.parts.map((p) => partRowId(p.name)) })
      : table(
          ['Name', 'Kind', 'Count', 'Group', 'Role', 'Source'],
          input.parts.map((p) => [p.name, p.kind, String(p.count), p.group || '-', p.role ?? '-', p.corpus_entry ? `corpus entry ${p.corpus_entry}` : NO_ENTRY]),
          { mono: [5], rowIds: input.parts.map((p) => partRowId(p.name)) },
        ),
  ];

  const decisions: Block[] = [
    { t: 'tab', id: 'decisions', title: 'Decisions' },
    { t: 'h', level: 2, text: 'Decision records' },
    input.adrs.length
      ? table(
          ['Decision', 'Title', 'Parts covered', 'Status'],
          input.adrs.map((a) => [a.number, a.title, String(a.parts.length), a.status]),
          { refs: [0] },
        )
      : { t: 'p', text: 'No decisions were recorded.' },
  ];
  for (const a of input.adrs) {
    decisions.push(
      { t: 'h', level: 3, text: `${a.number}: ${a.title}`, id: adrHeadingId(a.number) },
      table(
        ['Field', 'Detail'],
        [
          ['Chosen', a.chosen],
          ['Why', a.why],
          ['Trade-off', a.trade_off],
          ['Risks', a.risks.length ? a.risks.join('; ') : 'none identified'],
          ['Basis', a.corpus_entry ? `${a.basis} (corpus entry ${a.corpus_entry})` : a.basis],
          ['Status', a.status],
        ],
      ),
      table(['Alternative rejected', 'Reason'], a.alternatives.map((x) => [x.option, x.reason])),
      table(['Parts covered'], a.parts.map((p) => [p]), { refs: [0] }),
    );
  }

  const cost: Block[] = [
    { t: 'tab', id: 'cost', title: 'Cost' },
    { t: 'h', level: 2, text: 'Sizing assumptions' },
    { t: 'p', text: `Each assumption is marked "given by you" when you stated the number, or "assumption, not measured" when the assistant chose it from your requirements.${input.plainParts ? '' : ' The count used is the count of the part, which the monthly figures below multiply by.'}` },
    input.sizing.length
      ? input.plainParts
        ? table(
            ['Assumption', 'Part', 'Value', 'Basis', 'Why', 'Decision'],
            input.sizing.map((r) => [r.assumption, r.part, r.value, r.basis, r.why, r.adr]),
            { refs: [1, 5] },
          )
        : table(
            ['Assumption', 'Part', 'Value', 'Count used', 'Basis', 'Why', 'Decision'],
            input.sizing.map((r) => [r.assumption, r.part, r.value, String(input.parts.find((p) => p.name === r.part)!.count), r.basis, r.why, r.adr]),
            { refs: [1, 6] },
          )
      : { t: 'p', text: 'No sizing assumptions were given.' },
    { t: 'h', level: 2, text: input.costHeading ?? 'Cost' },
  ];
  if (input.costRows.length === 0) cost.push({ t: 'p', text: input.costEmpty ?? 'No cost was read, so no cost is given.' });
  else {
    if (input.costIntro) cost.push({ t: 'p', text: input.costIntro });
    cost.push(table(input.costHead, input.costRows, { mono: input.costMono, refs: [decisionCol] }));
  }
  return [...components, ...decisions, ...cost];
}
