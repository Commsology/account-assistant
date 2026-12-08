import { inflight } from '../inflight.js';
import type { DeployService } from '../service.js';
import type { ClusterProgress, Deployment } from '../types.js';
import { createClusterBody, KsError } from './ks.js';
import { PlatformError } from './platform.js';
import { ROVS } from './rovs-values.js';
import { OUTSIDE_GROUP } from '../fence.js';

export const RETRY_NOTE = 'IBM did not answer; the app will try again.';
export const SLOW_NOTE = 'Taking longer than usual; bare metal may be short in this zone.';
const capacityText = (type: string, zone: string) => `IBM could not supply this bare metal server (${type} in ${zone}). Remove this deployment, then ask again with another zone or server type.`;

const SLOW_AFTER_MINUTES = 180;
const LEFTOVER_LIMIT_MINUTES = 15;

/** Raised inside a step to end the deployment in a failed state. */
class Fail extends Error {}
/** Raised inside a step when another server copy holds the lease or the state moved: nothing is written. */
class Skip extends Error {}
/** Raised when another copy moved the progress after this step read it: the step starts again from the newer record. */
class Restart extends Error {
  constructor(public readonly record: Deployment) {
    super('restart');
  }
}

const LEASE_MINUTES = 5;
const NEW_CLUSTER_GRACE_MINUTES = 15;
const DELETE_REPEAT_MINUTES = 30;
const ALREADY_ENABLED = /already (enabled|installed|exists)/i;
const ALREADY_DELETING = /already (being )?(deleted|deleting)|is being deleted|deletion (is )?in progress/i;
const BUCKET_LEFT = /bucket/i;
const NAME_TAKEN = /already exists|already in use|name (is )?taken/i;

/** The progress without its lease, as a string that does not depend on key order. */
export function progressKey(p: ClusterProgress | undefined): string {
  const { lease: _l, ...rest } = p ?? {};
  return JSON.stringify(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)));
}
const isRetryable = (e: unknown): boolean => (e instanceof KsError || e instanceof PlatformError) && (e.status === 0 || e.status >= 500 || e.status === 429);

/** A cluster created a moment ago may not be listed yet. */
const listingMayLag = (p: ClusterProgress, now: string): boolean => minutesSince(now, p.cluster_created_at) < NEW_CLUSTER_GRACE_MINUTES;

const minutesSince = (now: string, t: string | undefined): number => {
  const then = t ? Date.parse(t) : NaN;
  return Number.isNaN(then) ? Infinity : (Date.parse(now) - then) / 60_000;
};

/**
 * Moves a ROVS cluster deployment one step: building while `deploying`, deleting while `removing`.
 * At most one IBM write call per step (tagging makes two), then the record is saved. Safe to call again at any point,
 * and from several server copies: a copy that finds the state moved writes nothing.
 */
