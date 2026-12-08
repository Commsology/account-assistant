import { OUTSIDE_GROUP } from '../deploy/fence.js';
import { NO_VPC } from '../deploy/cluster/check.js';
import { describe, expect, it, vi } from 'vitest';
import { DeployRefusal, DeployService } from '../deploy/service.js';
import { STALE_CARD, startDeploy, startRemove } from '../deploy/actions.js';
import { SEC_ITEMS } from '../deploy/design.js';
import { BUSY, inflight } from '../deploy/inflight.js';
import { createMemoryStore } from '../store/memory.js';
import type { Entry } from '../corpus/types.js';
import type { ClusterPrice, Deployment } from '../deploy/types.js';
import type { Proposal } from '../changes/proposal.js';
import type { ToolContext } from '../tools/types.js';
import type { VpcInventory, Subnet } from '../deploy/vpc.js';

const VPC_CRN = 'crn:v1:bluemix:public:is:eu-de:a/acct::vpc:r010-vpc1';
const price: ClusterPrice = { worker_part: 6.4693, licence_part: 0.2965, per_worker_hour: 6.7658, workers: 6, per_hour: 40.59, per_month: 29630.7, currency: 'USD' };
const design = { intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'], security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })) };

const entry = {
  id: 'rovs:cluster', type: 'deployable', deploys_with: 'kubernetes-service', title: 'ROVS cluster',
  flavors: [{ name: 'rovs', label: 'ROVS cluster', version: '1', version_locator: '', inputs: [
    { name: 'vpc_deployment_id', type: 'string', default: null, required: true, description: '' },
    { name: 'zones', type: 'array', default: null, required: true, description: '' },
    { name: 'worker_flavor', type: 'string', default: null, required: true, description: '' },
    { name: 'workers_per_zone', type: 'number', default: 3, required: false, description: '' },
    { name: 'openshift_version', type: 'string', default: '', required: false, description: '' },
    { name: 'storage', type: 'string', default: 'odf', required: false, description: '' },
    { name: 'subnets', type: 'array', default: [], required: false, description: '' },
  ] }],
} as unknown as Entry;

const vpcDeployment = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'v1', iam_id: 'u1', created: 't', entry_id: 'cat', flavor: 'f', locator: 'l', name: 'My VPC', region: 'eu-de', resource_group: 'aa-deploy', inputs: {},
  project_id: 'p', config_id: 'c', config_version: 1, state: 'deployed',
  as_built: [{ written: 't', resources: [{ type: 'vpc', name: 'my-vpc', id: 'r010-vpc1', crn: VPC_CRN, region: 'eu-de', resource_group: 'aa-deploy', tags: [] }], missing_from_plan: [], not_in_plan: [], access: [], day2: [] }],
  ...over,
});
const sn = (id: string, zone: string, cidr: string): Subnet => ({ id, crn: `crn:${id}`, name: `sn-${id}`, vpc: 'r010-vpc1', zone, cidr, public_gateway: 'pgw' });
const inventory = (subnets: Subnet[]): VpcInventory => ({ vpcs: [], subnets, instances: [], publicGateways: [], floatingIps: [], securityGroups: [], networkAcls: [], loadBalancers: [], failed: [] });

