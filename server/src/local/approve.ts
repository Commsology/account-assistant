// POST /api/approve on the laptop (plan 8, Task 11). Three kinds of token arrive here (a licence card is refused):
//   - a command card (`cmd.`), signed by this app: run its lines here, once, after the decision is recorded;
//   - a proposal this app signed (an old-style card from before command cards): refused, nothing runs;
//   - anything else: a card the local service made; it is approved or declined there.

import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { CARD_TOKEN_MAX, CardError, verifyCard, type CommandCard } from '../command/card.js';
import { classify } from '../command/classify.js';
import type { CliSession } from '../command/cliSession.js';
import { checkOutput, maskForRecord } from '../command/output.js';
import { runClassified } from '../command/runner.js';
import { MOVED, UNREAD, placeDifferences } from '../command/target.js';
import type { WriteSession } from '../command/writeSession.js';
import { RECHECK_FAILED, RESOURCE_CHANGED, readPreview } from '../command/preview.js';
import { checkDeletes, hardStops, refusalText } from '../command/deleteChecks.js';
import { WORK_CHANGED, workFolderDigest } from '../command/workHash.js';
import { LOCK_UNAVAILABLE, MODEL_RUNNING, NO_CONVERSATION, stuckReason, type ApproveLock, type ConversationLocks } from '../command/conversationLock.js';
import type { DoneGate } from '../command/doneGate.js';
import { effectOf, type LoopGuard } from '../command/loopGuard.js';
import { READ_BACK_WAITS_MS, readBack, type LineReadBack } from '../command/readBackRun.js';
import { createRecorder } from '../changes/recorder.js';
import { ProposalError, verifyProposal } from '../changes/proposal.js';
import type { CallerIdentity } from '../middleware/identity.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import { redactor } from '../model/toolResult.js';
import { contextFor } from '../tools/runCommand.js';
import { LICENCE_PREFIX } from '../bob/licenceCard.js';
import { ServiceUnavailable, type ServiceClient } from './service.js';

export type LocalApproveDeps = {
  /** Signs command cards and recognises old local proposals. Never leaves the laptop. */
  secret: Buffer;
  store: Store;
  /** The CLI session of a conversation: one per conversation, shared with run_command, signed in with the read key. */
  session: (conversationId: string) => CliSession;
  /** Shared with run_command: no model command runs in a conversation while its card is checked and run. */
  locks: ConversationLocks;
  /** Keeps what each approved change's read-back showed, for the answer check (issue 221). */
  gate: DoneGate;
  /** Remembers declined changes and failing lines, so the model cannot retry them (issue 222). */
  guard?: LoopGuard;
  /** Waits between the reads of a read-back; READ_BACK_WAITS_MS unless a test sets it. */
  readBackWaitsMs?: number[];
  /** A new write session for one approved card, signed in with the write key when it is prepared (issue 218). */
  writeSession: (conversationId: string) => WriteSession;
  svc: ServiceClient;
  /** The write identity's IAM token, for curl lines on an approved card. */
  iamToken: () => Promise<string>;
  /** Values that must never appear in a result: the user's keys. */
  exact: string[];
  /** Who the write key belongs to. */
  identity: () => Promise<CallerIdentity>;
  /** The user's home folder; os.homedir() unless a test sets it. */
  home?: string;
};

export type LineResult = { line: string; ok: boolean; exit_code: number | null; output: string; timed_out?: true; readback?: LineReadBack };

// Approved card lines may take long (terraform apply, a cluster create with a wait). On time-out the runner asks them
// to stop and kills them only after the grace period, so terraform can save its state and release its lock.
export const APPROVED_TIMEOUT_MS = 60 * 60_000;
export const APPROVED_GRACE_MS = 30_000;
export const TIMED_OUT_NOTE = `Stopped after ${APPROVED_TIMEOUT_MS / 60_000} minutes; the change may be partly applied.`;

