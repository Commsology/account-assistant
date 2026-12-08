// The preview on a command card (spec 4.2, issue 223). When the app makes a card it reads, with the READ session only,
// the resource each line names, and shows it in plain words. A short fingerprint of what it read goes in the signed
// card; Approve reads the same state again and refuses when the fingerprint differs. A read that fails never blocks a
// card and never runs a write: the card says "preview unavailable" and has no fingerprint.

import { createHash } from 'node:crypto';
import { classify } from './classify.js';
import type { CliSession } from './cliSession.js';
import { checkOutput } from './output.js';
import type { PathContext } from './paths.js';
import { readBackFor } from './readBack.js';
import { runClassified } from './runner.js';

export const NO_PREVIEW = 'no preview available';
export const RESOURCE_CHANGED = 'the resource changed since this card was made; ask for a new card';
export const RECHECK_FAILED = 'The app could not read the resource again to check it has not changed. Nothing ran. Ask for a new card.';
export const PREVIEW_UNAVAILABLE = 'preview unavailable';
/** The most characters of preview on a card. */
export const PREVIEW_MAX = 1500;
const READ_TIMEOUT_MS = 20_000;
const ITEMS_SHOWN = 5;
// Fields that change without anyone changing the resource: timestamps of updates, versions, heartbeats.
const UNSTABLE = /updated|modified|lastTransition|lastProbe|heartbeat|resourceVersion|managedFields|generation|uptime/i;
const FACTS = ['name', 'id', 'status', 'state', 'created_at', 'creationTimestamp', 'crn'];

export type Preview = { text: string; fingerprint: string | null };
export type PreviewDeps = { session: CliSession; ctx: PathContext; exact: string[]; signal: AbortSignal };

const NO_NOTHING: Preview = { text: NO_PREVIEW, fingerprint: null };
const NO_NOTE: Preview = { text: PREVIEW_UNAVAILABLE, fingerprint: null };

/** The read line that shows the resource a line names, or null when the line names no single resource. */
function readFor(line: string): string | null {
  const rb = readBackFor(line);
  return rb && !rb.collection ? rb.read : null;
}

function withoutUnstable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutUnstable);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !UNSTABLE.test(k)).map(([k, x]) => [k, withoutUnstable(x)]));
  }
  return v;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The part of the output that stays the same while the resource is not changed. */
const stable = (text: string): string => {
  const j = parsed(text);
  return j === undefined ? text.trim() : JSON.stringify(withoutUnstable(j));
};

const label = (x: unknown): string => (x !== null && typeof x === 'object' ? String((x as Record<string, unknown>).name ?? (x as Record<string, unknown>).id ?? '?') : String(x));

/** Plain words for one read: the facts a person judges a change by, and the names of what is attached to it. */
function words(text: string): string {
  let j = parsed(text);
  if (Array.isArray(j)) j = j[0];
  const items = j !== null && typeof j === 'object' ? (j as Record<string, unknown>).items : undefined;
  if (Array.isArray(items) && items.length === 1) j = items[0];
  if (j === null || typeof j !== 'object') return text.trim().slice(0, 300);
  const o = j as Record<string, unknown>;
  const out: string[] = [];
  for (const k of FACTS) if (typeof o[k] === 'string' || typeof o[k] === 'number') out.push(`${k}: ${o[k]}`);
  for (const [k, v] of Object.entries(o)) {
    if (Array.isArray(v) && v.length > 0 && !UNSTABLE.test(k)) {
      out.push(`${k}: ${v.slice(0, ITEMS_SHOWN).map(label).join(', ')}${v.length > ITEMS_SHOWN ? ` (and ${v.length - ITEMS_SHOWN} more)` : ''}`);
    }
  }
  return out.length > 0 ? out.join('; ') : text.trim().slice(0, 300);
}

type Read = { kind: 'none' } | { kind: 'failed' } | { kind: 'read'; words: string; stable: string };

async function readOne(line: string, d: PreviewDeps): Promise<Read> {
  const cmd = readFor(line);
  if (cmd === null) return { kind: 'none' };
  try {
    const c = classify(cmd, d.ctx);
    if (c.verdict.kind !== 'read') return { kind: 'failed' };
    const signal = AbortSignal.any([d.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    const r = await runClassified(c, d.session, { signal, iamToken: async () => { throw new Error('A preview never uses a token of its own.'); }, approved: false, exact: d.exact, timeoutMs: READ_TIMEOUT_MS });
    if (r.timedOut || r.exitCode !== 0) return { kind: 'failed' };
    const text = checkOutput(r.stdout, d.exact).text;
    return { kind: 'read', words: words(text), stable: stable(text) };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * The preview of a card's lines and the fingerprint of the state it read. Reads only, in the given (read) session.
 * Never throws. Any read that fails makes the whole preview unavailable, so a half-read state is never fingerprinted.
 */
export async function readPreview(lines: string[], d: PreviewDeps): Promise<Preview> {
  const reads: Read[] = [];
  for (const l of lines) reads.push(await readOne(l, d));
  if (reads.some((r) => r.kind === 'failed')) return NO_NOTE;
  if (reads.every((r) => r.kind === 'none')) return NO_NOTHING;
  const text = reads.map((r, i) => `${lines.length > 1 ? `Line ${i + 1}: ` : ''}${r.kind === 'read' ? r.words : NO_PREVIEW}`).join('\n');
  const fingerprint = createHash('sha256').update(JSON.stringify(reads.map((r) => (r.kind === 'read' ? r.stable : null)))).digest('hex').slice(0, 16);
  const safe = checkOutput(text, d.exact).text;
  return { text: safe.length > PREVIEW_MAX ? `${safe.slice(0, PREVIEW_MAX - 1)}…` : safe, fingerprint };
}
