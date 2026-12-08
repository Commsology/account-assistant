import { inputsDigest } from './inputs.js';
import { StoreUnavailable } from '../store/types.js';
import type { Proposal } from '../changes/proposal.js';
import type { Recorder } from '../changes/recorder.js';
import { BUSY, inflight } from './inflight.js';
import { ProjectsError } from './projects.js';
import { DeployRefusal, type DeployService } from './service.js';
import { recheckCluster } from './cluster/plan.js';
import { progressKey } from './cluster/steps.js';
import { progressKey as customKey } from './custom/steps.js';
import type { Comment, Deployment, OutsideResource } from './types.js';
import { OUTSIDE_GROUP, groupsOf, outsideItems } from './fence.js';

const CLOSED_AT_APPROVAL = 'Closed: approved before an answer';
export const STALE_CARD = 'This card is out of date: the design or its settings changed after it was shown. Ask for a new card.';

export { BUSY };

/** `unrecorded`: the change was made but the apply record could not be written. `note`: something the user should be told about an ok result. */
export type StartResult = { ok: true; deployment_id: string; unrecorded?: true; note?: string } | { ok: false; reason: string };

/** States a removal card may be made for. */
export const REMOVABLE: Deployment['state'][] = ['deployed', 'deploy_failed', 'remove_failed'];

/** States of a planned deployment, which can be discarded if Projects shows nothing deployed. */
export const PLANNED: Deployment['state'][] = ['validated', 'validation_failed'];

/**
 * Whether a build still being planned (`planning`: a group waits for a card) has certainly deployed nothing. Its stored record
 * has no Projects project or config, and no cluster or custom build step has recorded anything, so nothing was sent anywhere.
 */
export const nothingDeployed = (d: Deployment): boolean =>
  d.state === 'planning' && !d.project_id && !d.config_id && !Object.values(d.progress ?? {}).some((v) => v !== undefined && v !== false) && !d.custom?.applied_once;

export const WAIT_FOR_VALIDATION = 'Wait for validation to finish before discarding this deployment.';

/** Projects config states in which an undeploy is the way to remove what exists. Any other state: nothing is deployed, so go to the leftover check. */
const UNDEPLOYABLE = new Set(['deployed', 'deploying_failed', 'undeploying_failed']);

/** Projects config states in which a job is running, so neither undeploy nor delete is safe now. */
const JOB_RUNNING = new Set(['validating', 'deploying', 'undeploying']);

export const UNCONFIRMED = 'IBM Cloud Projects did not confirm; follow it on the Deployments page.';

/** A refusal Projects meant: a 4xx other than timeout (408), conflict (409) and rate limit (429). Anything else may have started the job. */
const isDefiniteRefusal = (e: unknown): boolean => e instanceof ProjectsError && e.status >= 400 && e.status < 500 && ![408, 409, 429].includes(e.status);

const text = (e: unknown, fallback: string): string => (e instanceof Error && e.message ? e.message : fallback);

/** The groups a card names: its list, or for an older card its one group. */
const cardGroups = (p: Proposal): unknown[] => (Array.isArray(p.params.resource_groups) ? p.params.resource_groups : [p.params.resource_group]);

/**
 * The reason a card cannot act on its build's groups, or undefined. The card must name exactly the groups stored with the
 * build, main group first, which the user approved with the design. Read from the store only, so a refusal makes no call
 * to IBM Cloud.
 */
async function groupRefusal(service: DeployService, p: Proposal, id: string): Promise<string | undefined> {
  const stored = await service.get(p.iam_id, id);
  if (!stored) return undefined;
  const want = groupsOf(stored);
  const named = cardGroups(p);
  return named.length === want.length && named.every((g, i) => g === want[i]) ? undefined : OUTSIDE_GROUP;
}

/** The deployment the card names, current from Projects, or the reason it cannot be used. */
async function current(service: DeployService, p: Proposal): Promise<Deployment | string> {
  const id = p.params.deployment_id;
  if (typeof id !== 'string' || id !== p.resource_id) return STALE_CARD;
  const outside = await groupRefusal(service, p, id);
  if (outside) return outside;
  try {
    return await service.refresh(p.iam_id, id);
  } catch (e) {
    return e instanceof DeployRefusal || e instanceof ProjectsError ? e.message : text(e, 'The deployment could not be read.');
  }
}

