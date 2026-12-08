import { inflight } from '../inflight.js';
import { redactSecrets } from '../redact.js';
import type { DeployService } from '../service.js';
import type { AsBuilt, CustomSpec, Deployment, LedgerItem } from '../types.js';
import { RETRY_NOTE } from '../cluster/steps.js';
import { PlatformError } from '../cluster/platform.js';
import { VpcError } from '../vpc.js';
import { fixOrUndo, notOurs, pollDestroy, pollFixPlan, recordedWords, settleFix, undoStep, waitOnUnknownJob, type RecoveryCtl } from './fix.js';
import { PLAN_DEADLINE_MINUTES, gatewayName } from './plan.js';
import { samePlan, readPlan } from './planread.js';
import { readCustom } from './readback.js';
import { SchematicsError } from './schematics.js';
import { TgwError } from './tgw.js';

/** The longest an apply job may run before the build is called failed. */
export const APPLY_DEADLINE_MINUTES = 60;
const LEASE_MINUTES = 5;
const MAX_DIFFERENCES = 5;
/** How long a requested apply may go unfound in the workspace history before the build is called failed. */
const APPLY_LOOKUP_MINUTES = 10;
/** Clock difference allowed between this server and Schematics when matching a job to the marker time. */
const CLOCK_SKEW_MINUTES = 2;
/** 409 refusals of the apply (with nothing running) before the build is called failed. */
const MAX_APPLY_REFUSALS = 3;

/** Raised inside a step to end the deployment in a failed state with nothing built. */
class Fail extends Error {}
/** Raised inside a step when another server copy holds the lease or the state moved: nothing is written. */
class Skip extends Error {}
/** Raised when another copy moved the record after this step read it: the step starts again from the newer record. */
class Restart extends Error {
  constructor(public readonly record: Deployment) {
    super('restart');
  }
}

const isRetryable = (e: unknown): boolean =>
  ((e instanceof SchematicsError || e instanceof TgwError || e instanceof PlatformError) && (e.status === 0 || e.status >= 500 || e.status === 429)) || e instanceof VpcError;

const minutesSince = (now: string, t: string | undefined): number => {
  const then = t ? Date.parse(t) : NaN;
  return Number.isNaN(then) ? Infinity : (Date.parse(now) - then) / 60_000;
};

/** What decides whether another copy moved the build on: the running job and whether the approved plan is recorded. */
export const progressKey = (c: CustomSpec | undefined): string => JSON.stringify([c?.job?.id ?? null, c?.approved_plan?.job_id ?? null, c?.apply_requested?.at ?? null, c?.ledger.length ?? 0, c?.attempts.length ?? 0, c?.fix?.stage ?? null, c?.undo ? (c.undo.requested?.at ?? '') + (c.undo.direct_at ?? '') : null, c?.removal ? (c.removal.gone_at ?? 'started') : null]);

/** From the compare plan being started until the apply is requested the step keeps its lease, so no re-plan can change the workspace in between. */
const inCompareWindow = (c: CustomSpec): boolean => !c.apply_requested && (c.job?.kind === 'plan' || (!!c.approved_plan && !c.job));

/**
 * Takes the per-deployment lease for `owner`, only while `allowed(record)` holds. Used by the steps' own passes and by a re-plan,
 * so the two never change the workspace at the same time. Not taken (and nothing written) when another owner holds it.
 */
export async function takeLease(service: DeployService, iamId: string, id: string, owner: string, now: string, allowed: (d: Deployment) => boolean, minutes = LEASE_MINUTES): Promise<{ ok: true; record: Deployment } | { ok: false; why: 'held' | 'state' }> {
  const cur = await service.get(iamId, id);
  if (!cur?.custom || !allowed(cur)) return { ok: false, why: 'state' };
  if (heldByOther(cur, owner, now)) return { ok: false, why: 'held' };
  const lease = { owner, until: new Date(Date.parse(now) + minutes * 60_000).toISOString() };
  const saved = await service.persist({ ...cur, custom: { ...cur.custom, lease } }, cur.state);
  if (saved.state !== cur.state || saved.custom?.lease?.owner !== owner) return { ok: false, why: 'state' };
  await service.stepSettle();
  const again = await service.get(iamId, id);
  if (!again || !allowed(again)) return { ok: false, why: 'state' };
  if (again.custom?.lease?.owner !== owner) return { ok: false, why: 'held' };
  return { ok: true, record: again };
}

