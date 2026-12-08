import { describe, expect, it, vi } from 'vitest';
import { startCreateGroup, startDeploy, startRemove, startUseGroup } from '../deploy/actions.js';
import { OUTSIDE_GROUP, checkGroupInputs, groupsOf, pickGroup } from '../deploy/fence.js';
import { inputsDigest } from '../deploy/inputs.js';
import { checkTransitGateway } from '../deploy/custom/check.js';
import { DeployRefusal, DeployService } from '../deploy/service.js';
import type { ProjectsClient } from '../deploy/projects.js';
import type { Deployment } from '../deploy/types.js';
import { signProposal, verifyProposal, type Proposal } from '../changes/proposal.js';
import type { Entry } from '../corpus/types.js';
import { deployTools } from '../tools/deploy.js';
import type { ToolContext } from '../tools/types.js';
import { createMemoryStore } from '../store/memory.js';

const PLAIN = 'This change is outside the resource groups in the approved design. To change something there, the card for this change must name it and its resource group.';

const flavor = {
  name: 'standard', label: 'Standard', version: '1.0.0', version_locator: 'cat.1.0.0-ver',
  inputs: [
    { name: 'prefix', type: 'string', default: null, required: true, description: '' },
    { name: 'existing_resource_group_name', type: 'string', default: 'Default', required: false, description: '' },
    { name: 'kms_resource_group', type: 'string', default: null, required: false, description: '' },
    { name: 'resource_tags', type: 'array', default: [], required: false, description: '' },
  ],
};
const entry = { id: 'cat-1', type: 'deployable', deploys_with: 'projects', title: 'T', source: { kind: 'catalog', url: 'u', offering_id: 'off-1' }, flavors: [flavor] } as unknown as Entry;

function setup(opts: { exists?: (name: string) => boolean } = {}) {
  const store = createMemoryStore();
  const projects = {
    createProject: vi.fn(async () => ({ id: 'proj-new' })),
    createConfig: vi.fn(async () => ({ id: 'cfg1', version: 1 })),
    validate: vi.fn(async () => undefined),
    getConfig: vi.fn(async () => ({ state: 'validated', version: 1 })),
    updateInputs: vi.fn(async () => ({ version: 2 })),
    approve: vi.fn(async () => undefined),
    deploy: vi.fn(async () => undefined),
    undeploy: vi.fn(async () => undefined),
    resources: vi.fn(async () => []),
    deleteConfig: vi.fn(async () => undefined),
    deleteProject: vi.fn(async () => undefined),
  };
  const made = new Set<string>();
  const platform = {
    groupId: vi.fn(async (name: string) => (made.has(name) || !opts.exists || opts.exists(name) ? `id-${name}` : undefined)),
    createGroup: vi.fn(async (name: string) => { made.add(name); }),
  };
  const canCreate = vi.fn(async (_c?: unknown, _i?: string, _g?: string): Promise<{ ok: boolean; reason: string }> => ({ ok: true, reason: '' }));
  const svc = new DeployService({
    appAccount: 'acc', projects: projects as unknown as ProjectsClient, platform: platform as never, search: { byTag: async () => [] } as never,
    auth: { configured: () => true, apiKey: () => 'the-key', token: async () => 't', refreshToken: async () => 'r' },
    store, corpus: { ready: async () => undefined, get: (id) => (id === 'cat-1' ? entry : undefined) }, canCreate: canCreate as never,
    newId: () => 'd-1', now: () => new Date('2026-12-07T10:00:00.000Z'), stepSettle: async () => undefined,
  });
  const ctx = { client: {}, emit: () => undefined, changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store, secret: Buffer.alloc(1), model: 'claude' } } as unknown as ToolContext;
  return { svc, ctx, store, projects, platform, canCreate };
}

const base = { entry_id: 'cat-1', flavor: 'standard', name: 'My app', region: 'eu-de', inputs: { prefix: 'abc' } };
const design = { intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'], security_ops: [] };
const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', account_id: 'acc', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'aa-d-1', resource_groups: ['aa-d-1', 'net-prod'], inputs: {}, project_id: 'pr', config_id: 'cf', config_version: 1, state: 'validated',
  sdd: [{ version: 1, config_version: 1, written: 't', design: design as never }], ...over,
});
const card = (kind: Proposal['kind'], params: Record<string, unknown>): Proposal => ({
  id: 'p-1', model: 'claude', kind, resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
  account_id: 'acc', iam_id: 'u1', params: { deployment_id: 'd-1', sdd_version: 1, config_version: 1, inputs_digest: inputsDigest({}), ...params }, risk: 'high', summary: 's', exp: Date.now() + 60_000,
});
const rec = () => vi.fn(async () => undefined);
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { if (e instanceof DeployRefusal) return e.message; throw e; }
  throw new Error('expected a refusal');
};

