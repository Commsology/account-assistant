import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEPLOY_NOT_SET_UP } from '../deploy/credential.js';
import { startUseGroup } from '../deploy/actions.js';
import { DeployRefusal, DeployService } from '../deploy/service.js';
import { OUTSIDE_GROUP } from '../deploy/fence.js';
import { createMemoryStore } from '../store/memory.js';
import type { Entry } from '../corpus/types.js';
import type { CustomPrice } from '../deploy/types.js';
import type { ToolContext } from '../tools/types.js';

const CURATED = join(__dirname, '../../../corpus/curated');
const base = (JSON.parse(readFileSync(join(CURATED, 'pattern-transit-gateway.json'), 'utf8')) as Entry[])[0];
const entry: Entry = { ...base, terraform: JSON.parse(readFileSync(join(CURATED, base.terraform_file!), 'utf8')) };
const LOG = (f: string) => readFileSync(join(__dirname, 'fixtures/schematics', f), 'utf8');

const crn = (id: string) => `crn:v1:bluemix:public:is:eu-de:a/acct::vpc:${id}`;
const price: CustomPrice = { gateway_per_month: 0.5, connection_per_month: 0.25, transfer_per_gb: 0.02, connections: 2, routing: 'local', currency: 'USD' };
const T0 = new Date('2026-11-04T10:00:00.000Z');

async function setup(o: { can?: (service?: string) => { ok: boolean; reason: string }; job?: 'running' | 'done' | 'failed'; log?: string; price?: CustomPrice | undefined; now?: { t: Date }; gateways?: number } = {}) {
  const store = createMemoryStore();
  // The VPCs the gateway joins are the user's own: a VPC build of theirs lists both.
  await store.putDeployment({ id: 'v-own', iam_id: 'u1', created: 't', entry_id: 'catalog:vpc', flavor: 'f', locator: 'l', name: 'VPCs', region: 'eu-de', resource_group: 'aa-v-own', inputs: {}, state: 'deployed',
    as_built: [{ written: 't', resources: [crn('a'), crn('b')].map((c) => ({ type: 'is.vpc', name: c, id: c, crn: c, region: 'eu-de', resource_group: 'aa-v-own', tags: [] })), missing_from_plan: [], not_in_plan: [], access: [], day2: [] }] });
  const clock = o.now ?? { t: T0 };
  const sch = {
    createWorkspace: vi.fn(async () => ({ id: 'ws1', template_id: 'tpl1' })),
    upload: vi.fn(async () => undefined),
    setVariables: vi.fn(async () => undefined),
    plan: vi.fn(async () => ({ job_id: 'job1' })),
    busy: vi.fn(async () => undefined),
    job: vi.fn(async () => ({ status: o.job ?? 'running' })),
    log: vi.fn(async () => o.log ?? LOG('plan-tgw-create.log')),
    deleteWorkspace: vi.fn(async () => undefined),
  };
  const tgw = { gatewaysFor: vi.fn(async () => Array.from({ length: o.gateways ?? 0 }, (_, i) => `g${i}`)) };
  const platform = { groupId: vi.fn(async () => 'rg-id') };
  const canCreate = vi.fn(async (_c: unknown, _i: string, _g: string, _a: string, service?: string) => (o.can ? o.can(service) : { ok: true, reason: '' }));
  const tgwPrice = vi.fn(async () => ('price' in o ? o.price : price));
  const fetchFn = vi.fn(async () => new Response('', { status: 404 }));
  let n = 0;
  const svc = new DeployService({ appAccount: 'acct', 
    projects: {} as never,
    auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' },
    store, schematics: sch as never, tgw: tgw as never, tgwPrice: tgwPrice as never, platform: platform as never, fetch: fetchFn as never,
    corpus: { ready: async () => undefined, get: (id) => (id === 'pattern:transit-gateway' ? entry : undefined) }, canCreate: canCreate as never, now: () => clock.t, stepSettle: async () => undefined, newId: () => `d-new${++n}`,
  });
  const vpcGet = vi.fn(async (url: string) => {
    const id = /\/vpcs\/([^/?]+)/.exec(url)![1];
    return { data: { id, crn: crn(id), name: `name-${id}`, resource_group: { id: 'x', name: id === 'b' ? 'other' : 'aa-d-new1' } }, call: {} };
  });
  const vpcAll = vi.fn(async (url: string) => {
    const id = /\/vpcs\/([^/]+)\/address_prefixes/.exec(url)![1];
    return { items: [{ cidr: id === 'a' ? '10.1.0.0/16' : '10.2.0.0/16' }], calls: [] };
  });
  const ctx = { client: { get: vpcGet, getAll: vpcAll }, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined,
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'acct' }), store, secret: Buffer.alloc(1), model: 'claude' } } as unknown as ToolContext;
  const input = { entry_id: 'pattern:transit-gateway', flavor: 'vpc-join', name: 'My Join', region: 'eu-de', inputs: { vpc_crns: [crn('a'), crn('b')], routing: 'auto' } as Record<string, unknown> };
  return { svc, store, sch, tgw, platform, canCreate, tgwPrice, ctx, input, clock, vpcGet, fetchFn };
}

