import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchCatalogEntries } from '../corpus/catalog.js';
import type { Entry } from '../corpus/types.js';
import { startDeploy } from '../deploy/actions.js';
import { DeployRefusal, DeployService } from '../deploy/service.js';
import type { ProjectsClient } from '../deploy/projects.js';
import type { Deployment } from '../deploy/types.js';
import { createMemoryStore } from '../store/memory.js';
import { deployTools } from '../tools/deploy.js';
import type { ToolContext } from '../tools/types.js';

const VPC_ID = 'catalog:deploy-arch-ibm-slz-vpc';
const OTHER_ID = 'catalog:deploy-arch-some-other-package';
let vpc: Entry;
let other: Entry;
beforeAll(async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/catalog-offerings.json', import.meta.url), 'utf8'));
  const r = await fetchCatalogEntries({ fetchFn: (async () => new Response(JSON.stringify(fixture))) as never, signal: new AbortController().signal }, new Date());
  vpc = r.entries.find((e) => e.id === VPC_ID)!;
  // A package nobody listed anywhere: the same inputs under another entry id and offering id.
  other = { ...vpc, id: OTHER_ID, title: 'Some other package', source: { ...vpc.source, offering_id: 'not-in-any-list-global' } } as Entry;
});

const crn = 'crn:v1:bluemix:public:cloud-object-storage:global:a/acc:inst::';
const FULL = { prefix: 'p', vpc_name: 'v', subnets: { 'zone-1': [{ name: 'subnet-a', cidr: '10.10.10.0/24' }] }, network_acls: [{ name: 'vpc-acl', rules: [] }], address_prefixes: { 'zone-1': null } };
const plan = (entry_id: string, flavor: string, inputs: Record<string, unknown>) => ({ entry_id, flavor, name: 'net', region: 'eu-de', inputs });
const fully = (inputs: Record<string, unknown> = {}, id = VPC_ID) => plan(id, 'fully-configurable', { ...FULL, ...inputs });
const quick = (inputs: Record<string, unknown> = {}, id = VPC_ID) => plan(id, 'quickstart', { prefix: 'p', vpc_name: 'v', ...inputs });
const refusal = async (p: Promise<unknown>): Promise<DeployRefusal> => { try { await p; } catch (e) { return e as DeployRefusal; } throw new Error('did not refuse'); };

function setup(entries: Entry[]) {
  const store = createMemoryStore();
  const projects = {
    createProject: vi.fn(async () => ({ id: 'proj1' })),
    createConfig: vi.fn(async () => ({ id: 'cfg1', version: 1 })),
    validate: vi.fn(async () => undefined),
    updateInputs: vi.fn(async () => ({ version: 2 })),
    getConfig: vi.fn(async () => ({ state: 'validated', version: 1 })),
    approve: vi.fn(async () => undefined),
    deploy: vi.fn(async () => undefined),
    deleteConfig: vi.fn(async () => undefined),
    deleteProject: vi.fn(async () => undefined),
  };
  const platform = { groupId: vi.fn(async () => 'rg-id'), createGroup: vi.fn() };
  const svc = new DeployService({
    appAccount: 'acc',
    projects: projects as unknown as ProjectsClient,
    platform: platform as never,
    auth: { configured: () => true, apiKey: () => 'the-key-0123456789', token: async () => 't', refreshToken: async () => 'r' },
    store,
    corpus: { ready: async () => undefined, get: (id) => entries.find((e) => e.id === id) },
    canCreate: vi.fn(async () => ({ ok: true, reason: '' })),
    newId: () => 'd-1',
    now: () => new Date('2026-12-07T10:00:00.000Z'),
  });
  const cards: { kind: string; params: Record<string, unknown>; summary: string }[] = [];
  const ctx = {
    client: {},
    emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') cards.push((e.data as { proposal: never }).proposal); },
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store, secret: Buffer.alloc(32), model: 'claude' },
  } as unknown as ToolContext;
  return { svc, ctx, projects, store, cards };
}
const sent = (p: ReturnType<typeof setup>['projects']) => ((p.createConfig.mock.calls[0] as unknown[])[1] as { inputs: Record<string, unknown> }).inputs;
type Line = { name: string; group: string; value: string; hidden?: boolean };

