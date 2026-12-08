// write_design_document (plan 8, Task 22): writes a design SDD (page, Word file, draw.io diagram) for anything to build,
// with or without a corpus entry. It deploys nothing. Grounding (spec 6.6): every cost cites a read line that ran and
// succeeded in this conversation, and every corpus entry a part cites was read in this conversation. Totals are counted
// by the app. It runs in the laptop app only; the local service does not offer it.

import { z } from 'zod';
import { cleanName } from '../asis/collect.js';
import type { CliSession } from '../command/cliSession.js';
import { adrSchema, designSchema, sizingSchema } from '../deploy/design.js';
import { designDocModel, designScene, levelCounts, totalMonthly, type DesignInput } from '../design/document.js';
import { sceneToMxfile } from '../docs/diagram/mxfile.js';
import { renderDocx } from '../docs/docx.js';
import { renderHtml } from '../docs/html.js';
import { defaultIcons } from '../docs/icons.js';
import { designProblem } from './deploy.js';
import { isPriceKey, priceFound } from '../design/price.js';
import type { CorpusReads } from './remote.js';
import { normaliseLine, type RanReads } from './runCommand.js';
import type { ReadTool, ToolContext, ToolResult } from './types.js';
import { docSlug, writeDocumentFiles } from './workFiles.js';

export type DesignDocDeps = {
  session: (conversationId: string) => CliSession;
  /** The read lines that ran and succeeded in each conversation (run_command records them). */
  ran: RanReads;
  /** The corpus entries read in each conversation (read_corpus_entry records them). */
  reads: CorpusReads;
};

const text = (max: number) => z.string().min(1).max(max);
const input = z.object({
  title: text(120).describe('A short title for the design.'),
  design: designSchema.describe('The solution design: intent, requirements, settings, all 14 security and operations items (none skipped; one that does not apply is "left out" with a reason; each linked to a decision by its adr), operations and the decisions made.'),
  parts: z
    .array(
      z.object({
        name: text(100).describe('A unique name for the part.'),
        kind: text(60).describe('What the part is, such as vpc, instance, cluster or bucket.'),
        count: z.number().int().min(1).max(10_000),
        group: text(100).optional().describe('A box to draw the part in, such as a zone or a VPC.'),
        role: text(300).describe('One sentence, in plain words, saying what the part does in this solution.'),
        corpus_entry: text(200).optional().describe('The id of a corpus entry read with read_corpus_entry in this conversation. Leave out when the part is not from the corpus.'),
      }),
    )
    .min(1)
    .max(200),
  adrs: z.array(adrSchema).min(1).max(100).describe('The decision records: ADR-1, ADR-2 and so on. Every part is covered by at least one, and each lists the alternatives rejected with the reason (or "no alternative considered" with the reason), the trade-off, the risks and the basis. An alternative is the assistant\'s reasoning unless a basis is cited. Status is proposed.'),
  sizing: z.array(sizingSchema).max(200).describe('The sizing assumptions. Every costed part has at least one, naming the part, the decision (adr) and the basis: "given by you" or "assumption, not measured".'),
  costs: z
    .array(
      z.object({
        item: text(100),
        part: text(100).describe('The name of the part this price is for. It must be in parts.'),
        unit_price_usd: z.number().gt(0).max(1_000_000_000).describe('The price in US dollars of one unit of the part, for one month, exactly as the command printed it.'),
        price_field: text(100).refine((f) => isPriceKey(f), 'must end in price, cost, amount, rate or charge (for example price, hourly_cost, unitPrice)').describe('The name of the field that holds the price: the JSON key in the output, or for text output the label word on the price line (for example price, hourly_cost, unitPrice).'),
        period: z.enum(['hour', 'month']).describe('Whether the price in the output is for one hour or for one month. The app does not check this.'),
        command: text(8000).describe('The exact read line, run with run_command in this conversation, whose output holds the unit price.'),
      }),
    )
    .max(200),
  caveats: z.array(text(500)).max(50),
  tested: z.array(z.object({ part: text(100), level: z.enum(['tested', 'documented', 'untested']) })).max(200),
});

