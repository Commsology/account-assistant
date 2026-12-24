// Two views over a user's records (issue 225): the chain of one conversation, and one row per approval.

import { BOB_CAP_BOBCOINS } from './costRecord.js';
import { UNKNOWN } from './recorder.js';
import type { RecordEvent } from '../store/types.js';

/** The order a card's records are written in, used only when two records carry the same time. */
const LIFECYCLE = ['proposal', 'decision', 'apply', 'readback'];

/** Oldest first. Records from before conversation_id was stored name their conversation in the detail only. */
export function conversationChain(records: RecordEvent[], conversationId: string): RecordEvent[] {
  return records
    .filter((r) => (r.conversation_id ?? r.detail.conversation_id) === conversationId)
    .sort((a, b) => a.time.localeCompare(b.time) || LIFECYCLE.indexOf(a.type) - LIFECYCLE.indexOf(b.type));
}

export type ApprovalRow = {
  card_id: string;
  conversation_id: string;
  model: RecordEvent['model'];
  model_version: string;
  /** The IAM ID of the user who decided. */
  who: string;
  /** When the decision was recorded. */
  time: string;
  decision: string;
  lines: unknown[];
  /** The place the card pinned (account, region, resource group, cluster); null when none, or when the card's record is not stored. */
  place: unknown;
  preview: string | null;
  /** declined, succeeded (every line worked), partly, failed (no line worked) or unknown (approved, no apply record). */
  result: 'declined' | 'succeeded' | 'partly' | 'failed' | 'unknown';
  /** The IAM ID of the write identity the lines ran as, and the UTC window they ran in. Present when an apply record exists. */
  write_identity?: string;
  started_at?: string;
  ended_at?: string;
  /** shown: every line read back as expected; not_verified: some line was unchanged, unreadable or has no read-back; none: no read-back record. */
  readback: 'shown' | 'not_verified' | 'none';
};

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function resultOf(decision: string, apply: RecordEvent | undefined): ApprovalRow['result'] {
  if (decision !== 'approve') return 'declined';
  const results = apply?.detail.results;
  if (!Array.isArray(results)) return 'unknown';
  const ok = results.filter((r) => (r as { ok?: unknown }).ok === true).length;
  return ok === results.length ? 'succeeded' : ok === 0 ? 'failed' : 'partly';
}

function readbackOf(readback: RecordEvent | undefined): ApprovalRow['readback'] {
  const results = readback?.detail.results;
  if (!Array.isArray(results) || results.length === 0) return 'none';
  return results.every((r) => ['shown', 'not_found'].includes((r as { status?: string }).status ?? '')) ? 'shown' : 'not_verified';
}

/** One row per decision on a card, newest first. A card is named by its card id (a command card) or its proposal id (a deployment card). */
export function approvalRows(records: RecordEvent[]): ApprovalRow[] {
  const keyOf = (r: RecordEvent): string | undefined => text(r.detail.card_id) ?? text(r.detail.proposal_id);
  const byCard = new Map<string, Partial<Record<RecordEvent['type'], RecordEvent>>>();
  for (const r of [...records].sort((a, b) => a.time.localeCompare(b.time))) {
    const key = keyOf(r);
    if (key === undefined || !LIFECYCLE.includes(r.type)) continue;
    byCard.set(key, { ...byCard.get(key), [r.type]: r });
  }
  const rows: ApprovalRow[] = [];
  for (const [card, set] of byCard) {
    const d = set.decision;
    if (!d) continue;
    const decision = text(d.detail.decision) ?? UNKNOWN;
    const apply = decision === 'approve' ? set.apply : undefined;
    rows.push({
      card_id: card,
      conversation_id: d.conversation_id ?? text(d.detail.conversation_id) ?? UNKNOWN,
      model: d.model,
      model_version: d.model_version ?? UNKNOWN,
      who: d.iam_id,
      time: d.time,
      decision,
      lines: Array.isArray(d.detail.lines) ? d.detail.lines : [],
      place: set.proposal?.detail.place ?? null,
      preview: text(set.proposal?.detail.preview) ?? null,
      result: resultOf(decision, apply),
      ...(apply ? { write_identity: text(apply.detail.write_identity), started_at: text(apply.detail.started_at), ended_at: text(apply.detail.ended_at) } : {}),
      readback: readbackOf(set.readback),
    });
  }
  return rows.sort((a, b) => b.time.localeCompare(a.time));
}

/** What one question cost. Bob has `bobcoins` and never `cost_usd`; IBM Cloud inference has neither (its cost is not known); the other models have `cost_usd` and never `bobcoins`. */
export type CostQuestion = {
  time: string;
  conversation_id: string;
  model: RecordEvent['model'];
  model_version: string;
  cost_usd?: number;
  bobcoins?: number;
  cap_hit: boolean;
};

export type CostMonth = { month: string; model: RecordEvent['model']; questions: number; cost_usd?: number; bobcoins?: number; cap_hits: number };

export type CostSummary = { months: CostMonth[]; questions: CostQuestion[]; bob_cap_bobcoins: number };

const MODEL_ORDER = ['claude', 'openrouter', 'bob', 'ibm'];
const round = (n: number): number => Math.round(n * 1e6) / 1e6;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The cost records as one row per question (newest first) and one row per month (UTC) and model (newest month first). */
export function costSummary(records: RecordEvent[]): CostSummary {
  const questions: CostQuestion[] = records
    .filter((r) => r.type === 'cost')
    .sort((a, b) => b.time.localeCompare(a.time))
    .map((r) => ({
      time: r.time,
      conversation_id: r.conversation_id ?? UNKNOWN,
      model: r.model,
      model_version: r.model_version ?? UNKNOWN,
      ...(r.model === 'bob' ? { bobcoins: num(r.detail.bobcoins) } : r.model === 'ibm' ? {} : { cost_usd: num(r.detail.cost_usd) }),
      cap_hit: r.detail.cap_hit === true,
    }));
  const byKey = new Map<string, CostMonth>();
  for (const q of questions) {
    const month = q.time.slice(0, 7);
    const key = `${month} ${q.model}`;
    const row = byKey.get(key) ?? { month, model: q.model, questions: 0, ...(q.model === 'bob' ? { bobcoins: 0 } : q.model === 'ibm' ? {} : { cost_usd: 0 }), cap_hits: 0 };
    row.questions += 1;
    if (row.bobcoins !== undefined) row.bobcoins = round(row.bobcoins + (q.bobcoins ?? 0));
    if (row.cost_usd !== undefined) row.cost_usd = round(row.cost_usd + (q.cost_usd ?? 0));
    if (q.cap_hit) row.cap_hits += 1;
    byKey.set(key, row);
  }
  const months = [...byKey.values()].sort((a, b) => b.month.localeCompare(a.month) || MODEL_ORDER.indexOf(a.model) - MODEL_ORDER.indexOf(b.model));
  return { months, questions, bob_cap_bobcoins: BOB_CAP_BOBCOINS };
}