const OUTPUT_MAX = 2000;
const DOWN = 'Records are unavailable right now.';
/** The write key the approved lines ran with, named for the card and the approval note. Never its value. */
const RAN_AS = (iamId: string): string => `IC_API_KEY (${iamId})`;
const ANOTHER_CARD = 'Another card is running in this conversation. Nothing ran. Wait for it to finish, then approve this card again.';
const NOT_PREPARED = 'The app could not open the change session with the write key. Nothing ran.';
const OLD_CARD = 'That card was made by an older version of the app, which can no longer run it. Ask for the change again to get a new card.';
const body = z.object({ token: z.string().min(1).max(CARD_TOKEN_MAX), decision: z.string(), confirm: z.string().max(10_000).optional() });
/** Why a delete card's Approve is refused when the typed names are not the card's. */
export const TYPE_TO_CONFIRM = (names: string): string => `To approve this delete, type ${names} exactly. Nothing ran.`;
const decision = z.enum(['approve', 'decline']);

/** Cut to 2,000 characters, never inside a surrogate pair. */
const cut = (s: string): string => {
  if (s.length <= OUTPUT_MAX) return s;
  const c = s.charCodeAt(OUTPUT_MAX - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? OUTPUT_MAX - 1 : OUTPUT_MAX);
};

export function localApproveRouter(deps: LocalApproveDeps): Router {
  const router = Router();
  const inflight = new Set<string>();

  router.post('/approve', async (req: Request, res: Response, next: NextFunction) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'The request is not in the expected shape.' });
      return;
    }
    const { token } = parsed.data;
    try {
      // A licence card is not an approval of any change, and it is this app's own: never sent to the service (issue 207).
      if (token.startsWith(LICENCE_PREFIX)) {
        res.status(400).json({ error: 'That is a licence card, not an approval. Use its Accept or Decline button.' });
        return;
      }
      if (token.startsWith('cmd.')) {
        await commandPath(deps, inflight, token, parsed.data.decision, parsed.data.confirm, res);
        return;
      }
      if (isLocalProposal(token, deps.secret)) {
        res.status(400).json({ error: OLD_CARD });
        return;
      }
      const d = decision.safeParse(parsed.data.decision);
      if (!d.success) {
        res.status(400).json({ error: 'The request is not in the expected shape.' });
        return;
      }
      await forward(deps.svc, token, d.data, res);
    } catch (e) {
      next(e);
    }
  });
  return router;
}

/** Signed by this app's secret. An expired or odd proposal is still ours, so it is refused here and never sent to the service. */
function isLocalProposal(token: string, secret: Buffer): boolean {
  try {
    verifyProposal(token, secret, Date.now());
    return true;
  } catch (e) {
    return !(e instanceof ProposalError && e.code === 'bad_signature');
  }
}

/** The service decides. Its refusal or silence is shown as a failure, never as done. */
async function forward(svc: ServiceClient, token: string, d: 'approve' | 'decline', res: Response): Promise<void> {
  try {
    res.json(await svc.approve(token, d));
  } catch (e) {
    if (e instanceof ServiceUnavailable) res.status(502).json({ error: e.message });
    else res.status(400).json({ error: e instanceof Error ? e.message : 'The approval failed.' });
  }
}

