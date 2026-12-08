import { describe, expect, it, vi } from 'vitest';
import { readBackCluster } from '../deploy/cluster/readback.js';
import { DeployService } from '../deploy/service.js';
import { createMemoryStore } from '../store/memory.js';
import type { Deployment } from '../deploy/types.js';

const NOW = new Date('2026-11-02T10:00:00.000Z');

const base = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd1', iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'rovs:cluster', flavor: 'rovs', locator: '', name: 'My ROVS', region: 'eu-de', resource_group: 'aa-deploy', inputs: {},
  state: 'deployed', engine: 'cluster', config_version: 1,
  cluster: { vpc_deployment_id: 'v1', vpc_id: 'vpc1', vpc_crn: 'crn:vpc', zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'plan-a', cidr: '10.1.0.0/24' }, { zone: 'eu-de-2', subnet_id: 's2', subnet_name: 'plan-b', cidr: '10.2.0.0/24' }], flavor: 'mx3d.metal.16x128', workers_per_zone: 1, version: '4.21', storage: 'odf', cluster_name: 'my-rovs' },
  progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', cluster_crn: 'crn:cluster', tagged: true },
  ...over,
});
const wk = (id: string, zone: string, subnet_id: string, over: Record<string, string> = {}) => ({ id, flavor: 'mx3d.metal.16x128', zone, subnet_id, state: 'deployed', health: 'normal', message: '', ...over });

function deps(over: { found?: unknown[] } = {}) {
  return {
    ks: {
      getCluster: vi.fn(async () => ({ id: 'k1', name: 'my-rovs', crn: 'crn:cluster', state: 'normal', masterState: 'deployed', version: '4.21', offering: 'openshift-vs' })),
      workers: vi.fn(async () => [wk('w1', 'eu-de-1', 's1'), wk('w2', 'eu-de-2', 's2', { health: 'warning' })]),
    },
    platform: { groupId: vi.fn(async () => 'rg-id'), getCos: vi.fn(async () => ({ state: 'active' })) },
    search: { byTag: vi.fn(async () => over.found ?? [{ name: 'my-rovs', type: 'cluster', region: 'eu-de', resource_group_id: 'rg-id', tags: ['aa-deployment:d1'], crn: 'crn:cluster', family: 'containers-kubernetes' }]) },
    vpc: { inventory: vi.fn(async () => ({ subnets: [{ id: 's1', crn: '', name: 'real-a', vpc: 'vpc1', zone: 'eu-de-1', cidr: '' }, { id: 's2', crn: '', name: 'real-b', vpc: 'vpc1', zone: 'eu-de-2', cidr: '' }], failed: [] })) },
    now: () => NOW,
  };
}

describe('readBackCluster', () => {
  it('lists cluster and storage instance and one part per worker', async () => {
    const a = await readBackCluster(base(), deps() as never);
    expect(a.resources.map((r) => [r.type, r.name, r.crn])).toEqual([['containers-kubernetes', 'my-rovs', 'crn:cluster'], ['cloud-object-storage', 'aa-d1-registry', 'crn:cos']]);
    expect(a.resources[0].tags).toEqual(['aa-deployment:d1']);
    expect(a.parts).toEqual([
      'worker w1: mx3d.metal.16x128, eu-de-1, subnet real-a, normal',
      'worker w2: mx3d.metal.16x128, eu-de-2, subnet real-b, warning',
    ]);
    expect(a.missing_from_plan).toEqual([]);
    expect(a.not_in_plan).toEqual([]);
    expect(a.state_when_written).toBe('deployed');
    expect(a.written).toBe(NOW.toISOString());
    expect(a.access.join('\n')).toContain('OpenShift web console from the cluster page in the IBM Cloud console');
    expect(a.access.join('\n')).toContain('ibmcloud oc cluster config --cluster my-rovs');
    expect(a.access.join('\n')).not.toContain('no aa-deployment tag');
    const day2 = a.day2.join('\n');
    expect(day2).toMatch(/worker/i);
    expect(day2).toMatch(/OpenShift Data Foundation|ODF/);
    expect(day2).toMatch(/API key/);
    expect(day2).not.toMatch(/aa-deployer|service ID/);
    expect(day2).toContain("the user's own API key");
    expect(day2).toContain(`resource group ${base().resource_group}`);
  });
  it('untagged cluster adds the access line', async () => {
    const d = base({ progress: { cos_crn: 'crn:cos', cos_guid: 'g1', cluster_id: 'k1', cluster_crn: 'crn:cluster', tag_error: 'IBM Cloud failed with status 403.' } });
    const a = await readBackCluster(d, deps({ found: [] }) as never);
    expect(a.access).toContain('The cluster has no aa-deployment tag: IBM Cloud failed with status 403.');
  });
  it('falls back to the plan names when the VPC cannot be read, and never throws on a failed read', async () => {
    const x = deps();
    x.vpc.inventory.mockRejectedValue(new Error('no'));
    x.search.byTag.mockRejectedValue(new Error('no'));
    x.ks.workers.mockRejectedValue(new Error('no'));
    const a = await readBackCluster(base(), x as never);
    expect(a.resources).toHaveLength(2);
    expect(a.parts).toEqual([]);
  });
  it('leaves out what IBM reports as gone', async () => {
    const x = deps();
    x.ks.getCluster.mockResolvedValue(undefined as never);
    x.platform.getCos.mockResolvedValue(undefined as never);
    expect((await readBackCluster(base(), x as never)).resources).toEqual([]);
  });
});

