import Anthropic from '@anthropic-ai/sdk';
import { redactSecrets } from '../redact.js';
import type { DeployService } from '../service.js';
import type { CustomKind, CustomSpec, Deployment, LedgerItem, TfFiles } from '../types.js';
import { PLAN_DEADLINE_MINUTES, gatewayName } from './plan.js';
import { readPlan, samePlan } from './planread.js';
import { SchematicsError } from './schematics.js';
import { OUTSIDE_GROUP } from '../fence.js';
import { checkTerraform } from './tfcheck.js';

/** Attempts allowed after a failure, and how long after the first failure a new one may still begin. */
const MAX_ATTEMPTS = 3;
const FIX_WINDOW_MINUTES = 30;
/** The longest a destroy may run before it is called failed. */
const DESTROY_DEADLINE_MINUTES = 60;
/** How long a requested destroy may go unfound in the workspace history before deleting by id begins. */
const DESTROY_LOOKUP_MINUTES = 10;
/** How long the reads that confirm nothing is left may keep failing before the undo or removal is called failed. */
const CONFIRM_MINUTES = 15;
/** How long deletes by id are retried (Transit Gateway deletes are not instant) before the removal is called failed. */
const DIRECT_WAIT_MINUTES = 5;
const MAX_DESTROY_REFUSALS = 3;
/** Variables the app sets itself; a fix may not name them. */
const APP_VARIABLES = ['resource_group_id', 'deployment_tag', 'vpc_crns', 'global', 'name', 'iam_token'];

export type Fixer = (input: { kind: CustomKind; files: TfFiles; error: string }) => Promise<
  { kind: 'retry' } | { kind: 'setting'; vars: Record<string, string> } | { kind: 'terraform'; files: TfFiles } | { kind: 'none'; reason: string }
>;

export const noFixer: Fixer = async () => ({ kind: 'none', reason: 'No model is set up to repair the Terraform.' });

const TEMPORARY = /\b(?:5\d\d|429)\b|time-?out|timed out|try again|is locked/i;

/** Temporary errors (HTTP 5xx, 429, timeouts, a locked workspace) are retried as they are; anything else is left to the model. */
export const ruleFixer: Fixer = async ({ error }) => (TEMPORARY.test(error) ? { kind: 'retry' } : { kind: 'none', reason: 'The error is not a temporary one.' });

export const FIX_SYSTEM = [
  'You repair Terraform JSON for a build on IBM Cloud that failed. You are given the error text and the Terraform files.',
  'Reply with only the corrected files as one JSON object whose keys are the file names and whose values are the JSON content of each file, or with the single word NONE if the error cannot be fixed safely.',
  'Never add resources, connections or data sources, and never change what the build creates; only correct what the error shows is wrong.',
  'No explanation, no code fence.',
].join(' ');

/** One question to the model: the system text and the user text in, the answer's text out. */
export type ModelCall = (system: string, user: string) => Promise<string>;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Asks the model once. It sees only the redacted error and the Terraform files, and a failed or unreadable answer is "no fix". */
export function modelFixer(call: ModelCall): Fixer {
  return async ({ files, error }) => {
    let answer: string;
    try {
      answer = await call(FIX_SYSTEM, `Error:\n${redactSecrets(error)}\n\nFiles:\n${JSON.stringify(files)}`);
    } catch {
      return { kind: 'none', reason: 'The model could not be asked.' };
    }
    const text = answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    if (/^none\b/i.test(text)) return { kind: 'none', reason: 'The model had no safe fix.' };
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed) && Object.keys(parsed).length > 0 && Object.values(parsed).every(isObject)) return { kind: 'terraform', files: parsed };
    } catch {
      // Not JSON: no fix.
    }
    return { kind: 'none', reason: 'The model did not return Terraform files.' };
  };
}

/** A one-question call to the Claude Messages API (no tools, not streamed), for `modelFixer`. */
export function claudeCall(apiKey: string, model: string, fetchFn?: typeof fetch): ModelCall {
  return async (system, user) => {
    const client = new Anthropic({ apiKey, ...(fetchFn ? { fetch: fetchFn } : {}) });
    const res = await client.messages.create({ model, max_tokens: 8000, system, messages: [{ role: 'user', content: user }] });
    return res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  };
}

type Deps = NonNullable<ReturnType<DeployService['customDeps']>>;

