import { describe, expect, it, vi } from 'vitest';
import { startRemove } from '../deploy/actions.js';
import { renderAsBuilt } from '../deploy/asbuilt.js';
import { ProjectsError, type ConfigView } from '../deploy/projects.js';
import { createSearchClient, SearchError, type Found } from '../deploy/search.js';
import { DeployService } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';
import type { VpcInventory } from '../deploy/vpc.js';
import type { Entry } from '../corpus/types.js';
import type { Proposal } from '../changes/proposal.js';
import { createMemoryStore } from '../store/memory.js';

const entry = { id: 'e', title: 'Starter <app>', type: 'deployable', verification: 'documented', source: { kind: 'catalog', url: 'https://x.example/o' }, flavors: [] } as unknown as Entry;
const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', account_id: 'acc', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'rg', inputs: {}, project_id: 'pr', config_id: 'cf', config_version: 2, state: 'deploying',
  approved: { sdd_version: 1, time: '2026-11-01T09:00:00.000Z', model: 'claude' }, ...over,
});
const vpc: Found = { name: 'my-vpc', type: 'vpc', region: 'eu-de', resource_group_id: 'rgid', tags: ['aa-deployment:d-1'], crn: 'crn:vpc1', family: 'is' };
const sg: Found = { name: 'my-sg', type: 'security-group', region: 'eu-de', resource_group_id: 'rgid', tags: ['aa-deployment:d-1'], crn: 'crn:sg1', family: 'is' };
const view = (v: Partial<ConfigView>): ConfigView => ({ state: 'deploying', version: 2, ...v });

async function setup(d: Deployment, now = '2026-11-01T10:00:00.000Z', vpcClient?: { inventory: (r: string) => Promise<VpcInventory> }, busyWaitMs?: number) {
  const store = createMemoryStore();
  await store.putDeployment(d);
  const projects = {
    getConfig: vi.fn(async (): Promise<ConfigView> => view({})),
    resources: vi.fn(async () => [{ id: 'crn:vpc1', crn: 'crn:vpc1', type: 'vpc' }]),
    deleteConfig: vi.fn(async () => undefined),
    deleteProject: vi.fn(async () => undefined),
    undeploy: vi.fn(async () => undefined),
  };
  const search = { byTag: vi.fn(async (): Promise<Found[]> => [vpc, sg]) };
  let clock = now;
  const svc = new DeployService({ appAccount: 'acc', 
    projects: projects as never, search, store, ...(vpcClient ? { vpc: vpcClient } : {}),
    auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' },
    corpus: { ready: async () => undefined, get: () => entry },
    now: () => new Date(clock),
    ...(busyWaitMs !== undefined ? { busyWaitMs } : {}),
  });
  return { svc, store, projects, search, setClock: (t: string) => { clock = t; } };
}

describe('search client', () => {
  const page = (items: unknown[], cursor?: string) => new Response(JSON.stringify({ items, ...(cursor ? { search_cursor: cursor } : {}) }), { status: 200 });
  it('queries by tag as the deployer and follows the cursor', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(page([vpc], 'next'))
      .mockResolvedValueOnce(page([sg]));
    const c = createSearchClient({ token: async () => 'tok' }, { fetch: f as never });
    expect((await c.byTag('acc', 'd-1')).map((i) => i.crn)).toEqual(['crn:vpc1', 'crn:sg1']);
    const [url, init] = f.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://api.global-search-tagging.cloud.ibm.com/v3/resources/search?account_id=acc&limit=100');
    expect(JSON.parse(init.body as string)).toEqual({ query: 'tags:"aa-deployment:d-1"', fields: ['name', 'type', 'region', 'resource_group_id', 'tags', 'crn', 'family'] });
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse((f.mock.calls[1] as [string, RequestInit])[1].body as string).search_cursor).toBe('next');
  });
  it('ignores items that do not carry the tag', async () => {
    const f = vi.fn().mockResolvedValue(page([vpc, { ...sg, tags: ['other'] }]));
    expect((await createSearchClient({ token: async () => 't' }, { fetch: f as never }).byTag('acc', 'd-1')).length).toBe(1);
  });
  it('fails without quoting the body or the token', async () => {
    const f = vi.fn().mockResolvedValue(new Response('SECRET-BODY tok-123', { status: 500 }));
    const err = await createSearchClient({ token: async () => 'tok-123' }, { fetch: f as never }).byTag('acc', 'd-1').catch((e: Error) => e);
    expect(err).toBeInstanceOf(SearchError);
    expect((err as Error).message).not.toMatch(/SECRET-BODY|tok-123/);
  });
});

