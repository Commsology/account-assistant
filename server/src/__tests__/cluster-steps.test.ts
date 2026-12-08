import { OUTSIDE_GROUP } from '../deploy/fence.js';
import { describe, expect, it, vi } from 'vitest';
import { DeployService } from '../deploy/service.js';
import { startRemove } from '../deploy/actions.js';
import { stepCluster, RETRY_NOTE, SLOW_NOTE } from '../deploy/cluster/steps.js';
import { KsError } from '../deploy/cluster/ks.js';
import { PlatformError } from '../deploy/cluster/platform.js';
import { inflight } from '../deploy/inflight.js';
import { createMemoryStore } from '../store/memory.js';
import type { Deployment } from '../deploy/types.js';

const NOW = new Date('2026-11-02T10:00:00.000Z');
const CAPACITY = 'IBM could not supply this bare metal server (mx3d.metal.16x128 in eu-de-2). Remove this deployment, then ask again with another zone or server type.';

const base = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd1', iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'rovs:cluster', flavor: 'rovs', locator: '', name: 'My ROVS', region: 'eu-de', resource_group: 'aa-deploy', inputs: {},
  state: 'deploying', engine: 'cluster', config_version: 1, approved: { sdd_version: 1, time: '2026-11-02T09:30:00.000Z', model: 'claude' },
  cluster: { vpc_deployment_id: 'v1', vpc_id: 'vpc1', vpc_crn: 'crn:vpc', zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'a', cidr: '10.1.0.0/24' }, { zone: 'eu-de-2', subnet_id: 's2', subnet_name: 'b', cidr: '10.2.0.0/24' }], flavor: 'mx3d.metal.16x128', workers_per_zone: 3, version: '4.21', storage: 'odf', cluster_name: 'my-rovs' },
  progress: {},
  ...over,
});
const cl = (over: Record<string, string> = {}) => ({ id: 'k1', name: 'my-rovs', crn: 'crn:cluster', state: 'normal', masterState: 'deployed', version: '4.21', offering: 'openshift-vs', resource_group_id: 'rg-id', ...over });
const wk = (over: Record<string, string> = {}) => ({ id: 'w', flavor: 'mx3d.metal.16x128', zone: 'eu-de-1', state: 'deployed', health: 'normal', message: '', ...over });
const addons = [{ name: 'openshift-virtualization', version: '1', health: 'normal' }, { name: 'openshift-data-foundation', version: '4.21.0', health: 'normal' }];

async function setup(d: Deployment, o: { now?: Date; byTag?: () => Promise<unknown[]>; settle?: () => Promise<void> } = {}) {
  const store = createMemoryStore();
  await store.putDeployment(d);
  const ks = {
    flavors: vi.fn(), versions: vi.fn(), defaultVersion: vi.fn(),
    findClusterByName: vi.fn(async () => undefined as unknown),
    createCluster: vi.fn(async () => ({ id: 'k1' })),
    getCluster: vi.fn(async () => cl() as unknown),
    workers: vi.fn(async () => [wk()] as unknown[]),
    addons: vi.fn(async () => addons),
    enableAddon: vi.fn(async () => undefined),
    deleteCluster: vi.fn(async () => undefined),
  };
  const platform = {
    groupId: vi.fn(async () => 'rg-id'),
    createCos: vi.fn(async () => ({ crn: 'crn:cos', guid: 'g1' })),
    findInstanceByName: vi.fn(async () => undefined as unknown),
    deleteCos: vi.fn(async () => undefined),
    getCos: vi.fn(async () => ({ state: 'active', resource_group_id: 'rg-id' }) as unknown),
    attachTag: vi.fn(async () => undefined),
  };
  const search = { byTag: vi.fn(o.byTag ?? (async () => [])) };
  const make = (owner: string, settle?: () => Promise<void>) => new DeployService({ appAccount: 'acct', 
    projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store,
    vpc: {} as never, ks: ks as never, platform: platform as never, search: search as never,
    corpus: { ready: async () => undefined, get: () => undefined }, now: () => o.now ?? NOW, leaseOwner: owner, stepSettle: settle ?? (async () => undefined),
  });
  const svc = make('copy-a', o.settle);
  const stored = async () => (await store.getDeployment('u1', 'd1'))!;
  return { svc, make, ks, platform, search, store, stored, step: () => stepCluster(svc, 'u1', 'd1') };
}