/** Records the outcome. Once the change is made, a record that cannot be written must not hide that it was made. */
async function finish(record: Recorder, p: Proposal, r: StartResult): Promise<StartResult> {
  try {
    await record('apply', {
      proposal_id: p.id,
      kind: p.kind,
      resource_id: p.resource_id,
      ok: r.ok,
      ...(r.ok ? {} : { reason: r.reason }),
    });
  } catch (e) {
    if (!(e instanceof StoreUnavailable)) throw e;
    return r.ok ? { ...r, unrecorded: true } : r;
  }
  return r;
}

const MOVE_LIMIT = 3;
const MOVED = 'The build moved on while this was being cancelled. Ask again to remove it.';

/**
 * Saves a ROVS removal decided from the newest record. A build step may write between the read and the save, and the
 * store has no compare-and-set, so after the save and a short wait the record is read again; if it is not what was
 * written (a step wrote over it), the decision is made again from what is stored. At most MOVE_LIMIT tries.
 */
async function saveClusterRemove(
  service: DeployService,
  start: Deployment,
  ready: (d: Deployment) => string | undefined | Promise<string | undefined>,
  next: (d: Deployment) => Deployment,
  /** What shows that a step moved the build on since it was read. */
  key: (d: Deployment) => string = (d) => progressKey(d.progress),
): Promise<Deployment | string> {
  let basis = start;
  for (let tries = 0; tries < MOVE_LIMIT; tries++) {
    const fresh = await service.get(basis.iam_id, basis.id);
    if (!fresh) return STALE_CARD;
    if (fresh.state !== basis.state || key(fresh) !== key(basis)) {
      basis = fresh;
      const problem = await ready(fresh);
      if (problem) return problem;
      continue;
    }
    const out = next(fresh);
    const saved = await service.persist(out, fresh.state);
    if (saved.state !== out.state) return STALE_CARD;
    await service.stepSettle();
    const stored = await service.get(out.iam_id, out.id);
    if (!stored) return STALE_CARD;
    // A step may add progress (the cluster id) to the record just written; the removal still stands.
    if (stored.state === 'removing' || stored.state === 'removed') return fresh;
    basis = stored;
    const problem = await ready(stored);
    if (problem) return problem;
  }
  return MOVED;
}

/**
 * Runs one start/remove under the in-flight guard. The new state is written before the Projects calls, so a second
 * app instance sees it too, and put back if they fail. A failure to write it refuses before anything is sent.
 */
async function guarded(
  service: DeployService,
  p: Proposal,
  record: Recorder,
  ready: (d: Deployment) => string | undefined | Promise<string | undefined>,
  next: (d: Deployment) => Deployment,
  calls: (d: Deployment) => Promise<void>,
  /** Save only if the state and config version are still those read at the start (the ready check may take a while). A function also changes the stored comments in that save. */
  checked: boolean | ((stored: Comment[]) => Comment[]) = false,
  /** A save that decides from the newest record; returns the record it decided on, or the reason it refused. */
  saveCluster?: (d: Deployment) => Promise<Deployment | string>,
): Promise<StartResult> {
  const key = `${p.iam_id}/${String(p.params.deployment_id)}`;
  if (inflight.has(key)) return finish(record, p, { ok: false, reason: BUSY });
  inflight.add(key);
  try {
    let d = await current(service, p);
    if (typeof d === 'string') return await finish(record, p, { ok: false, reason: d });
    const problem = await ready(d);
    if (problem) return await finish(record, p, { ok: false, reason: problem });
    try {
      if (saveCluster) {
        const r = await saveCluster(d);
        if (typeof r === 'string') return await finish(record, p, { ok: false, reason: r });
        d = r;
      } else if (checked) {
        const now = await service.get(d.iam_id, d.id);
        if (!now || now.state !== d.state || now.config_version !== d.config_version) return await finish(record, p, { ok: false, reason: STALE_CARD });
        const out = next(d);
        const saved = await service.persist(out, d.state, typeof checked === 'function' ? checked : undefined);
        if (saved.state !== out.state) return await finish(record, p, { ok: false, reason: STALE_CARD });
      } else await service.save(next(d));
    } catch (e) {
      if (e instanceof StoreUnavailable) return await finish(record, p, { ok: false, reason: 'The app could not save the new state, so nothing was started.' });
      throw e;
    }
    try {
      await calls(d);
    } catch (e) {
      // Only a definite refusal puts the old state back. Otherwise Projects may have started the job, and refresh settles it.
      if (!isDefiniteRefusal(e)) return await finish(record, p, { ok: false, reason: UNCONFIRMED });
      await service.save(d).catch(() => undefined);
      return await finish(record, p, { ok: false, reason: text(e, 'IBM Cloud Projects refused the request.') });
    }
    return await finish(record, p, { ok: true, deployment_id: d.id });
  } finally {
    inflight.delete(key);
  }
}