/** Gives the lease back, if it is still this owner's. */
export async function releaseLease(service: DeployService, iamId: string, id: string, owner: string): Promise<void> {
  const cur = await service.get(iamId, id);
  if (!cur?.custom || cur.custom.lease?.owner !== owner) return;
  const { lease: _l, ...custom } = cur.custom;
  await service.persist({ ...cur, custom }, cur.state);
}

const heldByOther = (d: Deployment, owner: string, now: string): boolean => {
  const l = d.custom?.lease;
  return !!l && l.owner !== owner && Date.parse(l.until) > Date.parse(now);
};

/**
 * Called when the build cannot go on after the apply was due to start or had started (a failed or overdue job, or a refused start).
 * Decides between another try within what was approved and undoing the build; the work itself happens on the next passes,
 * and the deployment stays `deploying` until the undo ends. `d` is changed in place.
 */
export async function onApplyFailed(service: DeployService, d: Deployment, error: string): Promise<void> {
  await fixOrUndo(service, d, error);
}

/**
 * Moves a custom build one step while it is `deploying` or `removing`: re-plans and compares, starts the apply, then follows the job and
 * keeps the resource ledger. At most one Schematics job is started per pass; a job already recorded or found running is only polled.
 * Safe to call again at any point, and from several server copies: a copy that finds the state moved writes nothing.
 */
export async function stepCustom(service: DeployService, iamId: string, id: string): Promise<Deployment> {
  const d = await service.get(iamId, id);
  if (!d) throw new Error(`No deployment ${id} was found.`);
  if (d.engine !== 'custom' || (d.state !== 'deploying' && d.state !== 'removing') || !d.custom) return d;
  const key = `${iamId}/${id}`;
  if (inflight.has(key)) return d;
  inflight.add(key);
  try {
    return await run(service, d);
  } finally {
    inflight.delete(key);
  }
}

