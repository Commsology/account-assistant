// The autonomy ladder (spec 4.7, issue 229). Each action (one ibmcloud plugin and verb) has a level: 1, a card with a
// preview (the default); 2, automatic only in named resource groups and only with a read-back; 3, automatic anywhere
// the user's access allows. An action moves up one level at a time, only after a recorded run of good approvals, and
// only when the user confirms. Levels are recorded and shown; nothing in the app acts on them yet: every change still
// gets a card. Everything here fails closed: anything it cannot read or does not know is level 1.

import { parseLine } from '../command/parse.js';
import { IBMCLOUD_KINDS } from '../command/readBack.js';
import { DELETE_WORDS, IBMCLOUD_ALIASES, IS_DELETE_ALIASES } from '../command/table.js';
import type { RecordEvent } from '../store/types.js';
import { approvalRows, type ApprovalRow } from './recordsView.js';

// A starting guess (spec 4.7), to be tuned from real use: at least this many approved uses, over at least this many
// days from the first to the last, before an action is offered the next level.
export const MIN_USES = 20;
export const MIN_DAYS = 14;

export const MAX_LEVEL = 3;
export type Level = 1 | 2 | 3;

export const LEVEL_TEXT: Record<Level, string> = {
  1: 'a card with a preview for every change',
  2: 'automatic only in named resource groups, and only with a read-back',
  3: 'automatic anywhere your access allows',
};

/** The shape of an action key: two plain words, `plugin verb`. */
export const ACTION_PATTERN = /^[a-z0-9][a-z0-9-]{0,63} [a-z0-9][a-z0-9-]{0,127}$/;
const WORD = /^[a-z0-9][a-z0-9-]*$/;

// Plugins whose every action never leaves level 1: IAM, the account, keys and secrets.
const NEVER_PLUGINS = ['iam', 'account', 'kp', 'key-protect', 'kms', 'hpcs', 'tke', 'sm', 'secrets-manager'];
// Words in a verb that keep an action at level 1, besides the delete words: billable creates, keys and secrets.
const NEVER_VERB_WORDS = ['create', 'provision', 'order', 'add', 'resize', 'scale', 'reserve', 'key', 'keys', 'secret', 'secrets', 'iam'];

const pluginKey = (w: string): string => {
  const k = IBMCLOUD_ALIASES[w] ?? w;
  return k === 'oc' ? 'ks' : k;
};

// The options each action that can leave level 1 may carry (from `--help`, ibmcloud 2.48.1), and what each value must
// be. A line for one of these actions with any other option, a missing required option or the wrong number of plain
// words has no action key, so it counts toward nothing and could never skip a card. Access and service tags feed IAM
// policy, so a tag line must be a user tag on one resource id; --replace would remove other tags.
type OptionRule = { words: number; flags: Record<string, true | ((v: string) => boolean)>; required?: string[] };
const PLAIN = /^[A-Za-z0-9._:/@=,+-]+$/;
const TAG_NAMES = (v: string): boolean => v.split(',').every((n) => n !== '' && PLAIN.test(n));
const JSON_OUTPUT = (v: string): boolean => v.toLowerCase() === 'json';
const TAG: OptionRule = {
  words: 0,
  flags: { 'tag-names': TAG_NAMES, 'resource-id': (v) => PLAIN.test(v), 'tag-type': (v) => v === 'user', q: true, quiet: true },
  required: ['tag-names', 'resource-id'],
};
const QUIET_JSON = { output: JSON_OUTPUT, q: true, quiet: true } as const;
const STOPPING: OptionRule = { words: 1, flags: { ...QUIET_JSON, 'no-wait': true, f: true, force: true } };
const OPTION_RULES: Record<string, OptionRule> = {
  'resource tag-attach': TAG,
  'resource tag-detach': TAG,
  'is instance-stop': STOPPING,
  'is instance-reboot': STOPPING,
  'is instance-start': { words: 1, flags: { ...QUIET_JSON } },
};
export const OPTION_RULES_FOR: readonly string[] = Object.keys(OPTION_RULES);

/** True when the words after the verb keep to the rule. ibmcloud takes one or two dashes and `=value`. */
function keepsTo(rule: OptionRule, args: string[]): boolean {
  const seen = new Set<string>();
  let words = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) {
      if (!PLAIN.test(a)) return false;
      words++;
      continue;
    }
    const m = /^--?([a-z][a-z-]*)(?:=(.*))?$/.exec(a);
    if (!m || seen.has(m[1])) return false;
    const check = rule.flags[m[1]];
    if (check === undefined) return false;
    seen.add(m[1]);
    if (check === true) {
      if (m[2] !== undefined) return false;
      continue;
    }
    const value = m[2] ?? args[++i];
    if (value === undefined || !check(value)) return false;
  }
  return words === rule.words && (rule.required ?? []).every((r) => seen.has(r));
}