/** The group a create-group or use-group card names, and the build it is for, or the reason the card cannot be used. Runs under the in-flight guard. */
async function groupCard(service: DeployService, p: Proposal, record: Recorder, act: (d: Deployment, group: string) => Promise<void>): Promise<StartResult> {
  const id = p.params.deployment_id;
  if (typeof id !== 'string' || id !== p.resource_id) return finish(record, p, { ok: false, reason: STALE_CARD });
  const key = `${p.iam_id}/${id}`;
  if (inflight.has(key)) return finish(record, p, { ok: false, reason: BUSY });
  inflight.add(key);
  try {
    const d = await service.get(p.iam_id, id);
    if (!d) return await finish(record, p, { ok: false, reason: STALE_CARD });
    const group = p.params.resource_group;
    const named = typeof group === 'string' && (group === d.resource_group || (d.requested_groups ?? []).includes(group));
    if (!named) return await finish(record, p, { ok: false, reason: OUTSIDE_GROUP });
    if (d.state !== 'planning') return await finish(record, p, { ok: false, reason: STALE_CARD });
    try {
      await act(d, group);
    } catch (e) {
      return await finish(record, p, { ok: false, reason: text(e, 'The resource group could not be changed.') });
    }
    return await finish(record, p, { ok: true, deployment_id: d.id });
  } finally {
    inflight.delete(key);
  }
}

/**
 * Creates one resource group of a build that is still being planned, for an approved create-group card, and approves it for
 * the build. Only a group the design named is ever created, and only when the card names it.
 */
export function startCreateGroup(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  // The card's account is the approver's own: the approve route checked it before this runs.
  return groupCard(service, p, record, (d, group) => service.createGroup(d, p.account_id, group));
}

/** Approves an existing resource group for a build that is still being planned, for an approved use-group card that names that group. */
export function startUseGroup(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  return groupCard(service, p, record, (d, group) => service.useGroup(d, group));
}

/**
 * Deletes one resource group for an approved delete-group card. The card names the build and the group; the group is deleted
 * only if that build created it, its removal has finished and the group is empty now. Runs with the user's own key.
 */
export async function startDeleteGroup(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  const id = p.params.deployment_id;
  const group = p.params.resource_group;
  if (typeof id !== 'string' || id !== p.resource_id || typeof group !== 'string') return finish(record, p, { ok: false, reason: STALE_CARD });
  const key = `${p.iam_id}/${id}`;
  if (inflight.has(key)) return finish(record, p, { ok: false, reason: BUSY });
  inflight.add(key);
  try {
    const d = await service.get(p.iam_id, id);
    if (!d) return await finish(record, p, { ok: false, reason: STALE_CARD });
    let note: string | undefined;
    try {
      ({ note } = await service.deleteGroup(d, group, p.account_id));
    } catch (e) {
      return await finish(record, p, { ok: false, reason: text(e, 'The resource group could not be deleted.') });
    }
    return await finish(record, p, { ok: true, deployment_id: d.id, ...(note ? { note } : {}) });
  } finally {
    inflight.delete(key);
  }
}