/** What the fix and undo steps need from `stepCustom`. */
export type RecoveryCtl = {
  mark(): Promise<void>;
  write<T>(call: () => Promise<T>): Promise<T>;
  now: string;
  minutesSince(t: string | undefined): number;
  jobStatus(jobId: string): Promise<'running' | 'done' | 'failed'>;
  findJob(kind: string, since: string): Promise<string | undefined>;
  /** Throws when the workspace cannot be read; `complete` is false when the tag search could not be trusted. */
  syncLedger(): Promise<{ complete: boolean }>;
};

const trim = (s: string) => s.replace(/\.+$/, '');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Called when the apply cannot go on. Settles the fix that was being tried, then picks the next one or starts the undo. `d` is changed in place. */
export async function fixOrUndo(service: DeployService, d: Deployment, error: string): Promise<void> {
  const c = d.custom!;
  const deps = service.customDeps();
  const now = service.timestamp();
  const shown = redactSecrets(error);
  c.first_failure_at ??= now;
  delete c.job;
  delete c.apply_requested;
  delete c.apply_refusals;
  if (c.fix) {
    c.attempts.push({ at: now, error: c.fix.error, kind: c.fix.kind, outcome: 'failed', reason: trim(shown) });
    delete c.fix;
  }
  const fixer = deps?.fixer ?? noFixer;
  while (c.attempts.length < MAX_ATTEMPTS && (Date.parse(now) - Date.parse(c.first_failure_at)) / 60_000 < FIX_WINDOW_MINUTES) {
    // Both fixers see only the original, redacted error and the approved files: nothing from refusals or plans.
    const input = { kind: c.kind, files: c.files, error: shown };
    let answer = await ruleFixer(input);
    if (answer.kind === 'none') answer = await fixer(input).catch((): Awaited<ReturnType<Fixer>> => ({ kind: 'none', reason: 'The fixer failed.' }));
    if (answer.kind === 'none') break;
    if (answer.kind === 'retry') {
      // Even a retry is planned and compared first, with the approved files uploaded again.
      c.fix = { kind: 'retry', at: now, error: shown, stage: 'plan' };
      return;
    }
    if (answer.kind === 'setting') {
      const bad = Object.keys(answer.vars).filter((k) => APP_VARIABLES.includes(k));
      if (bad.length > 0) {
        c.attempts.push({ at: now, error: shown, kind: 'setting', outcome: 'refused', reason: `A fix may not change ${bad.join(', ')}.` });
        continue;
      }
      c.fix = { kind: 'setting', at: now, error: shown, stage: 'plan', vars: answer.vars };
      return;
    }
    let files: TfFiles;
    try {
      files = JSON.parse(JSON.stringify(answer.files)) as TfFiles;
    } catch {
      c.attempts.push({ at: now, error: shown, kind: 'terraform', outcome: 'refused', reason: 'The Terraform was not plain JSON.' });
      continue;
    }
    const checked = checkTerraform(files, { kind: c.kind, deploymentId: d.id, outsideCrns: c.outside.map((o) => o.crn) });
    if (!checked.ok) {
      c.attempts.push({ at: now, error: shown, kind: 'terraform', outcome: 'refused', reason: `The Terraform was refused: ${checked.reasons.join('; ')}.` });
      continue;
    }
    c.fix = { kind: 'terraform', at: now, error: shown, stage: 'plan', files };
    return;
  }
  c.undo = { error: shown };
}

/** The apply after a fix has finished well. */
export function settleFix(c: CustomSpec, now: string): void {
  if (!c.fix) return;
  c.attempts.push({ at: now, error: c.fix.error, kind: c.fix.kind, outcome: 'applied' });
  delete c.fix;
}