describe('first as-built writes the entry mark', () => {
  const mk = async (d: Deployment, o: { resources?: boolean } = {}) => {
    const store = createMemoryStore();
    await store.putDeployment(d);
    const x = deps();
    const svc = new DeployService({ appAccount: 'acct', 
      projects: { resources: vi.fn(async () => []), getConfig: vi.fn() } as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store,
      vpc: { inventory: vi.fn(async () => ({ vpcs: [], subnets: [], instances: [], publicGateways: [], floatingIps: [], securityGroups: [], networkAcls: [], loadBalancers: [], failed: [] })) } as never,
      ks: x.ks as never, platform: x.platform as never,
      search: { byTag: vi.fn(async () => (o.resources === false ? [] : [{ name: 'v', type: 'vpc', region: 'eu-de', resource_group_id: 'r', tags: ['aa-deployment:c1'], crn: 'crn:v:1', family: 'is' }])) } as never,
      corpus: { ready: async () => undefined, get: () => undefined }, now: () => NOW,
    });
    return { svc, store, x };
  };
  const cat = (over: Partial<Deployment> = {}): Deployment => ({ id: 'c1', iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'cat-1', flavor: 'f', locator: 'l', name: 'App', region: 'eu-de', resource_group: 'aa-deploy', inputs: {}, project_id: 'p', config_id: 'cf', state: 'deployed', ...over });

  it('catalog deployment: first as-built writes it, later ones do not change it', async () => {
    const { svc, store } = await mk(cat());
    await svc.refresh('u1', 'c1');
    expect(await store.listEntryMarks()).toEqual([{ entry_id: 'cat-1', date: '2026-11-02', deployment_id: 'c1' }]);
    await store.putEntryMark({ entry_id: 'cat-1', date: '2026-11-02', deployment_id: 'c1' });
    expect((await store.listEntryMarks())).toHaveLength(1);
  });
  it('no mark when the first as-built has no resources', async () => {
    const { svc, store } = await mk(cat(), { resources: false });
    await svc.refresh('u1', 'c1');
    expect(await store.listEntryMarks()).toEqual([]);
  });
  it('a failing mark write never fails the read-back and logs only the deployment id', async () => {
    const { svc, store } = await mk(cat());
    store.putEntryMark = vi.fn(async () => { throw new Error('secret text'); });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await svc.refresh('u1', 'c1');
    expect(out.as_built).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).toContain('c1');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret text');
    log.mockRestore();
  });
  it('cluster deployment: the first as-built writes the mark through the steps hook', async () => {
    const { svc, store } = await mk(base());
    const a = await svc.clusterAsBuilt(base());
    expect(a.resources.length).toBeGreaterThan(0);
    await svc.markBuilt(base(), a);
    expect(await store.listEntryMarks()).toEqual([{ entry_id: 'rovs:cluster', date: '2026-11-02', deployment_id: 'd1' }]);
  });
  it('a later as-built (regenerate) does not write a second mark call', async () => {
    const { svc, store } = await mk(cat({ as_built: [{ written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] }] }));
    const spy = vi.spyOn(store, 'putEntryMark');
    await svc.regenerateAsBuilt('u1', 'c1');
    expect(spy).not.toHaveBeenCalled();
  });
  it('catalog refresh moving to deployed writes exactly one mark through the service', async () => {
    const { svc, store } = await mk(cat({ state: 'deploying', approved: { sdd_version: 1, time: 't', model: 'm' } }));
    (svc.projects.getConfig as ReturnType<typeof vi.fn>).mockResolvedValue({ state: 'deployed', version: 1 });
    const spy = vi.spyOn(store, 'putEntryMark');
    const out = await svc.refresh('u1', 'c1');
    expect(out.state).toBe('deployed');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await store.listEntryMarks()).toHaveLength(1);
    await svc.refresh('u1', 'c1');
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('a deploy_failed first as-built writes no mark', async () => {
    const { svc, store } = await mk(cat({ state: 'deploying', approved: { sdd_version: 1, time: 't', model: 'm' } }));
    (svc.projects.getConfig as ReturnType<typeof vi.fn>).mockResolvedValue({ state: 'deploying_failed', version: 1, error: 'x' });
    const out = await svc.refresh('u1', 'c1');
    expect(out.state).toBe('deploy_failed');
    expect(out.as_built).toHaveLength(1);
    expect(await store.listEntryMarks()).toEqual([]);
  });
  it('a deployed cluster regenerates to version 2 with a change listed, and writes no new mark', async () => {
    const { svc, store, x } = await mk(base());
    const first = await svc.clusterAsBuilt(base());
    await svc.markBuilt(base(), first);
    await store.putDeployment(base({ as_built: [{ ...first, written: '2026-11-02T09:00:00.000Z', resources: [...first.resources, { type: 'extra', name: 'old', id: 'crn:old', crn: 'crn:old', region: 'eu-de', resource_group: 'aa-deploy', tags: [] }] }] }));
    x.ks.workers.mockResolvedValue([wk('w1', 'eu-de-1', 's1', { health: 'warning' })]);
    const spy = vi.spyOn(store, 'putEntryMark');
    const out = await svc.regenerateAsBuilt('u1', 'd1');
    expect(out.as_built).toHaveLength(2);
    expect(out.as_built![1].parts).toEqual(['worker w1: mx3d.metal.16x128, eu-de-1, subnet plan-a, warning']);
    expect(out.as_built![1].changes).toEqual([{ kind: 'removed', type: 'extra', name: 'old', crn: 'crn:old' }]);
    expect(spy).not.toHaveBeenCalled();
  });
  it('clusterAsBuilt does not throw without clients', async () => {
    const svc = new DeployService({ appAccount: 'acct',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store: createMemoryStore(), corpus: { ready: async () => undefined, get: () => undefined }, now: () => NOW });
    const a = await svc.clusterAsBuilt(base());
    expect(a.resources.map((r) => r.name)).toEqual(['my-rovs', 'aa-d1-registry']);
  });
  it('cluster regenerate with IBM unreachable is refused unavailable and writes no version', async () => {
    const { svc, store, x } = await mk(base());
    const first = await svc.clusterAsBuilt(base());
    await store.putDeployment(base({ as_built: [{ ...first, written: '2026-11-02T09:00:00.000Z' }] }));
    x.ks.getCluster.mockRejectedValue(new Error('down'));
    await expect(svc.regenerateAsBuilt('u1', 'd1')).rejects.toMatchObject({ code: 'unavailable' });
    expect((await store.getDeployment('u1', 'd1'))!.as_built).toHaveLength(1);
  });
  it('cluster regenerate without cluster deps is refused unavailable', async () => {
    const store = createMemoryStore();
    const first = { written: '2026-11-02T09:00:00.000Z', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
    await store.putDeployment(base({ as_built: [first] }));
    const svc = new DeployService({ appAccount: 'acct',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus: { ready: async () => undefined, get: () => undefined }, now: () => NOW });
    await expect(svc.regenerateAsBuilt('u1', 'd1')).rejects.toMatchObject({ code: 'unavailable' });
    expect((await store.getDeployment('u1', 'd1'))!.as_built).toHaveLength(1);
  });
});
