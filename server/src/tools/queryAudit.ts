import { z } from 'zod';
import { capForModel, checkOutput } from '../command/output.js';
import type { AuditResult } from '../audit/types.js';
import type { ReadTool } from './types.js';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const MAX_REPLY = 60_000;
/** The audit writes '-' where a value is empty (owner, project, flags, creator, resource group, created date). */
const EMPTY_MARK = '-';
const FORBIDDEN_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);
const SECTIONS = ['inventory', 'relationships', 'dangling'] as const;
const OPS = ['eq', 'ne', 'contains', 'gt', 'lt', 'gte', 'lte', 'present', 'missing'] as const;
type Op = (typeof OPS)[number];
type Row = Record<string, unknown>;

const input = z.object({
  section: z.enum(SECTIONS).describe('Which part of the audit: inventory (resources), relationships, or dangling (references to things that are gone).'),
  filters: z
    .array(
      z.object({
        field: z.string().describe('A column of the rows, for example resource_group, region, type, owner, created_at.'),
        op: z.enum(OPS),
        value: z.union([z.string(), z.number()]).nullish().describe('Not used by present and missing.'),
      }),
    )
    .optional()
    .describe('All filters must match. contains is a case-insensitive substring; gt/lt/gte/lte compare numbers or ISO 8601 dates.'),
  limit: z.number().nullish().describe(`Rows to return. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}. The count always covers every matching row.`),
});
type Filter = { field: string; op: Op; value?: string | number | null };

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const ISO = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const toNumber = (x: unknown): number | undefined => {
  if (typeof x === 'number') return Number.isFinite(x) ? x : undefined;
  if (typeof x === 'string' && NUMBER.test(x.trim())) return Number(x.trim());
  return undefined;
};
const toTime = (x: unknown): number | undefined => {
  if (typeof x !== 'string' || !ISO.test(x.trim())) return undefined;
  let iso = x.trim().replace(' ', 'T');
  // A date-time with no zone is read as UTC, so the answer does not depend on the server's time zone.
  if (iso.includes('T') && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(iso)) iso += 'Z';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
};

/** -1, 0 or 1; undefined when the two sides are not both numbers and not both ISO dates. Never compares as text. */
function compare(a: unknown, b: unknown): number | undefined {
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na !== undefined && nb !== undefined) return Math.sign(na - nb);
  const ta = toTime(a);
  const tb = toTime(b);
  if (ta !== undefined && tb !== undefined) return Math.sign(ta - tb);
  return undefined;
}

const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === '' || v === EMPTY_MARK || (Array.isArray(v) && v.length === 0);
const parts = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v) ?? '');

function equal(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || typeof a === 'object') return false;
  const n = compare(a, b);
  if (n !== undefined && (typeof a === 'number' || typeof b === 'number')) return n === 0;
  return text(a) === text(b);
}

function validate(f: Filter): void {
  if (FORBIDDEN_FIELDS.has(f.field)) throw new Error(`filter field "${f.field}" is not allowed`);
  if (f.op === 'present' || f.op === 'missing') return;
  if (f.value === undefined || f.value === null) throw new Error(`filter on "${f.field}" with op ${f.op} needs a value`);
  if (['gt', 'lt', 'gte', 'lte'].includes(f.op) && toNumber(f.value) === undefined && toTime(f.value) === undefined) {
    throw new Error(`op ${f.op} on "${f.field}" needs a number or an ISO 8601 date as its value, not "${String(f.value)}"`);
  }
}

/** Matches one row. `incomparable` counts rows a gt/lt filter had to skip because the two sides were not the same kind. */
function matches(row: Row, f: Filter, stats: { incomparable: number }): boolean {
  const has = Object.hasOwn(row, f.field);
  const v = has ? row[f.field] : undefined;
  if (f.op === 'missing') return !has || isEmpty(v);
  if (!has) return false;
  if (f.op === 'present') return !isEmpty(v);
  const value = f.value as string | number;
  switch (f.op) {
    case 'eq':
      return parts(v).some((x) => equal(x, value));
    case 'ne':
      return !parts(v).some((x) => equal(x, value));
    case 'contains':
      return parts(v).some((x) => text(x).toLowerCase().includes(String(value).toLowerCase()));
    default: {
      const c = compare(v, value);
      if (c === undefined) {
        stats.incomparable++;
        return false;
      }
      return f.op === 'gt' ? c > 0 : f.op === 'lt' ? c < 0 : f.op === 'gte' ? c >= 0 : c <= 0;
    }
  }
}