describe('as-built versions and placement', () => {
  const cr = (kind: string, id: string) => `crn:v1:bluemix:public:is:eu-de:a/acc::${kind}:${id}`;
  const vpcFound: Found = { ...vpc, crn: cr('vpc', 'v1') };
  const inv = (failed: string[] = []): VpcInventory => ({
    vpcs: [{ id: 'v1', crn: cr('vpc', 'v1'), name: 'my-vpc' }], subnets: [], instances: [], publicGateways: [], floatingIps: [], securityGroups: [], networkAcls: [], loadBalancers: [], failed,
  });
  const deployedView = async (vpcClient: { inventory: (r: string) => Promise<VpcInventory> }) => {
    const s = await setup(dep(), undefined, vpcClient);
    s.search.byTag.mockResolvedValue([vpcFound]);
    s.projects.getConfig.mockResolvedValue(view({ state: 'deployed' }));
    return s;
  };
  it('the first read-back stores a one-version list with placement', async () => {
    const inventory = vi.fn(async () => inv());
    const s = await deployedView({ inventory });
    const d = await s.svc.refresh('u1', 'd-1');
    expect(inventory).toHaveBeenCalledWith('eu-de');
    expect(Array.isArray(d.as_built)).toBe(true);
    expect(d.as_built).toHaveLength(1);
    expect(d.as_built?.[0].placement).toEqual({ read: true, failed: [] });
    expect(d.as_built?.[0].resources[0].placement).toEqual({ vpc: { id: 'v1', name: 'my-vpc' } });
    const stored = await s.store.getDeployment('u1', 'd-1');
    expect(Array.isArray(stored?.as_built)).toBe(true);
  });
  it('a failing vpc client still stores the record, with placement.read false', async () => {
    const s = await deployedView({ inventory: async () => { throw new Error('down'); } });
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.as_built).toHaveLength(1);
    expect(d.as_built?.[0].placement?.read).toBe(false);
    expect(d.as_built?.[0].resources[0].placement).toBeUndefined();
  });
  it('a collection that failed leaves placement.read false and names it', async () => {
    const s = await deployedView({ inventory: async () => inv(['subnets']) });
    expect((await s.svc.refresh('u1', 'd-1')).as_built?.[0].placement).toEqual({ read: false, failed: ['subnets'] });
  });
  it('a record stored with as_built as a single object loads as a one-version list', async () => {
    const s = await setup(dep({ state: 'deployed' }));
    const old = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
    await s.store.putDeployment({ ...dep({ state: 'deployed' }), as_built: old } as unknown as Deployment);
    const d = await s.svc.get('u1', 'd-1');
    expect(d?.as_built).toEqual([old]);
    expect((await s.svc.list('u1'))[0].as_built).toEqual([old]);
    expect((await s.svc.refresh('u1', 'd-1')).as_built).toEqual([old]);
  });
  it('renders the version asked for, and the latest by default', () => {
    const v1 = { written: 'first-time', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
    const v2 = { ...v1, written: 'second-time' };
    const d = dep({ state: 'deployed', as_built: [v1, v2] });
    expect(renderAsBuilt(d, entry)).toContain('second-time');
    expect(renderAsBuilt(d, entry, 1)).toContain('first-time');
    expect(renderAsBuilt(d, entry, 1)).not.toContain('second-time');
    expect(() => renderAsBuilt(d, entry, 3)).toThrow();
  });
});