/**
 * Starts a deployment the user approved. Runs with the user's own key. The state is read fresh first, and
 * the card must still match the current settings and the latest design; otherwise nothing is sent to Projects.
 */
export async function startDeploy(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  const engine = await engineOf(service, p);
  if (engine === 'cluster') return startClusterDeploy(service, p, record);
  return engine === 'custom' ? startCustomDeploy(service, p, record) : startProjectsDeploy(service, p, record);
}

/** The engine of the deployment a card names. A card that names nothing readable goes the Projects way, which refuses it. */
async function engineOf(service: DeployService, p: Proposal): Promise<Deployment['engine']> {
  const id = p.params.deployment_id;
  return typeof id === 'string' ? (await service.get(p.iam_id, id))?.engine : undefined;
}

/** The record once approved. Comments still open are closed, because no later version can answer them. */
function approvedOf(d: Deployment, time: string, model: string): Deployment {
  const comments = d.comments && closeOpen(d.comments, time);
  return { ...d, ...(comments ? { comments } : {}), state: 'deploying', approved: { sdd_version: latestOf(d).version, time, model } };
}

const closeOpen = (comments: Comment[], time: string): Comment[] =>
  comments.map((c): Comment => (c.status === 'open' ? { ...c, status: 'closed', closed: { time, reason: CLOSED_AT_APPROVAL } } : c));

const latestOf = (d: Deployment) => (d.sdd ?? []).reduce((m, x) => (x.version > m.version ? x : m), { version: 0, config_version: -1 });

/**
 * Approves a ROVS cluster. The same design and card checks as for Projects, then the plan is checked again against IBM
 * Cloud (the VPC deployment may have gone). Only the state is written: the steps that build the cluster are not started here.
 */
function startClusterDeploy(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  return guarded(
    service,
    p,
    record,
    async (d) => {
      const latest = latestOf(d);
      const stale =
        d.state !== 'validated' ||
        d.approved !== undefined ||
        latest.version === 0 ||
        latest.config_version !== d.config_version ||
        d.config_version !== p.params.config_version ||
        latest.version !== p.params.sdd_version;
      if (stale) return STALE_CARD;
      try {
        return await recheckCluster(service, d);
      } catch (e) {
        return text(e, 'The cluster could not be checked against IBM Cloud.');
      }
    },
    (d) => approvedOf(d, service.timestamp(), p.model),
    async () => undefined,
    (stored) => closeOpen(stored, service.timestamp()),
  );
}

/** Whether the outside changes a card names are exactly those the build stored: the same resources, each with the same group. */
function sameOutside(named: unknown, stored: OutsideResource[]): boolean {
  if (!Array.isArray(named)) return stored.length === 0;
  const key = (o: Record<string, unknown>): string => JSON.stringify([o.kind, o.crn, o.name, o.resource_group]);
  const want = outsideItems(stored).map(key).sort();
  const got = named.map((o) => key(o !== null && typeof o === 'object' ? (o as Record<string, unknown>) : {})).sort();
  return want.length === got.length && want.every((k, i) => k === got[i]);
}

/**
 * Approves a custom build. The same design and card checks as for a cluster, and the plan shown on the card must still be
 * there with no job running. Only the state is written: the steps re-plan against IBM Cloud and then build.
 */
function startCustomDeploy(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  return guarded(
    service,
    p,
    record,
    (d) => {
      const latest = latestOf(d);
      const stale =
        d.state !== 'validated' ||
        d.approved !== undefined ||
        latest.version === 0 ||
        latest.config_version !== d.config_version ||
        d.config_version !== p.params.config_version ||
        latest.version !== p.params.sdd_version ||
        !d.custom?.last_plan ||
        d.custom.job !== undefined;
      if (stale) return STALE_CARD;
      // Whatever the build touches outside its groups must be on the card, by name and with the group the app looked up.
      return sameOutside(p.params.outside_changes, d.custom!.outside) ? undefined : OUTSIDE_GROUP;
    },
    (d) => approvedOf(d, service.timestamp(), p.model),
    async () => undefined,
    (stored) => closeOpen(stored, service.timestamp()),
  );
}

