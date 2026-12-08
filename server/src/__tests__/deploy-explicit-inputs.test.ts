import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchCatalogEntries } from '../corpus/catalog.js';
import type { Entry } from '../corpus/types.js';
import { startDeploy } from '../deploy/actions.js';
import { inputLines, inputsDigest } from '../deploy/inputs.js';
import { DeployRefusal, DeployService } from '../deploy/service.js';
import type { ProjectsClient } from '../deploy/projects.js';
import type { Deployment } from '../deploy/types.js';
import { createMemoryStore } from '../store/memory.js';
import { decode, deployTools } from '../tools/deploy.js';
import type { ToolContext } from '../tools/types.js';

const VPC_ID = 'catalog:deploy-arch-ibm-slz-vpc';
let vpc: Entry;
beforeAll(async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/catalog-offerings.json', import.meta.url), 'utf8'));
  const r = await fetchCatalogEntries({ fetchFn: (async () => new Response(JSON.stringify(fixture))) as never, signal: new AbortController().signal }, new Date());
  vpc = r.entries.find((e) => e.id === VPC_ID)!;
});

/** The v10.0.0 entry, with the named defaults replaced. */
function withDefaults(flavorName: string, changes: Record<string, unknown>): Entry {
  return {
    ...vpc,
    flavors: vpc.flavors!.map((f) => (f.name === flavorName ? { ...f, inputs: f.inputs.map((i) => (Object.hasOwn(changes, i.name) ? { ...i, default: changes[i.name] } : i)) } : f)),
  } as Entry;
}

const SECRET = 'the-key-0123456789';