function clampLimit(raw: number | null | undefined): { limit: number; note?: string } {
  if (raw === undefined || raw === null) return { limit: DEFAULT_LIMIT };
  if (!Number.isInteger(raw) || raw < 1) return { limit: DEFAULT_LIMIT, note: `limit must be a whole number from 1 to ${MAX_LIMIT}; using ${DEFAULT_LIMIT}.` };
  return { limit: Math.min(raw, MAX_LIMIT) };
}

/** query_audit: the rows of the audit run in this conversation, filtered and counted in code. */
export function queryAuditTool(store: Map<string, AuditResult>, exact: string[] = []): ReadTool {
  return {
    name: 'query_audit',
    description:
      'Look up rows of the account audit that run_account_audit already ran in this conversation. Pick a section (inventory, relationships or dangling), optionally filter on any column, and read the rows and an exact count. Use it for questions about the audit, for example resources in a resource group or created before a date. If no audit has run here, run_account_audit first. In the audit a value that is empty is written as \'-\' (for example an owner or project tag that is not set); present and missing treat \'-\' as empty. ne skips rows that do not have the field at all. For "no creator" questions do not filter created_by (an unknown creator is text there, not empty): filter created_by_source with eq \'unknown\' (no record of who made it) and eq \'not-recorded-by-ibm\' (service IDs and access groups, which IBM records no creator for), and report both counts.',
    input,
    async run(ctx, raw) {
      const { section, filters = [], limit: rawLimit } = input.parse(raw);
      for (const f of filters) validate(f);
      const result = store.get(ctx.conversationId);
      if (!result) {
        return {
          data: { message: 'No audit has been run in this conversation. Run run_account_audit first, then query it.' },
          count: 0,
          unchecked: [],
          calls: [],
        };
      }
      const all = result[section] as unknown as Row[];
      const stats = { incomparable: 0 };
      const hits = all.filter((row) => filters.every((f) => matches(row, f, stats)));
      const { limit, note: limitNote } = clampLimit(rawLimit);
      const notes: string[] = limitNote ? [limitNote] : [];
      for (const f of filters) {
        if (f.op !== 'missing' && !all.some((r) => Object.hasOwn(r, f.field))) {
          notes.push(`The field "${f.field}" was not found in any row, so this filter matched nothing; a count of 0 here does not mean the thing is absent.`);
        }
      }
      if (stats.incomparable > 0) notes.push(`${stats.incomparable} row values could not be compared as numbers or ISO 8601 dates and did not match.`);
      if (hits.length > limit) notes.push(`Showing ${limit} of ${hits.length} matching rows; the count covers all of them.`);
      let shown = hits.slice(0, limit);
      // Same check as other tool results: a secret value or the user's own key never reaches the model.
      let checked = checkOutput(JSON.stringify(shown), exact);
      const fitted = shown.length;
      while (checked.text.length > MAX_REPLY && shown.length > 1) {
        shown = shown.slice(0, Math.max(1, Math.floor(shown.length * 0.8)));
        checked = checkOutput(JSON.stringify(shown), exact);
      }
      if (shown.length < fitted) notes.push(`${fitted - shown.length} rows cut to keep the reply under ${MAX_REPLY} characters; the count covers all matching rows. Add filters or a smaller limit to see them.`);
      let rows: unknown;
      try {
        rows = JSON.parse(checked.text);
      } catch {
        rows = capForModel(checked.text);
      }
      return { data: { section, rows, ...(notes.length ? { notes } : {}) }, count: hits.length, unchecked: [], calls: [] };
    },
  };
}