async function run(service: DeployService, d: Deployment, restarts = 0): Promise<Deployment> {
  const deps = service.customDeps();
  if (!deps) return d;
  const now = service.timestamp();
  if (heldByOther(d, service.stepOwner, now)) return d;
  // What the stored record must still show at the end of this pass; a mark taken in the pass moves it to the record it wrote.
  let expected = progressKey(d.custom);
  try {
    // Everything a pass changes in place is copied, so the stored record the marks compare against stays as it was read.
    const from = d.custom!;
    const next: Deployment = {
      ...d,
      custom: { ...from, ledger: from.ledger.map((l) => ({ ...l })), attempts: from.attempts.map((x) => ({ ...x })), files_versions: [...from.files_versions], ...(from.fix ? { fix: { ...from.fix } } : {}), ...(from.undo ? { undo: { ...from.undo } } : {}) },
    };
    delete next.custom!.lease;
    if (next.note === RETRY_NOTE) delete next.note;

    /** Takes the step lease before a Schematics write; throws Skip when another copy holds it or wins it. */
    const mark = async () => {
      const cur = await service.get(d.iam_id, d.id);
      if (!cur || cur.state !== d.state) throw new Skip();
      if (heldByOther(cur, service.stepOwner, now)) throw new Skip();
      if (progressKey(cur.custom) !== progressKey(d.custom)) throw new Restart(cur);
      const lease = { owner: service.stepOwner, until: new Date(Date.parse(now) + LEASE_MINUTES * 60_000).toISOString() };
      const saved = await service.persist({ ...next, custom: { ...next.custom!, lease } }, d.state);
      if (saved.state !== d.state || saved.custom?.lease?.owner !== service.stepOwner) throw new Skip();
      await service.stepSettle();
      const again = await service.get(d.iam_id, d.id);
      if (!again || again.state !== d.state || again.custom?.lease?.owner !== service.stepOwner) throw new Skip();
      if (progressKey(again.custom) !== progressKey(next.custom)) throw new Restart(again);
      expected = progressKey(next.custom);
    };
    /** A Schematics write: a refusal (4xx) fails with IBM's message; anything else is left to retry. */
    const write = async <T>(call: () => Promise<T>): Promise<T> => {
      try {
        return await call();
      } catch (e) {
        if (e instanceof SchematicsError && !isRetryable(e)) throw new Fail(e.message);
        throw e;
      }
    };
    await advance(service, deps, next, { mark, write, now });
    // The final write is conditional: a record another copy moved on (a job, the marker, the ledger) is never overwritten.
    const cur = await service.get(d.iam_id, d.id);
    if (cur && cur.state === d.state && (heldByOther(cur, service.stepOwner, now) || progressKey(cur.custom) !== expected)) return cur;
    if (next.state === 'deploying' && inCompareWindow(next.custom!)) next.custom!.lease = { owner: service.stepOwner, until: new Date(Date.parse(now) + LEASE_MINUTES * 60_000).toISOString() };
    const saved = await service.persist(next, d.state);
    if (saved.state === 'deployed' && next.as_built?.length) await service.markBuilt(saved, next.as_built[0]);
    return saved;
  } catch (e) {
    if (e instanceof Restart) return restarts < 2 ? run(service, e.record, restarts + 1) : e.record;
    if (e instanceof Skip) return (await service.get(d.iam_id, d.id)) ?? d;
    // The newest record is the base: a marker or job saved under the lease earlier in this pass must survive.
    const stored = (await service.get(d.iam_id, d.id)) ?? d;
    if (stored.state !== d.state || heldByOther(stored, service.stepOwner, now)) return stored;
    const failed: Deployment = { ...stored };
    if (e instanceof Fail) {
      if (failed.custom) failed.custom = { ...failed.custom, lease: undefined };
      failed.state = d.state === 'removing' ? 'remove_failed' : 'deploy_failed';
      failed.error = redactSecrets(e.message);
      delete failed.note;
    } else if (isRetryable(e)) {
      failed.note = RETRY_NOTE;
    } else {
      throw e;
    }
    return service.persist(failed, d.state);
  }
}

type Deps = NonNullable<ReturnType<DeployService['customDeps']>>;
type Ctl = { mark(): Promise<void>; write<T>(call: () => Promise<T>): Promise<T>; now: string };

