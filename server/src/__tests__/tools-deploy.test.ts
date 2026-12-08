import { describe, expect, it, vi } from 'vitest';
import { createMemoryStore } from '../store/memory.js';
import { decode, deployTools } from '../tools/deploy.js';
import { inputSchema, toAnthropicTools } from '../tools/registry.js';
import { DeployRefusal, DeployService, HIDDEN_INPUT } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';
import type { ToolContext } from '../tools/types.js';

const dep = (extra: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'n', region: 'eu-de',
  resource_group: 'rg', inputs: { prefix: 'a', db_password: 'x' }, state: 'validating', ...extra,
});
const ctx = { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined,
  changes: { identity: async () => ({ iamId: 'u1', accountId: 'a' }) } } as unknown as ToolContext;

function setup(svc: Partial<Record<keyof DeployService, unknown>>, secrets: Record<string, string[]> = {}) {
  const types: Record<string, string> = { prefix: 'string', label: 'string', size: 'number', zones: 'array', on: 'boolean' };
  const tools = deployTools({ configured: () => true, ...svc } as unknown as DeployService, { passwordInputs: async (d) => secrets[d.id] ?? [], inputTypes: async () => types });
  const [plan, get] = tools;
  return { plan, get, tools };
}

describe('plan_deployment', () => {
  it('has the expected names and takes inputs as a list of name/value pairs', () => {
    const { tools } = setup({});
    expect(tools.map((t) => t.name)).toEqual(['plan_deployment', 'get_deployment', 'write_design', 'propose_deployment']);
    const schema = JSON.stringify(inputSchema(tools[0]));
    expect(schema).toContain('entry_id');
    expect(tools[0].input.safeParse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'prefix', value: 'a' }, { name: 'tags', value: ['x'] }] }).success).toBe(true);
  });
  it('turns the pairs into inputs, parsing JSON text for non-string inputs, and returns the id and state', async () => {
    const planFn = vi.fn(async () => dep());
    const { plan } = setup({ plan: planFn });
    const r = await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'prefix', value: 'a' }, { name: 'size', value: '4' }, { name: 'zones', value: '["a","b"]' }, { name: 'label', value: '123' }] }));
    expect(planFn).toHaveBeenCalledWith(ctx, { entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: { prefix: 'a', size: 4, zones: ['a', 'b'], label: '123' } });
    expect(r.data).toEqual({ deployment_id: 'd-1', state: 'validating', resource_group: 'rg', missing_inputs: [] });
  });
  it('a build whose group does not exist yet comes back planning, with a signed card to create that group', async () => {
    const cards: { kind: string; params: Record<string, unknown>; summary: string; risk: string }[] = [];
    const cctx = { ...ctx, emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') cards.push((e.data as { proposal: never }).proposal); },
      changes: { identity: async () => ({ iamId: 'u1', accountId: 'a' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' } } as unknown as ToolContext;
    const { plan } = setup({ plan: vi.fn(async () => dep({ state: 'planning', name: 'net', resource_group: 'aa-d-1' })) });
    const r = await plan.run(cctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'net', region: 'eu-de', inputs: [] }));
    expect(r.data).toMatchObject({ deployment_id: 'd-1', state: 'planning', resource_group: 'aa-d-1', missing_inputs: [] });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'create_resource_group', risk: 'medium', params: { deployment_id: 'd-1', resource_group: 'aa-d-1' },
      summary: 'Create the resource group aa-d-1 for net.' });
  });
  it('converts by the declared type: a string input keeps "123"', async () => {
    const planFn = vi.fn(async () => dep());
    const { plan } = setup({ plan: planFn });
    await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'prefix', value: '123' }, { name: 'on', value: 'true' }, { name: 'size', value: 7 }] }));
    expect((planFn.mock.calls[0] as unknown[])[1]).toMatchObject({ inputs: { prefix: '123', on: true, size: 7 } });
  });
  it('refuses a value that does not fit its declared type, naming the input', async () => {
    const planFn = vi.fn(async () => dep());
    const { plan } = setup({ plan: planFn });
    const r = await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'size', value: 'lots' }] }));
    expect(r.data).toEqual({ refused: true, reason: 'The input size must be a number.' });
    expect(planFn).not.toHaveBeenCalled();
  });
  it('without a deployer credential both tools say so and call nothing', async () => {
    const planFn = vi.fn();
    const refresh = vi.fn();
    const { plan, get } = setup({ configured: () => false, plan: planFn, refresh });
    const a = await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] }));
    const b = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    for (const r of [a, b]) expect(r.data).toEqual({ refused: true, reason: 'Deployments are not set up on this server.' });
    expect(planFn).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
  it('returns missing inputs with no deployment id', async () => {
    const { plan } = setup({ plan: vi.fn(async () => { throw new DeployRefusal('missing', ['prefix']); }) });
    const r = await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] }));
    expect(r.data).toEqual({ deployment_id: '', state: 'planning', missing_inputs: ['prefix'] });
  });
  it('reports any other refusal as a refusal the model can read', async () => {
    const { plan } = setup({ plan: vi.fn(async () => { throw new DeployRefusal('No Editor role.'); }) });
    const r = await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] }));
    expect(r.data).toEqual({ refused: true, reason: 'No Editor role.' });
  });
  it('lets an unexpected error through', async () => {
    const { plan } = setup({ plan: vi.fn(async () => { throw new Error('boom'); }) });
    await expect(plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] }))).rejects.toThrow('boom');
  });
});