describe('plan for pattern:transit-gateway', () => {
  it('stores a validating custom deployment, with a plan job started', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, s.input);
    expect(d).toMatchObject({ id: 'd-new1', engine: 'custom', state: 'validating', resource_group: 'aa-d-new1', config_version: 1, entry_id: 'pattern:transit-gateway', flavor: 'vpc-join', region: 'eu-de' });
    expect(d.project_id).toBeUndefined();
    expect(d.custom).toMatchObject({ kind: 'transit-gateway', routing: 'local', workspace_id: 'ws1', job: { id: 'job1', kind: 'plan' }, price });
    expect(d.custom!.vpcs.map((v) => v.name)).toEqual(['name-a', 'name-b']);
    expect(d.custom!.outside.map((o) => o.name)).toEqual(['name-b']);
    expect(d.custom!.files).toEqual({ 'transit-gateway.tf.json': entry.terraform });
    expect(await s.store.getDeployment('u1', 'd-new1')).toMatchObject({ state: 'validating', engine: 'custom' });
  });

  it('needs the Transit Gateway right in the deployment group and plans nothing without it', async () => {
    const s = await setup({ can: (svc) => (svc === 'transit' ? { ok: false, reason: 'no transit right' } : { ok: true, reason: '' }) });
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow('no transit right');
    expect(s.canCreate).toHaveBeenCalledWith(s.ctx.client, 'u1', 'aa-d-new1', 'acct', 'transit');
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
  });

  it('refuses Terraform that puts the gateway in another group, with the fence message, before any Schematics call or rights check', async () => {
    const s = await setup();
    const tf = JSON.parse(JSON.stringify(entry.terraform));
    tf.resource.ibm_tg_gateway.this.resource_group = 'rg-prod-id';
    s.input.inputs = { ...s.input.inputs, terraform: { 'transit-gateway.tf.json': tf } };
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(OUTSIDE_GROUP);
    for (const fn of Object.values(s.sch)) expect(fn).not.toHaveBeenCalled();
    expect(s.canCreate).not.toHaveBeenCalled();
    expect(s.platform.groupId).not.toHaveBeenCalled();
  });

  it('needs the Schematics right in the build group, naming it, and makes no workspace without it', async () => {
    const s = await setup({ can: (svc) => (svc === 'schematics' ? { ok: false, reason: 'no Schematics right' } : { ok: true, reason: '' }) });
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow('no Schematics right');
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
  });

  it('a missing build group stores a planning record and makes no workspace; with the group made, the plan goes on in it', async () => {
    const s = await setup();
    s.platform.groupId.mockResolvedValueOnce(undefined as never);
    const d = await s.svc.plan(s.ctx, s.input);
    expect(d).toMatchObject({ id: 'd-new1', state: 'planning', engine: 'custom', resource_group: 'aa-d-new1' });
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
    expect(s.canCreate).not.toHaveBeenCalled();
    const next = await s.svc.plan(s.ctx, { ...s.input, deployment_id: 'd-new1' });
    expect(next).toMatchObject({ id: 'd-new1', state: 'validating', resource_group: 'aa-d-new1' });
    expect(s.sch.createWorkspace).toHaveBeenCalledWith('aa-d-new1', 'aa-d-new1', 'eu-de');
  });

  it('joins an existing VPC that is not from one of the user\'s own builds, listing it as an outside change with the group the lookup returned', async () => {
    const s = await setup();
    s.vpcGet.mockImplementation(async (url: string) => {
      const id = /\/vpcs\/([^/?]+)/.exec(url)![1];
      return { data: { id, name: `name-${id}`, resource_group: { id: 'x', name: id === 'stranger' ? 'shared-net' : 'aa-d-new1' } }, call: {} };
    });
    s.input.inputs = { ...s.input.inputs, vpc_crns: [crn('a'), crn('stranger')] };
    const d = await s.svc.plan(s.ctx, s.input);
    expect(d.custom!.outside).toEqual([expect.objectContaining({ crn: crn('stranger'), kind: 'vpc', resource_group: 'shared-net' })]);
    expect(s.vpcGet).toHaveBeenCalledTimes(2);
  });

  it('refuses a VPC whose group cannot be read, and plans nothing', async () => {
    const s = await setup();
    s.vpcGet.mockImplementation(async (url: string) => {
      if (url.includes('/vpcs/stranger')) throw new Error('404');
      return { data: { id: 'a', name: 'name-a', resource_group: { id: 'x', name: 'aa-d-new1' } }, call: {} };
    });
    s.input.inputs = { ...s.input.inputs, vpc_crns: [crn('a'), crn('stranger')] };
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(crn('stranger'));
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
  });

  it('a group the model only asked for does not make a VPC in it an in-group join: the plan waits for the use-group card, then the VPC is still listed as outside until then', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, { ...s.input, inputs: { ...s.input.inputs }, extra_groups: ['other'] });
    expect(d).toMatchObject({ state: 'planning', requested_groups: ['other'], pending_groups: [{ name: 'other', exists: true }] });
    expect(d.resource_groups).toBeUndefined();
    expect(s.vpcGet).not.toHaveBeenCalled();
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
    const card = { id: 'p', model: 'claude', kind: 'use_resource_group', resource_id: d.id, resource_crn: '', resource_name: 'x', region: 'eu-de', account_id: 'acct', iam_id: 'u1', params: { deployment_id: d.id, resource_group: 'other' }, risk: 'medium', summary: 's', exp: Date.now() + 60_000 } as never;
    expect(await startUseGroup(s.svc, card, vi.fn(async () => undefined))).toEqual({ ok: true, deployment_id: d.id });
    const next = await s.svc.plan(s.ctx, { ...s.input, deployment_id: d.id });
    expect(next).toMatchObject({ state: 'validating', resource_groups: ['aa-d-new1', 'other'] });
    expect(next.custom!.outside).toEqual([]);
    expect(s.canCreate).toHaveBeenCalledWith(s.ctx.client, 'u1', 'other', 'acct', 'transit');
  });

  it('refuses when the key lacks the Transit Gateway right in an approved extra group', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, { ...s.input, extra_groups: ['other'] });
    const card = { id: 'p', model: 'claude', kind: 'use_resource_group', resource_id: d.id, resource_crn: '', resource_name: 'x', region: 'eu-de', account_id: 'acct', iam_id: 'u1', params: { deployment_id: d.id, resource_group: 'other' }, risk: 'medium', summary: 's', exp: Date.now() + 60_000 } as never;
    await startUseGroup(s.svc, card, vi.fn(async () => undefined));
    s.canCreate.mockImplementation(async (_c: unknown, _i: string, g: string) => (g === 'other' ? { ok: false, reason: 'no transit right in other' } : { ok: true, reason: '' }));
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: d.id })).rejects.toThrow('no transit right in other');
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
  });

  it('sets the workspace variables itself and ignores any the model sends', async () => {
    const s = await setup();
    s.input.inputs = { ...s.input.inputs, resource_group_id: 'evil', deployment_tag: 'aa-deployment:other', global: 'true' };
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(/no input named/);
    delete s.input.inputs.resource_group_id; delete s.input.inputs.deployment_tag; delete s.input.inputs.global;
    await s.svc.plan(s.ctx, s.input);
    expect(s.sch.setVariables).toHaveBeenCalledWith('ws1', 'tpl1', {
      resource_group_id: 'rg-id', deployment_tag: 'aa-deployment:d-new1', vpc_crns: JSON.stringify([crn('a'), crn('b')]), global: 'false', name: 'my-join',
    }, expect.any(Object));
  });

  it('checks change rights on every VPC in its own group, and refuses when one fails', async () => {
    const s = await setup({ can: (svc) => ({ ok: svc !== 'is', reason: 'no is right' }) });
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow('You need change rights on VPC name-a to join it to a gateway.');
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
    const t = await setup();
    await t.svc.plan(t.ctx, t.input);
    expect(t.canCreate).toHaveBeenCalledWith(t.ctx.client, 'u1', 'aa-d-new1', 'acct', 'is');
    expect(t.canCreate).toHaveBeenCalledWith(t.ctx.client, 'u1', 'other', 'acct', 'is');
  });

  it('stores no price when the catalog cannot be read', async () => {
    const s = await setup({ price: undefined });
    expect((await s.svc.plan(s.ctx, s.input)).custom!.price).toBeUndefined();
  });

  it('is not set up without the Schematics, Transit Gateway and platform clients', async () => {
    const s = await setup();
    const bare = new DeployService({ appAccount: 'acct', 
      projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' },
      store: s.store, corpus: { ready: async () => undefined, get: () => entry },
    });
    expect(bare.customDeps()).toBeUndefined();
    await expect(bare.plan(s.ctx, s.input)).rejects.toThrow(DEPLOY_NOT_SET_UP);
  });

  it('uploads the checked files only', async () => {
    const s = await setup();
    await s.svc.plan(s.ctx, s.input);
    expect(s.sch.upload).toHaveBeenCalledWith('ws1', 'tpl1', { 'transit-gateway.tf.json': entry.terraform });
  });

  it('refuses when the gateway would be created in another region than the deployment, before any Schematics call', async () => {
    const s = await setup();
    s.input.region = 'us-south';
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow('The gateway would be created in eu-de, not us-south.');
    for (const fn of Object.values(s.sch)) expect(fn).not.toHaveBeenCalled();
    const arr = await setup();
    const tf = JSON.parse(JSON.stringify(entry.terraform));
    tf.resource = [tf.resource];
    tf.resource[0].ibm_tg_gateway.this.location = 'us-east';
    arr.input.inputs = { ...arr.input.inputs, terraform: { 'main.tf.json': tf } };
    await expect(arr.svc.plan(arr.ctx, arr.input)).rejects.toThrow('The gateway would be created in us-east, not eu-de.');
    expect(arr.sch.createWorkspace).not.toHaveBeenCalled();
  });

  it('refuses a gateway location that is not written as a plain region', async () => {
    const s = await setup();
    const tf = JSON.parse(JSON.stringify(entry.terraform));
    tf.resource.ibm_tg_gateway.this.location = '${var.name}';
    s.input.inputs = { ...s.input.inputs, terraform: { 'main.tf.json': tf } };
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(/location.*plain region/);
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
  });

  it('stores where the gateway is created', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, s.input);
    expect(d.custom!.location).toBe('eu-de');
  });

  it('refuses Terraform with data.http before any Schematics call', async () => {
    const s = await setup();
    const tf = JSON.parse(JSON.stringify(entry.terraform));
    tf.data = { http: { x: { url: 'https://example.com' } } };
    s.input.inputs = { ...s.input.inputs, terraform: { 'transit-gateway.tf.json': tf } };
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(/http/);
    for (const fn of Object.values(s.sch)) expect(fn).not.toHaveBeenCalled();
    expect((await s.store.listDeployments('u1')).filter((d) => d.id !== 'v-own')).toEqual([]);
  });

  it('refuses a bad number of VPCs with a plain reason', async () => {
    const s = await setup();
    s.input.inputs = { vpc_crns: [crn('a')] };
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(/2 to 10/);
    s.input.inputs = {};
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(/required inputs are missing: vpc_crns/);
  });

  it('refuses overlapping VPCs and a VPC on too many gateways', async () => {
    const s = await setup({ gateways: 5 });
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toThrow(/name-a/);
    expect(s.sch.createWorkspace).not.toHaveBeenCalled();
  });

  it('turns a Schematics failure into a refusal and removes the workspace it made', async () => {
    const s = await setup();
    s.sch.plan.mockRejectedValueOnce(new Error('IBM Cloud Schematics failed with status 500.'));
    await expect(s.svc.plan(s.ctx, s.input)).rejects.toBeInstanceOf(DeployRefusal);
    expect(s.sch.deleteWorkspace).toHaveBeenCalledWith('ws1');
    expect((await s.store.listDeployments('u1')).filter((d) => d.id !== 'v-own')).toEqual([]);
  });

  it('a re-plan keeps the id and workspace, and raises config_version', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated' });
    const again = await s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id });
    expect(again).toMatchObject({ id: first.id, config_version: 2, state: 'validating', engine: 'custom' });
    expect(s.sch.createWorkspace).toHaveBeenCalledTimes(1);
    expect(s.sch.upload).toHaveBeenCalledTimes(2);
    expect(again.approved).toBeUndefined();
  });

  it('a re-plan takes the lease, and releases it when done', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated' });
    const again = await s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id });
    expect(again.custom!.lease).toBeUndefined();
    expect((await s.store.getDeployment('u1', first.id))!.custom!.lease).toBeUndefined();
  });

  it('a re-plan refuses, touching nothing, while a step holds the lease', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated', custom: { ...first.custom!, lease: { owner: 'copy-b', until: '2026-11-04T10:03:00.000Z' } } });
    s.sch.upload.mockClear(); s.sch.setVariables.mockClear(); s.sch.plan.mockClear(); s.sch.busy.mockClear();
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id })).rejects.toThrow(/being changed/);
    for (const fn of [s.sch.upload, s.sch.setVariables, s.sch.plan, s.sch.busy]) expect(fn).not.toHaveBeenCalled();
  });

  it('a re-plan that finds the deployment approved under the lease refuses and touches nothing', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated' });
    // The approval lands after the plan's own reads of the record (the fence check, the refresh, the guard) but before the lease is taken.
    const real = s.store.getDeployment.bind(s.store);
    let reads = 0;
    s.store.getDeployment = async (i: string, id: string) => {
      const d = await real(i, id);
      if (d && ++reads === 3) await s.store.putDeployment({ ...d, state: 'deploying', approved: { sdd_version: 1, time: 't', model: 'claude' } });
      return d;
    };
    s.sch.upload.mockClear(); s.sch.plan.mockClear();
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id })).rejects.toThrow(/approved; it cannot be changed now/);
    expect(s.sch.upload).not.toHaveBeenCalled();
    expect(s.sch.plan).not.toHaveBeenCalled();
  });

  it('a re-plan takes the lease for 15 minutes', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated' });
    let until: string | undefined;
    s.sch.upload.mockImplementationOnce(async () => { until = (await s.store.getDeployment('u1', first.id))!.custom!.lease?.until; });
    await s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id });
    expect(until).toBe(new Date(T0.getTime() + 15 * 60_000).toISOString());
  });

  it('an approval landing between the upload and the variables stops the re-plan before setVariables and plan', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated' });
    s.sch.upload.mockClear(); s.sch.setVariables.mockClear(); s.sch.plan.mockClear();
    s.sch.upload.mockImplementationOnce(async () => {
      const cur = (await s.store.getDeployment('u1', first.id))!;
      await s.store.putDeployment({ ...cur, state: 'deploying', approved: { sdd_version: 1, time: 't', model: 'claude' } });
    });
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id })).rejects.toThrow(/approved; it cannot be changed now/);
    expect(s.sch.setVariables).not.toHaveBeenCalled();
    expect(s.sch.plan).not.toHaveBeenCalled();
  });

  it('a re-plan that fails after taking the lease releases it', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated' });
    s.sch.busy.mockResolvedValueOnce('job9');
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id })).rejects.toThrow(/still running/);
    expect((await s.store.getDeployment('u1', first.id))!.custom!.lease).toBeUndefined();
  });

  it('a re-plan refuses while the workspace has a job running', async () => {
    const s = await setup();
    const first = await s.svc.plan(s.ctx, s.input);
    await s.store.putDeployment({ ...first, state: 'validated' });
    s.sch.busy.mockResolvedValueOnce('job9');
    await expect(s.svc.plan(s.ctx, { ...s.input, deployment_id: first.id })).rejects.toThrow(/still running/);
  });
});