async function advance(service: DeployService, deps: Deps, d: Deployment, ctl: Ctl): Promise<void> {
  const c = d.custom!;
  const ws = c.workspace_id;
  if (!ws || !c.template_id || !c.last_plan) throw new Fail('The build has no Schematics workspace or approved plan.');

  if (d.state === 'removing') return removeStep(deps, d, ctl);

  if (c.job) return poll(service, deps, d, c.job, ctl);

  const running = await deps.schematics.busy(ws);

  if (c.undo) return undoStep(deps, d, recovery(deps, d, ctl), running);

  // The apply was requested but its job id was not saved: it is found again, never sent a second time.
  if (c.apply_requested) {
    const found = running ?? (await findJob(deps, ws, 'apply', c.apply_requested.at));
    if (found) {
      c.job = { id: found, kind: 'apply', started: c.apply_requested.at };
      return;
    }
    if (minutesSince(ctl.now, c.apply_requested.at) >= APPLY_LOOKUP_MINUTES) {
      return onApplyFailed(service, d, `An apply was requested but IBM Cloud Schematics shows no apply job for it after ${APPLY_LOOKUP_MINUTES} minutes. The app did not send another; check the workspace before building again.`);
    }
    return;
  }
  // A job this build did not record is not ours to adopt or to run beside.
  if (running) return;

  // A fix that needs its own plan: the workspace is made to hold its files and settings, then the plan is compared with the approved one.
  const fixing = c.fix?.stage === 'plan';
  if (!c.approved_plan || fixing) {
    const rgId = await deps.platform.groupId(d.resource_group);
    if (!rgId) throw new Fail(`The resource group ${d.resource_group} was not found.`);
    await ctl.mark();
    // The workspace is made to hold exactly the stored, checked files and the app's own variables, so the plan compared is the plan that will be applied.
    const files = JSON.parse(JSON.stringify(c.fix?.files ?? c.files)) as CustomSpec['files'];
    await ctl.write(() => deps.schematics.upload(ws, c.template_id!, files));
    await ctl.write(() =>
      deps.schematics.setVariables(ws, c.template_id!, {
        // A fix's own settings come first, so the app's variables always win.
        ...c.fix?.vars,
        resource_group_id: rgId,
        deployment_tag: `aa-deployment:${d.id}`,
        vpc_crns: JSON.stringify(c.vpcs.map((v) => v.crn)),
        global: c.routing === 'global' ? 'true' : 'false',
        name: gatewayName(typeof d.inputs.name === 'string' && d.inputs.name ? d.inputs.name : d.name),
      }, files),
    );
    c.job = { id: (await ctl.write(() => deps.schematics.plan(ws))).job_id, kind: 'plan', started: ctl.now };
    return;
  }

  // The marker is saved under the lease before the apply is sent; with it set, no other apply is ever sent.
  const marker = { at: ctl.now, plan_job_id: c.approved_plan.job_id };
  c.apply_requested = marker;
  c.applied_once = true;
  c.first_apply_at ??= ctl.now;
  await ctl.mark();
  try {
    c.job = { id: (await deps.schematics.apply(ws)).job_id, kind: 'apply', started: ctl.now };
  } catch (e) {
    if (!(e instanceof SchematicsError)) throw e;
    if (e.status === 409) {
      // The workspace is busy or locked. A job that started since the marker is ours; one that started earlier is not.
      const id = await deps.schematics.busy(ws);
      if (id) {
        const at = Date.parse((await deps.schematics.jobs(ws)).find((j) => j.id === id)?.at ?? '');
        // A running job that cannot be dated is left alone: the marker stays and the next pass looks again.
        if (Number.isNaN(at)) return;
        if (at >= Date.parse(marker.at) - CLOCK_SKEW_MINUTES * 60_000) {
          c.job = { id, kind: 'apply', started: ctl.now };
          return;
        }
      }
      // Nothing of ours was sent: the marker is cleared and the apply is asked for again on a later pass.
      delete c.apply_requested;
      c.apply_refusals = (c.apply_refusals ?? 0) + 1;
      if (c.apply_refusals >= MAX_APPLY_REFUSALS) await onApplyFailed(service, d, 'Schematics kept refusing the build.');
      return;
    }
    if (isRetryable(e)) throw e;
    await onApplyFailed(service, d, e.message);
  }
}

/** The newest job of this kind in the workspace history that started at or after the marker time. */
async function findJob(deps: Deps, ws: string, kind: string, since: string): Promise<string | undefined> {
  const after = Date.parse(since);
  const applies = (await deps.schematics.jobs(ws))
    .filter((j) => j.kind === kind && Date.parse(j.at) >= after - CLOCK_SKEW_MINUTES * 60_000)
    .sort((x, y) => Date.parse(y.at) - Date.parse(x.at));
  return applies[0]?.id;
}

const trim = (s: string) => s.replace(/\.+$/, '');

/** A job's state; an answer that cannot be read counts as still running, until the deadline. */
async function jobStatus(deps: Deps, jobId: string): Promise<'running' | 'done' | 'failed'> {
  try {
    const got = (await deps.schematics.job(jobId)).status;
    if (got === 'done' || got === 'failed') return got;
  } catch {
    // Left as running.
  }
  return 'running';
}

const recovery = (deps: Deps, d: Deployment, ctl: Ctl): RecoveryCtl => ({
  ...ctl,
  minutesSince: (t) => minutesSince(ctl.now, t),
  jobStatus: (id) => jobStatus(deps, id),
  findJob: (kind, since) => findJob(deps, d.custom!.workspace_id!, kind, since),
  syncLedger: () => syncLedger(deps, d, ctl.now),
});