describe('as-built diagram', () => {
  const base = { written: 'w', resources: [{ type: 'vpc', name: 'my-vpc', id: 'crn:v', crn: 'crn:v', region: 'eu-de', resource_group: 'rg', tags: [] }], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
  it('has an Architecture diagram section after What exists', () => {
    const html = renderAsBuilt(dep({ state: 'deployed', as_built: [base] }), entry);
    expect(html.indexOf('<h2>Architecture diagram</h2>')).toBeGreaterThan(html.indexOf('<h2>What exists</h2>'));
    expect(html).toContain('As built, from what IBM Cloud reports.');
    expect(html).not.toContain('Some placement could not be read');
  });
  it('says so when placement could not be read', () => {
    const html = renderAsBuilt(dep({ state: 'deployed', as_built: [{ ...base, placement: { read: false, failed: ['subnets', 'instances'] } }] }), entry);
    expect(html).toContain('Some placement could not be read from IBM Cloud (subnets, instances); those resources are drawn in the VPC or the region.');
  });
  it('says so without empty parentheses when the whole VPC read failed', () => {
    const html = renderAsBuilt(dep({ state: 'deployed', as_built: [{ ...base, placement: { read: false, failed: [] } }] }), entry);
    expect(html).toContain('Placement could not be read from IBM Cloud; resources are drawn in the VPC or the region.');
    expect(html).not.toContain('()');
  });
});

describe('refresh while deploying', () => {
  it('becomes deployed and writes the as-built once, from read-back, not the plan', async () => {
    const s = await setup(dep());
    s.projects.getConfig.mockResolvedValue(view({ state: 'deployed' }));
    s.projects.resources.mockResolvedValue([{ id: 'crn:vpc1', crn: 'crn:vpc1', type: 'vpc' }, { id: 'crn:gone', crn: 'crn:gone', type: 'subnet' }]);
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('deployed');
    expect(d.as_built?.[0]?.resources.map((r) => r.name)).toEqual(['my-vpc', 'my-sg']);
    expect(d.as_built?.[0]?.resources[0]).toMatchObject({ type: 'vpc', id: 'crn:vpc1', crn: 'crn:vpc1', region: 'eu-de', resource_group: 'rg', tags: ['aa-deployment:d-1'] });
    expect(d.as_built?.[0]?.missing_from_plan).toEqual(['crn:gone']);
    expect(d.as_built?.[0]?.not_in_plan).toEqual(['crn:sg1']);
    expect(d.as_built?.[0]?.access[0]).toBe("Deployed with the user's own API key, in this build's own resource group rg");
    expect(d.as_built?.[0]?.access.some((l) => l.includes('my-sg'))).toBe(true);
    expect(d.as_built?.[0]?.day2.length).toBe(6 + 1);
    expect(d.as_built?.[0]?.day2.at(-1)).toBe('Ask the assistant to remove My app; one approval removes everything it created.');
    const first = d.as_built![0].written;
    s.setClock('2026-11-01T11:00:00.000Z');
    expect((await s.svc.refresh('u1', 'd-1')).as_built?.[0]?.written).toBe(first);
  });
  it('a failed search leaves the as-built unwritten (unknown, not empty), then fills it on a later refresh', async () => {
    const s = await setup(dep());
    s.projects.getConfig.mockResolvedValue(view({ state: 'deployed' }));
    s.search.byTag.mockRejectedValueOnce(new SearchError('down'));
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('deployed');
    expect(d.as_built).toBeUndefined();
    expect((await s.svc.refresh('u1', 'd-1')).as_built?.[0]?.resources.length).toBe(2);
  });
  it('a resources answer without a list is unknown, not empty', async () => {
    const s = await setup(dep());
    s.projects.getConfig.mockResolvedValue(view({ state: 'deployed' }));
    s.projects.resources.mockRejectedValueOnce(new ProjectsError(200, 'no resources'));
    expect((await s.svc.refresh('u1', 'd-1')).as_built).toBeUndefined();
  });
  it('deploying_failed becomes deploy_failed with the error and an as-built of what exists, and can be removed', async () => {
    const s = await setup(dep());
    s.projects.getConfig.mockResolvedValue(view({ state: 'deploying_failed', error: 'quota' }));
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d).toMatchObject({ state: 'deploy_failed', error: 'quota' });
    expect(d.as_built?.[0]?.resources.length).toBe(2);
    const card = { id: 'p', model: 'claude', kind: 'remove_deployment', resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de', account_id: 'acc', iam_id: 'u1', params: { deployment_id: 'd-1', resource_group: 'rg' }, risk: 'high', summary: 's', exp: Date.now() + 60_000 } as unknown as Proposal;
    s.projects.getConfig.mockResolvedValue(view({ state: 'deploying_failed' }));
    expect(await startRemove(s.svc, card, vi.fn(async () => undefined))).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.projects.undeploy).toHaveBeenCalledWith('pr', 'cf');
  });
  it('still deploying stays; validated with no job reverts only after 5 minutes', async () => {
    const s = await setup(dep());
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('deploying');
    s.projects.getConfig.mockResolvedValue(view({ state: 'approved' }));
    s.setClock('2026-11-01T09:04:00.000Z');
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('deploying');
    s.setClock('2026-11-01T09:06:00.000Z');
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('validated');
    expect(d.approved).toBeUndefined();
  });
});