describe('building', () => {
  it('step 1: creates the storage instance and saves its CRN and GUID', async () => {
    const s = await setup(base());
    const d = await s.step();
    expect(s.platform.findInstanceByName).toHaveBeenCalledWith('aa-d1-registry', 'rg-id');
    expect(s.platform.createCos).toHaveBeenCalledWith('aa-d1-registry', 'rg-id');
    expect(d.progress).toMatchObject({ cos_crn: 'crn:cos', cos_guid: 'g1' });
    expect(s.ks.createCluster).not.toHaveBeenCalled();
    expect((await s.stored()).progress?.cos_guid).toBe('g1');
  });
  it('a second createCos is never made when findInstanceByName finds the instance', async () => {
    const s = await setup(base());
    s.platform.findInstanceByName.mockResolvedValue({ crn: 'crn:cos', guid: 'g1' });
    await s.step();
    expect(s.platform.createCos).not.toHaveBeenCalled();
    expect((await s.stored()).progress?.cos_crn).toBe('crn:cos');
  });
  it('step 2: creates the cluster and saves its id', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    const d = await s.step();
    expect(s.ks.createCluster).toHaveBeenCalledOnce();
    expect(s.ks.createCluster.mock.calls[0]).toMatchObject([{ name: 'my-rovs', cosInstanceCRN: 'crn:cos' }, 'rg-id']);
    expect(d.progress?.cluster_id).toBe('k1');
  });
  it('a second createCluster is never made when findClusterByName finds it', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    s.ks.findClusterByName.mockResolvedValue(cl());
    await s.step();
    expect(s.ks.createCluster).not.toHaveBeenCalled();
    expect((await s.stored()).progress?.cluster_id).toBe('k1');
  });
  it('step 3: tags the cluster and the storage instance', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1' } }));
    const d = await s.step();
    expect(s.platform.attachTag).toHaveBeenCalledWith('crn:cluster', 'aa-deployment:d1');
    expect(s.platform.attachTag).toHaveBeenCalledWith('crn:cos', 'aa-deployment:d1');
    expect(d.progress).toMatchObject({ tagged: true, cluster_crn: 'crn:cluster' });
    expect(d.state).toBe('deploying');
  });
  it('step 3: a tag failure is saved as tag_error and the build goes on', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1' } }));
    s.platform.attachTag.mockRejectedValue(new PlatformError(400, 'bad tag'));
    const d = await s.step();
    expect(d.progress?.tag_error).toBe('bad tag');
    expect(d.progress?.tagged).toBeUndefined();
    expect(d.state).toBe('deploying');
    await s.step();
    expect(s.platform.attachTag).toHaveBeenCalledTimes(1);
  });
  const tagged = { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', tagged: true };
  it('step 4: cluster gone during build gives deploy_failed', async () => {
    const s = await setup(base({ progress: tagged }));
    s.ks.getCluster.mockResolvedValue(undefined);
    const d = await s.step();
    expect(d).toMatchObject({ state: 'deploy_failed', error: 'The cluster no longer exists in IBM Cloud.' });
  });
  it('capacity: a provision_failed worker in eu-de-2 gives deploy_failed with the exact Capacity text', async () => {
    const s = await setup(base({ progress: tagged }));
    s.ks.workers.mockResolvedValue([wk(), wk({ zone: 'eu-de-2', state: 'provision_failed' })]);
    const d = await s.step();
    expect(d).toMatchObject({ state: 'deploy_failed', error: CAPACITY });
  });
  it('capacity: a worker message about capacity also fails the build', async () => {
    const s = await setup(base({ progress: tagged }));
    s.ks.workers.mockResolvedValue([wk({ zone: 'eu-de-2', state: 'provisioning', message: 'Insufficient capacity' })]);
    expect((await s.step()).error).toBe(CAPACITY);
  });
  it('step 5: enables the storage add-on once the master is deployed', async () => {
    const s = await setup(base({ progress: tagged }));
    s.ks.addons.mockResolvedValue([addons[0]]);
    const d = await s.step();
    expect(s.ks.enableAddon).toHaveBeenCalledWith('k1', 'openshift-data-foundation', '4.21.0', 'rg-id');
    expect(d.progress?.addon_enabled).toBe(true);
    await s.step();
    expect(s.ks.enableAddon).toHaveBeenCalledTimes(1);
  });
  it('step 5: vpc-file storage enables the file driver', async () => {
    const d0 = base({ progress: tagged });
    d0.cluster!.storage = 'vpc-file';
    const s = await setup(d0);
    s.ks.addons.mockResolvedValue([addons[0]]);
    await s.step();
    expect(s.ks.enableAddon).toHaveBeenCalledWith('k1', 'vpc-file-csi-driver', '2.0', 'rg-id');
  });
  it('step 6: everything normal gives deployed with a first as-built', async () => {
    const s = await setup(base({ progress: { ...tagged, addon_enabled: true }, note: SLOW_NOTE }));
    const d = await s.step();
    expect(d.state).toBe('deployed');
    expect(d.note).toBeUndefined();
    expect(d.as_built).toHaveLength(1);
    expect(d.as_built![0].resources.map((r) => r.name)).toEqual(['my-rovs', 'aa-d1-registry']);
    expect(await s.store.listEntryMarks()).toEqual([{ entry_id: 'rovs:cluster', date: '2026-11-02', deployment_id: 'd1' }]);
    await s.step();
    expect(await s.store.listEntryMarks()).toHaveLength(1);
  });
  it('step 6: a worker that is not normal keeps it deploying', async () => {
    const s = await setup(base({ progress: { ...tagged, addon_enabled: true } }));
    s.ks.workers.mockResolvedValue([wk({ health: 'warning' })]);
    expect((await s.step()).state).toBe('deploying');
  });
  it('step 6: a storage add-on that is not normal keeps it deploying', async () => {
    const s = await setup(base({ progress: { ...tagged, addon_enabled: true } }));
    s.ks.addons.mockResolvedValue([addons[0], { ...addons[1], health: 'pending' }]);
    expect((await s.step()).state).toBe('deploying');
  });
  it('slow note after 3 hours, only once', async () => {
    const d0 = base({ progress: { ...tagged, addon_enabled: true }, approved: { sdd_version: 1, time: '2026-11-02T06:59:00.000Z', model: 'c' } });
    const s = await setup(d0);
    s.ks.workers.mockResolvedValue([wk({ health: 'warning' })]);
    expect((await s.step()).note).toBe(SLOW_NOTE);
    const store = await s.stored();
    await s.step();
    expect((await s.stored()).note).toBe(SLOW_NOTE);
    expect(store.state).toBe('deploying');
  });
  it('no slow note before 3 hours', async () => {
    const s = await setup(base({ progress: { ...tagged, addon_enabled: true } }));
    s.ks.workers.mockResolvedValue([wk({ health: 'warning' })]);
    expect((await s.step()).note).toBeUndefined();
  });
  it('two concurrent stepCluster calls make one createCluster call', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    const [a, b] = await Promise.all([s.step(), s.step()]);
    expect(s.ks.createCluster).toHaveBeenCalledOnce();
    expect(a.progress?.cluster_id ?? b.progress?.cluster_id).toBe('k1');
  });
  it('a copy that finds the state moved to removing only adds the new cluster id', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    s.ks.createCluster.mockImplementation(async () => {
      await s.store.putDeployment({ ...(await s.stored()), state: 'removing' });
      return { id: 'k1' };
    });
    const d = await s.step();
    expect(d.state).toBe('removing');
    expect((await s.stored()).progress?.cluster_id).toBe('k1');
  });
  it('a 503 leaves the state and sets the retry note, which the next good step clears', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    s.ks.findClusterByName.mockRejectedValueOnce(new KsError(503, 'down'));
    const d = await s.step();
    expect(d).toMatchObject({ state: 'deploying', note: RETRY_NOTE });
    expect(RETRY_NOTE).toBe('IBM did not answer; the app will try again.');
    expect((await s.step()).note).toBeUndefined();
  });
  it('a network error on a write leaves the state and sets the retry note', async () => {
    const s = await setup(base());
    s.platform.createCos.mockRejectedValue(new PlatformError(0, 'IBM Cloud could not be reached.'));
    expect(await s.step()).toMatchObject({ state: 'deploying', note: RETRY_NOTE });
  });
  it("a 400 on createCluster gives deploy_failed with IBM's message", async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    s.ks.createCluster.mockRejectedValue(new KsError(400, 'IBM Cloud Kubernetes Service failed with status 400: bad zone'));
    expect(await s.step()).toMatchObject({ state: 'deploy_failed', error: 'IBM Cloud Kubernetes Service failed with status 400: bad zone' });
  });
  it('does nothing to a deployment in another state', async () => {
    const s = await setup(base({ state: 'deployed' }));
    await s.step();
    expect(s.platform.groupId).not.toHaveBeenCalled();
  });
  it('refresh() runs the step for a deploying cluster', async () => {
    const s = await setup(base());
    expect((await s.svc.refresh('u1', 'd1')).progress?.cos_guid).toBe('g1');
  });
});