async function poll(service: DeployService, deps: Deps, d: Deployment, job: NonNullable<CustomSpec['job']>, ctl: Ctl): Promise<void> {
  const c = d.custom!;
  if (job.kind === 'destroy') return pollDestroy(deps, d, job, recovery(deps, d, ctl));
  if (job.kind === 'plan' && c.fix) return pollFixPlan(service, deps, d, job, recovery(deps, d, ctl));
  const deadline = job.kind === 'plan' ? PLAN_DEADLINE_MINUTES : APPLY_DEADLINE_MINUTES;
  const late = minutesSince(ctl.now, job.started) >= deadline;
  const timedOut = `IBM Cloud Schematics did not finish the ${job.kind} in ${deadline} minutes.`;

  let status = await jobStatus(deps, job.id);
  // A test-only fault can make the first finished apply of a build fail with a temporary error.
  const injected = job.kind === 'apply' && status !== 'running' ? deps.faults?.failFirstApply(d) : undefined;
  if (injected) status = 'failed';

  if (status === 'running') {
    if (late) {
      if (job.kind === 'plan') throw new Fail(`${timedOut} Nothing was built.`);
      await syncLedger(deps, d, ctl.now).catch(() => undefined);
      return onApplyFailed(service, d, timedOut);
    }
    if (job.kind === 'apply') await syncLedger(deps, d, ctl.now).catch(() => undefined);
    return;
  }

  if (job.kind === 'plan') {
    if (status === 'failed') {
      const lines = await deps.jobError(job.id);
      throw new Fail(`The plan failed after you approved it, so nothing was built.${lines ? `\n${lines}` : ''}`);
    }
    let log: string;
    try {
      log = await deps.schematics.log(job.id);
    } catch (e) {
      if (late) throw new Fail(`${timedOut} Nothing was built.`);
      throw e;
    }
    const now = readPlan(log, job.id, ctl.now);
    const same = samePlan(c.last_plan!, now, []);
    if (!same.same) {
      const shown = same.differences.slice(0, MAX_DIFFERENCES).map(trim);
      const more = same.differences.length - shown.length;
      throw new Fail(`The plan changed after you approved it: ${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}. Nothing was built.`);
    }
    // The card's plan is the one approved; the apply starts on the next pass, once this record is saved.
    c.approved_plan = c.last_plan;
    c.vpc_before = await snapshotVpcs(deps, c);
    c.job = undefined;
    return;
  }

  // The apply has ended: the ledger is read from the workspace's final state.
  if (status === 'failed') {
    await syncLedger(deps, d, ctl.now).catch(() => undefined);
    const lines = injected ?? (await deps.jobError(job.id));
    return onApplyFailed(service, d, lines ? `The Schematics apply failed:\n${lines}` : 'The Schematics apply job failed.');
  }
  await syncLedger(deps, d, ctl.now);
  if (c.ledger.length === 0) return onApplyFailed(service, d, 'Schematics reported the build finished, but it lists no resources.');
  c.job = undefined;
  settleFix(c, ctl.now);
  d.state = 'deployed';
  delete d.note;
  delete d.error;
  // A plain record from the ledger; the full read-back replaces it.
  if (!d.as_built?.length) {
    const read = await readCustom(service, d);
    d.as_built = [read.live ? read.record : ledgerAsBuilt(d, ctl.now)];
  }
}

/** How long deleting the workspace may keep failing before the removal is called failed. */
const WORKSPACE_DELETE_MINUTES = 10;
/** How long a removal of an applied build waits for a job on the workspace before it is called failed. */
const STUCK_JOB_MINUTES = 120;
/** How long the workspace may stay busy after a plan job passed its deadline before the removal is called failed. */
const BUSY_AFTER_PLAN_MINUTES = 10;
/** How long a failing read of the workspace after an apply is retried before the removal is called failed. */
const SYNC_RETRY_MINUTES = 10;

/**
 * One pass of a removal. A job on the workspace is waited for, never destroyed beside. Then the build's resources are destroyed
 * and deleted by id as in an undo; once they are gone the joined VPCs are compared with how they were, the workspace is
 * deleted, and the deployment is `removed`.
 */