async function setup(o: { can?: (service?: string) => { ok: boolean; reason: string }; withKs?: boolean; withPrice?: ClusterPrice | undefined; subnets?: Subnet[] } = {}) {
  const store = createMemoryStore();
  await store.putDeployment(vpcDeployment());
  await store.putDeployment(vpcDeployment({ id: 'other', iam_id: 'u2' }));
  const ks = {
    flavors: vi.fn(async () => [{ name: 'mx3d.metal.16x128', tags: ['openshift-vs'] }]),
    versions: vi.fn(async () => ['4.21', '4.22']),
    defaultVersion: vi.fn(async () => '4.21'),
    findClusterByName: vi.fn(async () => undefined),
    createCluster: vi.fn(),
    enableAddon: vi.fn(),
    deleteCluster: vi.fn(),
  };
  const platform = { groupId: vi.fn(async () => 'rg-id'), createCos: vi.fn(), attachTag: vi.fn(), deleteCos: vi.fn(), findInstanceByName: vi.fn(), getCos: vi.fn() };
  const vpc = { inventory: vi.fn(async () => inventory(o.subnets ?? [sn('s1', 'eu-de-1', '10.1.0.0/24'), sn('s2', 'eu-de-2', '10.2.0.0/24')])) };
  const priceFn = vi.fn(async () => ('withPrice' in o ? o.withPrice : price));
  const canCreate = vi.fn(async (_c: unknown, _i: string, _g: string, _a: string, service?: string) => (o.can ? o.can(service) : { ok: true, reason: '' }));
  const projects = { getConfig: vi.fn(), approve: vi.fn(), deploy: vi.fn(), undeploy: vi.fn(), createConfig: vi.fn(), validate: vi.fn(), updateInputs: vi.fn(), deleteConfig: vi.fn() };
  let n = 0;
  const svc = new DeployService({ appAccount: 'acct', 
    projects: projects as never,
    auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' },
    store, vpc: vpc as never,
    ...(o.withKs === false ? {} : { ks: ks as never, platform: platform as never, price: priceFn as never }),
    corpus: { ready: async () => undefined, get: (id) => (id === 'rovs:cluster' ? entry : undefined) }, canCreate: canCreate as never, now: () => new Date('2026-11-02T10:00:00.000Z'), newId: () => `d-new${++n}`, stepSettle: async () => undefined,
  });
  const ctx = { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined,
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'acct' }), store, secret: Buffer.alloc(1), model: 'claude' } } as unknown as ToolContext;
  const input = { entry_id: 'rovs:cluster', flavor: 'rovs', name: 'My ROVS', region: 'eu-de', inputs: { vpc_deployment_id: 'v1', zones: ['eu-de-1', 'eu-de-2'], worker_flavor: 'mx3d.metal.16x128' } as Record<string, unknown> };
  return { svc, store, ks, platform, vpc, priceFn, canCreate, projects, ctx, input };
}

const card = (kind: Proposal['kind'], params: Record<string, unknown>): Proposal => ({
  id: 'p-1', model: 'claude', kind, resource_id: String(params.deployment_id), resource_crn: '', resource_name: 'My ROVS', region: 'eu-de',
  account_id: 'acct', iam_id: 'u1', params: { resource_group: 'aa-deploy', ...params }, risk: 'high', summary: 's', exp: Date.now() + 60_000,
});

/** A planned cluster with a design for its current config version. */
async function planned(s: Awaited<ReturnType<typeof setup>>) {
  const d = await s.svc.plan(s.ctx, s.input);
  await s.svc.saveDesign('u1', d.id, design);
  return d;
}