export async function stepCluster(service: DeployService, iamId: string, id: string): Promise<Deployment> {
  const d = await service.get(iamId, id);
  if (!d) throw new Error(`No deployment ${id} was found.`);
  if (d.engine !== 'cluster' || (d.state !== 'deploying' && d.state !== 'removing')) return d;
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
  const deps = service.clusterDeps();
  if (!deps) return d;
  const building = d.state === 'deploying';
  const now = service.timestamp();
  try {
    const rgId = await deps.platform.groupId(d.resource_group);
    if (!rgId) throw new Fail(`The resource group ${d.resource_group} was not found.`);
    const next: Deployment = { ...d, progress: { ...(d.progress ?? {}) } };
    delete next.progress!.lease;
    if (next.note === RETRY_NOTE) delete next.note;

    /** Takes the step lease before an IBM write; throws Skip when another copy holds it or wins it. */
    const mark = async () => {
      const cur = await service.get(d.iam_id, d.id);
      if (!cur || cur.state !== d.state) throw new Skip();
      if (heldByOther(cur, service.stepOwner, now)) throw new Skip();
      if (progressKey(cur.progress) !== progressKey(d.progress)) throw new Restart(cur);
      const lease = { owner: service.stepOwner, until: new Date(Date.parse(now) + LEASE_MINUTES * 60_000).toISOString() };
      const saved = await service.persist({ ...next, progress: { ...cur.progress, ...next.progress, lease } }, d.state);
      if (saved.state !== d.state || saved.progress?.lease?.owner !== service.stepOwner) throw new Skip();
      await service.stepSettle();
      const again = await service.get(d.iam_id, d.id);
      if (!again || again.state !== d.state || again.progress?.lease?.owner !== service.stepOwner) throw new Skip();
      if (progressKey(again.progress) !== progressKey(d.progress)) throw new Restart(again);
    };
    /** An IBM write call: a refusal (4xx) fails the deployment with IBM's message; anything else is left to retry. */
    const write = async <T>(call: () => Promise<T>): Promise<T> => {
      try {
        return await call();
      } catch (e) {
        if ((e instanceof KsError || e instanceof PlatformError) && !isRetryable(e)) throw new Fail(e.message);
        throw e;
      }
    };
    const ctl: Ctl = { deps, rgId, mark, write, now };
    if (building) await build(service, next, ctl);
    else await remove(next, ctl);
    const cur = await service.get(d.iam_id, d.id);
    if (cur && cur.state === d.state && heldByOther(cur, service.stepOwner, now)) return cur;
    const saved = await service.persist(next, d.state);
    return building ? await keepCreatedCluster(service, next, saved, now) : saved;
  } catch (e) {
    if (e instanceof Restart) return restarts < 2 ? run(service, e.record, restarts + 1) : e.record;
    if (e instanceof Skip) return (await service.get(d.iam_id, d.id)) ?? d;
    const next: Deployment = { ...d };
    if (e instanceof Fail) {
      next.state = building ? 'deploy_failed' : 'remove_failed';
      next.error = e.message;
      delete next.note;
    } else if (e instanceof KsError || e instanceof PlatformError) {
      next.note = RETRY_NOTE;
      // The time a create was sent must survive a lost answer: a removal relies on it.
      const sent = (await service.get(d.iam_id, d.id))?.progress?.cluster_create_sent_at;
      if (sent && !d.progress?.cluster_create_sent_at) next.progress = { ...(d.progress ?? {}), cluster_create_sent_at: sent };
    } else {
      throw e;
    }
    return service.persist(next, d.state);
  }
}

/**
 * A cancel can save `removed` (or `removing` without the cluster id) while the create call is in flight. The cluster
 * then exists, so the stored record must be `removing` and carry its id; a removed record must never hide a live cluster.
 * The save is state-checked against the state just read, and tried twice.
 */
async function keepCreatedCluster(service: DeployService, built: Deployment, saved: Deployment, now: string): Promise<Deployment> {
  const id = built.progress?.cluster_id;
  let stored = saved;
  for (let attempt = 0; id && attempt < 2; attempt++) {
    const hides = stored.state === 'removed' || (stored.state === 'removing' && !stored.progress?.cluster_id);
    if (!hides) return stored;
    const { removed: _r, ...rest } = stored;
    const { lease: _l, ...progress } = stored.progress ?? {};
    const sent = progress.cluster_create_sent_at ?? built.progress?.cluster_create_sent_at;
    const merged: Deployment = {
      ...rest, state: 'removing', removing_since: stored.removing_since ?? now,
      progress: { ...progress, cluster_id: id, ...(built.progress?.cluster_crn ? { cluster_crn: built.progress.cluster_crn } : {}), ...(built.progress?.cluster_created_at ? { cluster_created_at: built.progress.cluster_created_at } : {}), ...(sent ? { cluster_create_sent_at: sent } : {}) },
    };
    stored = await service.persist(merged, stored.state);
  }
  return stored;
}

const heldByOther = (d: Deployment, owner: string, now: string): boolean => {
  const l = d.progress?.lease;
  return !!l && l.owner !== owner && Date.parse(l.until) > Date.parse(now);
};

type Ctl = { deps: NonNullable<ReturnType<DeployService['clusterDeps']>>; rgId: string; mark(): Promise<void>; write<T>(call: () => Promise<T>): Promise<T>; now: string };