describe('refresh while removing', () => {
  const removing = (over: Partial<Deployment> = {}) => dep({ state: 'removing', removing_since: '2026-11-01T09:59:00.000Z', as_built: undefined, ...over });
  it('undeploying_failed becomes remove_failed', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'undeploying_failed', error: 'stuck' }));
    expect(await s.svc.refresh('u1', 'd-1')).toMatchObject({ state: 'remove_failed', error: 'stuck' });
  });
  it('still undeploying stays removing and deletes nothing', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'undeploying' }));
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    expect(s.projects.deleteConfig).not.toHaveBeenCalled();
  });
  it('still deployed with no undeploy reverts to deployed only after 5 minutes', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'deployed' }));
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    s.setClock('2026-11-01T10:05:00.000Z');
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('deployed');
  });
  it('ends removed only when both checks are empty, deleting the config and then the build project', async () => {
    const s = await setup(removing({ resource_group: 'aa-d-1' }));
    s.projects.getConfig.mockResolvedValue(view({ state: 'draft', undeployed: { result: 'succeeded' } }));
    s.projects.resources.mockResolvedValue([]);
    s.search.byTag.mockResolvedValue([]);
    const order: string[] = [];
    s.projects.deleteConfig.mockImplementation(async () => void order.push('config'));
    s.projects.deleteProject.mockImplementation(async () => void order.push('project'));
    const d = await s.svc.refresh('u1', 'd-1');
    expect(order).toEqual(['config', 'project']);
    expect(s.projects.deleteProject).toHaveBeenCalledWith('pr');
    expect(d.state).toBe('removed');
    expect(d.removed).toBe('2026-11-01T10:00:00.000Z');
  });
  it('waits for the search to catch up, then remove_failed naming leftovers, deleting nothing, and a retry goes on from the finished undeploy', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'draft', undeployed: { result: 'succeeded' } }));
    s.projects.resources.mockResolvedValue([]);
    let d = await s.svc.refresh('u1', 'd-1');
    expect(d).toMatchObject({ state: 'removing', note: "Waiting for IBM Cloud's search to catch up." });
    s.setClock('2026-11-01T10:14:00.000Z');
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    s.setClock('2026-11-01T10:16:00.000Z');
    d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('crn:vpc1');
    expect(d.error).toContain('crn:sg1');
    expect(s.projects.deleteConfig).not.toHaveBeenCalled();
    expect(s.projects.deleteProject).not.toHaveBeenCalled();
    const card = { id: 'p', model: 'claude', kind: 'remove_deployment', resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de', account_id: 'acc', iam_id: 'u1', params: { deployment_id: 'd-1', resource_group: 'rg' }, risk: 'high', summary: 's', exp: Date.now() + 60_000 } as unknown as Proposal;
    // Projects is as the real run left it after a finished undeploy: approved, last undeploy succeeded.
    s.projects.getConfig.mockResolvedValue(view({ state: 'approved', undeployed: { result: 'succeeded' } }));
    s.search.byTag.mockResolvedValue([]);
    expect(await startRemove(s.svc, card, vi.fn(async () => undefined))).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.projects.undeploy).not.toHaveBeenCalled();
    expect(s.projects.deleteConfig).toHaveBeenCalledWith('pr', 'cf');
    expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('removed');
  });
  it.each(['approved', 'draft', 'validated', 'something_new'])('state %s with no last_undeployed stays removing and deletes nothing', async (state) => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state }));
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    expect(s.projects.deleteConfig).not.toHaveBeenCalled();
    expect(s.projects.resources).not.toHaveBeenCalled();
  });
  it('a succeeded undeploy still undeploying does not proceed; a failed result does not either', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'undeploying', undeployed: { result: 'succeeded' } }));
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    s.projects.getConfig.mockResolvedValue(view({ state: 'draft', undeployed: { result: 'failed' } }));
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    expect(s.projects.deleteConfig).not.toHaveBeenCalled();
  });
  it('treats the old "passed" result as finished too', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'approved', undeployed: { result: 'passed' } }));
    s.projects.resources.mockResolvedValue([]);
    s.search.byTag.mockResolvedValue([]);
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removed');
  });
  it('an undeploy that ended approved (as the real run did) with the group and workspace still listed is removed', async () => {
    const s = await setup(removing({ resource_group: 'aa-d-1' }));
    s.projects.getConfig.mockResolvedValue(view({ state: 'approved', undeployed: { result: 'succeeded' } }));
    s.projects.resources.mockResolvedValue([
      { id: 'crn:rg', crn: 'crn:rg', type: 'resource-group' },
      { id: 'crn:ws', crn: 'crn:ws', type: 'workspace' },
    ]);
    s.search.byTag.mockResolvedValue([]);
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('removed');
    expect(s.projects.deleteConfig).toHaveBeenCalledWith('pr', 'cf');
    expect(s.projects.deleteProject).toHaveBeenCalledWith('pr');
  });
  it('any other listed resource, or a result that is not succeeded, still blocks removal', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'approved', undeployed: { result: 'succeeded' } }));
    s.projects.resources.mockResolvedValue([
      { id: 'crn:rg', crn: 'crn:rg', type: 'resource-group' },
      { id: 'crn:gw', crn: 'crn:gw', type: 'public-gateway' },
    ]);
    s.search.byTag.mockResolvedValue([]);
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('removing');
    expect(d.note).toBeDefined();
    expect(s.projects.deleteConfig).not.toHaveBeenCalled();
  });
  it.each(['in_progress', 'failed', 'something_new'])('an undeploy result of %s is not finished', async (result) => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'approved', undeployed: { result } }));
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    expect(s.projects.resources).not.toHaveBeenCalled();
    expect(s.projects.deleteConfig).not.toHaveBeenCalled();
  });
  it('gives up after 2 hours', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'approved' }));
    s.setClock('2026-11-01T11:58:00.000Z');
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
    s.setClock('2026-11-01T12:00:00.000Z');
    expect(await s.svc.refresh('u1', 'd-1')).toMatchObject({ state: 'remove_failed', error: 'IBM Cloud Projects has not finished removing this after 2 hours.' });
  });
  it('a delete that fails keeps removing with a note, and the third failure is remove_failed', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'draft', undeployed: { result: 'succeeded' } }));
    s.projects.resources.mockResolvedValue([]);
    s.search.byTag.mockResolvedValue([]);
    s.projects.deleteConfig.mockRejectedValue(new ProjectsError(500, 'busy'));
    let d = await s.svc.refresh('u1', 'd-1');
    expect(d).toMatchObject({ state: 'removing' });
    expect(d.note).toContain('plan could not be deleted');
    d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('removing');
    d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('plan could not be deleted');
  });
  it('an unreadable check is never treated as empty', async () => {
    const s = await setup(removing());
    s.projects.getConfig.mockResolvedValue(view({ state: 'draft', undeployed: { result: 'succeeded' } }));
    s.projects.resources.mockRejectedValue(new ProjectsError(500, 'boom'));
    s.search.byTag.mockResolvedValue([]);
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removing');
  });
});