describe('plan for rovs:cluster', () => {
  it('refuses a secret in an input, or a credential as an input name, and stores nothing', async () => {
    const TOKEN = 'ghp_' + 'A1b2'.repeat(9);
    for (const inputs of [{ ...{ vpc_deployment_id: 'v1', zones: ['eu-de-1'], worker_flavor: 'password=ZZCL-1' } }, { vpc_deployment_id: 'v1', zones: ['eu-de-1'], worker_flavor: 'mx3d.metal.16x128', [TOKEN]: 'x' }]) {
      const s = await setup();
      const err = (await s.svc.plan(s.ctx, { ...s.input, inputs }).catch((e: Error) => e)) as Error;
      expect(err).toBeInstanceOf(DeployRefusal);
      expect(err.message).not.toMatch(/ZZCL|ghp_/);
      expect(s.ks.createCluster).not.toHaveBeenCalled();
      expect((await s.store.listDeployments('u1')).filter((d) => d.engine === 'cluster')).toEqual([]);
    }
  });
  it('stores a validated cluster deployment with spec and preview', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, s.input);
    expect(d).toMatchObject({ id: 'd-new1', engine: 'cluster', state: 'validated', resource_group: 'aa-deploy', config_version: 1, region: 'eu-de', name: 'My ROVS', entry_id: 'rovs:cluster', flavor: 'rovs' });
    expect(d.project_id).toBeUndefined();
    expect(d.config_id).toBeUndefined();
    expect(d.cluster).toMatchObject({ vpc_deployment_id: 'v1', vpc_id: 'r010-vpc1', flavor: 'mx3d.metal.16x128', workers_per_zone: 3, storage: 'odf', cluster_name: 'my-rovs' });
    expect(d.cluster?.zones.map((z) => z.zone)).toEqual(['eu-de-1', 'eu-de-2']);
    expect(d.cluster_preview).toMatchObject({ price, checked_at: '2026-11-02T10:00:00.000Z' });
    expect(d.inputs).toEqual(s.input.inputs);
    expect(await s.store.getDeployment('u1', 'd-new1')).toEqual(d);
    expect(s.platform.groupId).toHaveBeenCalledWith('aa-deploy');
    expect(s.priceFn).toHaveBeenCalledWith('mx3d.metal.16x128', 'eu-de', 6);
    expect(s.ks.createCluster).not.toHaveBeenCalled();
  });
  it('refuses when the user lacks containers-kubernetes rights', async () => {
    const s = await setup({ can: (service) => (service === 'containers-kubernetes' ? { ok: false, reason: 'You do not have the Operator, Editor or Administrator role on Kubernetes Service in the resource group aa-deploy. Ask an administrator for it.' } : { ok: true, reason: '' }) });
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(/Kubernetes Service/);
    expect(s.canCreate).toHaveBeenCalledWith(expect.anything(), 'u1', 'aa-deploy', 'acct', 'containers-kubernetes');
    expect(await s.store.listDeployments('u1')).toHaveLength(1);
  });
  it('refuses with the not set up text when ks or platform is missing', async () => {
    const s = await setup({ withKs: false });
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow('Deployments are not set up on this server.');
  });
  it('refuses, naming the group, when the VPC build\'s group is gone', async () => {
    const s = await setup();
    s.platform.groupId.mockResolvedValueOnce(undefined);
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow('The resource group aa-deploy was not found.');
  });
  it('goes in its VPC build\'s own group, read from the stored record', async () => {
    const s = await setup();
    await s.store.putDeployment(vpcDeployment({ id: 'v2', resource_group: 'aa-v2' }));
    const d = await s.svc.plan(s.ctx, { ...s.input, inputs: { ...s.input.inputs, vpc_deployment_id: 'v2' } });
    expect(d.resource_group).toBe('aa-v2');
    expect(s.canCreate.mock.calls.map((c) => [c[2], c[4]])).toEqual([['aa-v2', 'is'], ['aa-v2', 'containers-kubernetes']]);
  });
  it('a re-plan onto a VPC build in another group is refused, with no API call', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment(vpcDeployment({ id: 'v2', resource_group: 'aa-v2' }));
    for (const f of [s.canCreate, s.platform.groupId, s.vpc.inventory, s.ks.flavors, s.ks.versions, s.ks.findClusterByName]) f.mockClear();
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: d.id, inputs: { ...s.input.inputs, vpc_deployment_id: 'v2' } })).rejects.toThrow(OUTSIDE_GROUP);
    for (const f of [s.canCreate, s.platform.groupId, s.vpc.inventory, s.ks.flavors, s.ks.versions, s.ks.findClusterByName]) expect(f).not.toHaveBeenCalled();
  });
  it('refuses a gateway or cluster build named as the VPC source, before any API call', async () => {
    for (const engine of ['custom', 'cluster'] as const) {
      const s = await setup();
      await s.store.putDeployment(vpcDeployment({ id: 'gw1', engine, resource_group: 'aa-gw1' }));
      await expect(s.svc.plan(s.ctx, { ...s.input, inputs: { ...s.input.inputs, vpc_deployment_id: 'gw1' } })).rejects.toThrow(NO_VPC);
      for (const f of [s.canCreate, s.platform.groupId, s.vpc.inventory, s.ks.flavors, s.ks.versions]) expect(f).not.toHaveBeenCalled();
    }
  });
  it('refuses a VPC deployment the user does not have, before any API call', async () => {
    const s = await setup();
    await expect(s.svc.plan(s.ctx, { ...s.input, inputs: { ...s.input.inputs, vpc_deployment_id: 'other' } })).rejects.toThrow('Build a VPC first from the catalog');
    expect(s.canCreate).not.toHaveBeenCalled();
  });
  it('asks for the missing inputs', async () => {
    const s = await setup();
    await expect(s.svc.plan(s.ctx, { ...s.input, inputs: { zones: ['eu-de-1'] } })).rejects.toMatchObject({ missing: ['vpc_deployment_id', 'worker_flavor'] });
  });
  it("never finds another user's VPC deployment", async () => {
    const s = await setup();
    await expect(s.svc.plan(s.ctx, { ...s.input, inputs: { ...s.input.inputs, vpc_deployment_id: 'other' } })).rejects.toThrow('Build a VPC first from the catalog');
  });
  it('throws a profile refusal when the server type is not offered for ROVS', async () => {
    const s = await setup();
    const err = await s.svc.plan(s.ctx, { ...s.input, inputs: { ...s.input.inputs, worker_flavor: 'mx3d.metal.1x1' } }).catch((e: unknown) => e);
    expect((err as { kind?: string }).kind).toBe('profile');
  });
  it('refuses with the checker reason and stores nothing', async () => {
    const s = await setup();
    await expect(s.svc.plan(s.ctx, { ...s.input, region: 'au-syd' })).rejects.toThrow(/ROVS clusters can be built in/);
    expect(await s.store.listDeployments('u1')).toHaveLength(1);
  });
  it('a changed cluster plan keeps the model that first planned it', async () => {
    const s = await setup();
    const bobCtx = { ...s.ctx, changes: { ...s.ctx.changes!, model: 'bob' } } as typeof s.ctx;
    const first = await s.svc.plan(bobCtx, s.input);
    expect(first.model).toBe('bob');
    const again = await s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id, inputs: { ...s.input.inputs, workers_per_zone: 3 } });   // s.ctx is a claude conversation
    expect(again.model).toBe('bob');
  });
  it('re-plan re-reads the price and bumps config_version', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.svc.saveDesign('u1', first.id, design);
    const cheaper = { ...price, per_hour: 30, per_month: 21900 };
    s.priceFn.mockResolvedValueOnce(cheaper);
    const again = await s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id, inputs: { ...s.input.inputs, workers_per_zone: 3 } });
    expect(again.id).toBe(first.id);
    expect(again.config_version).toBe(2);
    expect(again.cluster_preview?.price).toEqual(cheaper);
    expect(again.approved).toBeUndefined();
    expect(again.sdd).toHaveLength(1);
    expect(s.priceFn).toHaveBeenCalledTimes(2);
  });
});

