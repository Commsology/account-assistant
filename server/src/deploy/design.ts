import { z } from 'zod';

export const SEC_ITEMS = [
  'logging',
  'monitoring',
  'activity tracker',
  'key protect encryption',
  'backups',
  'scc posture',
  'workload protection',
  'disaster recovery',
  'high availability',
  'network security',
  'identity and access',
  'compliance profile',
  'day-2 operations',
  'data protection',
] as const;

export type SecItem = (typeof SEC_ITEMS)[number];

const text = z.string().refine((v) => v.trim().length > 0, 'must not be blank');

/** One decision record (ADR). A rejected option, or "no alternative considered", always comes with a reason. */
export const adrSchema = z.object({
  number: z.string().regex(/^ADR-\d+$/, 'must look like ADR-1'),
  title: text,
  parts: z.array(z.string()),
  chosen: text,
  why: text,
  alternatives: z.array(z.object({ option: text, reason: z.string() })),
  trade_off: text,
  /** Empty means "none identified". */
  risks: z.array(z.string()),
  /** A corpus entry, an IBM docs page, a command result, or "the assistant's judgement". */
  basis: text,
  /** The id of a corpus entry read with read_corpus_entry in this conversation. Leave out when the decision cites none. */
  corpus_entry: z.string().optional(),
  status: z.enum(['proposed', 'accepted']),
});
export type Adr = z.infer<typeof adrSchema>;

export const SIZING_BASES = ['given by you', 'assumption, not measured'] as const;

/** One sizing assumption: what is assumed, the part it sizes, the number, where it came from, and the decision it belongs to. */
export const sizingSchema = z.object({
  assumption: text,
  part: text,
  value: text,
  basis: z.enum(SIZING_BASES),
  why: text,
  adr: z.string(),
  /** For deploy designs: the plan price line this sizing row explains, written as the label the plan gives the line (for example "Monthly estimate"). */
  price_line: z.string().optional(),
});
export type Sizing = z.infer<typeof sizingSchema>;

export const designSchema = z.object({
  intent: z.string(),
  requirements: z.array(z.string()),
  settings_explained: z.array(z.object({ name: z.string(), value: z.string(), why: z.string() })),
  security_ops: z.array(
    z.object({
      item: z.enum(SEC_ITEMS),
      provided: z.enum(['by the package', 'added', 'left out']),
      note: z.string(),
      /** The decision record that says why, such as ADR-3. */
      adr: z.string().optional(),
    }),
  ),
  operations: z.array(z.string()),
  decisions: z.array(z.string()),
  /** Optional so that designs stored before decision records existed still parse. */
  adrs: z.array(adrSchema).optional(),
  sizing: z.array(sizingSchema).optional(),
  components: z.array(z.object({ name: z.string(), role: z.string() })).optional(),
  /** One reply for each open comment on the design; not stored with the design. */
  comment_replies: z.array(z.object({ comment_id: z.string(), reply: z.string().min(1).max(300) })).optional(),
});

export type Design = z.infer<typeof designSchema>;

const NO_ALTERNATIVE = 'no alternative considered';

/**
 * What is wrong with a design's roles, decision records and sizing, in words for the model, or undefined.
 * `parts` are the design's parts; `costed` are the names of the parts that have a price.
 */
export function coverageProblem(d: Design, parts: { name: string; role?: string }[], costed: string[]): string | undefined {
  const names = new Set(parts.map((p) => p.name));
  const adrs = d.adrs ?? [];
  const numbers = new Set(adrs.map((a) => a.number));

  const bare = parts.filter((p) => !p.role?.trim());
  if (bare.length) return `Give each part a role (one sentence saying what it does); no role for: ${bare.map((p) => p.name).join(', ')}.`;

  const seen = new Set<string>();
  for (const a of adrs) {
    if (seen.has(a.number)) return `Decision numbers must be unique: two decisions are both ${a.number}.`;
    seen.add(a.number);
    const unknown = a.parts.filter((p) => !names.has(p));
    if (unknown.length) return `${a.number} names a part that does not exist: ${unknown.join(', ')}. Parts are: ${[...names].join(', ')}.`;
    if (a.alternatives.length === 0) return `${a.number} has no alternatives: list each option rejected with its reason, or give "${NO_ALTERNATIVE}" with the reason.`;
    const noReason = a.alternatives.find((x) => !x.reason.trim());
    if (noReason) return `${a.number} gives no reason for the alternative "${noReason.option}"; every alternative, including "${NO_ALTERNATIVE}", needs a reason.`;
  }

  const covered = new Set(adrs.flatMap((a) => a.parts));
  const uncovered = parts.filter((p) => !covered.has(p.name));
  if (uncovered.length) return `No decision covers: ${uncovered.map((p) => p.name).join(', ')}. Add a decision record (ADR) whose parts include each.`;

  const rows = d.sizing ?? [];
  for (const r of rows) {
    if (!names.has(r.part)) return `The sizing row "${r.assumption}" names a part that does not exist: ${r.part}.`;
    const owner = adrs.find((a) => a.number === r.adr);
    if (!owner) return `The sizing row "${r.assumption}" points at ${r.adr || 'no decision'}, which is not a decision in this design.`;
    if (!owner.parts.includes(r.part)) return `The sizing row "${r.assumption}" points at ${r.adr}, which does not cover the part ${r.part}; point it at a decision whose parts include ${r.part}.`;
  }
  const unsized = costed.filter((c) => !rows.some((r) => r.part === c));
  if (unsized.length) return `Every costed part needs a sizing assumption; none for: ${unsized.join(', ')}.`;

  for (const o of d.security_ops) {
    if (!o.adr) return `The item ${o.item} links to no decision; set its adr to the ADR that says why.`;
    if (!numbers.has(o.adr)) return `The item ${o.item} links to ${o.adr}, which is not a decision in this design.`;
  }
  return undefined;
}