async function removeStep(deps: Deps, d: Deployment, ctl: Ctl): Promise<void> {
  const c = d.custom!;
  const ws = c.workspace_id;
  c.removal ??= {};
  const rec = recovery(deps, d, ctl);

  if (c.removal.gone_at) return finishRemoval(deps, d, ctl);

  if (c.job && c.job.kind !== 'destroy') {
    // A plan or apply the build had running: waited for, and what it made is added to the ledger before the destroy.
    // A plan is waited for only until its deadline; after that the removal goes on once the workspace is free.
    if ((await jobStatus(deps, c.job.id)) === 'running') {
      // Only a discard (nothing was ever applied) stops waiting on a plan at its deadline.
      if (c.removal.planned && c.job.kind === 'plan' && minutesSince(ctl.now, c.job.started) >= PLAN_DEADLINE_MINUTES) {
        c.removal.plan_overdue_at ??= ctl.now;
      } else {
        // An applied build may have resources the workspace still holds: the job is waited for, and only one that never ends fails the removal.
        if (minutesSince(ctl.now, c.job.started) < STUCK_JOB_MINUTES) return;
        // What the job has made so far is read first, so the message does not say nothing is recorded while an apply is still creating resources.
        await syncLedger(deps, d, ctl.now).catch(() => undefined);
        d.state = 'remove_failed';
        d.error = `A Schematics ${c.job.kind} job on the workspace ${ws} did not end in ${STUCK_JOB_MINUTES} minutes, so the build could not be removed${c.job.kind === 'apply' ? ' and may still be creating resources' : ''}. Still recorded: ${recordedWords(c)}. Remove them in IBM Cloud first; do not delete the workspace ${ws} by hand before they are removed.`;
        delete d.note;
        delete c.removal;
        return;
      }
    }
    // What an apply made is read into the ledger first; a read that fails keeps the job and is tried again on the next pass.
    if (c.job.kind === 'apply') {
      try {
        await syncLedger(deps, d, ctl.now);
      } catch {
        // Tried again on the next pass, but not for ever.
        c.removal.sync_failed_at ??= ctl.now;
        if (minutesSince(ctl.now, c.removal.sync_failed_at) < SYNC_RETRY_MINUTES) return;
        d.state = 'remove_failed';
        d.error = 'IBM Cloud Schematics could not be read after the build ended, so what it built could not be checked. Look in IBM Cloud for the Transit Gateway and its connections, and remove them by hand.';
        delete d.note;
        delete c.removal;
        delete c.job;
        return;
      }
    }
    delete c.job;
    delete c.apply_requested;
    delete c.fix;
    return;
  }
  if (c.job) return pollDestroy(deps, d, c.job, rec);

  const running = ws ? await deps.schematics.busy(ws) : undefined;
  // An apply that was requested but not yet seen in the history is found again, or given time to show.
  if (c.apply_requested && !c.undo) {
    const found = running ?? (await findJob(deps, ws!, 'apply', c.apply_requested.at));
    if (found) {
      c.job = { id: found, kind: 'apply', started: c.apply_requested.at };
      return;
    }
    if (minutesSince(ctl.now, c.apply_requested.at) < APPLY_LOOKUP_MINUTES) return;
    delete c.apply_requested;
  }
  if (running && c.removal.plan_overdue_at && minutesSince(ctl.now, c.removal.plan_overdue_at) >= BUSY_AFTER_PLAN_MINUTES) {
    d.state = 'remove_failed';
    d.error = `A plan job on the Schematics workspace ${ws} did not end, so the workspace could not be deleted. Delete it in IBM Cloud by hand.`;
    delete d.note;
    delete c.removal;
    return;
  }
  if (c.undo) return undoStep(deps, d, rec, running);
  if (await waitOnUnknownJob(d, rec, running)) return;
  delete c.fix;
  delete c.apply_requested;

  if (!ws) {
    c.removal.gone_at = ctl.now;
    return;
  }
  // A planned build was never applied, so it made nothing and there is nothing to destroy.
  if (c.removal.planned) {
    c.removal.gone_at = ctl.now;
    return;
  }
  // Any other build is destroyed, even when nothing is listed: an empty list may be a read that missed something, and a destroy of an empty state is harmless.
  c.undo = { error: '' };
  return undoStep(deps, d, rec, running);
}