describe('the list of approved groups', () => {
  it('reads an old record with one group as a list of one, and a new record as its list', () => {
    expect(groupsOf({ resource_group: 'rg' })).toEqual(['rg']);
    expect(groupsOf({ resource_group: 'a', resource_groups: ['a', 'b'] })).toEqual(['a', 'b']);
  });
  it('the fence message is plain and says what to do', () => {
    expect(OUTSIDE_GROUP).toBe(PLAIN);
  });
  it('pickGroup accepts any approved group and refuses one in none', () => {
    expect(pickGroup('net-prod', ['aa-d-1', 'net-prod'])).toBe('net-prod');
    expect(pickGroup(undefined, ['aa-d-1', 'net-prod'])).toBe('aa-d-1');
    expect(() => pickGroup('Default', ['aa-d-1', 'net-prod'])).toThrow(new DeployRefusal(OUTSIDE_GROUP));
  });
  it('the input fence accepts a group key naming any approved group, at any depth, and refuses one in none', () => {
    const groups = ['aa-d-1', 'net-prod'];
    expect(() => checkGroupInputs({ kms_resource_group: 'net-prod', vpcs: [{ resource_group: 'aa-d-1' }] }, groups)).not.toThrow();
    expect(() => checkGroupInputs({ kms_resource_group: 'prod' }, groups)).toThrow(OUTSIDE_GROUP);
    expect(() => checkGroupInputs({ vpcs: [{ resource_group: 'prod' }] }, groups)).toThrow(OUTSIDE_GROUP);
  });
});

const planning = (over: Partial<Deployment> = {}): Deployment => dep({ state: 'planning', project_id: undefined, config_id: undefined, resource_groups: undefined, requested_groups: ['net-prod'], ...over });