async function commandPath(deps: LocalApproveDeps, inflight: Set<string>, token: string, rawDecision: string, confirm: string | undefined, res: Response): Promise<void> {
  const d = decision.safeParse(rawDecision);
  if (!d.success) {
    // Command cards have no "Always allow".
    res.status(400).json({ error: 'A command card can only be approved or declined.' });
    return;
  }
  let card: CommandCard;
  try {
    card = verifyCard(token, deps.secret, Date.now());
  } catch (e) {
    if (e instanceof CardError) {
      res.status(400).json({ error: e.message });
      return;
    }
    throw e;
  }
  const me = await deps.identity();
  if (card.iam_id !== me.iamId) {
    res.status(403).json({ error: 'That approval was made for another user.' });
    return;
  }
  if (card.account_id !== me.accountId) {
    res.status(403).json({ error: 'This card was made for a different account. Ask for a new card.' });
    return;
  }
  // Issue 224: a delete is approved only with its names typed by the user. Checked before anything is read or claimed.
  if (d.data === 'approve' && card.deletes && confirm?.trim() !== card.confirm) {
    res.json({ ok: false, reason: TYPE_TO_CONFIRM(card.confirm ?? '') });
    return;
  }
  let session: CliSession;
  try {
    session = deps.session(card.conversation_id);
  } catch {
    res.json({ ok: false, reason: "The conversation's command folder could not be opened, so nothing ran." });
    return;
  }
  // The conversation must still be pointed where the card says (issue 219). Checked before the card is claimed, so
  // the user can set it back and approve the same card. A decline needs no check.
  if (d.data === 'approve') {
    const moved = await placeProblem(card, session);
    if (moved !== undefined) {
      res.json({ ok: false, reason: moved });
      return;
    }
    if (inflight.has(`${me.iamId}/${card.id}`)) {
      res.status(409).json({ error: 'That approval is already being used.' });
      return;
    }
    // Review H1: from here to the end of the lines no model command runs in this conversation, and the work folder
    // must be exactly what it was when the card was made.
    const lock = deps.locks.startApprove(card.conversation_id);
    if (lock !== 'ok') {
      res.json({ ok: false, reason: lockRefusal(lock, card.conversation_id, deps.locks) });
      return;
    }
    try {
      let same = false;
      try {
        same = (await workFolderDigest(session.workDir)) === card.work;
      } catch {
        same = false;
      }
      if (!same) {
        res.json({ ok: false, reason: WORK_CHANGED });
        return;
      }
      const changed = (await stateProblem(deps, card, session)) ?? (await deleteProblem(deps, card, session));
      if (changed !== undefined) {
        res.json({ ok: false, reason: changed });
        return;
      }
      await decide(deps, inflight, card, d.data, me, session, res);
    } finally {
      deps.locks.endApprove(card.conversation_id);
    }
    return;
  }
  await decide(deps, inflight, card, d.data, me, session, res);
}

/** The plain reason Approve gives when it could not take the conversation's lock (issue 244). */
function lockRefusal(lock: Exclude<ApproveLock, 'ok'>, id: string, locks: ConversationLocks): string {
  const stuck = locks.stuckMarker(id);
  if ((lock === 'approving' || lock === 'reading') && stuck !== undefined) return stuckReason(id, stuck);
  if (lock === 'reading') return MODEL_RUNNING;
  if (lock === 'unavailable') return LOCK_UNAVAILABLE;
  if (lock === 'no-conversation') return NO_CONVERSATION;
  return ANOTHER_CARD;
}