function startProjectsDeploy(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  return guarded(
    service,
    p,
    record,
    async (d) => {
      const latest = latestOf(d);
      const stale =
        d.state !== 'validated' ||
        d.approved !== undefined ||
        latest.version === 0 ||
        latest.config_version !== d.config_version ||
        d.config_version !== p.params.config_version ||
        latest.version !== p.params.sdd_version ||
        // The card lists every input and signs a fingerprint of them: the inputs Projects holds must be the ones it showed.
        p.params.inputs_digest !== inputsDigest(d.inputs) ||
        !d.project_id ||
        !d.config_id;
      if (stale) return STALE_CARD;
      // The app's own record is not enough: Projects must hold the same validated version the card showed.
      try {
        const view = await service.projects.getConfig(d.project_id!, d.config_id!);
        const validatedAt = view.preview?.validated_version;
        if ((view.state !== 'validated' && view.state !== 'approved') || view.version !== p.params.config_version || (validatedAt !== undefined && validatedAt !== p.params.config_version)) return STALE_CARD;
      } catch (e) {
        return text(e, 'The deployment could not be read from IBM Cloud Projects.');
      }
      return undefined;
    },
    (d) => approvedOf(d, service.timestamp(), p.model),
    async (d) => {
      await service.projects.approve(d.project_id!, d.config_id!, `Approved in Account Assistant by ${p.iam_id}, SDD v${latestOf(d).version}`);
      await service.projects.deploy(d.project_id!, d.config_id!);
    },
  );
}

/**
 * Starts the removal of a deployment and everything it created. Runs with the user's own key.
 * A planned deployment that was never deployed is discarded instead: no undeploy, straight to the leftover check, which deletes the config.
 */
export async function startRemove(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  const stored = typeof p.params.deployment_id === 'string' ? await service.get(p.iam_id, p.params.deployment_id) : undefined;
  if (stored && nothingDeployed(stored)) return discardPlanning(service, p, record);
  const engine = stored?.engine;
  if (engine === 'custom') return startCustomRemove(service, p, record);
  return engine === 'cluster' ? startClusterRemove(service, p, record) : startProjectsRemove(service, p, record);
}

/**
 * Discards a build stuck in `planning`: nothing was deployed, so it ends as `removed` at once, with no call to Projects. The
 * resource groups it created stay listed, so the delete-groups card can then be offered for them.
 */
function discardPlanning(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  const ready = (d: Deployment): string | undefined => (p.params.planned !== true || !nothingDeployed(d) ? STALE_CARD : undefined);
  const next = (d: Deployment): Deployment => {
    const { pending_groups: _g, error: _e, note: _n, ...rest } = d;
    return { ...rest, state: 'removed', removed: service.timestamp() };
  };
  return guarded(service, p, record, ready, next, async () => undefined, true);
}

/** States a custom build can be removed from. A build still applying is removed once the job on its workspace has ended. */
const CUSTOM_REMOVABLE: Deployment['state'][] = ['deploying', 'deployed', 'deploy_failed', 'remove_failed'];

/**
 * Removes a custom build, or discards a planned one that was never approved. The state becomes `removing` and the steps take
 * over: they wait for any job on the workspace, destroy what the build made (nothing, for a planned one), check the joined
 * VPCs were left as they were, and delete the workspace.
 */
function startCustomRemove(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  const isPlanned = (d: Deployment) => PLANNED.includes(d.state) || d.state === 'validating';
  const ready = (d: Deployment): string | undefined => {
    // A discard card is only good for the same plan it was shown for, and a removal card never discards a planned build.
    if (p.params.planned === true && (!isPlanned(d) || d.config_version !== p.params.config_version)) return STALE_CARD;
    if (!d.custom) return `This deployment cannot be removed now (it is ${d.state}). Ask for a new card.`;
    if (isPlanned(d)) {
      if (p.params.planned !== true) return STALE_CARD;
      if (d.approved) return `This deployment cannot be removed now (it is ${d.state}). Ask for a new card.`;
      return undefined;
    }
    if (!CUSTOM_REMOVABLE.includes(d.state)) return `This deployment cannot be removed now (it is ${d.state}). Ask for a new card.`;
    return undefined;
  };
  const next = (d: Deployment): Deployment => {
    const { error: _e, note: _n, ...rest } = d;
    // A planned build keeps the lease a re-plan may hold: the steps wait for it, and the re-plan is refused once the state moves.
    const { lease, ...custom } = d.custom!;
    // A build that was ever applied is destroyed whatever its state, so it is never taken as planned.
    const planned = isPlanned(d) && !d.custom!.applied_once;
    return { ...rest, custom: { ...custom, ...(planned && lease ? { lease } : {}), removal: planned ? { planned: true as const } : {} }, state: 'removing', removing_since: service.timestamp() };
  };
  return guarded(service, p, record, ready, next, async () => undefined, false, (d) => saveClusterRemove(service, d, ready, next, (x) => customKey(x.custom)));
}