describe('re-plan under concurrent changes', () => {
  it('re-plan while busy is refused', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, s.input);
    inflight.add(`u1/${d.id}`);
    try {
      await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: d.id })).rejects.toThrow(BUSY);
    } finally {
      inflight.delete(`u1/${d.id}`);
    }
  });
  it('re-plan does not overwrite an approval that landed during the check', async () => {
    const s = await setup();
    const d = await planned(s);
    const approved = { sdd_version: 1, time: 't', model: 'claude' };
    s.ks.findClusterByName.mockImplementationOnce(async () => {
      await s.store.putDeployment({ ...d, state: 'deploying', approved });
      return undefined;
    });
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: d.id })).rejects.toMatchObject({ code: 'state', message: 'This deployment is deploying; it cannot be changed now.' });
    const after = (await s.store.getDeployment('u1', d.id))!;
    expect(after.state).toBe('deploying');
    expect(after.approved).toEqual(approved);
    expect(after.config_version).toBe(1);
  });
  it('a comment added during the check is kept', async () => {
    const s = await setup();
    const d = await planned(s);
    const comment = { id: 'c-1', sdd_version: 1, section: 'x', text: 'hello', time: 't', status: 'open' as const };
    s.ks.findClusterByName.mockImplementationOnce(async () => {
      await s.store.putDeployment({ ...d, comments: [comment] });
      return undefined;
    });
    const again = await s.svc.plan(s.ctx, { ...s.input, deployment_id: d.id });
    expect(again.config_version).toBe(2);
    expect(again.comments).toEqual([comment]);
    expect((await s.store.getDeployment('u1', d.id))!.comments).toEqual([comment]);
  });
});