describe('removing', () => {
  const removing = (over: Partial<Deployment> = {}) => base({ state: 'removing', removing_since: '2026-11-02T09:50:00.000Z', progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1' }, ...over });
  it('step 1: deletes the cluster while it still reads present', async () => {
    const s = await setup(removing());
    const d = await s.step();
    expect(s.ks.deleteCluster).toHaveBeenCalledWith('k1', 'rg-id');
    expect(d.progress?.cluster_gone).toBeUndefined();
    expect(s.platform.deleteCos).not.toHaveBeenCalled();
  });
  it('does not delete a cluster that IBM Cloud says is in another group, and fails the removal saying so', async () => {
    const s = await setup(removing());
    s.ks.getCluster.mockResolvedValue(cl({ resource_group_id: 'rg-other' }));
    const d = await s.step();
    expect(s.ks.deleteCluster).not.toHaveBeenCalled();
    expect(d).toMatchObject({ state: 'remove_failed', error: `${OUTSIDE_GROUP} The cluster my-rovs is not in aa-deploy, so it was not deleted.` });
  });
  it('does not delete a storage instance that IBM Cloud says is in another group', async () => {
    const s = await setup(removing({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', cluster_gone: true } }));
    s.platform.getCos.mockResolvedValue({ state: 'active', resource_group_id: 'rg-other' });
    const d = await s.step();
    expect(s.platform.deleteCos).not.toHaveBeenCalled();
    expect(d).toMatchObject({ state: 'remove_failed', error: `${OUTSIDE_GROUP} The storage instance g1 is not in aa-deploy, so it was not deleted.` });
  });
  it('cluster already gone: marks it and does not delete', async () => {
    const s = await setup(removing());
    s.ks.getCluster.mockResolvedValue(undefined);
    const d = await s.step();
    expect(s.ks.deleteCluster).not.toHaveBeenCalled();
    expect(d.progress?.cluster_gone).toBe(true);
  });
  it('step 2: deletes the storage instance and marks it gone when it reads removed', async () => {
    const s = await setup(removing({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', cluster_gone: true } }));
    // Present before the delete, removed after it.
    s.platform.getCos.mockResolvedValueOnce({ state: 'active', resource_group_id: 'rg-id' }).mockResolvedValue({ state: 'removed' });
    const d = await s.step();
    expect(s.platform.deleteCos).toHaveBeenCalledWith('g1');
    expect(d.progress?.cos_gone).toBe(true);
  });
  it('step 2: storage still present is not marked gone', async () => {
    const s = await setup(removing({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', cluster_gone: true } }));
    expect((await s.step()).progress?.cos_gone).toBeUndefined();
  });
  const bothGone = { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', cluster_gone: true, cos_gone: true };
  it('step 3: an empty tag search gives removed', async () => {
    const s = await setup(removing({ progress: bothGone }));
    const d = await s.step();
    expect(s.search.byTag).toHaveBeenCalledWith('acct', 'd1');
    expect(d).toMatchObject({ state: 'removed', removed: NOW.toISOString() });
  });
  it('step 3: a leftover waits, then after 15 minutes gives remove_failed naming it', async () => {
    const left = [{ crn: 'crn:left', name: 'x' }];
    const s = await setup(removing({ progress: bothGone, removing_since: '2026-11-02T09:50:00.000Z' }), { byTag: async () => left });
    expect((await s.step()).state).toBe('removing');
    const late = await setup(removing({ progress: bothGone, removing_since: '2026-11-02T09:40:00.000Z' }), { byTag: async () => left });
    const d = await late.step();
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('crn:left');
  });
  it('search unreadable waits', async () => {
    const s = await setup(removing({ progress: bothGone, removing_since: '2026-11-02T08:00:00.000Z' }), { byTag: async () => { throw new Error('x'); } });
    expect(await s.step()).toMatchObject({ state: 'removing' });
  });
  it('a 503 leaves the state and sets the retry note', async () => {
    const s = await setup(removing());
    s.ks.deleteCluster.mockRejectedValue(new KsError(503, 'down'));
    expect(await s.step()).toMatchObject({ state: 'removing', note: RETRY_NOTE });
  });
  it("a 403 on deleteCluster gives remove_failed with IBM's message", async () => {
    const s = await setup(removing());
    s.ks.deleteCluster.mockRejectedValue(new KsError(403, 'not allowed'));
    expect(await s.step()).toMatchObject({ state: 'remove_failed', error: 'not allowed' });
  });
  it('refresh() runs the step for a removing cluster', async () => {
    const s = await setup(removing());
    await s.svc.refresh('u1', 'd1');
    expect(s.ks.deleteCluster).toHaveBeenCalledOnce();
  });
});

describe('leases and races', () => {
  const afterCos = { cos_crn: 'crn:cos', cos_guid: 'g1' };
  it('two copies racing: only one createCluster', async () => {
    const s = await setup(base({ progress: afterCos }));
    const b = s.make('copy-b');
    const s2 = { step: () => stepCluster(b, 'u1', 'd1') };
    // While copy A waits after taking its lease, copy B (another process) takes a step.
    const a = s.make('copy-a', async () => {
      inflight.delete('u1/d1');
      await s2.step();
    });
    await stepCluster(a, 'u1', 'd1');
    expect(s.ks.createCluster).toHaveBeenCalledOnce();
    expect((await s.stored()).progress?.cluster_id).toBe('k1');
    expect((await s.stored()).progress?.lease).toBeUndefined();
  });
  it('a copy that loses the lease check writes nothing', async () => {
    const s = await setup(base({ progress: afterCos }));
    const a = s.make('copy-a', async () => {
      const cur = await s.stored();
      await s.store.putDeployment({ ...cur, progress: { ...cur.progress, lease: { owner: 'copy-b', until: '2026-11-02T10:04:00.000Z' } } });
    });
    await stepCluster(a, 'u1', 'd1');
    expect(s.ks.createCluster).not.toHaveBeenCalled();
    expect((await s.stored()).progress?.lease?.owner).toBe('copy-b');
  });
  it("another copy's unexpired lease stops a write", async () => {
    const s = await setup(base({ progress: { ...afterCos, lease: { owner: 'copy-b', until: '2026-11-02T10:03:00.000Z' } } }));
    await s.step();
    expect(s.ks.createCluster).not.toHaveBeenCalled();
    expect((await s.stored()).progress?.lease?.owner).toBe('copy-b');
  });
  it('expired lease from a dead copy is taken over', async () => {
    const s = await setup(base({ progress: { ...afterCos, lease: { owner: 'copy-b', until: '2026-11-02T09:59:00.000Z' } } }));
    await s.step();
    expect(s.ks.createCluster).toHaveBeenCalledOnce();
    expect((await s.stored()).progress?.lease).toBeUndefined();
  });
  it('our own unexpired lease never blocks us', async () => {
    const s = await setup(base({ progress: { ...afterCos, lease: { owner: 'copy-a', until: '2026-11-02T10:03:00.000Z' } } }));
    await s.step();
    expect(s.ks.createCluster).toHaveBeenCalledOnce();
  });
  it('the find runs again just before createCluster and createCos', async () => {
    const s = await setup(base({ progress: afterCos }));
    s.ks.findClusterByName.mockResolvedValueOnce(undefined).mockResolvedValueOnce(cl());
    await s.step();
    expect(s.ks.createCluster).not.toHaveBeenCalled();
    expect((await s.stored()).progress?.cluster_id).toBe('k1');
    const t = await setup(base());
    t.platform.findInstanceByName.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ crn: 'crn:cos', guid: 'g1' });
    await t.step();
    expect(t.platform.createCos).not.toHaveBeenCalled();
  });
  it('name-exists refusal continues with the existing cluster', async () => {
    for (const err of [new KsError(409, 'conflict'), new KsError(400, 'IBM Cloud Kubernetes Service failed with status 400: A cluster with the name my-rovs already exists')]) {
      const s = await setup(base({ progress: afterCos }));
      s.ks.findClusterByName.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValue(cl());
      s.ks.createCluster.mockRejectedValue(err);
      const d = await s.step();
      expect(d).toMatchObject({ state: 'deploying', progress: { cluster_id: 'k1' } });
    }
  });
});

describe('cancel racing a step', () => {
  const card = () => ({ id: 'p-1', model: 'claude', kind: 'remove_deployment', resource_id: 'd1', resource_crn: '', resource_name: 'My ROVS', region: 'eu-de', account_id: 'acct', iam_id: 'u1', params: { deployment_id: 'd1', resource_group: 'aa-deploy' }, risk: 'high', summary: 's', exp: Date.now() + 60_000 }) as never;
  it('cancel lands mid-step and the create marker survives', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    let result: unknown;
    const before = { ...(await s.stored()), progress: {} };
    const a = s.make('copy-a', async () => {
      inflight.delete('u1/d1');
      // The first two reads (cluster check and refresh) are stale, from before the step wrote its marker; the cancel's own fresh read is real, so it re-decides.
      vi.spyOn(s.svc, 'get').mockImplementationOnce(async () => before);
      vi.spyOn(s.svc, 'refresh').mockImplementationOnce(async () => before);
      result = await startRemove(s.svc, card(), async () => undefined);
    });
    await stepCluster(a, 'u1', 'd1');
    expect(result).toMatchObject({ ok: true });
    expect((await s.stored()).state).toBe('removing');
    expect((await s.stored()).progress?.cluster_create_sent_at).toBeDefined();
    expect(s.ks.createCluster).not.toHaveBeenCalled();
  });
});

describe('cancel overwritten by a step write', () => {
  it('a step write that lands just after the cancel is saved is merged: removing, marker kept', async () => {
    const s = await setup(base({ progress: {} }));
    let fired = false;
    const stale = { ...(await s.stored()), progress: { cluster_create_sent_at: '2026-11-02T10:00:00.000Z' } };
    const a = s.make('copy-a', async () => {
      if (fired) return;
      fired = true;
      // A step that read the record before the cancel puts its own copy over the cancel's.
      await s.store.putDeployment(stale);
    });
    vi.spyOn(a, 'refresh').mockImplementation((i, id) => a.get(i, id) as never);
    const r = await startRemove(a, { id: 'p-1', model: 'claude', kind: 'remove_deployment', resource_id: 'd1', resource_crn: '', resource_name: 'My ROVS', region: 'eu-de', account_id: 'acct', iam_id: 'u1', params: { deployment_id: 'd1', resource_group: 'aa-deploy' }, risk: 'high', summary: 's', exp: Date.now() + 60_000 } as never, async () => undefined);
    expect(r).toMatchObject({ ok: true });
    expect(fired).toBe(true);
    expect((await s.stored()).state).toBe('removing');
    expect((await s.stored()).progress?.cluster_create_sent_at).toBe('2026-11-02T10:00:00.000Z');
  });
});

describe('cancel saved while the create call is in flight', () => {
  const afterCos = { cos_crn: 'crn:cos', cos_guid: 'g1' };
  it('a cancel that saved removed (marker lost) is turned into removing with the cluster id', async () => {
    const s = await setup(base({ progress: afterCos }));
    s.ks.createCluster.mockImplementation(async () => {
      const cur = await s.stored();
      await s.store.putDeployment({ ...cur, state: 'removed', removed: 't', progress: afterCos });
      return { id: 'k1' };
    });
    await s.step();
    expect(await s.stored()).toMatchObject({ state: 'removing', progress: { cluster_id: 'k1', cluster_create_sent_at: expect.any(String) } });
    expect((await s.stored()).removing_since).toBeDefined();
    expect((await s.stored()).removed).toBeUndefined();
  });
  it('a cancel that saved removing without an id gets the id and stays removing', async () => {
    const s = await setup(base({ progress: afterCos }));
    s.ks.createCluster.mockImplementation(async () => {
      const cur = await s.stored();
      await s.store.putDeployment({ ...cur, state: 'removing', removing_since: '2026-11-02T09:59:00.000Z', progress: afterCos });
      return { id: 'k1' };
    });
    await s.step();
    expect(await s.stored()).toMatchObject({ state: 'removing', removing_since: '2026-11-02T09:59:00.000Z', progress: { cluster_id: 'k1' } });
  });
});

describe('fix round 2', () => {
  it('a step finished by another copy between read and lease is not repeated and its progress is kept', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', tagged: true } }));
    s.ks.workers.mockImplementation(async () => {
      // Copy A enables the add-on and saves, after this copy read the record.
      const cur = await s.stored();
      await s.store.putDeployment({ ...cur, progress: { ...cur.progress, addon_enabled: true } });
      return [wk()];
    });
    const d = await s.step();
    expect(s.ks.enableAddon).not.toHaveBeenCalled();
    expect(d.progress?.addon_enabled).toBe(true);
    expect((await s.stored()).progress?.addon_enabled).toBe(true);
  });
  it('a bare "exists" in a 400 does not mean the name is taken', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    s.ks.createCluster.mockRejectedValue(new KsError(400, 'zone does not exist'));
    s.ks.findClusterByName.mockResolvedValue(undefined);
    expect((await s.step()).state).toBe('deploy_failed');
  });
});

describe('fix round 1', () => {
  const tagged = { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', tagged: true };
  it('a 4xx from the getCos read after deleteCos does not fail the removal', async () => {
    const s = await setup(base({ state: 'removing', removing_since: '2026-11-02T09:50:00.000Z', progress: { ...tagged, cluster_gone: true } }));
    s.platform.getCos.mockRejectedValue(new PlatformError(403, 'no read'));
    expect(await s.step()).toMatchObject({ state: 'removing', note: RETRY_NOTE });
  });
  it('a cluster not listed within 15 minutes of creation waits', async () => {
    const s = await setup(base({ progress: { ...tagged, cluster_created_at: '2026-11-02T09:50:00.000Z' } }));
    s.ks.getCluster.mockResolvedValue(undefined);
    expect((await s.step()).state).toBe('deploying');
  });
  it('a cluster not listed 15 minutes after creation gives deploy_failed', async () => {
    const s = await setup(base({ progress: { ...tagged, cluster_created_at: '2026-11-02T09:40:00.000Z' } }));
    s.ks.getCluster.mockResolvedValue(undefined);
    expect((await s.step()).state).toBe('deploy_failed');
  });
  it('a 503 on tagging is retried, not stored as tag_error', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1' } }));
    s.platform.attachTag.mockRejectedValue(new PlatformError(503, 'down'));
    const d = await s.step();
    expect(d.note).toBe(RETRY_NOTE);
    expect(d.progress?.tag_error).toBeUndefined();
  });
  it('a missing removing_since is set to now', async () => {
    const s = await setup(base({ state: 'removing', progress: { ...tagged, cluster_gone: true, cos_gone: true } }), { byTag: async () => [{ crn: 'c' }] });
    expect((await s.step()).removing_since).toBe(NOW.toISOString());
  });
});

describe('final fixes', () => {
  const tagged = { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', tagged: true };
  const removing = (progress: Deployment['progress'], over: Partial<Deployment> = {}) => base({ state: 'removing', removing_since: '2026-11-02T09:50:00.000Z', progress, ...over });

  it('1: a storage add-on already on the cluster is recorded without a write (lost save after enable)', async () => {
    const s = await setup(base({ progress: tagged }));
    s.ks.addons.mockResolvedValue([addons[0], { ...addons[1], health: 'pending' }]);
    const d = await s.step();
    expect(s.ks.enableAddon).not.toHaveBeenCalled();
    expect(d).toMatchObject({ state: 'deploying', progress: { addon_enabled: true } });
  });
  it('1: a refusal saying the add-on is already enabled counts as done', async () => {
    const s = await setup(base({ progress: tagged }));
    s.ks.addons.mockResolvedValue([addons[0]]);
    s.ks.enableAddon.mockRejectedValue(new KsError(400, 'IBM Cloud Kubernetes Service failed with status 400: The add-on is already enabled'));
    const d = await s.step();
    expect(d).toMatchObject({ state: 'deploying', progress: { addon_enabled: true } });
  });
  it('1: another refusal still fails the deployment', async () => {
    const s = await setup(base({ progress: tagged }));
    s.ks.addons.mockResolvedValue([addons[0]]);
    s.ks.enableAddon.mockRejectedValue(new KsError(400, 'bad version'));
    expect((await s.step()).state).toBe('deploy_failed');
  });

  it('a storage instance already gone, pending reclamation or removed, is marked gone and never sent a delete', async () => {
    for (const read of [{ state: 'pending_reclamation', resource_group_id: 'rg-other' }, { state: 'removed', resource_group_id: 'rg-other' }, undefined]) {
      const s = await setup(removing({ cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', tagged: true, cluster_gone: true }));
      s.platform.getCos.mockResolvedValue(read as never);
      const d = await s.step();
      expect(s.platform.deleteCos, JSON.stringify(read)).not.toHaveBeenCalled();
      expect(d.progress?.cos_gone).toBe(true);
    }
  });
  it('2: a storage instance that reads pending_reclamation or removed is gone', async () => {
    for (const state of ['pending_reclamation', 'removed']) {
      const s = await setup(removing({ ...tagged, cluster_gone: true }));
      s.platform.getCos.mockResolvedValue({ state });
      expect((await s.step()).progress?.cos_gone).toBe(true);
    }
  });

  it('3: the cluster delete is recorded and not sent again while IBM is deleting', async () => {
    const s = await setup(removing(tagged));
    const first = await s.step();
    expect(first.progress?.cluster_delete_sent_at).toBe(NOW.toISOString());
    await s.step();
    await s.step();
    expect(s.ks.deleteCluster).toHaveBeenCalledOnce();
    expect(s.ks.getCluster).toHaveBeenCalled();
  });
  it('3: once the cluster is not found after a delete, removal goes on', async () => {
    const s = await setup(removing({ ...tagged, cluster_delete_sent_at: '2026-11-02T09:55:00.000Z' }));
    s.ks.getCluster.mockResolvedValue(undefined);
    const d = await s.step();
    expect(d.progress?.cluster_gone).toBe(true);
    expect(s.ks.deleteCluster).not.toHaveBeenCalled();
  });
  it('3: the delete is sent again after 30 minutes', async () => {
    const s = await setup(removing({ ...tagged, cluster_delete_sent_at: '2026-11-02T09:29:00.000Z' }));
    const d = await s.step();
    expect(s.ks.deleteCluster).toHaveBeenCalledOnce();
    expect(d.progress?.cluster_delete_sent_at).toBe(NOW.toISOString());
  });
  it('3: a refusal saying the cluster is already being deleted counts as sent', async () => {
    const s = await setup(removing({ ...tagged, cluster_delete_sent_at: '2026-11-02T09:00:00.000Z' }));
    s.ks.deleteCluster.mockRejectedValue(new KsError(400, 'IBM Cloud Kubernetes Service failed with status 400: The cluster is already being deleted'));
    const d = await s.step();
    expect(d).toMatchObject({ state: 'removing', progress: { cluster_delete_sent_at: NOW.toISOString() } });
  });

  it('4: the time of the create is saved before the call and kept when the answer is lost', async () => {
    const s = await setup(base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } }));
    let during: string | undefined;
    s.ks.createCluster.mockImplementation(async () => {
      during = (await s.stored()).progress?.cluster_create_sent_at;
      throw new KsError(0, 'IBM Cloud could not be reached.');
    });
    const d = await s.step();
    expect(during).toBe(NOW.toISOString());
    expect(d.note).toBe(RETRY_NOTE);
    expect((await s.stored()).progress?.cluster_create_sent_at).toBe(NOW.toISOString());
  });
  it('4: removal with no cluster id waits while a sent create may not be listed yet', async () => {
    const s = await setup(removing({ cos_crn: 'crn:cos', cos_guid: 'g1', cluster_create_sent_at: '2026-11-02T09:50:00.000Z' }));
    const d = await s.step();
    expect(d.progress?.cluster_gone).toBeUndefined();
    expect(d.state).toBe('removing');
    expect(s.platform.deleteCos).not.toHaveBeenCalled();
  });
  it('4: removal also waits 15 minutes past its own start', async () => {
    const s = await setup(removing({ cos_crn: 'crn:cos', cos_guid: 'g1', cluster_create_sent_at: '2026-11-02T09:00:00.000Z' }, { removing_since: '2026-11-02T09:50:00.000Z' }));
    expect((await s.step()).progress?.cluster_gone).toBeUndefined();
  });
  it('4: removal goes on once the name has stayed unlisted for 15 minutes', async () => {
    const s = await setup(removing({ cos_crn: 'crn:cos', cos_guid: 'g1', cluster_create_sent_at: '2026-11-02T09:30:00.000Z' }, { removing_since: '2026-11-02T09:40:00.000Z' }));
    expect((await s.step()).progress?.cluster_gone).toBe(true);
  });
  it('4: a cluster that shows up in the list is deleted', async () => {
    const s = await setup(removing({ cos_crn: 'crn:cos', cos_guid: 'g1', cluster_create_sent_at: '2026-11-02T09:50:00.000Z' }));
    s.ks.findClusterByName.mockResolvedValue(cl());
    const d = await s.step();
    expect(d.progress?.cluster_id).toBe('k1');
  });
  it('4: no create sent means nothing to wait for', async () => {
    const s = await setup(removing({ cos_crn: 'crn:cos', cos_guid: 'g1' }));
    expect((await s.step()).progress?.cluster_gone).toBe(true);
  });

  it('9: a storage delete refused because a bucket remains waits', async () => {
    const s = await setup(removing({ ...tagged, cluster_gone: true }));
    s.platform.deleteCos.mockRejectedValue(new PlatformError(400, 'IBM Cloud failed with status 400: Instance has a bucket that must be deleted first'));
    expect(await s.step()).toMatchObject({ state: 'removing', note: RETRY_NOTE });
  });
  it('9: another storage delete refusal still fails the removal', async () => {
    const s = await setup(removing({ ...tagged, cluster_gone: true }));
    s.platform.deleteCos.mockRejectedValue(new PlatformError(403, 'not allowed'));
    expect(await s.step()).toMatchObject({ state: 'remove_failed' });
  });
});