describe('buildAsBuilt separates what the tag search can never find', () => {
  const A = 'crn:v1:bluemix:public';
  const rule = `${A}:ibm:global:a/0000::ibm_is_security_group_rule:r018-12ea`;
  const prefix = `${A}:ibm:global:a/0000::ibm_is_vpc_address_prefix:r018-aa/r018-bb`;
  const prefixes = `${A}:ibm:global:a/0000::ibm_is_vpc_address_prefixes:2026-11-02 11:58:44.301661531 +0000 UTC`;
  const rg = `${A}:resource-controller::a/0000::resource-group:abc123`;
  const ws = `${A}:schematics:eu-de:a/0000:guid1:workspace:eu-de.workspace.projects-service.x1`;
  it('drops the resource group and workspace, puts sub-resources in parts, keeps the rest as missing', async () => {
    const s = await setup(dep());
    s.projects.getConfig.mockResolvedValue(view({ state: 'deployed' }));
    s.projects.resources.mockResolvedValue([vpc.crn, rule, prefix, prefixes, rg, ws, 'crn:gone'].map((c) => ({ id: c, crn: c, type: 'x' })));
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.as_built?.[0]?.missing_from_plan).toEqual(['crn:gone']);
    expect(d.as_built?.[0]?.parts).toEqual(['ibm_is_security_group_rule r018-12ea', 'ibm_is_vpc_address_prefix r018-bb', 'ibm_is_vpc_address_prefixes 2026-11-02 11:58:44.301661531 +0000 UTC']);
  });
  it('renders parts only when there are some', () => {
    const base = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
    const heading = 'Parts of other resources (these cannot carry tags, so the tag search does not find them)';
    expect(renderAsBuilt(dep({ state: 'deployed', as_built: [{ ...base, parts: ['ibm_x r1'] }] }), entry)).toContain(heading);
    expect(renderAsBuilt(dep({ state: 'deployed', as_built: [base] }), entry)).not.toContain(heading);
  });
});