function setup(entry: Entry) {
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
    auth: { configured: () => true, apiKey: () => SECRET, token: async () => 't', refreshToken: async () => 'r' },
    store,
    corpus: { ready: async () => undefined, get: (id) => (id === VPC_ID ? entry : undefined) },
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
const FULL = { prefix: 'p', vpc_name: 'v', subnets: { 'zone-1': [{ name: 'subnet-a', cidr: '10.10.10.0/24' }] }, network_acls: [{ name: 'vpc-acl', rules: [] }], address_prefixes: { 'zone-1': null } };
const plan = (flavor: string, inputs: Record<string, unknown>) => ({ entry_id: VPC_ID, flavor, name: 'net', region: 'eu-de', inputs });
const quick = plan('quickstart', { prefix: 'p', vpc_name: 'v' });
const fully = plan('fully-configurable', FULL);
const refusal = async (p: Promise<unknown>): Promise<DeployRefusal> => { try { await p; } catch (e) { return e as DeployRefusal; } throw new Error('did not refuse'); };

const names = (flavor: string) => vpc.flavors!.find((f) => f.name === flavor)!.inputs;

describe('an input the catalog types as text is sent as JSON text', () => {
  it('a list given as data for a text input reaches Projects as text, and the stored inputs stay data', async () => {
    const { svc, ctx, projects } = setup(vpc);
    const d = await svc.plan(ctx, plan('fully-configurable', { ...FULL, vpe_gateway_cloud_services: ['kms'] }));
    expect(sent(projects).vpe_gateway_cloud_services).toBe('["kms"]');
    expect(d.inputs.vpe_gateway_cloud_services).toEqual(['kms']);
  });
});

describe('a build sets every input of the flavor', () => {
  it('fully-configurable: every catalog input but the key and the unset ones is sent, with its default typed', async () => {
    const { svc, ctx, projects } = setup(vpc);
    const d = await svc.plan(ctx, fully);
    const inputs = sent(projects);
    const listed = names('fully-configurable').map((i) => i.name);
    const unset = ['default_network_acl_name', 'default_security_group_name', 'default_routing_table_name', 'existing_cos_instance_crn', 'existing_flow_logs_bucket_kms_key_crn', 'existing_kms_instance_crn', 'vpe_gateway_security_group_ids'];
    expect(Object.keys(inputs).sort()).toEqual(listed.filter((n) => n !== 'ibmcloud_api_key' && n !== 'ibmcloud_kms_api_key' && !unset.includes(n)).sort());
    expect(d.input_set!.not_set.sort()).toEqual(unset.sort());
    expect(inputs).toMatchObject({
      cos_bucket_class: 'standard', flow_logs_cos_bucket_archive_days: 90, clean_default_security_group_acl: true, add_bucket_name_suffix: true,
      vpe_gateway_cloud_services: '[]', vpe_gateway_cloud_service_by_crn: '[]', vpe_gateway_reserved_ips: {}, security_group_rules: [], access_tags: [],
      vpe_gateway_service_endpoints: 'private', flow_logs_cos_bucket_archive_type: 'Glacier',
    });
    expect(d.input_set!.sources).toMatchObject({ prefix: 'you', subnets: 'you', cos_bucket_class: 'default', enable_platform_metrics: 'app', existing_resource_group_name: 'app', region: 'app' });
  });
  it('quickstart: every catalog input but the key is sent', async () => {
    const q = withDefaults('quickstart', {});
    const { svc, ctx, projects } = setup(q);
    await svc.plan(ctx, quick);
    expect(Object.keys(sent(projects)).sort()).toEqual(names('quickstart').map((i) => i.name).filter((n) => n !== 'ibmcloud_api_key').sort());
    expect(sent(projects)).toMatchObject({ prefix: 'p', vpc_name: 'v', network_profile: 'public_web_services', incremental_rule_update: false, enable_vpc_flow_logs: false, access_tags: [], region: 'eu-de' });
  });
  it('a package default that is written as HCL stops the plan and says the model must give structured data', async () => {
    const { svc, ctx, projects } = setup(vpc);
    const e = await refusal(svc.plan(ctx, plan('fully-configurable', { prefix: 'p', vpc_name: 'v' })));
    expect(e.message).toMatch(/package default of subnets, network_acls, address_prefixes is written in a form the app cannot read/);
    expect(e.message).toMatch(/structured data/);
    expect(projects.createProject).not.toHaveBeenCalled();
  });
  it('the model value beats the default', async () => {
    const { svc, ctx, projects } = setup(vpc);
    await svc.plan(ctx, plan('fully-configurable', { ...FULL, cos_bucket_class: 'smart', flow_logs_cos_bucket_archive_days: 30 }));
    expect(sent(projects)).toMatchObject({ cos_bucket_class: 'smart', flow_logs_cos_bucket_archive_days: 30 });
  });
});

describe('the defaults pass the same checks', () => {
  it('an existing-resource input with a default that is not empty is sent as a package default; empty ones are not set', async () => {
    const crn = 'crn:v1:bluemix:public:cloud-object-storage:global:a/1:2::';
    const { svc, ctx, projects } = setup(withDefaults('fully-configurable', { existing_cos_instance_crn: crn }));
    const d = await svc.plan(ctx, fully);
    expect(sent(projects).existing_cos_instance_crn).toBe(crn);
    expect(d.input_set!.sources.existing_cos_instance_crn).toBe('default');
    const ok = setup(withDefaults('fully-configurable', { existing_cos_instance_crn: '', existing_kms_instance_crn: '[]', vpe_gateway_reserved_ips: '# c\n{}' }));
    await expect(ok.svc.plan(ok.ctx, fully)).resolves.toBeTruthy();
  });
  it('a template inside a default is refused', async () => {
    const e = withDefaults('fully-configurable', { vpn_gateways: '[{"name":"x${var.y}"}]' });
    const { svc, ctx } = setup(e);
    expect((await refusal(svc.plan(ctx, fully))).message).toMatch(/template/);
  });
  it('a key that is not a plain name inside a default is refused', async () => {
    const e = withDefaults('fully-configurable', { routes: '[{"na me":"x"}]' });
    const { svc, ctx } = setup(e);
    expect((await refusal(svc.plan(ctx, fully))).message).toMatch(/not a plain name/);
  });
  it('a default that names another resource group is refused', async () => {
    const e = withDefaults('fully-configurable', { routes: '[{"resource_group":"prod"}]' });
    const { svc, ctx } = setup(e);
    expect((await refusal(svc.plan(ctx, fully))).message).toMatch(/outside the resource group/);
  });
  it('a reference in a default is refused', async () => {
    const e = withDefaults('fully-configurable', { cos_bucket_class: 'ref:/configs/x' });
    const { svc, ctx } = setup(e);
    expect((await refusal(svc.plan(ctx, fully))).message).toMatch(/reference/);
  });
  it('a required input with no value and no default stops the plan naming it', async () => {
    const e = withDefaults('quickstart', { prefix: null, vpc_name: '__NULL__' });
    const { svc, ctx, projects } = setup(e);
    const err = await refusal(svc.plan(ctx, plan('quickstart', {})));
    expect(err.message).toBe('These required inputs are missing: prefix, vpc_name.');
    expect(err.missing).toEqual(['prefix', 'vpc_name']);
    expect(projects.createProject).not.toHaveBeenCalled();
  });
  it('a secret input with a default is refused, without the default in the message', async () => {
    const e = withDefaults('fully-configurable', { ibmcloud_kms_api_key: 'abc123-not-a-real-secret' });
    const { svc, ctx } = setup(e);
    const err = await refusal(svc.plan(ctx, fully));
    expect(err.message).toMatch(/ibmcloud_kms_api_key/);
    expect(err.message).not.toContain('abc123');
  });
});

describe('secrets', () => {
  it('the key is never sent, shown, stored or recorded', async () => {
    const { svc, ctx, projects, store, cards } = setup(vpc);
    const d = await svc.plan(ctx, fully);
    expect(Object.keys(sent(projects))).not.toContain('ibmcloud_api_key');
    expect(Object.keys(sent(projects))).not.toContain('ibmcloud_kms_api_key');
    expect(JSON.stringify(sent(projects))).not.toContain(SECRET);
    const lines = inputLines(d)!;
    expect(lines.find((l) => l.name === 'ibmcloud_api_key')).toEqual({ name: 'ibmcloud_api_key', group: 'Set by the app', value: 'set by the app (secret, not shown)' });
    expect(lines.find((l) => l.name === 'ibmcloud_kms_api_key')).toMatchObject({ group: 'Not set', value: 'secret, not shown (nothing is sent)' });
    expect(JSON.stringify(await store.listDeployments('u1'))).not.toContain(SECRET);
    expect(JSON.stringify(d)).not.toContain(SECRET);
    expect(cards).toEqual([]);
  });
});

/** A validated deployment, with a design for its config version, as the card tool reads it. */
async function validated(entry: Entry, p: { entry_id: string; flavor: string; name: string; region: string; inputs: Record<string, unknown> }) {
  const s = setup(entry);
  const d = await s.svc.plan(s.ctx, p);
  const v: Deployment = { ...d, state: 'validated', sdd: [{ version: 1, config_version: d.config_version!, written: 't', design: {} as never }] };
  const tools = deployTools({ configured: () => true, refresh: async () => v, createRefusal: async () => undefined, vpcInUse: async () => undefined } as never, { passwordInputs: async () => [] });
  const propose = tools.find((t) => t.name === 'propose_deployment')!;
  return { ...s, d: v, card: async () => { await propose.run(s.ctx, propose.input.parse({ deployment_id: d.id, action: 'deploy' })); return s.cards.at(-1)!; } };
}

describe('the approval card lists every input', () => {
  it('lists each input by group with its value, defaults included, and never a secret', async () => {
    const s = await validated(vpc, fully);
    const c = await s.card();
    const lines = c.params.inputs as { name: string; group: string; value: string }[];
    const by = (n: string) => lines.find((l) => l.name === n)!;
    expect(by('prefix')).toEqual({ name: 'prefix', group: 'Set by you', value: 'p' });
    expect(by('enable_platform_metrics')).toEqual({ name: 'enable_platform_metrics', group: 'Set by the app', value: 'false' });
    expect(by('cos_bucket_class')).toEqual({ name: 'cos_bucket_class', group: 'Package defaults', value: 'standard' });
    expect(by('flow_logs_cos_bucket_archive_days')).toMatchObject({ group: 'Package defaults', value: '90' });
    expect(by('existing_cos_instance_crn')).toEqual({ name: 'existing_cos_instance_crn', group: 'Not set', value: 'not set' });
    expect(by('ibmcloud_api_key').value).toBe('set by the app (secret, not shown)');
    expect(lines.map((l) => l.name).sort()).toEqual(names('fully-configurable').map((i) => i.name).sort());
    expect(JSON.stringify(c)).not.toContain(SECRET);
    expect(c.params.resource_group).toBe('aa-d-1');
    expect(c.summary).toMatch(/Resource group: aa-d-1\.$/);
    expect(c.params.inputs_digest).toBe(inputsDigest(s.d.inputs));
  });
  it('a card for a plan made before the inputs were listed is refused', async () => {
    const s = await validated(vpc, fully);
    const { input_set: _gone, ...old } = s.d;
    const tools = deployTools({ configured: () => true, refresh: async () => old, createRefusal: async () => undefined, vpcInUse: async () => undefined } as never, { passwordInputs: async () => [] });
    const propose = tools.find((t) => t.name === 'propose_deployment')!;
    const r = await propose.run(s.ctx, propose.input.parse({ deployment_id: 'd-1', action: 'deploy' }));
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringMatching(/plan it again/i) });
  });
  it('editing any single default changes the signed content', async () => {
    const base = await validated(vpc, fully);
    const baseCard = await base.card();
    const edit = (v: unknown): unknown => (typeof v === 'boolean' ? !v : typeof v === 'number' ? v + 1 : Array.isArray(v) ? [...v, 'x'] : v !== null && typeof v === 'object' ? { ...v, extra: 'x' } : `${String(v)}x`);
    const defaulted = Object.entries(base.d.input_set!.sources).filter(([, src]) => src === 'default').map(([n]) => n);
    expect(defaulted.length).toBeGreaterThan(20);
    for (const n of defaulted) {
      const original = names('fully-configurable').find((i) => i.name === n)!.default;
      const typedOriginal = base.d.inputs[n];
      const changed = typeof original === 'string' && typeof typedOriginal !== 'string' ? JSON.stringify(edit(typedOriginal)) : edit(original);
      const s = await validated(withDefaults('fully-configurable', { [n]: changed }), fully);
      const c = await s.card();
      expect(c.params.inputs_digest, n).not.toBe(baseCard.params.inputs_digest);
      expect(JSON.stringify(c.params.inputs), n).not.toBe(JSON.stringify(baseCard.params.inputs));
    }
  });
});