/** The build's resources are gone: the joined VPCs are compared with how they were, the workspace is deleted, and the deployment is removed. */
async function finishRemoval(deps: Deps, d: Deployment, ctl: Ctl): Promise<void> {
  const c = d.custom!;
  if (!c.vpc_after && c.vpc_before) {
    c.vpc_after = await snapshotVpcs(deps, c);
    const notes = compareVpcs(c);
    if (notes.length > 0) d.note = notes.join('; ');
  }
  const left = notOurs(c);
  if (left && !d.note?.includes(left)) d.note = d.note ? `${d.note}. ${left}` : left;
  const ws = c.workspace_id;
  if (ws) {
    try {
      await deps.schematics.deleteWorkspace(ws);
    } catch (e) {
      if (!(e instanceof SchematicsError)) throw e;
      if (minutesSince(ctl.now, c.removal!.gone_at) < WORKSPACE_DELETE_MINUTES) return;
      d.state = 'remove_failed';
      d.error = `The build's resources were removed, but the Schematics workspace ${ws} could not be deleted. Delete it in IBM Cloud by hand.${left ? ` ${left}` : ''}`;
      delete d.note;
      delete c.removal;
      return;
    }
    delete c.workspace_id;
  }
  d.state = 'removed';
  d.removed = ctl.now;
  delete d.error;
  delete c.removal;
}

/** One line per joined VPC that is not as it was: what changed, or that it could not be compared. The app did not change it; this only reports. */
function compareVpcs(c: CustomSpec): string[] {
  const parse = (s: string | undefined): Record<string, unknown> | undefined => {
    try {
      const v: unknown = s === undefined ? undefined : JSON.parse(s);
      return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v as Record<string, unknown>).unreadable ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const notes: string[] = [];
  for (const v of c.vpcs) {
    if (c.vpc_before?.[v.crn] === undefined) continue;
    const before = parse(c.vpc_before[v.crn]);
    const after = parse(c.vpc_after?.[v.crn]);
    if (!before || !after) {
      notes.push(`VPC ${v.name} could not be compared`);
      continue;
    }
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).sort();
    if (fields.length > 0) notes.push(`VPC ${v.name} changed while the build existed: ${fields.join(', ')}`);
  }
  return notes;
}

function ledgerAsBuilt(d: Deployment, written: string): AsBuilt {
  return {
    written,
    state_when_written: 'deployed',
    resources: d.custom!.ledger.map((l) => ({ type: l.type, name: l.name, id: l.id, crn: l.crn ?? '', region: d.region, resource_group: d.resource_group, tags: [`aa-deployment:${d.id}`] })),
    missing_from_plan: [],
    not_in_plan: [],
    access: [],
    day2: [],
  };
}

const idOf = (type: string, id: string): string => (type === 'ibm_tg_connection' && id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id);

/**
 * Adds what the workspace and the tag search hold to the ledger; an item is never dropped. Throws when the workspace cannot be read
 * (after the tag search has run); `complete` is false when the tag search could not be trusted. A gateway is recorded with its real name and a
 * connection with the joined VPC's CRN in `crn` (what the plan comparison matches on) and the connection id in `id`.
 */
async function syncLedger(deps: Deps, d: Deployment, now: string): Promise<{ complete: boolean }> {
  const c = d.custom!;
  const have = new Set(c.ledger.map((l) => `${l.type}|${l.id}`));
  let readError: unknown;
  try {
    for (const r of await deps.schematics.resources(c.workspace_id!)) {
      const id = idOf(r.type, r.id);
      if (have.has(`${r.type}|${id}`)) continue;
      have.add(`${r.type}|${id}`);
      c.ledger.push({ type: r.type, id, ...(r.crn ? { crn: r.crn } : {}), name: r.name, seen_at: now });
    }
  } catch (e) {
    readError = e;
  }
  // The tag search runs even when the workspace could not be read.
  const tagged = await addTagged(deps, d, have, now);
  if (readError !== undefined) throw readError;
  await fillNames(deps, c);
  return { complete: tagged };
}