describe('refresh of a custom plan', () => {
  it('ends validated with the 3 planned resources once the plan job is done', async () => {
    const s = await setup({ job: 'done' });
    const d = await s.svc.plan(s.ctx, s.input);
    const out = await s.svc.refresh('u1', d.id);
    expect(out.state).toBe('validated');
    expect(out.custom!.last_plan!.resources).toHaveLength(3);
    expect(out.custom!.last_plan!.job_id).toBe('job1');
    expect(out.custom!.job).toBeUndefined();
    expect(out.error).toBeUndefined();
  });

  it('a re-plan that started a new job while the old one was read is not overwritten', async () => {
    const s = await setup({ job: 'done' });
    const d = await s.svc.plan(s.ctx, s.input);
    const swap = async () => {
      const cur = (await s.store.getDeployment('u1', d.id))!;
      await s.store.putDeployment({ ...cur, custom: { ...cur.custom!, job: { id: 'job2', kind: 'plan', started: T0.toISOString() } } });
    };
    s.sch.log.mockImplementationOnce(async () => { await swap(); return LOG('plan-tgw-create.log'); });
    await s.svc.refresh('u1', d.id);
    let stored = (await s.store.getDeployment('u1', d.id))!;
    expect(stored.state).toBe('validating');
    expect(stored.custom!.job!.id).toBe('job2');
    // The same for a failure.
    const f = await setup({ job: 'failed' });
    const e = await f.svc.plan(f.ctx, f.input);
    f.sch.job.mockImplementationOnce(async () => {
      const cur = (await f.store.getDeployment('u1', e.id))!;
      await f.store.putDeployment({ ...cur, custom: { ...cur.custom!, job: { id: 'job2', kind: 'plan', started: T0.toISOString() } } });
      return { status: 'failed' };
    });
    await f.svc.refresh('u1', e.id);
    stored = (await f.store.getDeployment('u1', e.id))!;
    expect(stored.state).toBe('validating');
    expect(stored.custom!.job!.id).toBe('job2');
  });

  it('stays validating while the job runs', async () => {
    const s = await setup({ job: 'running' });
    const d = await s.svc.plan(s.ctx, s.input);
    expect((await s.svc.refresh('u1', d.id)).state).toBe('validating');
  });

  it('ends validation_failed when part of the plan could not be read', async () => {
    const s = await setup({ job: 'done', log: LOG('plan-tgw-unknown-block.log') });
    const d = await s.svc.plan(s.ctx, s.input);
    const out = await s.svc.refresh('u1', d.id);
    expect(out.state).toBe('validation_failed');
    expect(out.error).toMatch(/part of the plan could not be read \(\d+ lines\), so it cannot be approved/i);
    expect(out.error).not.toContain('some_new_block');
    expect(out.custom!.last_plan).toBeUndefined();
  });

  it('ends validation_failed with the error lines when the job failed', async () => {
    const s = await setup({ job: 'failed' });
    s.fetchFn.mockImplementation(async () => new Response(JSON.stringify({ details: 'Error: Invalid value for variable\n  on x line 1' }), { status: 200 }));
    const d = await s.svc.plan(s.ctx, s.input);
    const out = await s.svc.refresh('u1', d.id);
    expect(out.state).toBe('validation_failed');
    expect(out.error).toContain('Invalid value for variable');
  });

  it('treats an unknown job status as running until the deadline, then fails it', async () => {
    const s = await setup();
    s.sch.job.mockResolvedValue({ status: 'strange' } as never);
    const d = await s.svc.plan(s.ctx, s.input);
    expect((await s.svc.refresh('u1', d.id)).state).toBe('validating');
    expect(s.sch.log).not.toHaveBeenCalled();
    s.clock.t = new Date(T0.getTime() + 31 * 60_000);
    const out = await s.svc.refresh('u1', d.id);
    expect(out.state).toBe('validation_failed');
    expect(out.error).toMatch(/30 minutes/);
  });

  it('gives up after the deadline whatever the job says', async () => {
    const s = await setup({ job: 'running' });
    const d = await s.svc.plan(s.ctx, s.input);
    s.clock.t = new Date(T0.getTime() + 31 * 60_000);
    const out = await s.svc.refresh('u1', d.id);
    expect(out.state).toBe('validation_failed');
    expect(out.error).toMatch(/30 minutes/);
  });

  it('gives up after the deadline when the job cannot be read at all', async () => {
    const s = await setup();
    const d = await s.svc.plan(s.ctx, s.input);
    s.sch.job.mockRejectedValue(new Error('down'));
    expect((await s.svc.refresh('u1', d.id)).state).toBe('validating');
    s.clock.t = new Date(T0.getTime() + 31 * 60_000);
    expect((await s.svc.refresh('u1', d.id)).state).toBe('validation_failed');
  });

  describe('secrets in the custom Terraform', () => {
    const TOKEN = 'ghp_' + 'A1b2'.repeat(9);
    const withTf = async (mut: (tf: any) => void) => {
      const s = await setup();
      const tf = JSON.parse(JSON.stringify(entry.terraform));
      mut(tf);
      s.input.inputs = { ...s.input.inputs, terraform: { 'transit-gateway.tf.json': tf } };
      return s;
    };
    const cases: [string, (tf: any) => void, RegExp][] = [
      ['a default for a secret-named variable', (tf) => { tf.variable = { ...tf.variable, admin_password: { type: 'string', default: 'ZZTF-1' } }; }, /admin_password/],
      ['password= text', (tf) => { tf.locals = { note: 'password=ZZTF-2' }; }, /locals\.note/],
      ['a tfvars-style assignment', (tf) => { tf.locals = { admin_password: 'ZZTF-3' }; }, /admin_password/],
      ['a TF_VAR_ line', (tf) => { tf.locals = { note: 'TF_VAR_admin_password=ZZTF-4' }; }, /locals\.note/],
      ['a token as text', (tf) => { tf.locals = { note: TOKEN }; }, /locals\.note/],
      ['a token as a key', (tf) => { tf.locals = { [TOKEN]: 'x' }; }, /secret-looking key/],
      ['a list under a secret-named key', (tf) => { tf.locals = { admin_passwords: ['ZZTF-19'] }; }, /locals\.admin_passwords\[0\]/],
      ['an object under a secret-named key', (tf) => { tf.locals = { creds: { admin: 'ZZTF-20' }, admin_token: { a: { b: 'ZZTF-20' } } }; }, /locals\.(creds|admin_token)/],
      ['a quoted literal inside ${} under a secret-named key', (tf) => { tf.locals = { admin_password: '${"ZZTF-12"}' }; }, /locals\.admin_password/],
      ['a join() that splits the value', (tf) => { tf.locals = { admin_password: '${join("",["ZZ","TF-13"])}' }; }, /locals\.admin_password/],
      ['a format() call', (tf) => { tf.locals = { api_key: '${format("%s","ZZTF-14")}' }; }, /locals\.api_key/],
      ['a boolean under a secret-named key', (tf) => { tf.locals = { admin_password: true }; }, /locals\.admin_password/],
      ['a pure reference with extra text', (tf) => { tf.locals = { admin_password: '${var.name}ZZTF-15' }; }, /locals\.admin_password/],
      ['a look-alike (non-ASCII) key', (tf) => { tf.locals = { '\u0430dmin_p\u0430ssword': 'ZZTF-16' }; }, /non-ASCII name/],
      ['a key called variable inside locals', (tf) => { tf.locals = { variable: { admin_password: 'ZZTF-21' } }; }, /admin_password/],
      ['a variable list inside a nested block', (tf) => { tf.locals = { cfg: { variable: [{ admin_password: 'ZZTF-22' }] } }; }, /admin_password/],
      ['variable under module', (tf) => { tf.module = { m: { variable: { admin_password: 'ZZTF-23' } } }; }, /admin_password/],
      ['variable under output', (tf) => { tf.output = { o: { variable: { admin_password: 'ZZTF-24' } } }; }, /admin_password/],
      ['variable under a provider block', (tf) => { tf.provider = { ...tf.provider, ibm: { ...tf.provider.ibm, variable: { admin_password: 'ZZTF-25' } } }; }, /admin_password/],
      ['a text directly under a secret-named declaration', (tf) => { tf.variable = { ...tf.variable, admin_password: 'ZZTF-26' }; }, /admin_password/],
      ['base64decode', (tf) => { tf.locals = { x: '${base64decode("WlpUCg==")}' }; }, /./],
      ['a sensitive default on a plain name', (tf) => { tf.variable = { ...tf.variable, plainname: { type: 'string', sensitive: true, default: 'ZZTF-17' } }; }, /./],
    ];
    for (const [name, mut, path] of cases) {
      it(`refuses ${name} before any Schematics call, naming the path and not the value`, async () => {
        const s = await withTf(mut);
        const err = (await s.svc.plan(s.ctx, s.input).catch((e: Error) => e)) as Error;
        expect(err).toBeInstanceOf(DeployRefusal);
        expect(err.message).toMatch(path);
        expect(err.message).not.toMatch(/ZZTF|ghp_|WlpU/);
        for (const fn of Object.values(s.sch)) expect(fn).not.toHaveBeenCalled();
        expect(JSON.stringify(await s.store.listRecords('u1', {}))).not.toMatch(/ZZTF|ghp_/);
        expect((await s.store.listDeployments('u1')).filter((d) => d.id !== 'v-own')).toEqual([]);
      });
    }
    it('allows a secret-named variable with no default, and a plain default', async () => {
      const s = await withTf((tf) => { tf.variable = { ...tf.variable, admin_password: { type: 'string' }, region: { type: 'string', default: 'eu-de' } }; });
      expect((await s.svc.plan(s.ctx, s.input)).state).toBe('validating');
    });
    it('allows pure references under a secret-named key, null and empty', async () => {
      const s = await withTf((tf) => { tf.locals = { admin_password: '${var.name}', api_key: '${local.x.y[0]}', admin_token: null, creds: { a: '${module.m.out}', b: '' } }; });
      expect((await s.svc.plan(s.ctx, s.input)).state).toBe('validating');
    });
    it('the second guard in planCustom refuses too', async () => {
      const s = await withTf((tf) => { tf.locals = { admin_password: 'ZZTF-3' }; });
      const { planCustom } = await import('../deploy/custom/plan.js');
      await expect(planCustom(s.svc, s.ctx, s.input as never, undefined, entry)).rejects.toThrow(/admin_password/);
    });
  });
});