/** The plan run for a fix has ended or is overdue. Only a plan equal to the approved one lets the fix go on to the apply. */
export async function pollFixPlan(service: DeployService, deps: Deps, d: Deployment, job: NonNullable<CustomSpec['job']>, ctl: RecoveryCtl): Promise<void> {
  const c = d.custom!;
  const fix = c.fix!;
  const status = await ctl.jobStatus(job.id);
  const late = ctl.minutesSince(job.started) >= PLAN_DEADLINE_MINUTES;
  if (status === 'running' && !late) return;
  const end = async (outcome: 'refused' | 'failed', reason: string) => {
    delete c.job;
    c.attempts.push({ at: ctl.now, error: fix.error, kind: fix.kind, outcome, reason });
    delete c.fix;
    await fixOrUndo(service, d, fix.error);
  };
  if (status === 'running') return end('failed', `The plan for this fix did not finish in ${PLAN_DEADLINE_MINUTES} minutes.`);
  if (status === 'failed') return end('failed', 'The plan for this fix failed.');
  let log: string;
  try {
    log = await deps.schematics.log(job.id);
  } catch (e) {
    if (late) return end('failed', 'The plan for this fix could not be read.');
    throw e;
  }
  // What the failed apply built may not have been listed when it ended; it is read again so the comparison knows what exists.
  // A read that fails keeps the ledger as it was: an item it lacks can only make the comparison refuse.
  await ctl.syncLedger().catch(() => undefined);
  const same = samePlan(c.approved_plan!, readPlan(log, job.id, ctl.now), c.ledger);
  if (!same.same) return end('refused', `The plan with this fix is not the plan you approved: ${same.differences.slice(0, 3).map(trim).join('; ')}.`);
  delete c.job;
  if (fix.files) {
    c.files_versions.push(c.files);
    c.files = fix.files;
  }
  fix.stage = 'apply';
  delete fix.files;
  delete fix.vars;
}

// ---- undo ----

/** The items of the ledger still in IBM Cloud. Items found gone are marked. */
export async function remaining(deps: Deps, c: CustomSpec, now: string): Promise<LedgerItem[]> {
  const live = c.ledger.filter((l) => !l.gone_at);
  const gateways = live.filter((l) => l.type === 'ibm_tg_gateway');
  const present: LedgerItem[] = [];
  const gatewayUp = new Map<string, boolean>();
  for (const g of gateways) {
    const up = !!(await deps.tgw.get(g.id));
    gatewayUp.set(g.id, up);
    if (up) present.push(g);
    else g.gone_at = now;
  }
  const gw = c.ledger.find((l) => l.type === 'ibm_tg_gateway');
  let ids: Set<string> | undefined;
  for (const item of live) {
    if (item.type === 'ibm_tg_gateway') continue;
    if (item.type !== 'ibm_tg_connection' || !gw) {
      present.push(item);
      continue;
    }
    if (!gatewayUp.get(gw.id)) {
      item.gone_at = now;
      continue;
    }
    ids ??= new Set((await deps.tgw.connections(gw.id)).map((x) => x.id));
    if (ids.has(item.id)) present.push(item);
    else item.gone_at = now;
  }
  return present;
}

function summary(d: Deployment, parts: string): string {
  const c = d.custom!;
  const n = c.attempts.length;
  const tried = `Tried ${n} ${n === 1 ? 'fix' : 'fixes'}.`;
  return `Building failed: ${trim(c.undo!.error)}. ${tried} ${parts}`;
}

const gone = (c: CustomSpec) => c.ledger.filter((l) => l.gone_at);
const describe = (items: LedgerItem[], ids: boolean): string => {
  const gw = items.filter((l) => l.type === 'ibm_tg_gateway');
  const conns = items.filter((l) => l.type === 'ibm_tg_connection');
  const other = items.length - gw.length - conns.length;
  const bits = [
    ...gw.map((g) => (ids ? `gateway ${g.name} (${g.id})` : `gateway ${g.name}`)),
    ...(conns.length ? [ids ? `${plural(conns.length, 'connection')} (${conns.map((x) => x.id).join(', ')})` : plural(conns.length, 'connection')] : []),
    ...(other > 0 ? [plural(other, 'other resource')] : []),
  ];
  return bits.join(' and ');
};

/** The gateways that carry the build's tag but were not made by it, in words, or undefined when there are none. */
export function notOurs(c: CustomSpec): string | undefined {
  const all = c.not_ours ?? [];
  if (all.length === 0) return undefined;
  return all.map((n) => `A Transit Gateway ${n.name} carries this build's tag but was not made by it; it was left alone.`).join(' ');
}

const withNotOurs = (c: CustomSpec, text: string): string => {
  const left = notOurs(c);
  return left ? `${text} ${left}` : text;
};

function finish(d: Deployment, now: string): void {
  const c = d.custom!;
  // A removal goes on from here (the VPCs are compared, the workspace deleted); only an undo ends the deployment as failed.
  if (c.removal) {
    c.removal.gone_at = now;
    delete c.undo;
    delete c.job;
    return;
  }
  const removed = gone(c);
  d.state = 'deploy_failed';
  d.error = withNotOurs(c, summary(d, removed.length ? `Removed: ${describe(removed, false)}.` : 'Nothing had been built.'));
  delete d.note;
  clearForFinish(c);
}