describe('renderAsBuilt', () => {
  const asBuilt = { written: 'w', resources: [{ type: 'vpc', name: '<b>vpc</b>', id: 'crn:vpc1', crn: 'crn:vpc1', region: 'eu-de', resource_group: 'rg', tags: ['aa-deployment:d-1'] }], missing_from_plan: ['crn:gone'], not_in_plan: [], access: ["Deployed with the user's own API key, in this build's own resource group rg"], day2: ['Cost: x'] };
  it('has the four sections in order, escapes names, and has no script', () => {
    const html = renderAsBuilt(dep({ state: 'deployed', as_built: [asBuilt] }), entry);
    const heads = [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]);
    expect(heads).toEqual(['What exists', 'Architecture diagram', 'Where it is and how it connects', 'Access and security in place', 'Day-2 operations']);
    expect(html).toContain('&lt;b&gt;vpc&lt;/b&gt;');
    expect(html).toContain('crn:gone');
    expect(html).not.toMatch(/<script/i);
  });
  it('puts the differences under What exists, before the diagram', () => {
    const html = renderAsBuilt(dep({ state: 'deployed', as_built: [asBuilt] }), entry);
    const at = (t: string) => html.indexOf(t);
    expect(at('Differences from what IBM Cloud Projects lists')).toBeGreaterThan(at('<h2>What exists</h2>'));
    expect(at('Differences from what IBM Cloud Projects lists')).toBeLessThan(at('<h2>Architecture diagram</h2>'));
  });
  it('shows the state stored when written, falling back to the current state for old records', () => {
    expect(renderAsBuilt(dep({ state: 'removed', as_built: [{ ...asBuilt, state_when_written: 'deployed' }] }), entry)).toContain('State when written: deployed.');
    expect(renderAsBuilt(dep({ state: 'removed', as_built: [asBuilt] }), entry)).toContain('State when written: removed.');
  });
  it('refuses a deployment with no as-built', () => {
    expect(() => renderAsBuilt(dep(), entry)).toThrow(/as-built/);
  });
});