describe('the deploy uses exactly the approved inputs', () => {
  it('goes ahead when the stored inputs are the card\'s, and is out of date when any input changed', async () => {
    const s = await validated(vpc, fully);
    const card = await s.card();
    const p = { ...card, id: 'p1', iam_id: 'u1' } as never;
    await s.store.putDeployment({ ...s.d, inputs: { ...s.d.inputs, cos_bucket_class: 'cold' } });
    const stale = await startDeploy(s.svc, p, vi.fn(async () => undefined));
    expect(stale).toMatchObject({ ok: false });
    expect(s.projects.deploy).not.toHaveBeenCalled();
    await s.store.putDeployment(s.d);
    const ok = await startDeploy(s.svc, p, vi.fn(async () => undefined));
    expect(ok).toMatchObject({ ok: true });
    expect(s.projects.deploy).toHaveBeenCalledTimes(1);
  });
});

describe('a list of objects is accepted like other structured inputs', () => {
  const ACLS = [{ name: 'vpc-acl', rules: [{ name: 'allow-in', action: 'allow', direction: 'inbound', source: '0.0.0.0/0', destination: '0.0.0.0/0' }] }];
  const planTool = () => deployTools({ configured: () => true } as never, { passwordInputs: async () => [] }).find((t) => t.name === 'plan_deployment')!;
  const call = (inputs: { name: string; value: unknown }[]) => ({ entry_id: VPC_ID, flavor: 'fully-configurable', name: 'net', region: 'eu-de', inputs });

  it('the chat tool takes a list of objects as an input value', () => {
    expect(() => planTool().input.parse(call([{ name: 'network_acls', value: ACLS }]))).not.toThrow();
  });
  it('a list of objects reaches Projects as the catalog types it, and is stored as data', async () => {
    const { svc, ctx, projects } = setup(vpc);
    const d = await svc.plan(ctx, plan('fully-configurable', { ...FULL, network_acls: decode('network_acls', 'array', ACLS as never) }));
    expect(sent(projects).network_acls).toEqual(ACLS);
    expect(d.inputs.network_acls).toEqual(ACLS);
  });
  it('a list of objects is checked against the declared type', () => {
    expect(() => decode('network_acls', 'object', ACLS as never)).toThrow('must be a object');
    expect(() => decode('network_acls', 'string', ACLS as never)).not.toThrow();
  });
  it('a list of objects still takes only objects: a list mixing in a number is refused', () => {
    expect(() => planTool().input.parse(call([{ name: 'network_acls', value: [{ name: 'a' }, 3] }]))).toThrow();
  });
  it('a secret inside an object of the list is refused', async () => {
    const { svc, ctx } = setup(vpc);
    const r = await refusal(svc.plan(ctx, plan('fully-configurable', { ...FULL, network_acls: [{ name: 'a', api_key: 'x' }] })));
    expect(r.message).toMatch(/secret|key/i);
  });
});