/** A finished undo leaves nothing that could apply the build again without a new card. */
function clearForFinish(c: CustomSpec): void {
  delete c.undo;
  delete c.job;
  delete c.fix;
  delete c.apply_requested;
  delete c.approved_plan;
  delete c.unknown_busy_since;
}

function failRemoval(d: Deployment, left: LedgerItem[]): void {
  const c = d.custom!;
  const removed = gone(c);
  d.state = 'remove_failed';
  if (c.removal) {
    d.error = withNotOurs(c, `${removed.length ? `Removed: ${describe(removed, false)}. ` : ''}Could not remove: ${describe(left, true)}. Remove ${left.length === 1 ? 'it' : 'them'} in IBM Cloud by hand.`);
    delete d.note;
    delete c.removal;
    clearForFinish(c);
    return;
  }
  d.error = withNotOurs(c, summary(d, `${removed.length ? `Removed: ${describe(removed, false)}. ` : ''}Could not remove: ${describe(left, true)}. Remove ${left.length === 1 ? 'it' : 'them'} in IBM Cloud by hand.`));
  delete d.note;
  clearForFinish(c);
}

/** Ends the undo without deleting anything: the gateway in the record is not in the build's own group. */
function refuseOutside(d: Deployment, gw: LedgerItem): void {
  const c = d.custom!;
  d.state = 'remove_failed';
  d.error = withNotOurs(c, `${OUTSIDE_GROUP} The Transit Gateway ${gw.name} (${gw.id}) is not in ${d.resource_group}, so the app did not delete it or its connections.`);
  delete d.note;
  delete c.removal;
  clearForFinish(c);
}

/**
 * Whether the build's resources are gone. The workspace and the tag search are read again first; a read that fails means "not known",
 * never "nothing left". `unknown` keeps the undo waiting until CONFIRM_MINUTES have passed, then fails it naming the gateway.
 */
async function confirmGone(deps: Deps, d: Deployment, ctl: RecoveryCtl): Promise<'gone' | 'left' | 'unknown'> {
  const c = d.custom!;
  let complete: boolean;
  try {
    complete = (await ctl.syncLedger()).complete;
  } catch {
    complete = false;
  }
  if (complete) delete c.undo!.unconfirmed_at;
  if ((await remaining(deps, c, ctl.now)).length > 0) return 'left';
  if (complete) return 'gone';
  c.undo!.unconfirmed_at ??= ctl.now;
  if (ctl.minutesSince(c.undo!.unconfirmed_at) >= CONFIRM_MINUTES) failUnconfirmed(d);
  return 'unknown';
}

function failUnconfirmed(d: Deployment): void {
  const c = d.custom!;
  const name = c.ledger.find((l) => l.type === 'ibm_tg_gateway')?.name ?? gatewayName(typeof d.inputs.name === 'string' && d.inputs.name ? d.inputs.name : d.name);
  const text = `Could not confirm the Transit Gateway was removed; check ${d.resource_group} for gateway ${name}.`;
  if (c.removal) {
    d.state = 'remove_failed';
    d.error = withNotOurs(c, text);
    delete c.removal;
  } else {
    d.state = 'deploy_failed';
    d.error = withNotOurs(c, summary(d, text));
  }
  delete d.note;
  clearForFinish(c);
}

/** What is still recorded as built, with ids, for a message that asks for it to be removed by hand. */
export const recordedWords = (c: CustomSpec): string => {
  const live = c.ledger.filter((l) => !l.gone_at);
  return live.length ? describe(live, true) : 'nothing yet';
};

/** How long a job the app did not start may keep the workspace busy before an undo or removal is called failed. */
const UNKNOWN_JOB_MINUTES = 120;

/**
 * A job on the workspace that the record does not know about is waited for, but not for ever. Returns true while the pass should
 * stop (waiting, or failed); false when the workspace is free. The clock is cleared when the workspace is free.
 */