describe('get_deployment', () => {
  it('refreshes first, then returns the record with password values replaced', async () => {
    const refresh = vi.fn(async () => dep());
    const { get } = setup({ refresh }, { 'd-1': ['db_password'] });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect(refresh).toHaveBeenCalledWith('u1', 'd-1');
    const d = r.data as Deployment;
    expect(d.inputs).toEqual({ prefix: 'a', db_password: HIDDEN_INPUT });
    expect(JSON.stringify(r.data)).not.toContain('"x"');
  });
  it('returns only the latest as-built version as as_built, with the number of versions', async () => {
    const ab = (written: string) => ({ written, resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] });
    const { get } = setup({ refresh: vi.fn(async () => dep({ state: 'deployed', as_built: [ab('first'), ab('second')] })) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    const d = r.data as unknown as { as_built: { written: string }; as_built_versions: number };
    expect(d.as_built.written).toBe('second');
    expect(d.as_built_versions).toBe(2);
    expect(JSON.stringify(r.data)).not.toContain('first');
  });
  it('adds a note with the minutes since the start while the state is validating', async () => {
    const created = new Date(Date.now() - 3 * 60_000 - 5_000).toISOString();
    const { get } = setup({ refresh: vi.fn(async () => dep({ created })) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect((r.data as { note?: string }).note).toBe('Validation usually takes 2 to 5 minutes. Started 3 minutes ago.');
  });
  it('counts the minutes from validating_since, not from created, after a change', async () => {
    const created = new Date(Date.now() - 40 * 60_000).toISOString();
    const validating_since = new Date(Date.now() - 2 * 60_000 - 5_000).toISOString();
    const { get } = setup({ refresh: vi.fn(async () => dep({ created, validating_since })) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect((r.data as { note?: string }).note).toBe('Validation usually takes 2 to 5 minutes. Started 2 minutes ago.');
  });
  it('describes plan_deployment as making the build its own group and project, for any catalog package once the user approves its card', () => {
    const { plan } = setup({});
    expect(plan.description).not.toMatch(/shared IBM Cloud Projects project/);
    expect(plan.description).toMatch(/Each build has a main resource group/);
    expect(plan.description).toMatch(/the build's own IBM Cloud Projects project/);
    expect(plan.description).not.toMatch(/reviewed/);
    expect(plan.description).toMatch(/card the user approves lists every input with its value and why the package was chosen/);
  });
  it('leaves out the Started sentence when the record has no usable time', async () => {
    const { get } = setup({ refresh: vi.fn(async () => dep()) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect((r.data as { note?: string }).note).toBe('Validation usually takes 2 to 5 minutes.');
  });
  it('gives the model the reason a deployment failed, so the chat answer can say why', async () => {
    const { get } = setup({ refresh: vi.fn(async () => dep({ state: 'deploy_failed', error: 'Error: quota exceeded for ibm_is_vpc.vpc' })) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect((r.data as Deployment).error).toBe('Error: quota exceeded for ibm_is_vpc.vpc');
  });
  it('adds no note once validation has finished', async () => {
    const { get } = setup({ refresh: vi.fn(async () => dep({ state: 'validated' })) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect(r.data).not.toHaveProperty('note');
  });
  it('still answers from the stored record when the refresh fails', async () => {
    const { get } = setup({ refresh: vi.fn(async () => { throw new Error('down'); }), get: vi.fn(async () => dep()) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect((r.data as Deployment).id).toBe('d-1');
    expect(r.unchecked[0].reason).toMatch(/down/);
  });
  it('says so for an unknown id', async () => {
    const { get } = setup({ refresh: vi.fn(async () => { throw new DeployRefusal('No deployment d-9 was found.'); }) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-9' }));
    expect(r.data).toEqual({ refused: true, reason: 'No deployment d-9 was found.' });
  });
});

describe('get_deployment with a bad id', () => {
  it('answers not found for an id the store would reject, without throwing', async () => {
    const svc = new DeployService({ appAccount: 'a',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store: createMemoryStore(), corpus: { ready: async () => undefined, get: () => undefined } });
    const [, get] = deployTools(svc, { passwordInputs: async () => [] });
    for (const id of ['../x', 'a/b', '']) {
      const r = await get.run(ctx, get.input.parse({ deployment_id: id }));
      expect(r.data).toEqual({ refused: true, reason: `No deployment ${id} was found.` });
    }
  });
});

describe('registration', () => {
  it('all the deployment tools are non-strict', () => {
    const { tools } = setup({});
    expect(toAnthropicTools(tools).map((t) => t.strict)).toEqual([false, false, false, false]);
  });
});

describe('plan_deployment: deployment_id', () => {
  it('passes the deployment_id to the service and says in the description how to change a planned deployment', async () => {
    const planFn = vi.fn(async () => dep());
    const { plan } = setup({ plan: planFn });
    await plan.run(ctx, plan.input.parse({ deployment_id: 'd-1', entry_id: 'e', flavor: 'f', name: 'n', region: 'au-syd', inputs: [{ name: 'prefix', value: 'a' }] }));
    expect((planFn.mock.calls[0] as unknown[])[1]).toMatchObject({ deployment_id: 'd-1', region: 'au-syd' });
    expect(plan.description).toMatch(/To change a planned deployment \(for example another region\), call plan_deployment again with its deployment_id; then write the design again before proposing\./);
  });
  it('omits deployment_id for a new plan', async () => {
    const planFn = vi.fn(async () => dep());
    const { plan } = setup({ plan: planFn });
    await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] }));
    expect((planFn.mock.calls[0] as unknown[])[1]).not.toHaveProperty('deployment_id');
  });
  it('returns the service\'s refusal', async () => {
    const { plan } = setup({ plan: vi.fn(async () => { throw new DeployRefusal('This deployment is deploying; it cannot be changed now.'); }) });
    const r = await plan.run(ctx, plan.input.parse({ deployment_id: 'd-1', entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] }));
    expect(r.data).toEqual({ refused: true, reason: 'This deployment is deploying; it cannot be changed now.' });
  });
});

describe('decode: lists', () => {
  it('turns lists and JSON text into a list for every package', () => {
    expect(decode('zones', 'array', ['eu-de-1', 'eu-de-2'])).toEqual(['eu-de-1', 'eu-de-2']);
    expect(decode('zones', 'array', '["eu-de-1","eu-de-2"]')).toEqual(['eu-de-1', 'eu-de-2']);
    expect(() => decode('zones', 'array', '{"a":1}')).toThrow('The input zones must be a array.');
  });
  it('still refuses plain text for a catalog (Projects) array input', () => {
    expect(() => decode('tags', 'array', 'a, b')).toThrow('The input tags must be a array.');
    expect(() => decode('tags', 'array', 'a, b', false)).toThrow('The input tags must be a array.');
  });
  it('splits plain text only for a ROVS cluster', () => {
    expect(decode('zones', 'array', 'eu-de-1, eu-de-2', true)).toEqual(['eu-de-1', 'eu-de-2']);
    expect(decode('subnets', 'array', 'sn-a', true)).toEqual(['sn-a']);
    expect(() => decode('zones', 'array', '{"a":1}', true)).toThrow('The input zones must be a array.');
  });
  it('after a refused cluster plan, refuses a second cluster plan in the same turn with the same ending', async () => {
    const END = 'Do not plan another cluster in this turn; tell the person why and ask what they want.';
    const planFn = vi.fn(async () => { throw new DeployRefusal('bx2.16x64 is not offered for ROVS in eu-de-1.', undefined, 'invalid', 'profile'); });
    const tool = deployTools({ configured: () => true, plan: planFn } as unknown as DeployService,
      { passwordInputs: async () => [], inputTypes: async () => ({}), deploysWith: async () => 'kubernetes-service' })[0];
    const input = tool.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] });
    const turn = { ...ctx };
    const first = await tool.run(turn, input);
    expect(first.data).toEqual({ refused: true, reason: `bx2.16x64 is not offered for ROVS in eu-de-1. ${END}` });
    const second = await tool.run(turn, input);
    expect(second.data).toEqual({ refused: true, reason: END });
    expect(planFn).toHaveBeenCalledTimes(1);
    // A new turn (a new context) may plan a cluster again.
    await tool.run({ ...ctx }, input);
    expect(planFn).toHaveBeenCalledTimes(2);
  });
  it('blocks a second cluster plan by the refusal kind, not its wording, and never blocks a non-cluster plan', async () => {
    const planFn = vi.fn(async () => { throw new DeployRefusal('Some other wording.', undefined, 'invalid', 'profile'); });
    let kind = 'kubernetes-service';
    const tool = deployTools({ configured: () => true, plan: planFn } as unknown as DeployService,
      { passwordInputs: async () => [], inputTypes: async () => ({}), deploysWith: async () => kind })[0];
    const input = tool.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] });
    const turn = { ...ctx };
    await tool.run(turn, input);
    expect((await tool.run(turn, input)).data).toMatchObject({ refused: true, reason: expect.stringContaining('Do not plan another cluster') });
    expect(planFn).toHaveBeenCalledTimes(1);
    kind = 'projects';
    await tool.run(turn, input);
    expect(planFn).toHaveBeenCalledTimes(2);
  });
  it('plan_deployment splits text only when the entry deploys with kubernetes-service', async () => {
    for (const [deploysWith, expected] of [['kubernetes-service', ['a', 'b']], ['projects', undefined]] as const) {
      const planFn = vi.fn(async () => dep());
      const tool = deployTools({ configured: () => true, plan: planFn } as unknown as DeployService,
        { passwordInputs: async () => [], inputTypes: async () => ({ zones: 'array' }), deploysWith: async () => deploysWith })[0];
      const r = await tool.run(ctx, tool.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'zones', value: 'a, b' }] }));
      if (expected) expect((planFn.mock.calls[0] as unknown[])[1]).toMatchObject({ inputs: { zones: expected } });
      else expect(r.data).toEqual({ refused: true, reason: 'The input zones must be a array.' });
    }
  });
});

describe('ROVS cluster deployments in the tools', () => {
  const cluster = (extra: Partial<Deployment> = {}): Deployment => dep({
    state: 'validated', engine: 'cluster', config_version: 1, name: 'My ROVS', entry_id: 'rovs:cluster',
    sdd: [{ version: 1, config_version: 1, written: 't', design: {} as never }],
    cluster: { vpc_deployment_id: 'v1', vpc_id: 'r', vpc_crn: 'c', flavor: 'mx3d.metal.16x128', workers_per_zone: 3, version: '4.21', storage: 'odf', cluster_name: 'my-rovs',
      zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'a', cidr: '10.1.0.0/24' }, { zone: 'eu-de-2', subnet_id: 's2', subnet_name: 'b', cidr: '10.2.0.0/24' }] },
    cluster_preview: { creates: ['x'], price: { worker_part: 6.4693, licence_part: 0.2965, per_worker_hour: 6.7658, workers: 6, per_hour: 40.59, per_month: 29630.7, currency: 'USD' }, checked_at: 't' },
    progress: { cos_guid: 'g' },
    ...extra,
  });
  const cards: { summary: string; params: Record<string, unknown>; kind: string }[] = [];
  const cctx = { ...ctx, emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') cards.push((e.data as { proposal: never }).proposal); },
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'a' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' } } as unknown as ToolContext;
  const propose = (svc: Partial<Record<keyof DeployService, unknown>>, verification?: string) =>
    deployTools({ configured: () => true, createRefusal: async () => undefined, vpcInUse: async () => undefined, ...svc } as unknown as DeployService,
      { passwordInputs: async () => [], verification: async () => verification })[3];

  it('get_deployment returns cluster, cluster_preview and progress', async () => {
    const { get } = setup({ refresh: vi.fn(async () => cluster()) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect(r.data).toMatchObject({ cluster: { flavor: 'mx3d.metal.16x128' }, cluster_preview: { checked_at: 't' }, progress: { cos_guid: 'g' } });
  });
  it('card summary shows hourly and monthly price and the warning', async () => {
    cards.length = 0;
    const tool = propose({ refresh: vi.fn(async () => cluster()) }, 'not yet built for real');
    const r = await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'deploy' }));
    expect(r.data).toMatchObject({ status: 'awaiting_approval' });
    expect(cards[0].summary).toBe('Build ROVS cluster My ROVS: 6 × mx3d.metal.16x128 in eu-de-1, eu-de-2, about 40.59 USD an hour (29630.7 a month) at list price, including the ROVS licence; your account may have a discount. Not yet built for real: this app has not built this for real, so the first build is untested. Resource group: rg.');
    expect(cards[0].kind).toBe('deploy_package');
  });
  it('card summary says when the price was not read, and leaves out the warning once built for real', async () => {
    cards.length = 0;
    const tool = propose({ refresh: vi.fn(async () => cluster({ cluster_preview: { creates: [], price_note: 'x', checked_at: 't' } })) }, 'built for real on 2026-11-30');
    await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'deploy' }));
    expect(cards[0].summary).toBe('Build ROVS cluster My ROVS: 6 × mx3d.metal.16x128 in eu-de-1, eu-de-2, price not read. Resource group: rg.');
  });
  it('makes a remove card for a ROVS cluster that is deploying, but not for a Projects deployment that is', async () => {
    cards.length = 0;
    const tool = propose({ refresh: vi.fn(async () => cluster({ state: 'deploying' })) });
    const r = await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'remove' }));
    expect(r.data).toMatchObject({ status: 'awaiting_approval' });
    expect(cards[0].kind).toBe('remove_deployment');
    const other = propose({ refresh: vi.fn(async () => dep({ state: 'deploying' })) });
    expect((await other.run(cctx, other.input.parse({ deployment_id: 'd-1', action: 'remove' }))).data).toMatchObject({ refused: true });
  });
  it('refuses a remove card for a VPC deployment that a cluster is built on', async () => {
    cards.length = 0;
    const msg = 'Remove the ROVS cluster deployment My ROVS (d-2) first; it is built on this VPC.';
    const tool = propose({ refresh: vi.fn(async () => dep({ state: 'deployed' })), vpcInUse: vi.fn(async () => msg) });
    const r = await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'remove' }));
    expect(r.data).toEqual({ refused: true, reason: msg });
    expect(cards).toHaveLength(0);
  });
});