const DESCRIPTION = [
  'Writes a design document (a page, a Word file and a draw.io diagram) for something to build. It deploys nothing, and it needs no corpus entry.',
  'A cost comes only from a command: give the part, the unit price, the field that holds it, whether it is per hour or per month, and the exact read line you ran with run_command in this conversation (a pricing, catalog or billing command) whose output holds that unit price. The app finds the price in the output and works out monthly = unit price x the count of the part (x 730 for an hourly price); a price it cannot find is refused. Never write a price from memory or from a corpus result.',
  'A part, or a decision (corpus_entry on the decision), may cite a corpus entry only if you read it with read_corpus_entry in this conversation.',
  'Give each part a role (one sentence). Write a decision record (ADR) for every part and for every security item: chosen, why (tied to the user\'s requirements), each alternative rejected with a reason (or "no alternative considered" with the reason), the trade-off, the risks and the basis. An alternative is the assistant\'s reasoning unless a basis is cited. Never present it as a fact from IBM. The basis is a corpus entry, an IBM page or a command result you read in this conversation, or "the assistant\'s judgement". Give sizing for every costed part, and say whether each assumption is "given by you" or "assumption, not measured".',
  'The design must cover all 14 security and operations items: logging, monitoring, activity tracker, key protect encryption, backups, scc posture, workload protection, disaster recovery, high availability, network security, identity and access, compliance profile, day-2 operations and data protection. An item that does not apply is marked "left out" with a reason, never skipped. Every item links to a decision. List the decisions made for the user. The page shows three views: Components, Decisions and Cost. Say which parts are tested, documented or untested.',
  'The app counts the totals itself. The result names the files; the user opens them from the link the app shows.',
].join(' ');

const refused = (reason: string): ToolResult => ({ data: { status: 'refused', reason }, unchecked: [], calls: [] });

/** Every string in a value, deep, with control and hidden characters removed. */
function clean<T>(v: T): T {
  if (typeof v === 'string') return cleanName(v) as T;
  if (Array.isArray(v)) return v.map(clean) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) as T;
  return v;
}

const list = (xs: string[]): string => xs.join(', ');