/** States a ROVS cluster can be removed from: the planned ones (discard) and the built or failed ones. */
const CLUSTER_REMOVABLE: Deployment['state'][] = ['validated', 'validation_failed', 'deploying', 'deployed', 'deploy_failed', 'remove_failed'];

/**
 * Removes a ROVS cluster deployment. When nothing was created it is removed at once; otherwise the state becomes
 * `removing` and the steps that delete what was created take over.
 */
function startClusterRemove(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  const created = (d: Deployment) => Object.values(d.progress ?? {}).some((v) => v !== undefined && v !== false);
  const ready = (d: Deployment): string | undefined => {
    if (d.state === 'validating') return WAIT_FOR_VALIDATION;
    if (p.params.planned === true && (!PLANNED.includes(d.state) || d.config_version !== p.params.config_version)) return STALE_CARD;
    if (!CLUSTER_REMOVABLE.includes(d.state) || (PLANNED.includes(d.state) && d.approved)) return `This deployment cannot be removed now (it is ${d.state}). Ask for a new card.`;
    return undefined;
  };
  const next = (d: Deployment): Deployment => {
    const { error: _e, note: _n, ...rest } = d;
    const now = service.timestamp();
    return created(d) ? { ...rest, state: 'removing', removing_since: now } : { ...rest, state: 'removed', removed: now };
  };
  return guarded(service, p, record, ready, next, async () => undefined, false, (d) => saveClusterRemove(service, d, ready, next));
}

function startProjectsRemove(service: DeployService, p: Proposal, record: Recorder): Promise<StartResult> {
  let discard = false;
  return guarded(
    service,
    p,
    record,
    async (d) => {
      if (!d.project_id || !d.config_id) return `This deployment cannot be removed now (it is ${d.state}). Ask for a new card.`;
      if (d.state === 'validating') return WAIT_FOR_VALIDATION;
      const inUse = await service.vpcInUse(d);
      if (inUse) return inUse;
      // A discard card said nothing was deployed. It is only good while that is still true of the same plan.
      if (p.params.planned === true && (!PLANNED.includes(d.state) || d.config_version !== p.params.config_version)) return STALE_CARD;
      if (!REMOVABLE.includes(d.state) && (!PLANNED.includes(d.state) || d.approved)) return `This deployment cannot be removed now (it is ${d.state}). Ask for a new card.`;
      try {
        const view = await service.projects.getConfig(d.project_id, d.config_id);
        if (JOB_RUNNING.has(view.state)) return `IBM Cloud Projects is still working on this deployment (${view.state}). Try again when it has finished.`;
        discard = !UNDEPLOYABLE.has(view.state);
      } catch (e) {
        // A config Projects no longer has is already gone: go on to the leftover check.
        if (e instanceof ProjectsError && e.status === 404) discard = true;
        else return text(e, 'The deployment could not be read from IBM Cloud Projects.');
      }
      return undefined;
    },
    (d) => {
      const { undeployed_at: _u, note: _n, error: _e, delete_failures: _f, ...rest } = d;
      const now = service.timestamp();
      return { ...rest, state: 'removing', removing_since: now, ...(discard ? { undeployed_at: now } : {}) };
    },
    async (d) => {
      if (!discard) return service.projects.undeploy(d.project_id!, d.config_id!);
      await service.refresh(d.iam_id, d.id);
    },
  );
}