describe('custom builds in the tools', () => {
  const tf = { 'main.tf.json': { resource: { ibm_tg_gateway: { gw: { name: 'x' } } } } };
  const custom = (extra: Partial<Deployment> = {}, c: Partial<NonNullable<Deployment['custom']>> = {}): Deployment => dep({
    state: 'validated', engine: 'custom', config_version: 1, name: 'Joined', region: 'eu-de', entry_id: 'pattern:transit-gateway',
    sdd: [{ version: 1, config_version: 1, written: 't', design: {} as never }],
    custom: { kind: 'transit-gateway', files: tf, files_versions: [], routing: 'local', ledger: [{ type: 'tg', id: 'secret-tg-id', name: 'g', seen_at: 't' }], attempts: [],
      outside: [{ crn: 'crn:v1:vpc-b', name: 'b', kind: 'vpc', resource_group: 'aa-test-rg', action: 'joined by a new connection' }],
      vpcs: [{ crn: 'crn:v1:vpc-a', name: 'a', region: 'eu-de', resource_group: 'rg' }, { crn: 'crn:v1:vpc-b', name: 'b', region: 'eu-de', resource_group: 'aa-test-rg' }],
      last_plan: { job_id: 'j', read_at: 't', unreadable: [], resources: [{ address: 'ibm_tg_gateway.gw', type: 'ibm_tg_gateway', action: 'create', settings: {} }, { address: 'ibm_tg_connection.a', type: 'ibm_tg_connection', action: 'create', settings: {} }, { address: 'x', type: 'y', action: 'read', settings: {} }] },
      price: { connection_per_month: 5.2, connections: 2, transfer_per_gb: 0.04, routing: 'local', currency: 'USD' }, ...c },
    ...extra,
  });
  const cards: { summary: string; params: Record<string, unknown>; kind: string }[] = [];
  const cctx = { ...ctx, emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') cards.push((e.data as { proposal: never }).proposal); },
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'a' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' } } as unknown as ToolContext;
  const propose = (svc: Partial<Record<keyof DeployService, unknown>>, verification?: string) =>
    deployTools({ configured: () => true, createRefusal: async () => undefined, vpcInUse: async () => undefined, ...svc } as unknown as DeployService,
      { passwordInputs: async () => [], verification: async () => verification })[3];

  const planTool = (planFn: unknown, deploysWith: string) =>
    deployTools({ configured: () => true, plan: planFn } as unknown as DeployService, { passwordInputs: async () => [], inputTypes: async () => ({}), deploysWith: async () => deploysWith })[0];
  it('plan_deployment passes a pattern entry\'s adapted Terraform through as an object', async () => {
    const planFn = vi.fn(async () => custom({ state: 'validating' }));
    const plan = planTool(planFn, 'schematics');
    await plan.run(ctx, plan.input.parse({ entry_id: 'pattern:transit-gateway', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'terraform', value: JSON.stringify(tf) }, { name: 'vpc_crns', value: '["a","b"]' }] }));
    expect((planFn.mock.calls[0] as unknown[])[1]).toMatchObject({ inputs: { terraform: tf } });
  });
  for (const engine of ['projects', 'kubernetes-service']) {
    it(`plan_deployment refuses a terraform input for an entry that deploys with ${engine}`, async () => {
      const planFn = vi.fn();
      const plan = planTool(planFn, engine);
      const r = await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'terraform', value: JSON.stringify(tf) }] }));
      expect(r.data).toEqual({ refused: true, reason: 'The input terraform is only for a pattern entry; this entry does not take Terraform.' });
      expect(planFn).not.toHaveBeenCalled();
    });
  }
  it('plan_deployment accepts the terraform input as an object, as JSON text, or as JSON text that was encoded twice', async () => {
    for (const value of [tf, JSON.stringify(tf), JSON.stringify(JSON.stringify(tf))]) {
      const planFn = vi.fn(async () => custom({ state: 'validating' }));
      const plan = planTool(planFn, 'schematics');
      const r = await plan.run(ctx, plan.input.parse({ entry_id: 'pattern:transit-gateway', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'terraform', value }] }));
      expect(r.data).not.toMatchObject({ refused: true });
      expect((planFn.mock.calls[0] as unknown[])[1]).toMatchObject({ inputs: { terraform: tf } });
    }
  });
  it('plan_deployment says in the tool text that the Terraform goes in inputs as the input named terraform', () => {
    const plan = planTool(vi.fn(), 'schematics');
    expect(plan.description).toContain('in inputs as the input named terraform');
  });
  it('plan_deployment refuses Terraform that is not JSON text for an object', async () => {
    const planFn = vi.fn();
    const plan = planTool(planFn, 'schematics');
    for (const value of ['resource "x" {}', '[1]']) {
      const r = await plan.run(ctx, plan.input.parse({ entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [{ name: 'terraform', value }] }));
      expect(r.data).toEqual({ refused: true, reason: 'The input terraform must be a object.' });
    }
    expect(planFn).not.toHaveBeenCalled();
  });
  it('get_deployment shows state, progress, each fix attempt and the failure, with no ids beyond the deployment\'s own', async () => {
    const d = custom({ state: 'deploying', last_failure: { state: 'deploy_failed', reason: 'The gateway name was taken', time: 't' } }, {
      job: { id: 'job-secret', kind: 'apply', started: 't' }, workspace_id: 'ws-secret',
      attempts: [{ at: 't', error: 'name taken', kind: 'setting', outcome: 'refused', reason: 'The fix would change the price' }, { at: 't2', error: 'busy', kind: 'retry', outcome: 'applied' }] });
    const { get } = setup({ refresh: vi.fn(async () => d) });
    const r = await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect(r.data).toMatchObject({
      state: 'deploying', last_failure: { reason: 'The gateway name was taken' },
      custom_build: { progress: 'apply', attempts: [{ kind: 'setting', outcome: 'refused', reason: 'The fix would change the price' }, { kind: 'retry', outcome: 'applied' }], outside: ['VPC b (aa-test-rg)'] },
    });
    const text = JSON.stringify(r.data);
    for (const hidden of ['job-secret', 'ws-secret', 'secret-tg-id', 'crn:v1:vpc-b']) expect(text).not.toContain(hidden);
  });
  it('get_deployment names the progress of a plan, a comparison and a removal', async () => {
    const progress = async (d: Deployment) => {
      const { get } = setup({ refresh: vi.fn(async () => d) });
      return ((await get.run(ctx, get.input.parse({ deployment_id: 'd-1' }))).data as { custom_build: { progress: string } }).custom_build.progress;
    };
    expect(await progress(custom({ state: 'validating' }, { job: { id: 'j', kind: 'plan', started: 't' } }))).toBe('planning');
    expect(await progress(custom({ state: 'deploying' }, { job: { id: 'j', kind: 'plan', started: 't' }, approved_plan: { job_id: 'j0', read_at: 't', unreadable: [], resources: [] } }))).toBe('compare');
    expect(await progress(custom({ state: 'removing' }, { removal: {} }))).toBe('removal');
  });
  it('the deploy card names the outside VPC, the price per connection and the per-GB rate', async () => {
    cards.length = 0;
    const tool = propose({ refresh: vi.fn(async () => custom()) });
    await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'deploy' }));
    expect(cards[0].summary).toBe('Joined: a Transit Gateway in eu-de; 2 to create; outside this group: VPC b (aa-test-rg); price: 5.2 USD a month for each of 2 connections plus 0.04 USD per GB data transfer, at list price; your account may have a discount. Resource group: rg.');
  });
  it('the deploy card says PRICE_UNREAD text when no price was read, and adds the warning while not built for real', async () => {
    cards.length = 0;
    const tool = propose({ refresh: vi.fn(async () => custom({}, { price: undefined })) }, 'not yet built for real');
    await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'deploy' }));
    expect(cards[0].summary).toBe("Joined: a Transit Gateway in eu-de; 2 to create; outside this group: VPC b (aa-test-rg); price: The price could not be read from IBM's price list. Not yet built for real: this app has not built this for real, so the first build is untested. Resource group: rg.");
  });
  it('a discard card for a planned custom build carries planned: true', async () => {
    cards.length = 0;
    const tool = propose({ refresh: vi.fn(async () => custom()) });
    await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'remove' }));
    expect(cards[0].kind).toBe('remove_deployment');
    expect(cards[0].params).toMatchObject({ planned: true });
    expect(cards[0].summary).toMatch(/^Discard the planned deployment Joined/);
  });
  it('makes a remove card for a custom build that is deploying', async () => {
    cards.length = 0;
    const tool = propose({ refresh: vi.fn(async () => custom({ state: 'deploying' })) });
    expect((await tool.run(cctx, tool.input.parse({ deployment_id: 'd-1', action: 'remove' }))).data).toMatchObject({ status: 'awaiting_approval' });
  });
});