async function build(service: DeployService, d: Deployment, { deps, rgId, mark, write, now }: Ctl): Promise<void> {
  const spec = d.cluster!;
  const p: ClusterProgress = d.progress!;
  const storageName = `aa-${d.id}-registry`;

  if (!p.cos_crn) {
    const found = await deps.platform.findInstanceByName(storageName, rgId);
    if (found) {
      p.cos_crn = found.crn;
      p.cos_guid = found.guid;
    } else {
      await mark();
      const again = await deps.platform.findInstanceByName(storageName, rgId);
      if (again) {
        p.cos_crn = again.crn;
        p.cos_guid = again.guid;
      } else {
        const made = await write(() => deps.platform.createCos(storageName, rgId));
        p.cos_crn = made.crn;
        p.cos_guid = made.guid;
      }
      return;
    }
  }

  if (!p.cluster_id) {
    const found = await deps.ks.findClusterByName(spec.cluster_name, rgId);
    if (found) {
      p.cluster_id = found.id;
    } else {
      p.cluster_create_sent_at = now;
      await mark();
      const again = await deps.ks.findClusterByName(spec.cluster_name, rgId);
      if (again) {
        p.cluster_id = again.id;
      } else {
        try {
          p.cluster_id = (await deps.ks.createCluster(createClusterBody(spec, p.cos_crn), rgId)).id;
          p.cluster_created_at = now;
        } catch (e) {
          // A refusal saying the name is taken means a copy of this server already made it.
          const taken = e instanceof KsError && (e.status === 409 || (e.status === 400 && NAME_TAKEN.test(e.message)));
          const existing = taken ? await deps.ks.findClusterByName(spec.cluster_name, rgId) : undefined;
          if (!existing) throw e instanceof KsError && !isRetryable(e) ? new Fail(e.message) : e;
          p.cluster_id = existing.id;
        }
      }
      return;
    }
  }

  if (!p.tagged && !p.tag_error) {
    const c = await deps.ks.getCluster(p.cluster_id, rgId);
    if (!c) {
      if (listingMayLag(p, now)) return;
      throw new Fail('The cluster no longer exists in IBM Cloud.');
    }
    p.cluster_crn = c.crn;
    const tag = `aa-deployment:${d.id}`;
    await mark();
    try {
      await deps.platform.attachTag(c.crn, tag);
      await deps.platform.attachTag(p.cos_crn, tag);
      p.tagged = true;
    } catch (e) {
      if (isRetryable(e)) throw e;
      p.tag_error = e instanceof Error ? e.message : 'The tags could not be attached.';
    }
    return;
  }

  const cluster = await deps.ks.getCluster(p.cluster_id, rgId);
  if (!cluster) {
    if (listingMayLag(p, now)) return;
    throw new Fail('The cluster no longer exists in IBM Cloud.');
  }
  const workers = await deps.ks.workers(p.cluster_id, rgId);
  const bad = workers.find((w) => (ROVS.failedWorkerStates as readonly string[]).includes(w.state) || ROVS.capacityPattern.test(w.message));
  if (bad) throw new Fail(capacityText(bad.flavor || spec.flavor, bad.zone));

  const storageAddon = ROVS.addons[spec.storage];
  if (cluster.masterState === ROVS.ready.masterState && !p.addon_enabled) {
    // A save lost after the enable leaves the add-on on the cluster but not in the record: read before writing.
    if ((await deps.ks.addons(p.cluster_id, rgId)).some((a) => a.name === storageAddon)) {
      p.addon_enabled = true;
      return;
    }
    await mark();
    const version = spec.storage === 'odf' ? ROVS.odfAddonVersion(spec.version) : ROVS.vpcFileAddonVersion;
    try {
      await write(() => deps.ks.enableAddon(p.cluster_id!, storageAddon, version, rgId));
    } catch (e) {
      if (!(e instanceof Fail && ALREADY_ENABLED.test(e.message))) throw e;
    }
    p.addon_enabled = true;
    return;
  }

  const addons = await deps.ks.addons(p.cluster_id, rgId);
  const healthy = (name: string) => addons.some((a) => a.name === name && a.health === ROVS.ready.addonHealth);
  const ready =
    cluster.state === ROVS.ready.clusterState &&
    cluster.masterState === ROVS.ready.masterState &&
    workers.length > 0 &&
    workers.every((w) => w.health === ROVS.ready.workerHealth) &&
    healthy(ROVS.addons.virtualization) &&
    healthy(storageAddon);
  if (ready) {
    d.state = 'deployed';
    delete d.note;
    delete d.error;
    const first = await service.clusterAsBuilt(d);
    if (!d.as_built?.length) await service.markBuilt(d, first);
    d.as_built = [...(d.as_built ?? []), first];
    return;
  }
  if (minutesSince(now, d.approved?.time) > SLOW_AFTER_MINUTES && d.note !== SLOW_NOTE) d.note = SLOW_NOTE;
}