async function decide(deps: LocalApproveDeps, inflight: Set<string>, card: CommandCard, decided: 'approve' | 'decline', me: CallerIdentity, session: CliSession, res: Response): Promise<void> {
  const d = { data: decided };
  const record = createRecorder({ store: deps.store, iamId: me.iamId, model: card.model, redact: redactor(deps.exact), conversationId: card.conversation_id, modelVersion: card.model_version });
  // The write identity's window starts before the sign-in, so the sign-in and every line fall inside it.
  const startedAt = new Date().toISOString();
  const key = `${me.iamId}/${card.id}`;
  // Taken before anything is awaited: two requests for the same card in this process cannot both pass.
  if (inflight.has(key)) {
    res.status(409).json({ error: 'That approval is already being used.' });
    return;
  }
  inflight.add(key);
  let claimed = false;
  // Issue 218: an approval gets a write session of its own, signed in with the write key and pointed by the app at
  // the card's place. It is prepared before the card is claimed, so a failed sign-in leaves the card usable. A decline
  // never touches the write key. The session is deleted at the end, whatever happened.
  let write: WriteSession | undefined;
  try {
    if (d.data === 'approve') {
      let problem: string | undefined;
      try {
        write = deps.writeSession(card.conversation_id);
        problem = await write.prepare(card.place, new AbortController().signal);
      } catch {
        problem = NOT_PREPARED;
      }
      if (problem !== undefined) {
        res.json({ ok: false, reason: checkOutput(problem, deps.exact).text });
        return;
      }
    }
    try {
      claimed = await deps.store.claimProposal(me.iamId, card.id);
    } catch (e) {
      if (!(e instanceof StoreUnavailable)) throw e;
      res.status(503).json({ error: DOWN });
      return;
    }
    if (!claimed) {
      res.status(409).json({ error: 'That approval has already been used.' });
      return;
    }
    // No record, no change: the decision is written before any line runs. If it cannot be, nothing runs and the
    // card can be used again.
    try {
      await record('decision', { card_id: card.id, decision: d.data, lines: card.lines.map((l) => maskForRecord(l, deps.exact)), conversation_id: card.conversation_id });
    } catch (e) {
      await deps.store.releaseProposal(me.iamId, card.id).catch(() => undefined);
      if (!(e instanceof StoreUnavailable)) throw e;
      res.status(503).json({ error: DOWN });
      return;
    }
    if (d.data === 'decline') {
      const ctx = contextFor(session, card.named, deps.home);
      deps.guard?.noteDecline(card.conversation_id, card.lines.map((l) => effectOf(l, ctx)));
      res.json({ ok: true, declined: true });
      return;
    }
    // From here on the card is never released (a line may have run), and the lines run to the end even if the browser
    // goes away (owner ruling): a change stopped half-way is worse than one that finishes. The runner's time limit
    // still applies. The apply record is written whatever happens.
    const w = write as WriteSession;
    const results = await applyLines(deps, card, session, w.session, () => w.touch());
    const endedAt = new Date().toISOString();
    for (const r of results) deps.guard?.noteResult(card.conversation_id, r.line, r.ok);
    // A line stopped at its time limit may leave a process that writes into the session after the kill; the folder
    // is deleted again once the grace period has passed.
    if (results.some((r) => r.timed_out)) w.discardAfter(APPROVED_GRACE_MS + 5_000);
    let unrecorded = false;
    try {
      await record('apply', { card_id: card.id, conversation_id: card.conversation_id, write_identity: me.iamId, started_at: startedAt, ended_at: endedAt, results: results.map(({ line, ok, exit_code, timed_out }) => ({ line: maskForRecord(line, deps.exact), ok, exit_code, ...(timed_out ? { timed_out, note: TIMED_OUT_NOTE } : {}) })) });
    } catch {
      unrecorded = true;
    }
    await readBackAll(deps, card, session, results);
    await record('readback', { card_id: card.id, conversation_id: card.conversation_id, results: results.filter((r) => r.readback).map((r) => ({ line: maskForRecord(r.line, deps.exact), status: r.readback!.status, ...(r.readback!.command ? { command: maskForRecord(r.readback!.command, deps.exact) } : {}) })) }).catch(() => undefined);
    res.json({ ok: true, results, ...(unrecorded ? { unrecorded: true } : {}), ran_as: RAN_AS(me.iamId) });
  } finally {
    await write?.discard();
    inflight.delete(key);
  }
}

/**
 * Reads back each line that worked, in the conversation's read session (never the write session), and keeps the
 * outcome for the answer check. A line that failed or did not run changed nothing the app can vouch for, so it has none.
 * Never throws.
 */
async function readBackAll(deps: LocalApproveDeps, card: CommandCard, session: CliSession, results: LineResult[]): Promise<void> {
  const ctx = contextFor(session, card.named, deps.home);
  const signal = new AbortController().signal;
  const entries = [];
  for (const r of results) {
    if (!r.ok) continue;
    const { back, entry } = await readBack(r.line, { session, ctx, exact: deps.exact, waitsMs: deps.readBackWaitsMs ?? READ_BACK_WAITS_MS, signal });
    r.readback = { ...back, output: cut(back.output) };
    entries.push(entry);
  }
  deps.gate.record(card.conversation_id, entries);
}