/** Fills in the gateway's real name and each connection's VPC CRN. A failure leaves them for a later pass. */
async function fillNames(deps: Deps, c: CustomSpec): Promise<void> {
  const gateway = c.ledger.find((l) => l.type === 'ibm_tg_gateway');
  if (!gateway) return;
  const connections = c.ledger.filter((l) => l.type === 'ibm_tg_connection' && !l.crn);
  try {
    const gw = await deps.tgw.get(gateway.id);
    if (gw) Object.assign(gateway, { name: gw.name, crn: gateway.crn ?? gw.crn });
    if (connections.length === 0) return;
    const live = await deps.tgw.connections(gateway.id);
    for (const item of connections as LedgerItem[]) {
      const conn = live.find((x) => x.id === item.id);
      if (conn) Object.assign(item, { crn: conn.network_id, name: conn.name });
    }
  } catch {
    // The names and VPC CRNs are filled in on a later pass.
  }
}

/**
 * The second source for the ledger: a Transit Gateway carrying the deployment's tag. Anyone in the account can put the tag on any
 * gateway, so one joins the ledger (with its connections, and is then deleted) only when it is in the build's resource group, has the
 * build's gateway name and was created at or after the first apply was asked for. One that fails a check is never deleted: it is
 * kept in `not_ours` to report. A gateway or group that cannot be read now, and a failed search, add nothing and are tried again later;
 * the answer is then false ("not known"), never "nothing found".
 */
async function addTagged(deps: Deps, d: Deployment, have: Set<string>, now: string): Promise<boolean> {
  const c = d.custom!;
  if (typeof deps.tgw.findByTag !== 'function') return true;
  if (!d.account_id) return false;
  let ids: string[];
  try {
    ids = (await deps.tgw.findByTag(d.account_id, `aa-deployment:${d.id}`)).filter((id) => !have.has(`ibm_tg_gateway|${id}`) && !c.not_ours?.some((n) => n.id === id));
  } catch {
    return false;
  }
  if (ids.length === 0) return true;
  const rgId = await deps.platform.groupId(d.resource_group).catch(() => undefined);
  if (!rgId) return false;
  let complete = true;
  const name = gatewayName(typeof d.inputs.name === 'string' && d.inputs.name ? d.inputs.name : d.name);
  const since = c.first_apply_at ? Date.parse(c.first_apply_at) - CLOCK_SKEW_MINUTES * 60_000 : NaN;
  for (const id of ids) {
    let gw: Awaited<ReturnType<Deps['tgw']['get']>>;
    try {
      gw = await deps.tgw.get(id);
    } catch {
      complete = false;
      continue;
    }
    if (!gw) continue;
    const ours = gw.resource_group_id === rgId && gw.name === name && Date.parse(gw.created_at) >= since;
    if (!ours) {
      c.not_ours = [...(c.not_ours ?? []), { id, name: gw.name || id }];
      continue;
    }
    have.add(`ibm_tg_gateway|${id}`);
    c.ledger.push({ type: 'ibm_tg_gateway', id, ...(gw.crn ? { crn: gw.crn } : {}), name: gw.name, seen_at: now });
    const conns = await deps.tgw.connections(id).catch(() => []);
    for (const x of conns) {
      if (have.has(`ibm_tg_connection|${x.id}`)) continue;
      have.add(`ibm_tg_connection|${x.id}`);
      c.ledger.push({ type: 'ibm_tg_connection', id: x.id, crn: x.network_id, name: x.name, seen_at: now });
    }
  }
  return complete;
}

/** Each joined VPC as the deployer sees it, as a sorted JSON string per CRN. */
async function snapshotVpcs(deps: Deps, c: CustomSpec): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const v of c.vpcs) {
    let value: unknown = { unreadable: true };
    try {
      if (deps.vpc) {
        const got = await deps.vpc.describe(v.region, v.crn.slice(v.crn.lastIndexOf(':') + 1));
        value = { address_prefixes: [...got.addressPrefixes].sort(), name: got.name, routing_tables: got.routingTables, status: got.status };
      }
    } catch {
      value = { unreadable: true };
    }
    out[v.crn] = JSON.stringify(value);
  }
  return out;
}
