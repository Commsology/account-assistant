import { inputsDigest } from '../deploy/inputs.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { startCreateGroup, startDeploy, startRemove } from '../deploy/actions.js';
import { OUTSIDE_GROUP, checkGroupInputs, pickGroup } from '../deploy/fence.js';
import { DeployRefusal, DeployService } from '../deploy/service.js';
import { ProjectsError, type ProjectsClient } from '../deploy/projects.js';
import type { Deployment } from '../deploy/types.js';
import type { Proposal } from '../changes/proposal.js';
import type { Entry } from '../corpus/types.js';
import type { ToolContext } from '../tools/types.js';
import { createMemoryStore } from '../store/memory.js';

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

function setup(opts: { group?: string | undefined; can?: (service?: string) => { ok: boolean; reason: string } } = {}) {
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
  let made = false;
  const platform = {
    // Once the group is created IBM Cloud has an ID for it.
    groupId: vi.fn(async () => (made ? 'rg-id' : 'group' in opts ? opts.group : 'rg-id')),
    createGroup: vi.fn(async () => { made = true; }),
    createCos: vi.fn(), findInstanceByName: vi.fn(), deleteCos: vi.fn(), getCos: vi.fn(), attachTag: vi.fn(),
  };
  const ks = Object.fromEntries(['flavors', 'versions', 'findClusterByName', 'createCluster', 'getCluster', 'workers', 'addons', 'enableAddon', 'deleteCluster'].map((k) => [k, vi.fn()]));
  const schematics = Object.fromEntries(['createWorkspace', 'upload', 'setVariables', 'plan', 'apply', 'destroy', 'job', 'log', 'resources', 'jobs', 'busy', 'deleteWorkspace'].map((k) => [k, vi.fn()]));
  const tgw = Object.fromEntries(['get', 'connections', 'deleteConnection', 'deleteGateway', 'gatewaysFor', 'findByTag'].map((k) => [k, vi.fn()]));
  const vpc = { inventory: vi.fn(), subnets: vi.fn() };
  const search = { byTag: vi.fn(async () => []) };
  const canCreate = vi.fn(async (_c: unknown, _i: string, _g: string, _a: string, service?: string) => opts.can?.(service) ?? { ok: true, reason: '' });
  const svc = new DeployService({
    appAccount: 'acc', projects: projects as unknown as ProjectsClient, platform: platform as never, ks: ks as never, schematics: schematics as never, tgw: tgw as never, vpc: vpc as never, search: search as never,
    auth: { configured: () => true, apiKey: () => 'the-key', token: async () => 't', refreshToken: async () => 'r' },
    store, corpus: { ready: async () => undefined, get: (id) => (id === 'cat-1' ? entry : undefined) }, canCreate: canCreate as never,
    newId: () => 'd-1', now: () => new Date('2026-12-07T10:00:00.000Z'), stepSettle: async () => undefined,
  });
  const ctx = { client: {}, emit: () => undefined, changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store, secret: Buffer.alloc(1), model: 'claude' } } as unknown as ToolContext;
  /** No call reached IBM Cloud: not one client method was used. */
  const noApiCall = () => {
    for (const f of [...Object.values(projects), ...Object.values(platform), ...Object.values(ks), ...Object.values(schematics), ...Object.values(tgw), ...Object.values(vpc), search.byTag, canCreate]) expect(f).not.toHaveBeenCalled();
  };
  return { svc, ctx, store, projects, platform, canCreate, ks, schematics, tgw, noApiCall };
}

const base = { entry_id: 'cat-1', flavor: 'standard', name: 'My app', region: 'eu-de', inputs: { prefix: 'abc' } };
const design = { intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'], security_ops: [] };
const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', account_id: 'acc', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'aa-d-1', inputs: {}, project_id: 'pr', config_id: 'cf', config_version: 1, state: 'validated',
  sdd: [{ version: 1, config_version: 1, written: 't', design: design as never }], ...over,
});
const card = (kind: Proposal['kind'], params: Record<string, unknown>): Proposal => ({
  id: 'p-1', model: 'claude', kind, resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
  account_id: 'acc', iam_id: 'u1', params: { deployment_id: 'd-1', sdd_version: 1, config_version: 1, inputs_digest: inputsDigest({}), ...params }, risk: 'high', summary: 's', exp: Date.now() + 60_000,
});