/**
 * Why the card must not run because the resource is not as it was when the card was made (issue 223), or undefined
 * when it is the same or the card has no fingerprint. The resource is read again in the read session, never the write one.
 */
async function stateProblem(deps: LocalApproveDeps, card: CommandCard, session: CliSession): Promise<string | undefined> {
  if (card.fingerprint === null) return undefined;
  const now = await readPreview(card.lines, { session, ctx: contextFor(session, card.named, deps.home), exact: deps.exact, signal: new AbortController().signal });
  if (now.fingerprint === null) return RECHECK_FAILED;
  return now.fingerprint === card.fingerprint ? undefined : RESOURCE_CHANGED;
}

/**
 * Issue 224: the delete checks run again, in the read session (never the write one), whatever the card says. A hard
 * stop, or a check that cannot be read, refuses the card with the reasons read from the account now.
 */
async function deleteProblem(deps: LocalApproveDeps, card: CommandCard, session: CliSession): Promise<string | undefined> {
  if (!card.deletes) return undefined;
  const now = await checkDeletes(card.lines, { session, ctx: contextFor(session, card.named, deps.home), exact: deps.exact, signal: new AbortController().signal });
  return hardStops(now).length > 0 ? `${refusalText(now)} Nothing ran.` : undefined;
}

/** Why the card must not run where the session is pointed now, or undefined when it matches (or pins no place). */
async function placeProblem(card: CommandCard, session: CliSession): Promise<string | undefined> {
  if (card.place === null) return undefined;
  try {
    const t = await session.readTarget(new AbortController().signal);
    const diffs = placeDifferences(card.place, { ...t, cluster: session.pinnedCluster() });
    if (diffs.length === 0) return undefined;
    return session.kind === 'write' ? MOVED(diffs).replaceAll('in the conversation now', 'in the change session').replace('The conversation is no longer', 'The change session is no longer') : MOVED(diffs);
  } catch {
    return session.kind === 'write' ? 'The app could not read where the change session is pointed. Nothing ran.' : `${UNREAD}. Nothing ran.`;
  }
}

/**
 * Runs each line of an approved card in order, in the card's write session, continuing after a failure. Never throws:
 * a line that fails is a result. Before each line the write session's place is checked again; once it differs, no
 * further line runs. The lines are sorted with the conversation's file rules (same work folder and app home).
 */
async function applyLines(deps: LocalApproveDeps, card: CommandCard, session: CliSession, write: CliSession, beforeLine: () => void): Promise<LineResult[]> {
  // Never aborted: closing the page does not stop an approved change.
  const signal = new AbortController().signal;
  // The card's named list was fixed when it was made; each line is sorted again now, just before it runs.
  const ctx = contextFor(session, card.named, deps.home);
  const results: LineResult[] = [];
  let moved: string | undefined;
  for (const line of card.lines) {
    beforeLine();
    moved ??= await placeProblem(card, write);
    if (moved !== undefined) {
      results.push({ line, ok: false, exit_code: null, output: cut(moved) });
      continue;
    }
    try {
      const c = classify(line, ctx);
      if (c.verdict.kind === 'refused') {
        results.push({ line, ok: false, exit_code: null, output: cut(c.verdict.reason) });
        continue;
      }
      const r = await runClassified(c, write, {
        signal,
        iamToken: deps.iamToken,
        approved: true,
        exact: deps.exact,
        timeoutMs: APPROVED_TIMEOUT_MS,
        graceMs: APPROVED_GRACE_MS,
      });
      const text = [r.timedOut ? TIMED_OUT_NOTE : '', r.stdout, r.stderr].filter((s) => s !== '').join('\n');
      const one: LineResult = { line, ok: r.exitCode === 0 && !r.timedOut, exit_code: r.timedOut ? null : r.exitCode, output: cut(checkOutput(text, deps.exact).text) };
      if (r.timedOut) one.timed_out = true;
      results.push(one);
    } catch {
      results.push({ line, ok: false, exit_code: null, output: 'The line could not run, or its result could not be read.' });
    }
  }
  return results;
}