/** The action one line makes, as `plugin verb` (`is instance-stop`), or null when it is not one plain ibmcloud line. */
export function actionKeyOf(line: string): string | null {
  const parsed = parseLine(line);
  if (!parsed.ok || parsed.stages.length !== 1 || parsed.stages[0].redirects.length > 0) return null;
  const [bin, ...rest] = parsed.stages[0].argv;
  if (bin !== 'ibmcloud' || rest.length < 2 || !WORD.test(rest[0]) || !WORD.test(rest[1])) return null;
  const plugin = pluginKey(rest[0]);
  // `ibmcloud ks worker-pool resize` has its two words joined, as in the read-back table.
  const verb = plugin === 'ks' && rest[2] !== undefined && WORD.test(rest[2]) ? `${rest[1]}-${rest[2]}` : rest[1];
  const key = `${plugin} ${verb}`;
  if (!ACTION_PATTERN.test(key)) return null;
  const rule = OPTION_RULES[key];
  return rule === undefined || keepsTo(rule, rest.slice(2)) ? key : null;
}

function neverEligible(action: string): boolean {
  const [plugin = '', verb = ''] = action.split(' ');
  if (NEVER_PLUGINS.includes(plugin) || NEVER_PLUGINS.includes(pluginKey(plugin))) return true;
  if (pluginKey(plugin) === 'is' && IS_DELETE_ALIASES.includes(verb)) return true;
  return verb.split(/[^a-z0-9]+/).some((part) => DELETE_WORDS.includes(part) || NEVER_VERB_WORDS.includes(part));
}

/** Why an action can never leave level 1, or null when it may. Only actions with a read-back can ever leave it. */
export function refusalFor(action: string): string | null {
  if (!ACTION_PATTERN.test(action)) return 'That is not an action the app knows, so it stays at level 1.';
  if (neverEligible(action)) {
    return `"${action}" never leaves level 1: deletes, anything in IAM, the account, keys or Secrets Manager, and creates that cost money always need a card.`;
  }
  if (!IBMCLOUD_KINDS.includes(action)) return `"${action}" has no read-back, so the app cannot confirm it worked, and it stays at level 1.`;
  if (!OPTION_RULES[action]) return `The app does not check the options of "${action}" yet, so it stays at level 1.`;
  return null;
}

/** The only actions that can ever leave level 1: those with a read-back that are not in the never class. */
export const ELIGIBLE_ACTIONS: readonly string[] = IBMCLOUD_KINDS.filter((a) => refusalFor(a) === null);

export type ActionStatus = {
  action: string;
  level: Level;
  /** False when the action can never leave level 1. */
  can_leave_level_1: boolean;
  eligible_for_next: boolean;
  next_level: Level | null;
  /** Approved one-line cards since the last move that worked and were read back. */
  uses: number;
  /** Days from the first to the last of those uses. */
  days: number;
  /** Plain reasons the next level is not offered; empty when it is. */
  missing: string[];
  /** The cards counted as uses. */
  evidence: string[];
  /** A plain sentence offering the next level, or null. */
  proposal: string | null;
};

export type Demotion = { action: string; from_level: Level; to_level: Level; reason: string; evidence: string[] };

const DAY_MS = 86_400_000;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const isLevel = (v: unknown): v is Level => v === 1 || v === 2 || v === 3;

const linesOf = (row: ApprovalRow): string[] => row.lines.filter((l): l is string => typeof l === 'string');

type Outcome = 'good' | 'failed' | 'unknown' | 'not_read';

/**
 * How one approved card ended, read more strictly than the approvals page: one apply result per line, every one ok;
 * one read-back result per line, every one `shown`. None of the actions that can leave level 1 removes anything, so
 * `not_found` is not a read-back here, and an empty result list is not a success.
 */
function outcomeOf(row: ApprovalRow, apply: RecordEvent | undefined, readback: RecordEvent | undefined): Outcome {
  const done = apply?.detail.results;
  if (Array.isArray(done) && done.some((r) => (r as { ok?: unknown }).ok !== true)) return 'failed';
  if (!Array.isArray(done) || done.length === 0 || done.length !== row.lines.length) return 'unknown';
  const read = readback?.detail.results;
  if (!Array.isArray(read) || read.length !== row.lines.length || !read.every((r) => (r as { status?: unknown }).status === 'shown')) return 'not_read';
  return 'good';
}

/** The newest record of a type for each card, as the approvals view picks them. */
function newestByCard(records: RecordEvent[], type: RecordEvent['type']): Map<string, RecordEvent> {
  const out = new Map<string, RecordEvent>();
  for (const r of [...records].sort((a, b) => a.time.localeCompare(b.time))) {
    const id = r.detail.card_id ?? r.detail.proposal_id;
    if (r.type === type && typeof id === 'string') out.set(id, r);
  }
  return out;
}