describe('pickGroup', () => {
  it('gives the approved group when none or the same is asked for, and refuses any other', () => {
    expect(pickGroup(undefined, 'aa-d-1')).toBe('aa-d-1');
    expect(pickGroup('aa-d-1', 'aa-d-1')).toBe('aa-d-1');
    expect(() => pickGroup('Default', 'aa-d-1')).toThrow(new DeployRefusal(OUTSIDE_GROUP));
    expect(OUTSIDE_GROUP).toBe('This change is outside the resource groups in the approved design. To change something there, the card for this change must name it and its resource group.');
  });
  it('checks every input whose name names a resource group', () => {
    expect(() => checkGroupInputs({ existing_resource_group_name: 'aa-d-1', prefix: 'x' }, 'aa-d-1')).not.toThrow();
    expect(() => checkGroupInputs({ kms_resource_group: 'prod' }, 'aa-d-1')).toThrow(OUTSIDE_GROUP);
    expect(() => checkGroupInputs({ Resource_Group_Id: 7 }, 'aa-d-1')).toThrow(OUTSIDE_GROUP);
  });
  it('looks inside lists and objects, at any depth, for a key naming a resource group', () => {
    for (const inputs of [
      { clusters: [{ name: 'c1', resource_group: 'prod' }] },
      { vpcs: { main: { subnets: [{ resource_group_id: 'rg-123' }] } } },
      { spec: [{ resource_group_name: 'Default' }] },
      { kms: { key_ring: { kms_resource_group: 'prod' } } },
      { kms: [{ key_resource_group_id: 'rg-9' }] },
      { clusters: '[{"name":"c1","resource_group":"prod"}]' },
    ]) expect(() => checkGroupInputs(inputs, 'aa-d-1'), JSON.stringify(inputs)).toThrow(OUTSIDE_GROUP);
    expect(() => checkGroupInputs({ clusters: [{ name: 'c1', resource_group: 'aa-d-1', tags: ['x'] }], note: 'resource_group: prod' }, 'aa-d-1')).not.toThrow();
  });
  it('refuses text that looks like a list or object but is not JSON, such as HCL, at any depth, naming where it is', () => {
    const hcl = '[{ name = "v", subnet_name = "subnet-a", resource_group = "rg-prod-id" }]';
    for (const [inputs, where] of [
      [{ vpn_gateways: hcl }, /vpn_gateways/],
      [{ a: { b: [{ c: ' { x = 1 } ' }] } }, /a\.b\[0\]\.c/],
      [{ a: JSON.stringify({ gateways: hcl }) }, /a\.gateways/],
    ] as [Record<string, unknown>, RegExp][]) {
      const err = (() => { try { checkGroupInputs(inputs, 'aa-d-1'); } catch (e) { return e as Error; } return undefined; })();
      expect(err, JSON.stringify(inputs)).toBeInstanceOf(DeployRefusal);
      expect(err!.message).toMatch(where);
      expect(err!.message).toMatch(/structured data/);
    }
    expect(() => checkGroupInputs({ vpn_gateways: [{ name: 'v', subnet_name: 'subnet-a' }], list: '[{"name":"v"}]', note: 'plain text' }, 'aa-d-1')).not.toThrow();
  });
  it('reads text that starts with an HCL comment, a space or a byte order mark as a list or object, and refuses it unless it is JSON', () => {
    const body = '[{ resource_group = "rg-prod" }]';
    for (const text of [`# x\n${body}`, `// c\n${body}`, `/* c */ ${body}`, `/* a\n b */\n# d\n// e\n{ resource_group = "rg-prod" }`, `\uFEFF  ${body}`]) {
      for (const inputs of [{ vpe: text }, { a: [{ b: text }] }, { a: JSON.stringify({ b: text }) }]) {
        const err = (() => { try { checkGroupInputs(inputs, 'aa-d-1'); } catch (e) { return e as Error; } return undefined; })();
        expect(err, JSON.stringify(inputs)).toBeInstanceOf(DeployRefusal);
        expect(err!.message).toMatch(/structured data/);
      }
    }
    expect(() => checkGroupInputs({ vpe: '/* never closed [{ resource_group = "x" }]' }, 'aa-d-1')).toThrow(/structured data/);
    expect(() => checkGroupInputs({ vpe: '# [not a list] but a comment only' }, 'aa-d-1')).not.toThrow();
    expect(() => checkGroupInputs({ vpe: '# c\n[{"resource_group":"rg-prod"}]' }, 'aa-d-1')).toThrow(OUTSIDE_GROUP);
    expect(() => checkGroupInputs({ vpe: '[{"name":"v"}]', note: '# plain text' }, 'aa-d-1')).not.toThrow();
  });
  it('refuses other HCL forms as text, and still takes ordinary string values', () => {
    for (const text of ['(var.x)', '<<EOT\nresource_group = "rg-prod"\nEOT', 'foo = bar', 'x { y = 1 }', '# c\n(var.x)', 'a [0]', 'a name ?a=b']) {
      const err = (() => { try { checkGroupInputs({ v: text }, 'aa-d-1'); } catch (e) { return e as Error; } return undefined; })();
      expect(err, text).toBeInstanceOf(DeployRefusal);
      expect(err!.message, text).toBe('The input v contains characters (= { [ ( or <<) that the app cannot check safely. Remove them, or give the value as structured data if it is a list or object.');
    }
    const defaults: string[] = [];
    const collect = (o: unknown): void => {
      if (Array.isArray(o)) o.forEach(collect);
      else if (o && typeof o === 'object') {
        const r = o as Record<string, unknown>;
        if (typeof r.default_value === 'string') defaults.push(r.default_value);
        Object.values(r).forEach(collect);
      }
    };
    collect(JSON.parse(readFileSync(new URL('./fixtures/catalog-offerings.json', import.meta.url), 'utf8')));
    expect(defaults.length).toBeGreaterThan(20);
    expect(defaults.filter((d) => d.includes('${') || d.includes('%{'))).toEqual([]);
    for (const text of [...defaults.filter((d) => !/^\s*[[{]/.test(d)), 'my-vpc', '10.0.0.0/8', 'eu-de', 'A name, with: punctuation! (not)'.replace('(not)', 'ok'), '__NULL__', '# just a comment']) {
      expect(() => checkGroupInputs({ v: text }, 'aa-d-1'), text).not.toThrow();
    }
  });
  it('refuses a key that is not a plain name, and a value with a template, at any depth, as text or data', () => {
    const tricks = ['resource_gr%{if true}ou%{endif}p', 'resource_${"gr"}oup', 'cr${"n"}', 'exist%{if true}ing%{endif}_vpc', 'resource group', 'résource_group', 'a"b', "it's", 'a.b', ''];
    for (const k of tricks) {
      for (const inputs of [
        { vpn_gateways: [{ name: 'v', [k]: 'rg-prod' }] },
        { vpn_gateways: JSON.stringify([{ name: 'v', [k]: 'rg-prod' }]) },
        { a: { b: [{ [k]: 'x' }] } },
      ]) {
        const err = (() => { try { checkGroupInputs(inputs, 'aa-d-1'); } catch (e) { return e as Error; } return undefined; })();
        expect(err, JSON.stringify(inputs)).toBeInstanceOf(DeployRefusal);
        expect(err!.message).toMatch(/not a plain name|template/);
      }
    }
    for (const inputs of [{ v: '${var.x}' }, { v: 'a%{if true}b%{endif}' }, { v: ['x', { n: 'p${var.x}' }] }, { v: JSON.stringify({ n: '%{ x }' }) }, { v: '$${x}' }]) {
      expect(() => checkGroupInputs(inputs, 'aa-d-1'), JSON.stringify(inputs)).toThrow(/template/);
    }
    expect(() => checkGroupInputs({ v: [{ name: 'v', subnet_name: 'a-b_c1', _x: 1 }], w: 'cost $5 and 100%' }, 'aa-d-1')).not.toThrow();
  });
  it('reads any spelling of a resource group key, at any depth, and compares it with the approved group', () => {
    for (const inputs of [
      { clusters: [{ resourceGroup: 'prod' }] },
      { a: { 'resource-group': 'prod' } },
      { a: [{ b: { resourcegroupid: 'rg-1' } }] },
      { a: { ResourceGroupName: 'Default' } },
      { a: { kms_resource_group_crn: 'crn:x' } },
      { ResourceGroup: 'prod' },
      { 'resource-group-id': 'rg-1' },
    ]) expect(() => checkGroupInputs(inputs, 'aa-d-1'), JSON.stringify(inputs)).toThrow(OUTSIDE_GROUP);
    expect(() => checkGroupInputs({ a: [{ resourceGroup: 'aa-d-1' }], 'resource-group': 'aa-d-1' }, 'aa-d-1')).not.toThrow();
  });
  it('takes a nested key naming a CRN, an existing resource or another kind of group: the card shows its value', () => {
    for (const inputs of [{ clusters: [{ kms_crn: 'crn:v1:x' }] }, { a: { existingVpc: 'v1' } }, { a: [{ group_id: 'g1' }] }, { a: '{"access-group":"admins"}' }] as Record<string, unknown>[]) {
      expect(() => checkGroupInputs(inputs, 'aa-d-1'), JSON.stringify(inputs)).not.toThrow();
    }
    expect(() => checkGroupInputs({ a: [{ name: 'x', kms_crn: 'crn:v1:x', resource_group: 'prod' }] }, 'aa-d-1')).toThrow(DeployRefusal);
  });
});

describe('Projects plan: the build gets its own group and project', () => {
  it('refuses another group in existing_resource_group_name, with no API call', async () => {
    const s = setup();
    await expect(s.svc.plan(s.ctx, { ...base, inputs: { prefix: 'a', existing_resource_group_name: 'Default' } })).rejects.toThrow(OUTSIDE_GROUP);
    s.noApiCall();
    expect(await s.store.listDeployments('u1')).toEqual([]);
  });
  it('refuses a group in another spelling deep inside an input, or a nested CRN, with no API call', async () => {
    for (const inputs of [{ prefix: 'a', clusters: [{ resourceGroup: 'prod' }] }, { prefix: 'a', clusters: [{ kms: { key_crn: 'crn:v1:x' } }] }]) {
      const s = setup();
      await expect(s.svc.plan(s.ctx, { ...base, inputs })).rejects.toBeInstanceOf(DeployRefusal);
      s.noApiCall();
      expect(await s.store.listDeployments('u1')).toEqual([]);
    }
  });
  it('refuses another group in any other group input, with no API call', async () => {
    const s = setup();
    await expect(s.svc.plan(s.ctx, { ...base, inputs: { prefix: 'a', kms_resource_group: 'prod' } })).rejects.toThrow(OUTSIDE_GROUP);
    s.noApiCall();
  });
  it('creates the project in the build group, then the config in that project, and stores the project id', async () => {
    const s = setup();
    const d = await s.svc.plan(s.ctx, base);
    expect(d).toMatchObject({ resource_group: 'aa-d-1', project_id: 'proj-new', config_id: 'cfg1', state: 'validating' });
    expect(s.projects.createProject).toHaveBeenCalledWith({ name: 'aa-d-1', description: 'My app', resourceGroup: 'aa-d-1' });
    expect(s.projects.createConfig).toHaveBeenCalledWith('proj-new', expect.objectContaining({ inputs: expect.objectContaining({ existing_resource_group_name: 'aa-d-1' }) }));
  });
  it('deletes the new project as well as the config when validation cannot start', async () => {
    const s = setup();
    s.projects.validate.mockRejectedValueOnce(new Error('timed out'));
    await expect(s.svc.plan(s.ctx, base)).rejects.toThrow(/timed out/);
    expect(s.projects.deleteConfig).toHaveBeenCalledWith('proj-new', 'cfg1');
    expect(s.projects.deleteProject).toHaveBeenCalledWith('proj-new');
  });
  it('a missing group stores a planning record and creates nothing', async () => {
    const s = setup({ group: undefined });
    const d = await s.svc.plan(s.ctx, base);
    expect(d).toMatchObject({ id: 'd-1', state: 'planning', resource_group: 'aa-d-1' });
    expect(s.projects.createProject).not.toHaveBeenCalled();
    expect(s.projects.createConfig).not.toHaveBeenCalled();
    expect(s.canCreate).not.toHaveBeenCalled();
    expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('planning');
  });
  it('once the group exists, planning again with the id goes on in the same group', async () => {
    const s = setup({ group: undefined });
    await s.svc.plan(s.ctx, base);
    s.platform.groupId.mockResolvedValue('rg-id');
    const d = await s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1' });
    expect(d).toMatchObject({ id: 'd-1', state: 'validating', resource_group: 'aa-d-1', project_id: 'proj-new' });
  });
  it('a planning record refuses a later plan that asks for another group, with no API call', async () => {
    const s = setup({ group: undefined });
    await s.svc.plan(s.ctx, base);
    s.platform.groupId.mockClear();
    await expect(s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1', inputs: { prefix: 'a', existing_resource_group_name: 'Default' } })).rejects.toThrow(OUTSIDE_GROUP);
    s.noApiCall();
  });
  it.each([
    ['is', 'You do not have the Editor or Administrator role on VPC Infrastructure Services in the resource group aa-d-1.'],
    ['project', 'You do not have the Editor or Administrator role on IBM Cloud Projects in the resource group aa-d-1.'],
    ['schematics', 'You do not have the Editor or Administrator role on Schematics in the resource group aa-d-1.'],
  ])('refuses before anything is created when the key lacks %s rights in the group, naming the right', async (service, reason) => {
    const s = setup({ can: (asked) => ((asked ?? 'is') === service ? { ok: false, reason } : { ok: true, reason: '' }) });
    await expect(s.svc.plan(s.ctx, base)).rejects.toThrow(reason);
    expect(s.projects.createProject).not.toHaveBeenCalled();
    expect(s.projects.createConfig).not.toHaveBeenCalled();
  });
  it('a re-plan asking for another group is refused before Projects is read', async () => {
    const s = setup();
    // Validating: without the fence, the plan would read the config from Projects first.
    await s.store.putDeployment(dep({ state: 'validating' }));
    await expect(s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1', inputs: { prefix: 'a', existing_resource_group_name: 'other' } })).rejects.toThrow(OUTSIDE_GROUP);
    s.noApiCall();
  });
  it('a re-plan keeps the build project and creates no other', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    const d = await s.svc.plan(s.ctx, { ...base, deployment_id: 'd-1' });
    expect(d).toMatchObject({ resource_group: 'aa-d-1', project_id: 'pr', state: 'validating' });
    expect(s.projects.createProject).not.toHaveBeenCalled();
  });
});

describe('the create-group card', () => {
  it('creates exactly the group stored on the build', async () => {
    const s = setup({ group: undefined });
    await s.store.putDeployment(dep({ state: 'planning', project_id: undefined, config_id: undefined }));
    const r = await startCreateGroup(s.svc, card('create_resource_group', { resource_group: 'aa-d-1' }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.createGroup).toHaveBeenCalledExactlyOnceWith('aa-d-1', 'acc');
  });
  it('refuses a card that names another group, with no API call', async () => {
    const s = setup({ group: undefined });
    await s.store.putDeployment(dep({ state: 'planning', project_id: undefined, config_id: undefined }));
    const r = await startCreateGroup(s.svc, card('create_resource_group', { resource_group: 'Default' }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    s.noApiCall();
  });
  it('creates nothing when the group already exists', async () => {
    const s = setup();
    await s.store.putDeployment(dep({ state: 'planning', project_id: undefined, config_id: undefined }));
    expect(await startCreateGroup(s.svc, card('create_resource_group', { resource_group: 'aa-d-1' }), vi.fn(async () => undefined))).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.createGroup).not.toHaveBeenCalled();
  });
  it("gives IBM's message when the group cannot be created", async () => {
    const s = setup({ group: undefined });
    s.platform.createGroup.mockRejectedValueOnce(new Error('IBM Cloud failed with status 403: not allowed'));
    await s.store.putDeployment(dep({ state: 'planning', project_id: undefined, config_id: undefined }));
    expect(await startCreateGroup(s.svc, card('create_resource_group', { resource_group: 'aa-d-1' }), vi.fn(async () => undefined))).toEqual({ ok: false, reason: 'IBM Cloud failed with status 403: not allowed' });
  });
});

describe('approval cards that name another group are refused with no API call', () => {
  const engines: [string, Partial<Deployment>][] = [
    ['a catalog deploy (Projects)', {}],
    ['a ROVS cluster build', { engine: 'cluster', project_id: undefined, config_id: undefined }],
    ['a Transit Gateway build (Schematics)', { engine: 'custom', project_id: undefined, config_id: undefined, custom: { kind: 'transit-gateway', files: {}, files_versions: [], outside: [], routing: 'local', vpcs: [], workspace_id: 'ws', ledger: [], attempts: [], last_plan: { resources: [], unreadable: [], job_id: 'j', read_at: 't' } } }],
  ];
  it.each(engines)('deploy: %s', async (_n, over) => {
    const s = setup();
    await s.store.putDeployment(dep(over));
    const r = await startDeploy(s.svc, card('deploy_package', { resource_group: 'Default' }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    s.noApiCall();
    expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('validated');
  });
  it.each(engines)('remove: %s', async (_n, over) => {
    const s = setup();
    await s.store.putDeployment(dep({ ...over, state: 'deployed' }));
    const r = await startRemove(s.svc, card('remove_deployment', { resource_group: 'Default' }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    s.noApiCall();
    expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('deployed');
  });
  it('a card with no group at all is refused too', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    const r = await startDeploy(s.svc, card('deploy_package', {}), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: false, reason: OUTSIDE_GROUP });
    s.noApiCall();
  });
  it('a card naming the build group goes ahead', async () => {
    const s = setup();
    s.projects.getConfig.mockResolvedValue({ state: 'validated', version: 1, preview: { add: 1, update: 0, destroy: 0, resources: [], validated_at: 't', validated_version: 1 } } as never);
    await s.store.putDeployment(dep());
    const r = await startDeploy(s.svc, card('deploy_package', { resource_group: 'aa-d-1' }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.projects.deploy).toHaveBeenCalledWith('pr', 'cf');
  });
});

describe('removing a catalog build deletes its project', () => {
  const removing = dep({ state: 'removing', removing_since: '2026-12-07T09:00:00.000Z', undeployed_at: '2026-12-07T09:59:00.000Z' });
  it('deletes the config, then the build project, when nothing is left', async () => {
    const s = setup();
    await s.store.putDeployment(removing);
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('removed');
    expect(s.projects.deleteConfig).toHaveBeenCalledWith('pr', 'cf');
    expect(s.projects.deleteProject).toHaveBeenCalledWith('pr');
  });
  it('a build made before builds had their own group leaves the shared project alone', async () => {
    const s = setup();
    await s.store.putDeployment({ ...removing, resource_group: 'aa-deploy-rg', project_id: 'shared' });
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('removed');
    expect(s.projects.deleteConfig).toHaveBeenCalledWith('shared', 'cf');
    expect(s.projects.deleteProject).not.toHaveBeenCalled();
  });
  it('a discard card on a validated build deletes its config and its project', async () => {
    const s = setup();
    await s.store.putDeployment(dep({ state: 'validated' }));
    const r = await startRemove(s.svc, card('remove_deployment', { resource_group: 'aa-d-1', planned: true, config_version: 1 }), vi.fn(async () => undefined));
    expect(r).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.projects.undeploy).not.toHaveBeenCalled();
    expect(s.projects.deleteConfig).toHaveBeenCalledWith('pr', 'cf');
    expect(s.projects.deleteProject).toHaveBeenCalledWith('pr');
    expect((await s.store.getDeployment('u1', 'd-1'))?.state).toBe('removed');
  });
  it('a project already gone counts as deleted', async () => {
    const s = setup();
    s.projects.deleteProject.mockRejectedValueOnce(new ProjectsError(404, 'not found'));
    await s.store.putDeployment(removing);
    expect((await s.svc.refresh('u1', 'd-1')).state).toBe('removed');
  });
  it('a project that cannot be deleted keeps the removal open, because Projects holds the key', async () => {
    const s = setup();
    s.projects.deleteProject.mockRejectedValueOnce(new ProjectsError(500, 'down'));
    await s.store.putDeployment(removing);
    const d = await s.svc.refresh('u1', 'd-1');
    expect(d.state).toBe('removing');
    expect(d.note).toMatch(/project could not be deleted/);
  });
});