describe('regenerate the as-built document', () => {
  const v1 = (): Deployment['as_built'] => [{ written: 'w1', resources: [{ type: 'vpc', name: 'my-vpc', id: 'crn:vpc1', crn: 'crn:vpc1', region: 'eu-de', resource_group: 'rg', tags: ['aa-deployment:d-1'] }], missing_from_plan: [], not_in_plan: [], access: ['a'], day2: ['d'] }];
  const deployed = (over: Partial<Deployment> = {}) => dep({ state: 'deployed', as_built: v1(), ...over });

  it('on a deployed deployment appends version 2 with changes and leaves version 1 deeply equal to before', async () => {
    const s = await setup(deployed());
    const before = structuredClone(v1());
    const d = await s.svc.regenerateAsBuilt('u1', 'd-1');
    expect(d.as_built).toHaveLength(2);
    expect(d.as_built?.[0]).toEqual(before![0]);
    expect(d.as_built?.[1].changes).toEqual([{ kind: 'added', type: 'security-group', name: 'my-sg', crn: 'crn:sg1' }]);
    expect((await s.store.getDeployment('u1', 'd-1'))?.as_built).toHaveLength(2);
  });
  it('refuses when not deployed, naming the state', async () => {
    const s = await setup(deployed({ state: 'validated' }));
    await expect(s.svc.regenerateAsBuilt('u1', 'd-1')).rejects.toMatchObject({ message: 'Only a deployed deployment can be regenerated; this one is validated.', code: 'state' });
  });
  it('refuses a missing deployment as not_found', async () => {
    const s = await setup(deployed());
    await expect(s.svc.regenerateAsBuilt('u1', 'nope')).rejects.toMatchObject({ code: 'not_found' });
  });
  it('a search failure adds no version', async () => {
    const s = await setup(deployed());
    s.search.byTag.mockRejectedValue(new Error('down'));
    await expect(s.svc.regenerateAsBuilt('u1', 'd-1')).rejects.toMatchObject({ message: 'IBM Cloud could not be read, so no new version was added.', code: 'unavailable' });
    expect((await s.store.getDeployment('u1', 'd-1'))?.as_built).toHaveLength(1);
  });
  it('an empty read when version 1 had resources adds no version and is not recorded as removed', async () => {
    const s = await setup(deployed());
    s.search.byTag.mockResolvedValue([]);
    s.projects.resources.mockResolvedValue([]);
    await expect(s.svc.regenerateAsBuilt('u1', 'd-1')).rejects.toMatchObject({ message: 'IBM Cloud returned nothing for this deployment, so no new version was added. Nothing is recorded as removed on an empty read.', code: 'unavailable' });
    expect((await s.store.getDeployment('u1', 'd-1'))?.as_built).toHaveLength(1);
  });
  it('an empty read is also refused when the Projects list is empty but the search failed', async () => {
    const s = await setup(deployed());
    s.projects.resources.mockResolvedValue([]);
    s.search.byTag.mockRejectedValue(new Error('down'));
    await expect(s.svc.regenerateAsBuilt('u1', 'd-1')).rejects.toMatchObject({ code: 'unavailable' });
    expect((await s.store.getDeployment('u1', 'd-1'))?.as_built).toHaveLength(1);
  });
  it('two regenerate calls started together add one version', async () => {
    const s = await setup(deployed(), undefined, undefined, 10);
    s.search.byTag.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 80)); return [vpc, sg]; });
    const out = await Promise.allSettled([s.svc.regenerateAsBuilt('u1', 'd-1'), s.svc.regenerateAsBuilt('u1', 'd-1')]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(out.find((o) => o.status === 'rejected')).toMatchObject({ reason: { code: 'busy' } });
    expect((await s.store.getDeployment('u1', 'd-1'))?.as_built).toHaveLength(2);
  });
  it('the page for version 2 has "Changes since the build" and version 1\'s page does not', async () => {
    const s = await setup(deployed());
    const d = await s.svc.regenerateAsBuilt('u1', 'd-1');
    const p2 = renderAsBuilt(d, entry, 2);
    expect(p2).toContain('Changes since the build');
    expect(p2).toContain('(version 2)');
    expect(p2).toContain('Compared with version 1, written');
    expect(p2).toContain('my-sg');
    expect(renderAsBuilt(d, entry, 1)).not.toContain('Changes since the build');
  });
  it('a version with no differences says None.', async () => {
    const s = await setup(deployed());
    s.search.byTag.mockResolvedValue([vpc]);
    s.projects.resources.mockResolvedValue([{ id: 'crn:vpc1', crn: 'crn:vpc1', type: 'vpc' }]);
    const d = await s.svc.regenerateAsBuilt('u1', 'd-1');
    expect(d.as_built?.[1].changes).toEqual([]);
    expect(renderAsBuilt(d, entry, 2)).toContain('None.');
  });
  it('an unguarded refresh write never drops a regenerated version', async () => {
    const s = await setup(deployed({ state: 'removing', removing_since: '2026-11-01T09:59:00.000Z' }));
    // The service read a record with one version while the store gained a second.
    const stored = deployed({ state: 'removing', removing_since: '2026-11-01T09:59:00.000Z' });
    stored.as_built = [...stored.as_built!, { ...stored.as_built![0], written: 'w2', changes: [] }];
    s.projects.getConfig.mockResolvedValue(view({ state: 'undeploying_failed', error: 'x' }));
    const realGet = s.store.getDeployment.bind(s.store);
    let first = true;
    s.store.getDeployment = (async (i: string, id: string) => {
      const cur = await realGet(i, id);
      if (first) { first = false; return cur; }
      return stored;
    }) as typeof s.store.getDeployment;
    const next = await s.svc.refresh('u1', 'd-1');
    expect(next.state).toBe('remove_failed');
    expect((await realGet('u1', 'd-1'))?.as_built).toHaveLength(2);
  });
  it('tags stripped from every resource is refused even though Projects still lists them', async () => {
    const s = await setup(deployed());
    s.search.byTag.mockResolvedValue([]);
    await expect(s.svc.regenerateAsBuilt('u1', 'd-1')).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('returned nothing') });
    expect((await s.store.getDeployment('u1', 'd-1'))?.as_built).toHaveLength(1);
  });
  it('a second regenerate within a minute returns the existing version without reading again; after a minute it adds one', async () => {
    const s = await setup(deployed());
    const a = await s.svc.regenerateAsBuilt('u1', 'd-1');
    expect(a.as_built).toHaveLength(2);
    const calls = s.search.byTag.mock.calls.length;
    s.setClock('2026-11-01T10:00:59.000Z');
    const b = await s.svc.regenerateAsBuilt('u1', 'd-1');
    expect(b.as_built).toHaveLength(2);
    expect(b.reused).toBe(true);
    expect(a.reused).toBeUndefined();
    expect(s.search.byTag.mock.calls.length).toBe(calls);
    s.setClock('2026-11-01T10:01:01.000Z');
    expect((await s.svc.regenerateAsBuilt('u1', 'd-1')).as_built).toHaveLength(3);
  });
  it('stores the state at write time on each version', async () => {
    const s = await setup(deployed());
    const d = await s.svc.regenerateAsBuilt('u1', 'd-1');
    expect(d.as_built!.at(-1)!.state_when_written).toBe('deployed');
  });
  it('a slow deploying to deployed read-back does not overwrite a removal that started meanwhile', async () => {
    const cr = 'crn:v1:bluemix:public:is:eu-de:a/acc::vpc:v1';
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const inventory = vi.fn(async (): Promise<VpcInventory> => {
      await gate;
      return { vpcs: [], subnets: [], instances: [], publicGateways: [], floatingIps: [], securityGroups: [], networkAcls: [], loadBalancers: [], failed: [] };
    });
    const s = await setup(dep(), undefined, { inventory });
    s.search.byTag.mockResolvedValue([{ ...vpc, crn: cr }]);
    s.projects.getConfig.mockResolvedValue(view({ state: 'deployed' }));
    const refreshing = s.svc.refresh('u1', 'd-1');
    await vi.waitFor(() => expect(inventory).toHaveBeenCalled());
    await s.store.putDeployment({ ...(await s.store.getDeployment('u1', 'd-1'))!, state: 'removing', removing_since: '2026-11-01T10:00:00.000Z' });
    release();
    const out = await refreshing;
    expect(out.state).toBe('removing');
    expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('removing');
  });
});