describe('plan: extra groups asked for with the design are not approved by asking', () => {
  it('stores only the main group as approved, keeps the asked-for groups apart, and creates nothing', async () => {
    const s = setup({ exists: (n) => n !== 'data-prod' });
    const d = await s.svc.plan(s.ctx, { ...base, extra_groups: ['net-prod', 'data-prod'] });
    expect(d).toMatchObject({ state: 'planning', resource_group: 'aa-d-1', requested_groups: ['net-prod', 'data-prod'], pending_groups: [{ name: 'net-prod', exists: true }, { name: 'data-prod', exists: false }] });
    expect(d.resource_groups).toBeUndefined();
    expect(s.platform.createGroup).not.toHaveBeenCalled();
    expect(s.projects.createProject).not.toHaveBeenCalled();
    expect(s.canCreate).not.toHaveBeenCalled();
  });
  it('even when every group exists, the plan waits for a card for each extra group', async () => {
    const s = setup();
    const d = await s.svc.plan(s.ctx, { ...base, extra_groups: ['net-prod'] });
    expect(d).toMatchObject({ state: 'planning', pending_groups: [{ name: 'net-prod', exists: true }] });
    expect(s.projects.createProject).not.toHaveBeenCalled();
  });
  it('an input that names a group the model only asked for is refused until its card is approved', async () => {
    const s = setup();
    await s.store.putDeployment(planning());
    await expect(s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1', inputs: { prefix: 'a', kms_resource_group: 'net-prod' } })).rejects.toThrow(OUTSIDE_GROUP);
  });
  it('after the use-group card is approved the plan goes on: the project is in the main group, the extra group is approved, and an input may name it', async () => {
    const s = setup();
    await s.store.putDeployment(planning({ pending_groups: [{ name: 'net-prod', exists: true }] }));
    expect(await startUseGroup(s.svc, card('use_resource_group', { resource_group: 'net-prod' }), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.createGroup).not.toHaveBeenCalled();
    const d = await s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1', inputs: { prefix: 'a', kms_resource_group: 'net-prod' } });
    expect(d).toMatchObject({ state: 'validating', resource_group: 'aa-d-1', resource_groups: ['aa-d-1', 'net-prod'] });
    expect(d.pending_groups).toBeUndefined();
    expect(s.projects.createProject).toHaveBeenCalledExactlyOnceWith({ name: 'aa-d-1', description: 'My app', resourceGroup: 'aa-d-1' });
    await expect(s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1', inputs: { prefix: 'a', kms_resource_group: 'prod' } })).rejects.toThrow(OUTSIDE_GROUP);
  });
  it('the rights are checked in every approved group, and a failure in an extra group refuses before anything is created', async () => {
    const s = setup();
    s.canCreate.mockImplementation((async (_c: unknown, _i: string, g: string) => (g === 'net-prod' ? { ok: false, reason: `no rights in ${g}` } : { ok: true, reason: '' })) as never);
    await s.store.putDeployment(planning({ resource_groups: ['aa-d-1', 'net-prod'] }));
    await expect(s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1' })).rejects.toThrow('no rights in net-prod');
    expect(s.projects.createProject).not.toHaveBeenCalled();
  });
  it('a deploy card is refused when the rights are missing in an extra group', async () => {
    const s = setup();
    s.canCreate.mockImplementation((async (_c: unknown, _i: string, g: string) => (g === 'net-prod' ? { ok: false, reason: `no rights in ${g}` } : { ok: true, reason: '' })) as never);
    expect(await s.svc.createRefusal(s.ctx, dep())).toBe('no rights in net-prod');
  });
  it.each([
    ['a name with a space', ['net prod']],
    ['a template', ['net-${x}']],
    ['a brace', ['net{']],
    ['an empty name', ['']],
    ['a repeated name', ['net-prod', 'net-prod']],
    ['the main group again', ['aa-d-1']],
    ['more than five', ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']],
    ['a secret-looking value', ['ghp_abcdefghijklmnopqrstuvwxyz0123456789']],
  ])('refuses %s, with no call to IBM Cloud and nothing stored', async (_n, extra) => {
    const s = setup();
    await expect(s.svc.plan(s.ctx, { ...base, extra_groups: extra })).rejects.toBeInstanceOf(DeployRefusal);
    expect(s.platform.groupId).not.toHaveBeenCalled();
    expect(s.projects.createProject).not.toHaveBeenCalled();
    expect(await s.store.listDeployments('u1')).toEqual([]);
  });
  it('a re-plan keeps the asked-for groups when none are given, and refuses a different list', async () => {
    const s = setup();
    await s.store.putDeployment(dep({ state: 'validated' , requested_groups: ['net-prod'] }));
    const kept = await s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1' });
    expect(kept.resource_groups).toEqual(['aa-d-1', 'net-prod']);
    const s2 = setup();
    await s2.store.putDeployment(dep({ state: 'validated', requested_groups: ['net-prod'] }));
    expect(await refusal(s2.svc.plan(s2.ctx, { ...base, deployment_id: 'd-1', extra_groups: ['other'] }))).toMatch(/fixed when the build is first planned/);
    expect(s2.projects.updateInputs).not.toHaveBeenCalled();
  });
});

describe('group cards', () => {
  const cards: Proposal[] = [];
  const cctx = {
    client: {}, apiKey: 'k', signal: new AbortController().signal,
    emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') cards.push((e.data as { proposal: Proposal }).proposal); },
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'a' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' },
  } as unknown as ToolContext;
  const planTool = (d: Deployment) => deployTools({ configured: () => true, plan: vi.fn(async () => d) } as unknown as DeployService, { passwordInputs: async () => [], inputTypes: async () => ({}) })[0];
  const args = { entry_id: 'e', flavor: 'f', name: 'net', region: 'eu-de', inputs: [] as { name: string; value: string }[] };

  it('each group waiting for approval gets its own card: create when it does not exist, use when it does', async () => {
    cards.length = 0;
    const tool = planTool(planning({ name: 'net', requested_groups: ['net-prod', 'data-prod'], pending_groups: [{ name: 'aa-d-1', exists: false }, { name: 'net-prod', exists: true }, { name: 'data-prod', exists: false }] }));
    const r = await tool.run(cctx, tool.input.parse({ ...args, extra_resource_groups: ['net-prod', 'data-prod'] }));
    expect(cards.map((c) => [c.kind, c.params.resource_group])).toEqual([['create_resource_group', 'aa-d-1'], ['use_resource_group', 'net-prod'], ['create_resource_group', 'data-prod']]);
    expect(cards[1].summary).toBe('Allow net to use the existing resource group net-prod. The build may then change things in it.');
    expect(cards[2].summary).toBe('Create the resource group data-prod for net.');
    expect(r.data).toMatchObject({ state: 'planning', resource_group: 'aa-d-1', requested_groups: ['net-prod', 'data-prod'] });
  });
  it('passes the extra groups to the plan, and nothing when there are none', async () => {
    const planFn = vi.fn(async () => dep({ state: 'validating' }));
    const tool = deployTools({ configured: () => true, plan: planFn } as unknown as DeployService, { passwordInputs: async () => [], inputTypes: async () => ({}) })[0];
    await tool.run(cctx, tool.input.parse({ ...args, extra_resource_groups: ['net-prod'] }));
    expect((planFn.mock.calls[0] as unknown[])[1]).toMatchObject({ extra_groups: ['net-prod'] });
    planFn.mockClear();
    await tool.run(cctx, tool.input.parse(args));
    expect((planFn.mock.calls[0] as unknown[])[1]).not.toHaveProperty('extra_groups');
  });
  it('an approved create-group card creates the group, approves it and records that this build made it', async () => {
    const s = setup({ exists: () => false });
    await s.store.putDeployment(planning({ pending_groups: [{ name: 'net-prod', exists: false }] }));
    expect(await startCreateGroup(s.svc, card('create_resource_group', { resource_group: 'net-prod' }), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.createGroup).toHaveBeenCalledExactlyOnceWith('net-prod', 'acc');
    expect(await s.store.getDeployment('u1', 'd-1')).toMatchObject({ resource_groups: ['aa-d-1', 'net-prod'], created_groups: ['net-prod'] });
  });
  it('a use-group card does not record the group as created, and creates nothing', async () => {
    const s = setup();
    await s.store.putDeployment(planning());
    expect(await startUseGroup(s.svc, card('use_resource_group', { resource_group: 'net-prod' }), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    const d = (await s.store.getDeployment('u1', 'd-1'))!;
    expect(d.resource_groups).toEqual(['aa-d-1', 'net-prod']);
    expect(d.created_groups).toBeUndefined();
    expect(s.platform.createGroup).not.toHaveBeenCalled();
  });
  it('a create-group card for a group that already exists is refused: it must be approved with a use-group card', async () => {
    const s = setup();
    await s.store.putDeployment(planning());
    const r = await startCreateGroup(s.svc, card('create_resource_group', { resource_group: 'net-prod' }), rec());
    expect(r).toMatchObject({ ok: false });
    expect((await s.store.getDeployment('u1', 'd-1'))!.resource_groups).toBeUndefined();
  });
  it('a use-group card for a group that does not exist is refused', async () => {
    const s = setup({ exists: () => false });
    await s.store.putDeployment(planning());
    expect(await startUseGroup(s.svc, card('use_resource_group', { resource_group: 'net-prod' }), rec())).toMatchObject({ ok: false });
  });
  it('a card for a group the design never named cannot approve it, for either kind', async () => {
    const s = setup();
    await s.store.putDeployment(planning());
    expect(await startUseGroup(s.svc, card('use_resource_group', { resource_group: 'Default' }), rec())).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    expect(await startCreateGroup(s.svc, card('create_resource_group', { resource_group: 'Default' }), rec())).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    expect((await s.store.getDeployment('u1', 'd-1'))!.resource_groups).toBeUndefined();
  });
  it('the card is signed per run and names its group, so it cannot be reused for another group or another run', () => {
    const secret = Buffer.alloc(32, 1);
    const token = signProposal({ ...card('use_resource_group', { resource_group: 'net-prod' }), risk: 'medium' }, secret);
    expect(verifyProposal(token, secret, Date.now()).params.resource_group).toBe('net-prod');
    expect(() => verifyProposal(token, Buffer.alloc(32, 2), Date.now())).toThrow();
    const [body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), params: { deployment_id: 'd-1', resource_group: 'other' } })).toString('base64url');
    expect(() => verifyProposal(`${forged}.${mac}`, secret, Date.now())).toThrow();
  });
});

describe('approval cards carry the whole group list', () => {
  const deployCard = (groups: string[]) => card('deploy_package', { resource_group: groups[0], resource_groups: groups });
  it('the deploy and remove cards say the main group and the list', async () => {
    const issued: Proposal[] = [];
    const cctx = { client: {}, emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') issued.push((e.data as { proposal: Proposal }).proposal); },
      changes: { identity: async () => ({ iamId: 'u1', accountId: 'a' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' } } as unknown as ToolContext;
    const tool = deployTools({ configured: () => true, refresh: vi.fn(async () => dep({ inputs: { prefix: 'a' }, input_set: { set_by: {}, unset: [], secrets: [] } as never })), createRefusal: async () => undefined, vpcInUse: async () => undefined } as unknown as DeployService, { passwordInputs: async () => [], inputTypes: async () => ({}) })[3];
    await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'remove' }));
    expect(issued[0].params).toMatchObject({ resource_group: 'aa-d-1', resource_groups: ['aa-d-1', 'net-prod'] });
    expect(issued[0].summary).toContain('Main group: aa-d-1. Other groups in the design: net-prod.');
  });
  it('a card whose list is not the approved list is refused, with no change, for deploy and for remove', async () => {
    for (const groups of [['aa-d-1'], ['aa-d-1', 'other'], ['net-prod', 'aa-d-1']]) {
      const s = setup();
      await s.store.putDeployment(dep());
      expect(await startDeploy(s.svc, deployCard(groups), rec())).toEqual({ ok: false, reason: OUTSIDE_GROUP });
      expect(await startRemove(s.svc, card('remove_deployment', { resource_group: groups[0], resource_groups: groups }), rec())).toEqual({ ok: false, reason: OUTSIDE_GROUP });
      expect(s.projects.deploy).not.toHaveBeenCalled();
      expect(s.projects.undeploy).not.toHaveBeenCalled();
    }
  });
  it('a card with the approved list goes ahead', async () => {
    const s = setup();
    s.projects.getConfig.mockResolvedValue({ state: 'validated', version: 1, preview: { add: 1, update: 0, destroy: 0, resources: [], validated_at: 't', validated_version: 1 } } as never);
    await s.store.putDeployment(dep());
    expect(await startDeploy(s.svc, deployCard(['aa-d-1', 'net-prod']), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
  });
  it('an old card with one group still works for an old record with one group', async () => {
    const s = setup();
    s.projects.getConfig.mockResolvedValue({ state: 'validated', version: 1, preview: { add: 1, update: 0, destroy: 0, resources: [], validated_at: 't', validated_version: 1 } } as never);
    await s.store.putDeployment(dep({ resource_groups: undefined }));
    expect(await startDeploy(s.svc, card('deploy_package', { resource_group: 'aa-d-1' }), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
  });
  it('the signed card changes when the group list changes', () => {
    const secret = Buffer.alloc(32, 1);
    // The card's expiry is part of what is signed and is made from the clock, so it is fixed here: two cards made in different milliseconds would otherwise differ.
    const fixed = (groups: string[]) => ({ ...deployCard(groups), exp: 1_800_000_000_000 });
    const a = signProposal(fixed(['aa-d-1']), secret);
    const b = signProposal(fixed(['aa-d-1', 'net-prod']), secret);
    expect(a).not.toBe(b);
    expect(signProposal(fixed(['aa-d-1', 'net-prod']), secret)).toBe(b);
  });
});

describe('removing a build with several groups', () => {
  it('deletes the build project and config, and creates or touches no resource group', async () => {
    const s = setup();
    await s.store.putDeployment(dep({ state: 'removing', removing_since: '2026-12-07T09:00:00.000Z', undeployed_at: '2026-12-07T09:59:00.000Z' }));
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('removed');
    expect(s.projects.deleteProject).toHaveBeenCalledWith('pr');
    expect(s.platform.createGroup).not.toHaveBeenCalled();
    expect(Object.keys(s.platform).filter((k) => /delete|remove/i.test(k))).toEqual([]);
  });
});

describe('Transit Gateway joins an existing VPC only when the card names it', () => {
  const crn = (id: string) => `crn:v1:bluemix:public:is:eu-de:a/acct::vpc:${id}`;
  const clientFor = (groups: Record<string, string | 'fail' | undefined>) => ({
    client: {
      get: vi.fn(async (url: string) => {
        const id = /\/vpcs\/([^/?]+)/.exec(url)![1];
        const g = groups[id];
        if (!g || g === 'fail') throw new Error('404');
        return { data: { id, name: `name-${id}`, resource_group: { name: g } }, call: {} };
      }),
      getAll: vi.fn(async (url: string) => {
        const id = /\/vpcs\/([^/]+)\/address_prefixes/.exec(url)![1];
        return { items: [{ cidr: id === 'a' ? '10.1.0.0/16' : '10.2.0.0/16' }], calls: [] };
      }),
    },
  } as unknown as ToolContext);
  const deps = { tgw: { gatewaysFor: vi.fn(async () => []) }, groups: ['aa-d-1'], canChange: async () => ({ ok: true, reason: '' }) };
  const ask = (ctx: ToolContext, ids: string[], over: Partial<typeof deps> = {}) => checkTransitGateway({ vpc_crns: ids.map(crn), routing: 'auto' }, ctx, { ...deps, ...over });

  it('an existing VPC in a group the user did not build is joined and listed as an outside change with the group the lookup returned', async () => {
    const o = await ask(clientFor({ a: 'aa-d-1', b: 'shared-net' }), ['a', 'b']);
    expect(o.ok && o.outside).toEqual([{ crn: crn('b'), name: 'name-b', kind: 'vpc', resource_group: 'shared-net', action: expect.any(String) }]);
  });
  it('a VPC in any approved group is not an outside change', async () => {
    const o = await ask(clientFor({ a: 'aa-d-1', b: 'net-prod' }), ['a', 'b'], { groups: ['aa-d-1', 'net-prod'] });
    expect(o.ok && o.outside).toEqual([]);
  });
  it('refuses when the lookup fails or the VPC is not found', async () => {
    for (const lookup of [{ a: 'aa-d-1', b: 'fail' as const }, { a: 'aa-d-1' }]) {
      const o = await ask(clientFor(lookup), ['a', 'b']);
      expect(o.ok).toBe(false);
      expect(!o.ok && o.reason).toContain(crn('b'));
    }
  });

  describe('the approval card for a gateway build', () => {
    const outside = [{ crn: crn('b'), name: 'name-b', kind: 'vpc' as const, resource_group: 'shared-net', action: 'joined' }];
    const tgwDep = (over: Partial<Deployment> = {}) => dep({ resource_groups: ['aa-d-1'], engine: 'custom', project_id: undefined, config_id: undefined,
      custom: { kind: 'transit-gateway', files: {}, files_versions: [], outside, routing: 'local', vpcs: [], workspace_id: 'ws', template_id: 't', ledger: [], attempts: [], last_plan: { resources: [], unreadable: [], job_id: 'j', read_at: 't' } }, ...over });
    const named = (o: { crn: string; resource_group: string }[]) => card('deploy_package', { resource_group: 'aa-d-1', resource_groups: ['aa-d-1'], outside_changes: o.map((x) => ({ kind: 'vpc', crn: x.crn, name: 'name-b', resource_group: x.resource_group })) });
    const approve = async (c: Proposal) => {
      const s = setup();
      await s.store.putDeployment(tgwDep());
      return { r: await startDeploy(s.svc, c, rec()), s };
    };
    it('the card the propose tool really issues carries the groups and the outside change, and approving it goes ahead', async () => {
      const issued: Proposal[] = [];
      const cctx = { client: {}, emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') issued.push((e.data as { proposal: Proposal }).proposal); },
        changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' } } as unknown as ToolContext;
      const stored = tgwDep();
      const tool = deployTools({ configured: () => true, refresh: vi.fn(async () => stored), createRefusal: async () => undefined, vpcInUse: async () => undefined } as unknown as DeployService, { passwordInputs: async () => [] })[3];
      await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'deploy' }));
      expect(issued[0].params).toMatchObject({ resource_group: 'aa-d-1', resource_groups: ['aa-d-1'], outside_changes: [{ kind: 'vpc', crn: crn('b'), name: 'name-b', resource_group: 'shared-net' }] });
      const s = setup();
      await s.store.putDeployment(stored);
      expect(await startDeploy(s.svc, issued[0], rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    });
    it('goes ahead when it names the VPC and the group the lookup returned', async () => {
      const { r, s } = await approve(named([{ crn: crn('b'), resource_group: 'shared-net' }]));
      expect(r).toEqual({ ok: true, deployment_id: 'd-1' });
      expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('deploying');
    });
    it('is refused when it names the wrong group', async () => {
      const { r, s } = await approve(named([{ crn: crn('b'), resource_group: 'another-group' }]));
      expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
      expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('validated');
    });
    it('is refused when it was signed for another VPC', async () => {
      const { r } = await approve(named([{ crn: crn('a'), resource_group: 'shared-net' }]));
      expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    });
    it('is refused when it names no outside change at all', async () => {
      const { r } = await approve(card('deploy_package', { resource_group: 'aa-d-1', resource_groups: ['aa-d-1'] }));
      expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    });
    it('is refused when it names an extra VPC the build does not join', async () => {
      const { r } = await approve(named([{ crn: crn('b'), resource_group: 'shared-net' }, { crn: crn('c'), resource_group: 'shared-net' }]));
      expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    });
  });
});