export async function waitOnUnknownJob(d: Deployment, ctl: RecoveryCtl, running: string | undefined): Promise<boolean> {
  const c = d.custom!;
  if (!running) {
    delete c.unknown_busy_since;
    return false;
  }
  c.unknown_busy_since ??= ctl.now;
  if (ctl.minutesSince(c.unknown_busy_since) < UNKNOWN_JOB_MINUTES) return true;
  await ctl.syncLedger().catch(() => undefined);
  const text = `The workspace ${c.workspace_id} has been busy with a job the app did not start (${running}) for ${UNKNOWN_JOB_MINUTES} minutes, so the build could not be undone. Still recorded: ${recordedWords(c)}.`;
  d.state = c.removal ? 'remove_failed' : 'deploy_failed';
  d.error = withNotOurs(c, c.removal ? text : summary(d, text));
  delete d.note;
  delete c.removal;
  clearForFinish(c);
  return true;
}

/** One pass of the undo. At most one Schematics job is started, and never while another job runs on the workspace. */
export async function undoStep(deps: Deps, d: Deployment, ctl: RecoveryCtl, running: string | undefined): Promise<void> {
  const c = d.custom!;
  const u = c.undo!;
  const ws = c.workspace_id!;
  if (await waitOnUnknownJob(d, ctl, running)) return;

  if (u.direct_at) {
    const state = await confirmGone(deps, d, ctl);
    if (state === 'gone') return finish(d, ctl.now);
    if (state === 'unknown') return;
    const left = await remaining(deps, c, ctl.now);
    if (ctl.minutesSince(u.direct_at) >= DIRECT_WAIT_MINUTES) return failRemoval(d, left);
    const conns = left.filter((l) => l.type === 'ibm_tg_connection');
    const gw = c.ledger.find((l) => l.type === 'ibm_tg_gateway');
    // The ids come from the record. Nothing is deleted unless IBM Cloud says the gateway is in the build's own group.
    if (gw && left.length > 0) {
      const live = await deps.tgw.get(gw.id);
      if (live && live.resource_group_id !== (await deps.platform.groupId(d.resource_group))) return refuseOutside(d, gw);
    }
    let clear = true;
    for (const x of conns) {
      if (!gw) break;
      try {
        await deps.tgw.deleteConnection(gw.id, x.id);
      } catch {
        clear = false;
      }
    }
    if (gw && left.includes(gw) && clear) await deps.tgw.deleteGateway(gw.id).catch(() => undefined);
    return;
  }

  if (!u.requested) {
    // Anything the workspace or the tag search holds that the ledger does not yet list is added before the removal. An undo only follows
    // an apply that was asked for (or a removal), so the destroy is always sent, even with an empty ledger: the read may have missed something.
    await ctl.syncLedger().catch(() => undefined);
    u.requested = { at: ctl.now };
    await ctl.mark();
    try {
      c.job = { id: (await deps.schematics.destroy(ws)).job_id, kind: 'destroy', started: ctl.now };
    } catch (e) {
      delete u.requested;
      if (e instanceof SchematicsError && e.status === 409) {
        u.refusals = (u.refusals ?? 0) + 1;
        if (u.refusals >= MAX_DESTROY_REFUSALS) u.direct_at = ctl.now;
        return;
      }
      u.direct_at = ctl.now;
    }
    return;
  }

  // Requested, but the job id was not saved: it is found again, never sent a second time.
  const found = await ctl.findJob('destroy', u.requested.at);
  if (found) {
    c.job = { id: found, kind: 'destroy', started: u.requested.at };
    return;
  }
  if (ctl.minutesSince(u.requested.at) >= DESTROY_LOOKUP_MINUTES) u.direct_at = ctl.now;
}

/** The destroy job has ended or is overdue. A destroy that finished well is checked against the ledger; anything else is deleted by id. */
export async function pollDestroy(deps: Deps, d: Deployment, job: NonNullable<CustomSpec['job']>, ctl: RecoveryCtl): Promise<void> {
  const c = d.custom!;
  const status = await ctl.jobStatus(job.id);
  const late = ctl.minutesSince(job.started) >= DESTROY_DEADLINE_MINUTES;
  if (status === 'running' && !late) return;
  if (status === 'done') {
    // Read again first: the tag search can show a gateway late. Until the reads answer, the job is kept and checked again.
    const state = await confirmGone(deps, d, ctl);
    if (state === 'unknown') return;
    delete c.job;
    if (state === 'gone') return finish(d, ctl.now);
  }
  delete c.job;
  c.undo!.direct_at = ctl.now;
}