async function remove(d: Deployment, { deps, rgId, mark, write, now }: Ctl): Promise<void> {
  const p: ClusterProgress = d.progress!;
  if (!d.removing_since) d.removing_since = now;

  if (!p.cluster_gone) {
    if (!p.cluster_id) {
      // A create whose answer was lost may still have made a cluster.
      const found = await deps.ks.findClusterByName(d.cluster!.cluster_name, rgId);
      if (found) p.cluster_id = found.id;
      else if (minutesSince(now, p.cluster_create_sent_at) < LEFTOVER_LIMIT_MINUTES || (p.cluster_create_sent_at && minutesSince(now, d.removing_since) < LEFTOVER_LIMIT_MINUTES)) {
        d.note = 'Waiting to confirm that no cluster was made.';
        return;
      } else {
        p.cluster_gone = true;
        delete d.note;
      }
    } else {
      const cluster = await deps.ks.getCluster(p.cluster_id, rgId);
      if (!cluster) {
        p.cluster_gone = true;
      } else {
        // The id comes from the record. The cluster is deleted only when IBM Cloud says it is in the build's own group.
        if (cluster.resource_group_id !== rgId) throw new Fail(`${OUTSIDE_GROUP} The cluster ${cluster.name || p.cluster_id} is not in ${d.resource_group}, so it was not deleted.`);
        // IBM takes a while to delete a cluster: the delete is sent once, then only polled, and sent again only after a long wait.
        if (minutesSince(now, p.cluster_delete_sent_at) < DELETE_REPEAT_MINUTES) return;
        await mark();
        try {
          await write(() => deps.ks.deleteCluster(p.cluster_id!, rgId));
        } catch (e) {
          if (!(e instanceof Fail && ALREADY_DELETING.test(e.message))) throw e;
        }
        p.cluster_delete_sent_at = now;
        return;
      }
    }
    if (!p.cluster_gone) return;
  }

  if (!p.cos_gone) {
    if (!p.cos_guid) {
      const found = await deps.platform.findInstanceByName(`aa-${d.id}-registry`, rgId);
      if (!found) p.cos_gone = true;
      else {
        p.cos_crn = found.crn;
        p.cos_guid = found.guid;
      }
    }
    if (p.cos_guid && !p.cos_gone) {
      const cos = await deps.platform.getCos(p.cos_guid);
      // Already deleted (IBM keeps it as pending_reclamation for about 7 days): nothing to send.
      if (!cos || cos.state === 'removed' || cos.state === 'pending_reclamation') {
        p.cos_gone = true;
        return;
      }
      if (cos.resource_group_id !== rgId) {
        throw new Fail(`${OUTSIDE_GROUP} The storage instance ${p.cos_guid} is not in ${d.resource_group}, so it was not deleted.`);
      }
      await mark();
      // IBM refuses to delete an instance that still has a bucket: wait and try again.
      await write(async () => {
        try {
          await deps.platform.deleteCos(p.cos_guid!);
        } catch (e) {
          if (e instanceof PlatformError && BUCKET_LEFT.test(e.message)) throw new PlatformError(0, e.message);
          throw e;
        }
      });
      const left = await deps.platform.getCos(p.cos_guid);
      // IBM keeps a deleted instance as pending_reclamation for about 7 days.
      if (!left || left.state === 'removed' || left.state === 'pending_reclamation') p.cos_gone = true;
      return;
    }
    if (!p.cos_gone) return;
  }

  let found;
  try {
    if (!deps.search || !d.account_id) throw new Error('no search');
    found = await deps.search.byTag(d.account_id, d.id);
  } catch {
    d.note = 'Waiting to confirm that nothing is left.';
    return;
  }
  if (found.length === 0) {
    d.state = 'removed';
    d.removed = now;
    delete d.note;
    delete d.error;
    return;
  }
  if (minutesSince(now, d.removing_since) >= LEFTOVER_LIMIT_MINUTES) {
    d.state = 'remove_failed';
    d.error = `These are still there: ${found.map((f) => f.crn).join(', ')}.`;
    delete d.note;
  } else {
    d.note = 'Waiting for IBM Cloud to finish removing everything.';
  }
}