describe('deploy and remove of a cluster', () => {
  it('deploy card with an old config_version is refused', async () => {
    const s = await setup();
    const d = await planned(s);
    await s.svc.plan(s.ctx, { ...s.input, deployment_id: d.id });
    const r = await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: STALE_CARD });
    expect((await s.store.getDeployment('u1', d.id))!.state).toBe('validated');
  });
  it('startClusterDeploy re-checks and refuses when the VPC deployment is no longer deployed', async () => {
    const s = await setup();
    const d = await planned(s);
    await s.store.putDeployment(vpcDeployment({ state: 'removed' }));
    const r = await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: 'Build a VPC first from the catalog, then ask again with that deployment.' });
    const after = (await s.store.getDeployment('u1', d.id))!;
    expect(after.state).toBe('validated');
    expect(after.approved).toBeUndefined();
  });
  it('startClusterDeploy refuses when a chosen subnet has gone', async () => {
    const s = await setup();
    const d = await planned(s);
    s.vpc.inventory.mockResolvedValueOnce(inventory([sn('s1', 'eu-de-1', '10.1.0.0/24')]));
    const r = await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: 'No subnet named s2 in the chosen zones.' });
  });
  it('startClusterDeploy writes deploying and approved, and a read of the record takes only the first build step', async () => {
    const s = await setup();
    const d = await planned(s);
    const record = vi.fn(async () => undefined);
    const r = await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), record);
    expect(r).toEqual({ ok: true, deployment_id: d.id });
    const after = (await s.store.getDeployment('u1', d.id))!;
    expect(after.state).toBe('deploying');
    expect(after.approved).toMatchObject({ sdd_version: 1, model: 'claude' });
    for (const fn of [s.ks.createCluster, s.ks.enableAddon, s.ks.deleteCluster, s.platform.createCos, s.platform.attachTag, s.platform.deleteCos, s.projects.deploy, s.projects.approve]) expect(fn).not.toHaveBeenCalled();
    // A read of the record now takes the first build step (the storage instance); the cluster stays deploying.
    s.platform.createCos.mockResolvedValue({ crn: 'crn:cos', guid: 'g1' });
    expect((await s.svc.refresh('u1', d.id)).state).toBe('deploying');
  });
  it('startClusterRemove with no progress goes straight to removed', async () => {
    const s = await setup();
    const d = await planned(s);
    const r = await startRemove(s.svc, card('remove_deployment', { deployment_id: d.id, sdd_version: 1, config_version: 1, planned: true }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: true, deployment_id: d.id });
    expect((await s.store.getDeployment('u1', d.id))!.state).toBe('removed');
  });
  it('startClusterRemove with progress writes removing', async () => {
    const s = await setup();
    const d = await planned(s);
    await s.store.putDeployment({ ...d, state: 'deploy_failed', progress: { cos_guid: 'g' } });
    const r = await startRemove(s.svc, card('remove_deployment', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r.ok).toBe(true);
    const after = (await s.store.getDeployment('u1', d.id))!;
    expect(after.state).toBe('removing');
    expect(after.removing_since).toBe('2026-11-02T10:00:00.000Z');
  });
  it('startClusterRemove cancels a deploying cluster: approve, one build step, remove, then the steps delete what exists', async () => {
    const s = await setup();
    const d = await planned(s);
    await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    // One build step has made the storage instance.
    await s.store.putDeployment({ ...(await s.store.getDeployment('u1', d.id))!, progress: { cos_crn: 'crn:cos', cos_guid: 'g1' } });
    const r = await startRemove(s.svc, card('remove_deployment', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: true, deployment_id: d.id });
    expect((await s.store.getDeployment('u1', d.id))!.state).toBe('removing');
    // Present until it is deleted, then pending reclamation.
    s.platform.getCos.mockImplementation(async () => (s.platform.deleteCos.mock.calls.length ? { state: 'pending_reclamation' } : { state: 'active', resource_group_id: 'rg-id' }));
    await s.svc.refresh('u1', d.id);
    await s.svc.refresh('u1', d.id);
    expect(s.platform.deleteCos).toHaveBeenCalledWith('g1');
    expect(s.ks.deleteCluster).not.toHaveBeenCalled();
  });
  it('startClusterDeploy does not overwrite a re-plan that lands during the IBM check', async () => {
    const s = await setup();
    const d = await planned(s);
    s.vpc.inventory.mockImplementationOnce(async () => {
      await s.store.putDeployment({ ...(await s.store.getDeployment('u1', d.id))!, config_version: 2 });
      return inventory([sn('s1', 'eu-de-1', '10.1.0.0/24'), sn('s2', 'eu-de-2', '10.2.0.0/24')]);
    });
    const r = await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: STALE_CARD });
    const after = (await s.store.getDeployment('u1', d.id))!;
    expect(after).toMatchObject({ state: 'validated', config_version: 2 });
    expect(after.approved).toBeUndefined();
  });
  it('startClusterDeploy does not overwrite a discard that lands during the IBM check', async () => {
    const s = await setup();
    const d = await planned(s);
    s.vpc.inventory.mockImplementationOnce(async () => {
      await s.store.putDeployment({ ...(await s.store.getDeployment('u1', d.id))!, state: 'removed' });
      return inventory([sn('s1', 'eu-de-1', '10.1.0.0/24'), sn('s2', 'eu-de-2', '10.2.0.0/24')]);
    });
    const r = await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: STALE_CARD });
    expect((await s.store.getDeployment('u1', d.id))!.state).toBe('removed');
  });
  it('removing a VPC deployment with a deployed cluster on it is refused with the message', async () => {
    const s = await setup();
    const d = await planned(s);
    await s.store.putDeployment({ ...d, state: 'deployed' });
    s.projects.getConfig.mockResolvedValue({ state: 'deployed', version: 1 });
    const r = await startRemove(s.svc, card('remove_deployment', { deployment_id: 'v1', sdd_version: 0, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: `Remove the ROVS cluster deployment My ROVS (${d.id}) first; it is built on this VPC.` });
    expect(s.projects.undeploy).not.toHaveBeenCalled();
    expect((await s.store.getDeployment('u1', 'v1'))!.state).toBe('deployed');
  });
  it('a removed or only validated cluster does not block removing the VPC', async () => {
    const s = await setup();
    const d = await planned(s);
    await expect(s.svc.vpcInUse(vpcDeployment())).resolves.toBeUndefined();
    await s.store.putDeployment({ ...d, state: 'removed' });
    await expect(s.svc.vpcInUse(vpcDeployment())).resolves.toBeUndefined();
  });
  it('approving a cluster closes its open comments; one already answered is unchanged', async () => {
    const s = await setup();
    const d = await planned(s);
    const open = await s.svc.addComment('u1', d.id, { sdd_version: 1, section: 'intent', text: 'Why?' }, ['intent']);
    const answered = { id: 'c-aaaaaaaa', sdd_version: 1, section: 'intent', text: 'old', time: 't', status: 'answered' as const, answered: { version: 1, reply: 'r', time: 't' } };
    await s.store.putDeployment({ ...(await s.store.getDeployment('u1', d.id))!, comments: [answered, open] });
    const r = await startDeploy(s.svc, card('deploy_package', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: true, deployment_id: d.id });
    const after = (await s.store.getDeployment('u1', d.id))!;
    expect(after.state).toBe('deploying');
    expect(after.comments!.find((c) => c.id === open.id)).toMatchObject({ status: 'closed', closed: { reason: 'Closed: approved before an answer' } });
    expect(after.comments!.find((c) => c.id === 'c-aaaaaaaa')).toEqual(answered);
  });
  it('a ROVS cancel that succeeds is not reported as refused when the build step adds the cluster id meanwhile', async () => {
    const s = await setup();
    const d = await planned(s);
    await s.store.putDeployment({ ...(await s.store.getDeployment('u1', d.id))!, state: 'deploying', approved: { sdd_version: 1, time: 't', model: 'claude' }, progress: { cluster_create_sent_at: '2026-11-02T10:00:00.000Z' } });
    let waits = 0;
    vi.spyOn(s.svc, 'stepSettle').mockImplementation(async () => {
      if (waits++ === 0) {
        const now = (await s.store.getDeployment('u1', d.id))!;
        await s.store.putDeployment({ ...now, progress: { ...now.progress, cluster_id: 'c-1' } });
      }
    });
    const record = vi.fn(async () => undefined);
    const r = await startRemove(s.svc, card('remove_deployment', { deployment_id: d.id, sdd_version: 1, config_version: 1 }), record);
    expect(r).toEqual({ ok: true, deployment_id: d.id });
    expect(record).toHaveBeenCalledWith('apply', expect.objectContaining({ ok: true }));
    expect((await s.store.getDeployment('u1', d.id))).toMatchObject({ state: 'removing', progress: { cluster_id: 'c-1' } });
  });
});