/**
 * Each action's level and whether the next level is offered, from one user's records, and the demotions those records
 * call for. `truncated` is true when the list was cut short by the read limit: then no move is offered.
 */
export function ladder(records: RecordEvent[], opts: { truncated: boolean }): { actions: ActionStatus[]; demotions: Demotion[] } {
  const rows = approvalRows(records);
  const applies = newestByCard(records, 'apply');
  const readbacks = newestByCard(records, 'readback');
  const outcome = (r: ApprovalRow): Outcome => outcomeOf(r, applies.get(r.card_id), readbacks.get(r.card_id));
  const moves = records.filter((r) => r.type === 'autonomy').sort((a, b) => a.time.localeCompare(b.time));
  const actions = new Set<string>(ELIGIBLE_ACTIONS);
  for (const row of rows) for (const line of linesOf(row)) {
    const key = actionKeyOf(line);
    if (key) actions.add(key);
  }
  for (const m of moves) if (typeof m.detail.action === 'string' && ACTION_PATTERN.test(m.detail.action)) actions.add(m.detail.action);

  const out: ActionStatus[] = [];
  const demotions: Demotion[] = [];
  for (const action of [...actions].sort()) {
    const refusal = refusalFor(action);
    const last = moves.filter((m) => m.detail.action === action).at(-1);
    const recorded: Level = refusal === null && last && isLevel(last.detail.to_level) ? last.detail.to_level : 1;
    const since = last?.time;
    // Every card since the last move with a line for this action. Only one-line cards count as uses; any card blocks.
    const cards = rows.filter((r) => (since === undefined || r.time > since) && linesOf(r).some((l) => actionKeyOf(l) === action));
    const approved = cards.filter((r) => r.decision === 'approve');

    let level = recorded;
    const bad = approved.filter((r) => outcome(r) !== 'good');
    if (recorded > 1 && bad.length > 0) {
      level = (recorded - 1) as Level;
      const failed = bad.some((r) => outcome(r) === 'failed');
      demotions.push({
        action,
        from_level: recorded,
        to_level: level,
        reason: failed ? 'An approved change failed or only partly worked.' : 'An approved change was not read back as expected.',
        evidence: bad.map((r) => r.card_id),
      });
    }

    const uses = approved.filter((r) => linesOf(r).length === 1 && r.lines.length === 1 && outcome(r) === 'good');
    const times = uses.map((r) => Date.parse(r.time)).sort((a, b) => a - b);
    const spanMs = times.length > 1 ? times[times.length - 1] - times[0] : 0;
    const declined = cards.length - approved.length;
    const failed = approved.filter((r) => outcome(r) === 'failed').length;
    const unknown = approved.filter((r) => outcome(r) === 'unknown').length;
    const notRead = approved.filter((r) => outcome(r) === 'not_read').length;

    const missing: string[] = [];
    if (refusal) missing.push(refusal);
    else if (level >= MAX_LEVEL) missing.push('It is already at the top level.');
    if (opts.truncated) missing.push('There are too many records to check them all, so no move can be offered.');
    if (uses.length < MIN_USES) missing.push(`${plural(MIN_USES - uses.length, 'more approved use')} needed (it has ${uses.length} of ${MIN_USES}).`);
    if (spanMs < MIN_DAYS * DAY_MS) missing.push(`The approved uses must span at least ${MIN_DAYS} days (they span ${Math.floor(spanMs / DAY_MS)}).`);
    if (declined > 0) missing.push(`${plural(declined, 'card')} for it ${declined === 1 ? 'was' : 'were'} declined or refused since the last move.`);
    if (failed > 0) missing.push(`${plural(failed, 'approved change')} failed or only partly worked.`);
    if (unknown > 0) missing.push(`${plural(unknown, 'approved change')} ${unknown === 1 ? 'has' : 'have'} no complete record of how it ran.`);
    if (notRead > 0) missing.push(`${plural(notRead, 'approved change')} ${notRead === 1 ? 'was' : 'were'} not read back as expected.`);

    const eligible = missing.length === 0;
    const next = eligible ? ((level + 1) as Level) : null;
    out.push({
      action,
      level,
      can_leave_level_1: refusal === null,
      eligible_for_next: eligible,
      next_level: next,
      uses: uses.length,
      days: Math.floor(spanMs / DAY_MS),
      missing,
      evidence: uses.map((r) => r.card_id),
      proposal:
        next === null
          ? null
          : `"${action}" had ${uses.length} approved uses over ${Math.floor(spanMs / DAY_MS)} days, and each one worked and was read back. ` +
            `You can move it to level ${next} (${LEVEL_TEXT[next]}). To do so, run: aa autonomy promote ${action} --yes. ` +
            'For now the level is recorded only: every change still gets a card.',
    });
  }
  return { actions: out, demotions };
}