/** A validated deployment with a design, then the card the propose tool makes for it. */
async function cardFor(entries: Entry[], p: ReturnType<typeof quick>) {
  const s = setup(entries);
  const d = await s.svc.plan(s.ctx, p);
  const v: Deployment = { ...d, state: 'validated', sdd: [{ version: 1, config_version: d.config_version!, written: 't', design: {} as never }] };
  await s.store.putDeployment(v);
  const tools = deployTools({ configured: () => true, refresh: async () => v, createRefusal: async () => undefined, vpcInUse: async () => undefined } as never, { passwordInputs: async () => [] });
  const propose = tools.find((t) => t.name === 'propose_deployment')!;
  await propose.run(s.ctx, propose.input.parse({ deployment_id: d.id, action: 'deploy' }));
  const card = s.cards.at(-1)!;
  return { ...s, d: v, card, lines: card.params.inputs as Line[] };
}

describe('any catalog package can be planned and deployed through its card', () => {
  it('plans a package nobody listed, with no refusal about review', async () => {
    const s = setup([other]);
    const d = await s.svc.plan(s.ctx, quick({}, OTHER_ID));
    expect(d.state).toBe('validating');
    expect(s.projects.createConfig).toHaveBeenCalledTimes(1);
  });
  it('deploys it once the card the user approved matches', async () => {
    const s = await cardFor([other], quick({}, OTHER_ID));
    const ok = await startDeploy(s.svc, { ...s.card, id: 'p1', iam_id: 'u1' } as never, vi.fn(async () => undefined));
    expect(ok).toMatchObject({ ok: true });
    expect(s.projects.deploy).toHaveBeenCalledTimes(1);
  });
  it('the real loaded quickstart v10.0.0 plans, and the real loaded fully-configurable plans', async () => {
    const q = setup([vpc]);
    expect((await q.svc.plan(q.ctx, quick())).state).toBe('validating');
    const f = setup([vpc]);
    expect((await f.svc.plan(f.ctx, fully())).state).toBe('validating');
  });
  it('still refuses a package the catalog does not list, and a flavor it does not list, in plain words', async () => {
    const s = setup([vpc]);
    await expect(s.svc.plan(s.ctx, quick({}, 'catalog:nope'))).rejects.toThrow('No corpus entry has the id catalog:nope.');
    const e = await refusal(s.svc.plan(s.ctx, { ...quick(), flavor: 'nope' }));
    expect(e.message).toMatch(/has no flavor nope\. Its flavors are: /);
    expect(s.projects.createProject).not.toHaveBeenCalled();
  });
});

describe('the card shows every input, including hidden ones and existing resources', () => {
  it('an existing-resource input with a value is allowed and its value is on the card', async () => {
    const s = await cardFor([vpc], fully({ existing_cos_instance_crn: crn, vpe_gateway_security_group_ids: ['r010-sg1'] }));
    expect(sent(s.projects)).toMatchObject({ existing_cos_instance_crn: crn, vpe_gateway_security_group_ids: ['r010-sg1'] });
    const by = (n: string) => s.lines.find((l) => l.name === n)!;
    expect(by('existing_cos_instance_crn')).toEqual({ name: 'existing_cos_instance_crn', group: 'Set by you', value: crn });
    expect(by('vpe_gateway_security_group_ids')).toMatchObject({ group: 'Set by you', value: '["r010-sg1"]' });
  });
  it('an existing-resource input with a default that is not empty is allowed and listed as a package default', async () => {
    const e = { ...vpc, flavors: vpc.flavors!.map((f) => (f.name === 'fully-configurable' ? { ...f, inputs: f.inputs.map((i) => (i.name === 'existing_cos_instance_crn' ? { ...i, default: crn } : i)) } : f)) } as Entry;
    const s = await cardFor([e], fully());
    expect(s.lines.find((l) => l.name === 'existing_cos_instance_crn')).toEqual({ name: 'existing_cos_instance_crn', group: 'Package defaults', value: crn });
  });
  it('hidden catalog inputs are listed with their defaults under Package defaults, marked hidden', async () => {
    const q = await cardFor([vpc], quick());
    expect(q.lines.find((l) => l.name === 'provider_visibility')).toMatchObject({ group: 'Package defaults', hidden: true });
    const f = await cardFor([vpc], fully());
    for (const n of ['kms_endpoint_type', 'management_endpoint_type_for_bucket', 'provider_visibility']) {
      expect(f.lines.find((l) => l.name === n), n).toMatchObject({ group: 'Package defaults', hidden: true });
      expect(sent(f.projects)).toHaveProperty(n);
    }
    expect(f.lines.find((l) => l.name === 'prefix')).not.toHaveProperty('hidden');
  });
  it('every catalog input of the flavor is on the card', async () => {
    const f = await cardFor([vpc], fully());
    const catalog = vpc.flavors!.find((x) => x.name === 'fully-configurable')!.inputs.map((i) => i.name);
    expect(f.lines.map((l) => l.name).sort()).toEqual([...catalog].sort());
  });
});