export function writeDesignDocumentTool(deps: DesignDocDeps): ReadTool {
  return {
    name: 'write_design_document',
    description: DESCRIPTION,
    input,
    async run(ctx: ToolContext, raw: unknown): Promise<ToolResult> {
      const parsed = input.safeParse(raw);
      if (!parsed.success) {
        const why = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
        return refused(`The design is not valid. ${why}`);
      }
      let session: CliSession;
      try {
        if (!ctx.conversationId) throw new Error('no conversation');
        session = deps.session(ctx.conversationId);
      } catch {
        return refused('Documents can only be written inside a conversation in the local app.');
      }

      const data = parsed.data;
      const doc = clean(data) as DesignInput;
      const problem = designProblem({ ...doc.design, adrs: doc.adrs, sizing: doc.sizing }, doc.parts, doc.costs.map((c) => c.part).filter((n) => doc.parts.some((p) => p.name === n)));
      if (problem) return refused(problem);

      const names = doc.parts.map((p) => p.name);
      if (names.some((n) => n === '')) return refused('A part has no name once hidden characters are removed.');
      const dup = names.filter((n, i) => names.indexOf(n) !== i);
      if (dup.length) return refused(`Part names must be unique; repeated: ${list([...new Set(dup)])}.`);
      const unknown = doc.tested.filter((t) => !names.includes(t.part)).map((t) => t.part);
      if (unknown.length) return refused(`tested names parts that are not in parts: ${list(unknown)}.`);

      const ungrounded = doc.tested.filter((t) => t.level === 'tested' && !doc.parts.find((p) => p.name === t.part)?.corpus_entry).map((t) => t.part);
      if (ungrounded.length) return refused(`A part can be marked tested only when it names a corpus entry read in this conversation; no entry for: ${list(ungrounded)}.`);

      // Grounding. The command is compared as the model gave it (before cleaning), after the same trim the store uses.
      const held = new Set(deps.ran.ranReads(ctx.conversationId));
      const problems: string[] = [];
      const twice = doc.costs.map((c) => c.part).filter((p, i, all) => all.indexOf(p) !== i);
      if (twice.length) return refused(`Each part can have one cost item; priced twice: ${list([...new Set(twice)])}. Give one item per part.`);
      doc.costs.forEach((c, i) => {
        const line = data.costs[i]!.command;
        if (!names.includes(c.part)) return void problems.push(`${c.item}: the part ${c.part} is not in parts`);
        if (!held.has(normaliseLine(line))) return void problems.push(`${c.item}: the app does not hold a successful read of that command for this conversation (it did not run, it failed, older reads were dropped, or the app restarted; reads are kept in memory only). Run it again with run_command`);
        const out = deps.ran.outputOf(ctx.conversationId, line);
        if (out === undefined) return void problems.push(`${c.item}: the output is no longer available. Run the command again with run_command, then give the price`);
        if (!priceFound(out, data.costs[i]!.price_field, data.costs[i]!.unit_price_usd)) problems.push(`${c.item}: the unit price ${data.costs[i]!.unit_price_usd} was not found in a field called ${data.costs[i]!.price_field} in the output of that command (a price must be in a field whose name ends in price, cost, amount, rate or charge)`);
      });
      if (problems.length) return refused(`These costs are not grounded in a command: ${problems.join('; ')}.`);
      const readEntries = new Set(deps.reads.entries(ctx.conversationId));
      const notRead = doc.parts.filter((_, i) => data.parts[i]!.corpus_entry !== undefined && !readEntries.has(data.parts[i]!.corpus_entry!)).map((p) => `${p.name} (${p.corpus_entry})`);
      if (notRead.length) return refused(`These parts cite a corpus entry that was not read in this conversation: ${list(notRead)}. Read it with read_corpus_entry first.`);

      const notReadAdrs = doc.adrs.filter((_, i) => data.adrs[i]!.corpus_entry !== undefined && !readEntries.has(data.adrs[i]!.corpus_entry!)).map((a) => `${a.number} (${a.corpus_entry})`);
      if (notReadAdrs.length) return refused(`These decisions cite a corpus entry that was not read in this conversation: ${list(notReadAdrs)}. Read it with read_corpus_entry first.`);

      // A laptop design has no approval step, so no decision is ever shown as accepted.
      const total = totalMonthly(doc.costs, doc.parts);
      // The files sit in the work folder, where model commands can read them, and a Word file is handed on: they carry
      // only the list-price label, never the account's discount (issue 290).
      const model = designDocModel({ ...doc, adrs: doc.adrs.map((a) => ({ ...a, status: 'proposed' as const })) });
      const icons = defaultIcons();
      const bodies = { html: renderHtml(model, icons), docx: await renderDocx(model, icons), drawio: sceneToMxfile(designScene(doc), icons) };
      const { base, v } = writeDocumentFiles(session.workDir, `design-${docSlug(doc.title)}`, `design:${doc.title}`, bodies);
      const at = `/api/work/${ctx.conversationId}/${base}`;
      const files = { html: `${at}.html`, docx: `${at}.docx`, drawio: `${at}.drawio` };
      ctx.emit({ event: 'local_document', data: { kind: 'design', title: model.title, files } });
      return {
        data: { status: 'written', title: model.title, version: v, files, parts: doc.parts.length, total_monthly_usd: total, levels: levelCounts(doc) },
        unchecked: [],
        calls: [],
      };
    },
  };
}