describe('the app proposes values; the card shows them and the model can change them', () => {
  const skips = { skip_vpc_cos_iam_auth_policy: 'true', skip_cos_kms_iam_auth_policy: 'true', enable_platform_metrics: 'false', logs_routing_tenant_regions: '[]' };
  it('proposes the IAM-policy skips and metrics off, under Set by the app', async () => {
    const f = await cardFor([vpc], fully());
    expect(sent(f.projects)).toMatchObject({ skip_vpc_cos_iam_auth_policy: true, skip_cos_kms_iam_auth_policy: true, enable_platform_metrics: false, logs_routing_tenant_regions: [] });
    for (const [n, v] of Object.entries(skips)) expect(f.lines.find((l) => l.name === n), n).toEqual({ name: n, group: 'Set by the app', value: v });
    const q = await cardFor([vpc], quick());
    expect(q.lines.find((l) => l.name === 'skip_vpc_cos_iam_auth_policy')).toMatchObject({ group: 'Set by the app', value: 'true' });
  });
  it('the model value wins and the card says it was set by the user', async () => {
    const f = await cardFor([vpc], fully({ skip_vpc_cos_iam_auth_policy: false, enable_platform_metrics: true, logs_routing_tenant_regions: ['eu-de'] }));
    expect(sent(f.projects)).toMatchObject({ skip_vpc_cos_iam_auth_policy: false, enable_platform_metrics: true, logs_routing_tenant_regions: ['eu-de'] });
    expect(f.lines.find((l) => l.name === 'enable_platform_metrics')).toEqual({ name: 'enable_platform_metrics', group: 'Set by you', value: 'true' });
    expect(f.lines.find((l) => l.name === 'skip_cos_kms_iam_auth_policy')).toMatchObject({ group: 'Set by the app' });
  });
  it('applies to any package that has an input of that name, and to none that lacks it', async () => {
    const s = setup([other]);
    await s.svc.plan(s.ctx, quick({}, OTHER_ID));
    expect(sent(s.projects).skip_vpc_cos_iam_auth_policy).toBe(true);
    expect(sent(s.projects)).not.toHaveProperty('enable_platform_metrics');
  });
});

describe('the checks that stop a value being read as something else stay', () => {
  it('the group fence refuses an input that names a group outside the approved ones', async () => {
    for (const inputs of [{ existing_resource_group_name: 'prod' }, { routes: [{ name: 'r', resource_group: 'prod' }] }, { vpn_gateways: [{ name: 'g', resource_group: 'prod' }] }]) {
      const s = setup([vpc]);
      const e = await refusal(s.svc.plan(s.ctx, fully(inputs)));
      expect(e.message).toMatch(/outside the resource group/);
      expect(s.projects.createProject).not.toHaveBeenCalled();
    }
  });
  it('a nested group key naming the approved group is accepted', async () => {
    const s = setup([vpc]);
    await s.svc.plan(s.ctx, fully({ vpn_gateways: [{ name: 'g', resource_group: 'aa-d-1' }] }));
    expect(s.projects.createConfig).toHaveBeenCalledTimes(1);
  });
  it('a template, a key that is not a plain name, and text for a list are refused', async () => {
    const t = setup([vpc]);
    expect((await refusal(t.svc.plan(t.ctx, fully({ vpn_gateways: [{ name: 'x${var.y}' }] })))).message).toMatch(/template/);
    const k = setup([vpc]);
    expect((await refusal(k.svc.plan(k.ctx, fully({ vpn_gateways: [{ 'na me': 'x' }] })))).message).toMatch(/not a plain name/);
    const x = setup([vpc]);
    expect((await refusal(x.svc.plan(x.ctx, fully({ vpn_gateways: '[{"name":"v"}]' })))).message).toMatch(/must be given as structured data/);
    const c = setup([vpc]);
    expect((await refusal(c.svc.plan(c.ctx, fully({ routes: '# c\n[{"name":"r"}]' })))).message).toMatch(/must be given as structured data/);
    expect(t.projects.createProject).not.toHaveBeenCalled();
  });
});
