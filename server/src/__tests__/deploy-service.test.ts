import { describe, expect, it, vi } from 'vitest';
import { DeployService, DeployRefusal, HIDDEN_INPUT, isSecretInput } from '../deploy/service.js';
import { OUTSIDE_GROUP } from '../deploy/fence.js';
import { z } from 'zod';
import { createRecorder } from '../changes/recorder.js';
import { redactor, toolRunner } from '../model/toolResult.js';
import { deployTools } from '../tools/deploy.js';
import { BUSY, inflight } from '../deploy/inflight.js';
import { createMemoryStore } from '../store/memory.js';
import type { Entry } from '../corpus/types.js';
import { createProjectsClient, type ProjectsClient, type ConfigView } from '../deploy/projects.js';
import type { ReadTool, ToolContext } from '../tools/types.js';
import { expectLinear, repeatTo } from './timing.js';

// A busy machine makes every spawn and every timed run slow, so no test in this file may rely on the 5 s default.
vi.setConfig({ testTimeout: 120_000 });

const flavor = {
  name: 'standard', label: 'Standard', version: '1.0.0', version_locator: 'cat.1.0.0-ver',
  inputs: [
    { name: 'prefix', type: 'string', default: null, required: true, description: '' },
    { name: 'region', type: 'string', default: 'us-south', required: false, description: '' },
    { name: 'size', type: 'number', default: 2, required: true, description: '' },
    { name: 'ibmcloud_api_key', type: 'password', default: null, required: true, description: '' },
    { name: 'db_password', type: 'password', default: null, required: false, description: '' },
    { name: 'existing_resource_group_name', type: 'string', default: 'Default', required: false, description: '' },
    { name: 'resource_tags', type: 'array', default: [], required: false, description: '' },
  ],
};
const entry = { id: 'cat-1', type: 'deployable', deploys_with: 'projects', title: 'T', source: { kind: 'catalog', url: 'u', offering_id: 'off-1' }, flavors: [flavor] } as unknown as Entry;
const pattern = { ...entry, id: 'sch', deploys_with: 'schematics' } as unknown as Entry;
const doc = { ...entry, id: 'doc', type: 'doc' } as unknown as Entry;

function setup(opts: { flavorInputs?: typeof flavor.inputs; configured?: boolean; can?: { ok: boolean; reason: string } } = {}) {
  const store = createMemoryStore();
  const projects = {
    createProject: vi.fn(async () => ({ id: 'proj1' })),
    createConfig: vi.fn(async () => ({ id: 'cfg1', version: 3 })),
    validate: vi.fn(async () => undefined),
    getConfig: vi.fn(async (): Promise<ConfigView> => ({ state: 'validating', version: 3 })),
    deleteProject: vi.fn(async () => undefined),
    deleteConfig: vi.fn(async () => undefined),
  };
  const canCreate = vi.fn(async () => opts.can ?? { ok: true, reason: '' });
  const svc = new DeployService({ appAccount: 'acc', 
    projects: projects as unknown as ProjectsClient,
    auth: { configured: () => opts.configured ?? true, apiKey: () => 'crn:sm', token: async () => 't', refreshToken: async () => 'r' },
    store,
    corpus: { ready: async () => undefined, get: (id) => (id === 'cat-1' && opts.flavorInputs ? ({ ...entry, flavors: [{ ...flavor, inputs: opts.flavorInputs }] } as unknown as Entry) : [entry, pattern, doc].find((e) => e.id === id)) },
    platform: { groupId: vi.fn(async () => 'rg-id'), createGroup: vi.fn() } as never,
    canCreate,
    now: () => new Date('2026-11-01T10:00:00.000Z'),
    newId: () => 'd-abcd1234',
  });
  const ctx = { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined,
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store, secret: Buffer.alloc(1), model: 'claude' } } as unknown as ToolContext;
  const base = { entry_id: 'cat-1', flavor: 'standard', name: 'My app', region: 'eu-gb', inputs: { prefix: 'abc' } };
  return { svc, store, projects, canCreate, ctx, base };
}
const refusals = async (store: ReturnType<typeof createMemoryStore>) =>
  (await store.listRecords('u1', {})).filter((r) => r.type === 'tool_call' && r.detail.tool === 'plan_deployment');

describe('DeployService.plan', () => {
  it('makes the build its own project, adds the config, validates, and stores state validating', async () => {
    const { svc, projects, ctx, base, store } = setup();
    const d = await svc.plan(ctx, base);
    expect(d).toMatchObject({ id: 'd-abcd1234', iam_id: 'u1', state: 'validating', project_id: 'proj1', config_id: 'cfg1', config_version: 3, resource_group: 'aa-d-abcd1234', locator: 'cat.1.0.0-ver', name: 'My app', region: 'eu-gb', created: '2026-11-01T10:00:00.000Z' });
    expect(projects.createProject).toHaveBeenCalledWith({ name: 'aa-d-abcd1234', description: 'My app', resourceGroup: 'aa-d-abcd1234' });
    expect(projects.createConfig).toHaveBeenCalledWith('proj1', { name: 'aa-d-abcd1234', description: 'My app', locator: 'cat.1.0.0-ver', inputs: expect.any(Object), apiKey: 'crn:sm' });
    expect(projects.validate).toHaveBeenCalledWith('proj1', 'cfg1');
    expect(await store.getDeployment('u1', 'd-abcd1234')).toEqual(d);
  });
  it('records the model of the conversation that planned it', async () => {
    const { svc, store, ctx, base } = setup();
    const bobCtx = { ...ctx, changes: { ...ctx.changes!, model: 'bob' } } as typeof ctx;
    const d = await svc.plan(bobCtx, base);
    expect(d.model).toBe('bob');
    expect((await store.getDeployment('u1', d.id))?.model).toBe('bob');
  });
  it('sets the app-owned inputs and tags', async () => {
    const { svc, projects, ctx, base } = setup();
    const d = await svc.plan(ctx, { ...base, inputs: { prefix: 'abc', resource_tags: ['x:y'], size: 4 } });
    const sent = (projects.createConfig.mock.calls[0] as unknown[])[1] as { inputs: Record<string, unknown> };
    expect(sent.inputs).toEqual({ prefix: 'abc', size: 4, region: 'eu-gb', existing_resource_group_name: 'aa-d-abcd1234', resource_tags: ['x:y', 'aa-deployment:d-abcd1234'] });
    expect(d.inputs).toEqual(sent.inputs);
  });
  it('creates resource_tags when absent', async () => {
    const { svc, projects, ctx, base } = setup();
    await svc.plan(ctx, { ...base, region: 'au-syd' });
    const sent = (projects.createConfig.mock.calls[0] as unknown[])[1] as { inputs: Record<string, unknown> };
    expect(sent.inputs.resource_tags).toEqual(['aa-deployment:d-abcd1234']);
    expect(sent.inputs.region).toBe('au-syd');
  });
  it('refuses ibmcloud_api_key (any case) and password inputs, naming them and not the value', async () => {
    const { svc, projects, ctx, base } = setup();
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', IBMCLOUD_API_KEY: 'hunter2' } })).rejects.toThrow(/IBMCLOUD_API_KEY.*looks like a secret/);
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', db_password: 'hunter2' } })).rejects.not.toThrow(/hunter2/);
    expect(projects.createConfig).not.toHaveBeenCalled();
  });
  it('refuses input names the flavor does not define, listing the known ones, and creates nothing', async () => {
    const { svc, projects, ctx, base, store } = setup();
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', bogus: 1 } })).rejects.toThrow(/bogus.*Known inputs: .*prefix.*size/s);
    expect(projects.createConfig).not.toHaveBeenCalled();
    expect(await store.listDeployments('u1')).toEqual([]);
    expect((await refusals(store))[0].detail.refused).toMatch(/bogus/);
  });
  it('a refusal record names the conversation and the model version, or says "unknown"', async () => {
    const { svc, ctx, base, store } = setup();
    const named = { ...ctx, conversationId: 'conv-5', changes: { ...ctx.changes!, modelVersion: async () => 'claude-sonnet-5-5' } } as typeof ctx;
    await expect(svc.plan(named, { ...base, inputs: { prefix: 'a', bogus: 1 } })).rejects.toThrow();
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', bogus: 1 } })).rejects.toThrow();
    const recs = await refusals(store);
    expect(recs.find((r) => r.conversation_id === 'conv-5')).toMatchObject({ model_version: 'claude-sonnet-5-5' });
    expect(recs.find((r) => r.conversation_id === 'unknown')).toMatchObject({ model_version: 'unknown' });
  });
  it('refuses a non-deployable entry, a schematics entry, an unknown entry and an unknown flavor', async () => {
    const { svc, ctx, base, store } = setup();
    await expect(svc.plan(ctx, { ...base, entry_id: 'doc' })).rejects.toBeInstanceOf(DeployRefusal);
    await expect(svc.plan(ctx, { ...base, entry_id: 'sch' })).rejects.toThrow(/cannot be deployed/);
    await expect(svc.plan(ctx, { ...base, entry_id: 'nope' })).rejects.toThrow(/No corpus entry/);
    await expect(svc.plan(ctx, { ...base, flavor: 'huge' })).rejects.toThrow(/flavor.*standard/s);
    expect(await refusals(store)).toHaveLength(4);
  });
  it('refuses when the server has no deployer credential', async () => {
    const { svc, ctx, base, store } = setup({ configured: false });
    await expect(svc.plan(ctx, base)).rejects.toThrow('Deployments are not set up on this server.');
    expect((await refusals(store))[0].detail.refused).toBe('Deployments are not set up on this server.');
  });
  it('refuses when canCreate says no, showing the reason', async () => {
    const { svc, ctx, base, projects, canCreate } = setup({ can: { ok: false, reason: 'No Editor role.' } });
    await expect(svc.plan(ctx, base)).rejects.toThrow('No Editor role.');
    expect(canCreate).toHaveBeenCalledWith(ctx.client, 'u1', 'aa-d-abcd1234', 'acc', 'is');
    expect(projects.createConfig).not.toHaveBeenCalled();
  });
  it('refuses any group other than the build\'s own', async () => {
    const { svc, ctx, base } = setup();
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', existing_resource_group_name: 'prod' } })).rejects.toThrow(OUTSIDE_GROUP);
  });
  it('accepts the build\'s own group named in the input', async () => {
    const { svc, ctx, base, projects } = setup();
    await svc.plan(ctx, { ...base, inputs: { prefix: 'a', existing_resource_group_name: 'aa-d-abcd1234' } });
    expect(((projects.createConfig.mock.calls[0] as unknown[])[1] as { inputs: Record<string, unknown> }).inputs.existing_resource_group_name).toBe('aa-d-abcd1234');
  });
  it('lists missing required inputs (ignoring defaults, app-set and secret ones) and creates nothing', async () => {
    const { svc, ctx, base, projects, store } = setup();
    const err = await svc.plan(ctx, { ...base, inputs: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeployRefusal);
    expect((err as DeployRefusal).missing).toEqual(['prefix']);
    expect(projects.createConfig).not.toHaveBeenCalled();
    expect(await store.listDeployments('u1')).toEqual([]);
    expect(await refusals(store)).toHaveLength(1);
  });
  it('refuses when IBM Cloud Projects fails, and deletes the project it made for the build', async () => {
    const { svc, ctx, base, projects, store } = setup();
    projects.createConfig.mockRejectedValueOnce(new Error('Quota exceeded (status 409)'));
    await expect(svc.plan(ctx, base)).rejects.toThrow(/Quota exceeded/);
    expect(projects.deleteProject).toHaveBeenCalledWith('proj1');
    expect(projects.deleteConfig).not.toHaveBeenCalled();
    expect(await store.listDeployments('u1')).toEqual([]);
  });
});

describe('DeployService.plan refuses Projects references in values', () => {
  it.each([
    ['a plain string', { prefix: 'ref:/configs/aa-d-1234abcd/outputs/vpc_id' }, /prefix/],
    ['padded and upper case', { prefix: '  REF:./environments/x/inputs/y' }, /prefix/],
    ['a list element', { resource_tags: ['ok:tag', ' Ref:/configs/c/outputs/o'] }, /resource_tags/],
  ])('%s', async (_n, inputs, named) => {
    const { svc, ctx, base, projects, store } = setup();
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'abc', ...inputs } })).rejects.toThrow(named);
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'abc', ...inputs } })).rejects.toThrow(/ref:/i);
    expect(projects.createConfig).not.toHaveBeenCalled();
    expect(await store.listDeployments('u1')).toEqual([]);
  });
  it('still allows a value that merely contains ref:', async () => {
    const { svc, ctx, base } = setup();
    expect((await svc.plan(ctx, { ...base, inputs: { prefix: 'my-ref:x' } })).state).toBe('validating');
  });
});

describe('DeployService.plan config name and orphans', () => {
  it('names the config after the deployment id, so equal user names do not clash', async () => {
    const ids = ['d-aaaa0001', 'd-aaaa0002'];
    const { svc, ctx, base, projects } = setup();
    (svc as unknown as { deps: { newId: () => string } }).deps.newId = () => ids.shift() as string;
    const a = await svc.plan(ctx, base);
    const b = await svc.plan(ctx, base);
    const names = projects.createConfig.mock.calls.map((c) => (c as unknown[])[1] as { name: string; description: string });
    expect(names.map((n) => n.name)).toEqual(['aa-d-aaaa0001', 'aa-d-aaaa0002']);
    expect(names.map((n) => n.description)).toEqual(['My app', 'My app']);
    expect([a.name, b.name]).toEqual(['My app', 'My app']);
  });
  it('deletes the new config when validate fails, and the original error surfaces', async () => {
    const { svc, ctx, base, projects } = setup();
    projects.validate.mockRejectedValueOnce(new Error('timed out'));
    await expect(svc.plan(ctx, base)).rejects.toThrow(/timed out/);
    expect(projects.deleteConfig).toHaveBeenCalledWith('proj1', 'cfg1');
    expect(projects.deleteProject).toHaveBeenCalledWith('proj1');
  });
  it('a failing clean-up delete does not mask the original error', async () => {
    const { svc, ctx, base, projects } = setup();
    projects.validate.mockRejectedValueOnce(new Error('timed out'));
    projects.deleteConfig.mockRejectedValueOnce(new Error('401 nope'));
    await expect(svc.plan(ctx, base)).rejects.toThrow(/timed out/);
  });
  it('deletes the config when saving the record fails', async () => {
    const { svc, ctx, base, projects, store } = setup();
    vi.spyOn(store, 'putDeployment').mockRejectedValueOnce(new Error('store down'));
    await expect(svc.plan(ctx, base)).rejects.toThrow(/store down/);
    expect(projects.deleteConfig).toHaveBeenCalledWith('proj1', 'cfg1');
  });
  it('deletes nothing when createConfig itself fails', async () => {
    const { svc, ctx, base, projects } = setup();
    projects.createConfig.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.plan(ctx, base)).rejects.toThrow(/boom/);
    expect(projects.deleteConfig).not.toHaveBeenCalled();
  });
});

describe('DeployService.plan fences', () => {
  const without = (...names: string[]) => flavor.inputs.filter((i) => !names.includes(i.name));
  it('refuses a flavor with no resource group or no tags input, before any other input check, and records it', async () => {
    const msg = 'This package cannot be placed in an allowed resource group and tagged, so it cannot be deployed safely from here.';
    for (const drop of ['existing_resource_group_name', 'resource_tags']) {
      const { svc, ctx, base, projects, store } = setup({ flavorInputs: without(drop) });
      await expect(svc.plan(ctx, { ...base, inputs: { bogus: 1 } })).rejects.toThrow(msg);
      expect(projects.createConfig).not.toHaveBeenCalled();
      expect((await refusals(store))[0].detail.refused).toBe(msg);
    }
  });
  it('sets region only when the flavor defines it', async () => {
    const { svc, ctx, base, projects } = setup({ flavorInputs: without('region') });
    await svc.plan(ctx, base);
    const sent = (projects.createConfig.mock.calls[0] as unknown[])[1] as { inputs: Record<string, unknown> };
    expect('region' in sent.inputs).toBe(false);
  });
  it('drops model-supplied aa-deployment: tags before adding its own', async () => {
    const { svc, ctx, base } = setup();
    const d = await svc.plan(ctx, { ...base, inputs: { prefix: 'a', resource_tags: ['aa-deployment:d-other', 'keep:me'] } });
    expect(d.inputs.resource_tags).toEqual(['keep:me', 'aa-deployment:d-abcd1234']);
  });
  it('drops model-supplied aa-deployment: tags whatever their case or spacing', async () => {
    const { svc, ctx, base } = setup();
    const d = await svc.plan(ctx, { ...base, inputs: { prefix: 'a', resource_tags: ['AA-Deployment:d-other', '  aa-deployment:x', 'keep:me'] } });
    expect(d.inputs.resource_tags).toEqual(['keep:me', 'aa-deployment:d-abcd1234']);
  });
  it('tells a wrong group as the group even when the flavor also has an unknown input', async () => {
    const { svc, ctx, base } = setup();
    await expect(svc.plan(ctx, { ...base, inputs: { bogus: 1, existing_resource_group_name: 'prod' } })).rejects.toThrow(OUTSIDE_GROUP);
  });
  it('get and refresh treat an id the store would reject as not found', async () => {
    const { svc } = setup();
    expect(await svc.get('u1', '../x')).toBeUndefined();
    await expect(svc.refresh('u1', 'a/b')).rejects.toThrow(/No deployment/);
  });
});

describe('DeployService.refresh and get', () => {
  const seed = async (s: ReturnType<typeof setup>) => s.svc.plan(s.ctx, s.base);
  const view = (v: Partial<ConfigView>): ConfigView => ({ state: 'validating', version: 4, ...v });
  const preview = { add: 3, update: 0, destroy: 0, resources: ['a'], validated_at: 't', validated_version: 4 };

  it('validating stays validating', async () => {
    const s = setup();
    await seed(s);
    expect((await s.svc.refresh('u1', 'd-abcd1234')).state).toBe('validating');
  });
  it('validated becomes validated with the preview and version, and is stored', async () => {
    const s = setup();
    await seed(s);
    s.projects.getConfig.mockResolvedValueOnce(view({ state: 'validated', preview }));
    const d = await s.svc.refresh('u1', 'd-abcd1234');
    expect(d).toMatchObject({ state: 'validated', preview, config_version: 4 });
    expect((await s.store.getDeployment('u1', 'd-abcd1234'))?.state).toBe('validated');
  });
  it('validating_failed becomes validation_failed with the error', async () => {
    const s = setup();
    await seed(s);
    s.projects.getConfig.mockResolvedValueOnce(view({ state: 'validating_failed', error: 'bad input' }));
    expect(await s.svc.refresh('u1', 'd-abcd1234')).toMatchObject({ state: 'validation_failed', error: 'bad input' });
  });
  it('a compliance scan with failures becomes validation_failed', async () => {
    const s = setup();
    await seed(s);
    s.projects.getConfig.mockResolvedValueOnce(view({ state: 'validated', preview: { ...preview, compliance: { passed: 5, failed: 2, skipped: 0 } } }));
    const d = await s.svc.refresh('u1', 'd-abcd1234');
    expect(d.state).toBe('validation_failed');
    expect(d.error).toBe("the compliance scan failed 2 checks; this needs an administrator's review in IBM Cloud Projects");
    expect(d.preview?.compliance?.failed).toBe(2);
  });
  it('does not call Projects for a state it does not watch, and refuses another user\'s deployment', async () => {
    const s = setup();
    await seed(s);
    await s.store.putDeployment({ ...(await s.store.getDeployment('u1', 'd-abcd1234'))!, state: 'deployed' });
    s.projects.getConfig.mockClear();
    expect((await s.svc.refresh('u1', 'd-abcd1234')).state).toBe('deployed');
    expect(s.projects.getConfig).not.toHaveBeenCalled();
    await expect(s.svc.refresh('u2', 'd-abcd1234')).rejects.toThrow(/No deployment/);
    expect(await s.svc.get('u2', 'd-abcd1234')).toBeUndefined();
  });
});

describe('DeployService.refresh: a deploy that fails keeps and logs its reason', () => {
  const failedView: ConfigView = { state: 'deploying_failed', version: 5, error: 'Error: quota exceeded. apikey: AbCdEf0123456789AbCdEf0123456789AbCdEf012345' };
  const deploying = async (s: ReturnType<typeof setup>) => {
    await s.svc.plan(s.ctx, s.base);
    await s.store.putDeployment({ ...(await s.store.getDeployment('u1', 'd-abcd1234'))!, state: 'deploying', approved: { sdd_version: 1, time: '2026-11-01T09:00:00.000Z', model: 'm' } });
  };
  const logged = () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string | Uint8Array) => { lines.push(String(c)); return true; }) as never);
    return { lines, restore: () => spy.mockRestore() };
  };

  it('stores the reason with the state and time on the record', async () => {
    const s = setup();
    await deploying(s);
    s.projects.getConfig.mockResolvedValueOnce(failedView);
    const d = await s.svc.refresh('u1', 'd-abcd1234');
    expect(d.state).toBe('deploy_failed');
    expect(d.last_failure).toMatchObject({ state: 'deploy_failed', time: '2026-11-01T10:00:00.000Z' });
    expect(d.last_failure?.reason).toContain('Error: quota exceeded');
    expect((await s.store.getDeployment('u1', 'd-abcd1234'))?.last_failure?.reason).toContain('quota exceeded');
  });

  it('a deploy with only a Schematics job log behind it keeps the log error, redacted, in error and last_failure', async () => {
    const s = setup();
    await deploying(s);
    const log = 'Error: creating subnet: quota exceeded\n  ibmcloud_api_key = "AbCdEf0123456789AbCdEf0123456789AbCdEf01"\n  password: hunter2\n';
    const fetchFn = (async (url: string) =>
      new Response(JSON.stringify(String(url).includes('schematics') ? { details: log } : { state: 'deploying_failed', version: 5, last_deployed: { result: 'failed', job: { id: 'j-1' } } }), { status: 200 })) as unknown as typeof fetch;
    const real = createProjectsClient({ token: async () => 't', refreshToken: async () => 'r', apiKey: () => 'r', configured: () => true }, { fetch: fetchFn });
    s.projects.getConfig.mockImplementationOnce(() => real.getConfig('proj1', 'cfg1'));
    const d = await s.svc.refresh('u1', 'd-abcd1234');
    for (const text of [d.error, d.last_failure?.reason]) {
      expect(text).toContain('quota exceeded');
      expect(text).not.toContain('AbCdEf0123456789');
      expect(text).not.toContain('hunter2');
    }
  });

  it('stores Deployment.error redacted', async () => {
    const s = setup();
    await deploying(s);
    s.projects.getConfig.mockResolvedValueOnce(failedView);
    expect((await s.svc.refresh('u1', 'd-abcd1234')).error).not.toContain('AbCdEf0123456789');
  });

  it('writes one log line with the deployment id and state, and never the free-form reason', async () => {
    const s = setup();
    await deploying(s);
    s.projects.getConfig.mockResolvedValueOnce(failedView);
    const log = logged();
    await s.svc.refresh('u1', 'd-abcd1234');
    log.restore();
    const line = log.lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'deployment failed');
    expect(line).toMatchObject({ level: 'error', id: 'd-abcd1234', state: 'deploy_failed' });
    expect(line).not.toHaveProperty('reason');
    expect(log.lines.join('')).not.toContain('quota exceeded');
    expect(log.lines.join('')).not.toContain('AbCdEf0123456789');
  });
});

describe('DeployService.refresh: validation that never starts', () => {
  const at = (iso: string) => { const s = setup(); (s.svc as unknown as { deps: { now: () => Date } }).deps.now = () => new Date(iso); return s; };
  const seed = async (s: ReturnType<typeof setup>, over: Record<string, unknown>) => {
    await s.store.putDeployment({ id: 'd-v', iam_id: 'u1', account_id: 'acc', created: '2026-11-01T08:00:00.000Z', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'n', region: 'r', resource_group: 'aa-deploy', inputs: {}, project_id: 'proj1', config_id: 'cfg1', config_version: 3, state: 'validating', ...over } as never);
  };
  it('a Projects state that is not validating for more than 5 minutes after validating_since becomes validation_failed', async () => {
    const s = at('2026-11-01T10:06:00.000Z');
    await seed(s, { validating_since: '2026-11-01T10:00:00.000Z' });
    s.projects.getConfig.mockResolvedValue({ state: 'draft', version: 3 });
    expect(await s.svc.refresh('u1', 'd-v')).toMatchObject({ state: 'validation_failed', error: expect.stringMatching(/Validation could not be started/) });
  });
  it('waits within the 5 minutes, and while Projects says validating however long it takes', async () => {
    const s = at('2026-11-01T10:04:00.000Z');
    await seed(s, { validating_since: '2026-11-01T10:00:00.000Z' });
    s.projects.getConfig.mockResolvedValue({ state: 'draft', version: 3 });
    expect((await s.svc.refresh('u1', 'd-v')).state).toBe('validating');
    const t = at('2026-11-01T12:00:00.000Z');
    await seed(t, { validating_since: '2026-11-01T10:00:00.000Z' });
    t.projects.getConfig.mockResolvedValue({ state: 'validating', version: 3 });
    expect((await t.svc.refresh('u1', 'd-v')).state).toBe('validating');
  });
  it('a record without validating_since counts from created', async () => {
    const s = at('2026-11-01T10:00:00.000Z');
    await seed(s, {});
    s.projects.getConfig.mockResolvedValue({ state: 'draft', version: 3 });
    expect((await s.svc.refresh('u1', 'd-v')).state).toBe('validation_failed');
  });
});

describe('DeployService.plan with deployment_id (change a planned deployment)', () => {
  const stored = (over: Record<string, unknown> = {}) => ({
    id: 'd-old', iam_id: 'u1', account_id: 'acc', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'cat.1.0.0-ver', name: 'My app',
    region: 'eu-gb', resource_group: 'aa-deploy', inputs: { prefix: 'abc', region: 'eu-gb' }, project_id: 'proj1', config_id: 'cfg1', config_version: 3,
    state: 'validated', sdd: [{ version: 1, config_version: 3, written: 't', design: {} }], ...over,
  }) as never;
  async function changeSetup(over: Record<string, unknown> = {}) {
    const s = setup();
    const updateInputs = vi.fn(async () => ({ version: 4 }));
    (s.projects as Record<string, unknown>).updateInputs = updateInputs;
    await s.store.putDeployment(stored(over));
    return { ...s, updateInputs };
  }
  const change = (base: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...base, region: 'au-syd', deployment_id: 'd-old', ...extra }) as never;

  it('keeps the model that first planned it when another conversation changes the plan', async () => {
    const { svc, ctx, base, store } = await changeSetup({ model: 'bob' });
    const d = await svc.plan(ctx, change(base));   // ctx is a claude conversation
    expect(d.model).toBe('bob');
    expect((await store.getDeployment('u1', 'd-old'))?.model).toBe('bob');
  });
  it('updates the inputs with the fence, validates, and returns the same deployment as validating with the new version', async () => {
    const { svc, projects, updateInputs, ctx, base, store } = await changeSetup();
    const d = await svc.plan(ctx, change(base));
    expect(updateInputs).toHaveBeenCalledWith('proj1', 'cfg1', { prefix: 'abc', region: 'au-syd', existing_resource_group_name: 'aa-deploy', resource_tags: ['aa-deployment:d-old'], size: 2 });
    expect(projects.validate).toHaveBeenCalledWith('proj1', 'cfg1');
    expect(projects.createConfig).not.toHaveBeenCalled();
    expect(d).toMatchObject({ id: 'd-old', config_id: 'cfg1', state: 'validating', config_version: 4, region: 'au-syd' });
    expect(d.sdd).toHaveLength(1);
    expect(await store.getDeployment('u1', 'd-old')).toEqual(d);
  });
  it('strips a model-supplied aa-deployment tag and a different group, as a new plan does', async () => {
    const { svc, updateInputs, ctx, base } = await changeSetup();
    await expect(svc.plan(ctx, change(base, { inputs: { prefix: 'abc', existing_resource_group_name: 'prod' } }))).rejects.toThrow(OUTSIDE_GROUP);
    await svc.plan(ctx, change(base, { inputs: { prefix: 'abc', resource_tags: ['aa-deployment:evil', 'x:y'] } }));
    expect((updateInputs.mock.calls[0] as unknown[])[2]).toMatchObject({ resource_tags: ['x:y', 'aa-deployment:d-old'] });
  });
  it.each(['deploying', 'deployed', 'removed', 'validating'])('refuses a deployment that is %s, changing nothing', async (state) => {
    const { svc, updateInputs, projects, ctx, base } = await changeSetup({ state });
    await expect(svc.plan(ctx, change(base))).rejects.toThrow(new RegExp(`This deployment is ${state}; it cannot be changed now\\.`));
    expect(updateInputs).not.toHaveBeenCalled();
    expect(projects.validate).not.toHaveBeenCalled();
  });
  it('allows validation_failed', async () => {
    const { svc, ctx, base } = await changeSetup({ state: 'validation_failed', error: 'x' });
    const d = await svc.plan(ctx, change(base));
    expect(d.state).toBe('validating');
    expect(d.error).toBeUndefined();
  });
  it('refuses another offering or flavor', async () => {
    const { svc, updateInputs, ctx, base } = await changeSetup({ entry_id: 'other' });
    await expect(svc.plan(ctx, change(base))).rejects.toThrow('Plan a new deployment for a different package.');
    expect(updateInputs).not.toHaveBeenCalled();
    const s2 = await changeSetup({ flavor: 'other' });
    await expect(s2.svc.plan(s2.ctx, change(s2.base))).rejects.toThrow('Plan a new deployment for a different package.');
  });
  it('does not find another user\'s deployment', async () => {
    const { svc, updateInputs, ctx, base } = await changeSetup({ iam_id: 'u2' });
    await expect(svc.plan(ctx, change(base))).rejects.toThrow('No deployment d-old was found.');
    expect(updateInputs).not.toHaveBeenCalled();
  });
  it('keeps the old record when Projects refuses the change', async () => {
    const { svc, updateInputs, projects, ctx, base, store } = await changeSetup();
    updateInputs.mockRejectedValueOnce(new Error('locked'));
    await expect(svc.plan(ctx, change(base))).rejects.toThrow(/locked/);
    expect(projects.deleteConfig).not.toHaveBeenCalled();
    expect((await store.getDeployment('u1', 'd-old'))!.state).toBe('validated');
  });
  it('validate failing after updateInputs: validation_failed at the new version, old card stale, user told to change or discard', async () => {
    const { svc, projects, ctx, base, store } = await changeSetup({ approved: { sdd_version: 1, time: 't', model: 'm' } });
    projects.validate.mockRejectedValueOnce(new Error('cannot validate'));
    await expect(svc.plan(ctx, change(base))).rejects.toThrow(/cannot validate/);
    const d = (await store.getDeployment('u1', 'd-old'))!;
    expect(d).toMatchObject({ state: 'validation_failed', error: 'Validation could not be started; change it again or discard it', config_version: 4, region: 'au-syd' });
    expect(d.approved).toBeUndefined();
    expect(d.sdd![0].config_version).not.toBe(d.config_version);
  });
  it('records validating_since on a new plan and on a change', async () => {
    const { svc, ctx, base } = await changeSetup();
    expect((await svc.plan(ctx, change(base))).validating_since).toBe('2026-11-01T10:00:00.000Z');
    const s = setup();
    expect((await s.svc.plan(s.ctx, s.base)).validating_since).toBe('2026-11-01T10:00:00.000Z');
  });
  it('a change while a deploy or another change holds the guard is refused, touching nothing', async () => {
    const { svc, updateInputs, projects, ctx, base } = await changeSetup();
    inflight.add('u1/d-old');
    try {
      await expect(svc.plan(ctx, change(base))).rejects.toThrow(BUSY);
    } finally {
      inflight.delete('u1/d-old');
    }
    expect(updateInputs).not.toHaveBeenCalled();
    expect(projects.validate).not.toHaveBeenCalled();
  });
  it('releases the guard afterwards, also when the change is refused', async () => {
    const { svc, updateInputs, ctx, base } = await changeSetup();
    updateInputs.mockRejectedValueOnce(new Error('x'));
    await expect(svc.plan(ctx, change(base))).rejects.toThrow();
    expect(inflight.has('u1/d-old')).toBe(false);
  });
  it('a state that moved to deploying after the first read is refused once the guard is held', async () => {
    const { svc, updateInputs, ctx, base, store } = await changeSetup();
    const real = store.getDeployment.bind(store);
    let calls = 0;
    store.getDeployment = async (i: string, id: string) => {
      const d = await real(i, id);
      return ++calls >= 2 && d ? { ...d, state: 'deploying' as const } : d;
    };
    await expect(svc.plan(ctx, change(base))).rejects.toThrow(/deploying; it cannot be changed/);
    expect(updateInputs).not.toHaveBeenCalled();
  });
});

describe('DeployService.saveDesign', () => {
  const design = { intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'], security_ops: [] } as never;
  const seeded = async () => {
    const s = setup();
    await s.store.putDeployment({ id: 'd-w', iam_id: 'u1', account_id: 'acc', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'n', region: 'r', resource_group: 'aa-deploy', inputs: {}, project_id: 'proj1', config_id: 'cfg1', config_version: 3, state: 'validated' } as never);
    return s;
  };
  it('two parallel writes get versions 1 and 2 and both are kept', async () => {
    const s = await seeded();
    const versions = await Promise.all([s.svc.saveDesign('u1', 'd-w', design), s.svc.saveDesign('u1', 'd-w', design)]);
    expect(versions.sort()).toEqual([1, 2]);
    expect((await s.store.getDeployment('u1', 'd-w'))!.sdd!.map((x) => x.version)).toEqual([1, 2]);
    expect(inflight.has('u1/d-w')).toBe(false);
  });
  it('waits for a deploy or change holding the guard, then refuses on the state it left', async () => {
    const s = await seeded();
    inflight.add('u1/d-w');
    setTimeout(() => { void s.store.getDeployment('u1', 'd-w').then((d) => s.store.putDeployment({ ...d!, state: 'deploying' })).then(() => inflight.delete('u1/d-w')); }, 20);
    await expect(s.svc.saveDesign('u1', 'd-w', design)).rejects.toThrow(/deploying/);
    expect(inflight.has('u1/d-w')).toBe(false);
  });
});

describe('secret deploy inputs', () => {
  const SECRET_NAMES = ['admin_pass', 'passphrase', 'private_key', 'ssh_private_key', 'credentials', 'hmac_access_key'];
  const FAKE = (n: string) => `Zx81kqLm92pQ-${n}`;
  const strInput = (name: string, required = true) => ({ name, type: 'string', default: null, required, description: '' });
  const withSecrets = () => [...flavor.inputs, ...SECRET_NAMES.map((n) => strInput(n, false))];

  /** Runs plan_deployment through the real tool runner, recorder and event channel, and gathers everything that could hold a value. */
  async function viaRunner(inputs: { name: string; value: unknown }[], flavorInputs = withSecrets()) {
    const { svc, store, projects, ctx } = setup({ flavorInputs });
    const events: unknown[] = [];
    const logs: string[] = [];
    const spies = [
      ...['log', 'info', 'warn', 'error'].map((m) => vi.spyOn(console, m as 'log').mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); })),
      ...(['stdout', 'stderr'] as const).map((st) => vi.spyOn(process[st], 'write').mockImplementation(((c: unknown) => { logs.push(String(c)); return true; }) as never)),
    ];
    const redact = redactor(['KEY-123']);
    const run = toolRunner({
      tools: deployTools(svc, { passwordInputs: async () => [], inputTypes: async () => ({ config: 'object', pairs: 'array' }) }),
      ctx: { ...ctx, emit: (e: unknown) => events.push(e) } as typeof ctx,
      push: (e) => events.push(e), redact, isAbort: () => false,
      record: createRecorder({ store, iamId: 'u1', model: 'claude', redact }),
    });
    const outcome = await run({ id: 'c1', name: 'plan_deployment', input: { entry_id: 'cat-1', flavor: 'standard', name: 'My app', region: 'eu-gb', inputs } });
    spies.forEach((s) => s.mockRestore());
    const everything = JSON.stringify({ deployments: await store.listDeployments('u1'), records: await store.listRecords('u1', {}), projects: projects.createConfig.mock.calls, events, logs, outcome });
    return { everything, outcome, store, projects, events };
  }

  it('treats these inputs as secret', async () => {
    for (const n of SECRET_NAMES) expect(isSecretInput(n), n).toBe(true);
    expect(isSecretInput('region')).toBe(false);
    expect(isSecretInput('name')).toBe(false);
    for (const n of SECRET_NAMES) {
      const r = await viaRunner([{ name: 'prefix', value: 'abc' }, { name: n, value: FAKE(n) }]);
      expect(r.everything, n).not.toContain(FAKE(n));
      expect(r.outcome.content).toMatch(new RegExp(`refused.*${n}`));
      expect(r.projects.createConfig).not.toHaveBeenCalled();
      expect(await r.store.listDeployments('u1')).toEqual([]);
    }
  });
  it('stores the plain inputs when no secret is given', async () => {
    const r = await viaRunner([{ name: 'prefix', value: 'abc' }], flavor.inputs.filter((i) => !['db_password'].includes(i.name)));
    expect((await r.store.listDeployments('u1'))[0].inputs).toMatchObject({ prefix: 'abc', region: 'eu-gb' });
    expect(r.outcome.content).not.toContain('refused');
  });
  it('refuses a secret inside a value, naming the path and never the value', async () => {
    const cases: [string, unknown, string][] = [
      ['user_data', '#cloud-config\npassword=Zx81kqLm92pQ-ud', 'user_data'],
      ['user_data', '#cloud-config\npassword=x', 'user_data'],
      ['config', { admin_pass: 'Zx81kqLm92pQ-cfg' }, 'config.admin_pass'],
      ['config', { db: { deeper: [{ admin_pass: 'Zx81kqLm92pQ-deep' }] } }, 'config.db.deeper[0].admin_pass'],
      ['notes', '-----BEGIN RSA PRIVATE KEY-----\nMIIEabcdef\n-----END RSA PRIVATE KEY-----', 'notes'],
    ];
    for (const [name, value, path] of cases) {
      const r = await viaRunner([{ name: 'prefix', value: 'abc' }, { name, value }], [...flavor.inputs, { ...strInput(name, false), type: Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : 'string' }]);
      expect(r.outcome.content, name).toContain(path);
      expect(r.everything, name).not.toMatch(/Zx81kqLm92pQ-|MIIEabcdef|password=x/);
      expect(r.projects.createConfig).not.toHaveBeenCalled();
    }
  });
  it('refuses a list of name and value pairs that holds a secret, naming the path', async () => {
    const { svc, projects, ctx, base } = setup();
    const err = await svc.plan(ctx, { ...base, inputs: { prefix: 'a', pairs: [{ name: 'adminPass', value: 'Zx81kqLm92pQ-pair' }] } }).catch((e: Error) => e);
    expect((err as Error).message).toContain('pairs[0].adminPass');
    expect((err as Error).message).not.toContain('Zx81kqLm92pQ');
    expect(projects.createConfig).not.toHaveBeenCalled();
  });
  it('never echoes or records a credential used as a key or as a pair name', async () => {
    const TOKEN = 'ghp_' + 'A1b2'.repeat(9);
    const { svc, ctx, base, projects } = setup();
    for (const inputs of [{ prefix: 'a', [TOKEN]: 'x' }, { prefix: 'a', pairs: [{ name: TOKEN, value: 'x' }] }, { prefix: 'a', cfg: { [TOKEN]: 'x' } }]) {
      const err = (await svc.plan(ctx, { ...base, inputs }).catch((e: Error) => e)) as Error;
      expect(err.message).toContain('looks like a secret');
      expect(err.message).not.toContain(TOKEN);
    }
    expect(projects.createConfig).not.toHaveBeenCalled();
    const { maskInput } = await import('../deploy/secretInput.js');
    expect(JSON.stringify(maskInput({ [TOKEN]: 1, pair: { name: TOKEN, value: 2 } }))).not.toContain(TOKEN);
  });
  it('on a re-plan, clears an old plain secret-looking value from Projects', async () => {
    const { svc, store, ctx, base, projects } = setup();
    const updateInputs = vi.fn(async () => ({ version: 4 }));
    (projects as Record<string, unknown>).updateInputs = updateInputs;
    await store.putDeployment({ id: 'd-old', iam_id: 'u1', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'n', region: 'eu-gb', resource_group: 'aa-deploy', inputs: { prefix: 'a', admin_pass: 'OLDPLAIN', region: 'eu-gb' }, project_id: 'proj1', config_id: 'cfg1', config_version: 3, state: 'validated' });
    const d = await svc.plan(ctx, { ...base, deployment_id: 'd-old' });
    expect(JSON.stringify(d)).not.toContain('OLDPLAIN');
    expect(updateInputs).toHaveBeenCalledWith('proj1', 'cfg1', expect.objectContaining({ admin_pass: null }));
    expect(JSON.stringify(await store.getDeployment('u1', 'd-old'))).not.toContain('OLDPLAIN');
  });
  it('refuses an input name with non-ASCII characters, and compares names after NFKC', async () => {
    const { svc, ctx, base, projects } = setup();
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', '\u0430dmin_p\u0430ss': 'x' } })).rejects.toThrow(/non-ASCII name/);
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', '\uFF50assword': 'x' } })).rejects.toThrow(/looks like a secret/);
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', pairs: [{ name: '\u0430dmin_pass', value: 'x' }] } })).rejects.toThrow(/pairs\[0\]\.<non-ASCII name>/);
    await expect(svc.plan(ctx, { ...base, inputs: { prefix: 'a', cfg: { '\u0430dmin_pass': 'x' } } })).rejects.toThrow(/cfg\.<non-ASCII name>/);
    expect(projects.createConfig).not.toHaveBeenCalled();
  });
  it('refuses a secret input name the model gives, even a password-typed one', async () => {
    const r = await viaRunner([{ name: 'prefix', value: 'abc' }, { name: 'db_password', value: 'Zx81kqLm92pQ-db' }]);
    expect(r.outcome.content).toMatch(/db_password/);
    expect(r.everything).not.toContain('Zx81kqLm92pQ-db');
  });
  it('refuses at plan time when the package needs a secret input, instead of listing nothing missing', async () => {
    const r = await viaRunner([{ name: 'prefix', value: 'abc' }], [...flavor.inputs, strInput('admin_pass', true)]);
    expect(r.outcome.content).toMatch(/admin_pass/);
    expect(r.outcome.content).toMatch(/does not take|cannot deploy/);
    expect(r.outcome.content).not.toMatch(/missing_inputs":\[\]/);
    expect(r.projects.createConfig).not.toHaveBeenCalled();
  });
  it('masks secrets in the record and the tool_start event of any tool', async () => {
    const store = createMemoryStore();
    const events: { event: string; data: { tool_input?: unknown } }[] = [];
    const tool: ReadTool = { name: 'other', description: 'o', input: z.object({ q: z.string(), auth: z.object({ apiKey: z.string() }).optional(), note: z.string().optional() }), run: async () => ({ data: {}, count: 0, unchecked: [], calls: [] }) };
    const redact = redactor(['KEY-123']);
    const run = toolRunner({ tools: [tool], ctx: { client: {} as never, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined } as unknown as ToolContext, push: (e) => events.push(e as never), redact, isAbort: () => false, record: createRecorder({ store, iamId: 'u1', model: 'claude', redact }) });
    await run({ id: 'c', name: 'other', input: { q: 'hello', auth: { apiKey: 'Zx81kqLm92pQ-k' }, note: 'password=Zx81kqLm92pQ-n' } });
    const seen = JSON.stringify({ records: await store.listRecords('u1', {}), events });
    expect(seen).not.toContain('Zx81kqLm92pQ');
    expect(seen).toContain('hello');
  });
  it('masks the value under a non-ASCII key in the record and the tool_start event', async () => {
    const store = createMemoryStore();
    const events: unknown[] = [];
    const tool: ReadTool = { name: 'other', description: 'o', input: z.object({ q: z.string() }).passthrough(), run: async () => ({ data: {}, count: 0, unchecked: [], calls: [] }) };
    const redact = redactor(['KEY-123']);
    const run = toolRunner({ tools: [tool], ctx: { client: {} as never, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined } as unknown as ToolContext, push: (e) => events.push(e), redact, isAbort: () => false, record: createRecorder({ store, iamId: 'u1', model: 'claude', redact }) });
    await run({ id: 'c', name: 'other', input: { q: 'hello', '\u0430dmin_p\u0430ss': 'Zx81kqLm92pQ-cyr', nested: { '\u0430dmin': ['Zx81kqLm92pQ-cyr2'] } } });
    const seen = JSON.stringify({ records: await store.listRecords('u1', {}), events });
    expect(seen).not.toContain('Zx81kqLm92pQ');
    expect(seen).not.toMatch(/\\u0430|\u0430/);
    expect(seen).toContain('<non-ASCII name>');
    expect(seen).toContain('hello');
  });
  it('final review I3: masks a look-alike secret name inside text in the record and the tool_start event', async () => {
    const V = 'Qz7fakePwI3look';
    for (const text of [`p\u0430ssword=${V}-cyr`, `\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44=${V}-fw`, `db_p\u0430ss: ${V}-cyr2`, `p\u0430ssword\uff1d${V}-fweq`]) {
      const store = createMemoryStore();
      const events: unknown[] = [];
      const tool: ReadTool = { name: 'other', description: 'o', input: z.object({ k: z.string() }).passthrough(), run: async () => ({ data: {}, count: 0, unchecked: [], calls: [] }) };
      const redact = redactor(['KEY-123']);
      const run = toolRunner({ tools: [tool], ctx: { client: {} as never, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined } as unknown as ToolContext, push: (e) => events.push(e), redact, isAbort: () => false, record: createRecorder({ store, iamId: 'u1', model: 'claude', redact }) });
      const logs: string[] = [];
      const spies = ['log', 'info', 'warn', 'error'].map((m) => vi.spyOn(console, m as 'log').mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); }));
      await run({ id: 'c', name: 'other', input: { k: text, q: 'hello' } });
      spies.forEach((sp) => sp.mockRestore());
      const seen = JSON.stringify({ records: await store.listRecords('u1', {}), events, logs });
      expect(seen, text).not.toContain(V);
      expect(seen).toContain('hello');
    }
  });
  it('final review I3: plain non-ASCII text and short values are kept', async () => {
    const { maskInput } = await import('../deploy/secretInput.js');
    for (const text of ['caf\u00e9 au lait', 'r\u00e9gion: eu', 'na\u00efve=short', '\uff21\uff22\uff23 corp']) expect(maskInput({ k: text }), text).toEqual({ k: text });
  });
  it('final review I3 follow-up: folded look-alike secret names are caught, accented ordinary text is not', async () => {
    const { maskInput, secretRefusal } = await import('../deploy/secretInput.js');
    const V = 'Qz7fakePwHomo';
    for (const text of [`p\u0430ssword=${V}`, `\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44=${V}`, `passw\u03bfrd=${V}`, `pass\u200bword=${V}`, `t\u043ek\u0435n: ${V}`, `p\u0301assword=${V}`]) {
      expect(JSON.stringify(maskInput({ k: text })), text).not.toContain(V);
      expect(secretRefusal({ notes: text }), text).toMatch(/looks like a secret/);
    }
    for (const text of ['Z\u00fcrich: dc-london-01', 'Caf\u00e9: nouveau-site-01', 'na\u00efve_name=some-long-value', '\u041c\u043e\u0441\u043a\u0432\u0430: region-eu-de-01']) {
      expect(maskInput({ k: text }), text).toEqual({ k: text });
      expect(secretRefusal({ notes: text }), text).toBeNull();
    }
    expect(secretRefusal({ ['\u0430dmin']: 'x' })).toMatch(/non-ASCII name/);
  });
  it('final review I3 follow-up: a name mixing Latin with another script is caught; one-script names pass', async () => {
    const { maskInput, secretRefusal } = await import('../deploy/secretInput.js');
    const V = 'Qz7fakePwMixed';
    for (const text of [`passw\u0585rd=${V}`, `p\u13aassword=${V}`, `p\u0430ssword=${V}`, `db_\u0566ey: ${V}`]) {
      expect(JSON.stringify(maskInput({ k: text })), text).not.toContain(V);
      expect(secretRefusal({ notes: text }), text).toMatch(/looks like a secret/);
    }
    for (const text of ['Z\u00fcrich: dc-london-01', 'Caf\u00e9: nouveau-site-01', '\u043f\u0430\u0440\u043e\u043b\u044c=\u0434\u043b\u0438\u043d\u043d\u043e\u0435-\u0437\u043d\u0430\u0447\u0435\u043d\u0438\u0435', '\u00c5ngstr\u00f6m: unit-of-length', '\u5730\u57df: eu-de-region-1']) {
      expect(maskInput({ k: text }), text).toEqual({ k: text });
      expect(secretRefusal({ notes: text }), text).toBeNull();
    }
  });
  it('final review I3: the look-alike test is linear on 1 MB inputs', async () => {
    const { textHoldsSecret } = await import('../deploy/secretInput.js');
    for (const frag of ['\u0430', '\u0430a', '\u0430= ', '\u0430 ', '\u0430\t', '\uff50', '\u0430"', 'a\u0430=', 'a\u0585', 'a\u0585=abcdefg ', '\u200b']) {
      expectLinear((n) => textHoldsSecret(repeatTo(frag, n)), 250_000, JSON.stringify(frag));
    }
  }, 120_000);
  it('final review I3: the plan refuses a look-alike secret name inside a value', async () => {
    const V = 'Qz7fakePwI3plan';
    for (const value of [`p\u0430ssword=${V}`, `\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44=${V}`]) {
      const r = await viaRunner([{ name: 'prefix', value: 'abc' }, { name: 'notes', value }], [...flavor.inputs, strInput('notes', false)]);
      expect(r.outcome.content, value).toContain('notes');
      expect(r.outcome.content).toMatch(/looks like a secret/);
      expect(r.everything, value).not.toContain(V);
      expect(r.projects.createConfig).not.toHaveBeenCalled();
    }
  });
  it('masks the pasted-secret input of an invalid call too', async () => {
    const store = createMemoryStore();
    const tool: ReadTool = { name: 'other', description: 'o', input: z.object({ q: z.number() }), run: async () => ({ data: {}, count: 0, unchecked: [], calls: [] }) };
    const redact = redactor(['KEY-123']);
    const run = toolRunner({ tools: [tool], ctx: { client: {} as never, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined } as unknown as ToolContext, push: () => undefined, redact, isAbort: () => false, record: createRecorder({ store, iamId: 'u1', model: 'claude', redact }) });
    const out = await run({ id: 'c', name: 'other', input: { q: 'x', admin_pass: 'Zx81kqLm92pQ-bad' } });
    expect(JSON.stringify({ out, records: await store.listRecords('u1', {}) })).not.toContain('Zx81kqLm92pQ');
  });
  it('shows a stored secret-looking input as held', async () => {
    const { svc, store, ctx } = setup();
    await store.putDeployment({ id: 'd-old', iam_id: 'u1', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'n', region: 'eu-gb', resource_group: 'rg', inputs: { prefix: 'a', admin_pass: 'x', private_key: 'y', region: 'eu-gb' }, state: 'validated' });
    const [, get] = deployTools(svc, { passwordInputs: async () => [], inputTypes: async () => ({}) });
    vi.spyOn(svc, 'refresh').mockImplementation(async (i, id) => (await store.getDeployment(i, id))!);
    const r = await get.run(ctx, { deployment_id: 'd-old' });
    expect((r.data as { inputs: Record<string, unknown> }).inputs).toEqual({ prefix: 'a', admin_pass: HIDDEN_INPUT, private_key: HIDDEN_INPUT, region: 'eu-gb' });
  });
  it('matches lookalikes (fails closed), camelCase and pwd; misses these', () => {
    for (const n of ['passport_number', 'compass', 'bypass_list', 'tokens_per_minute', 'secret_name_prefix']) expect(isSecretInput(n), n).toBe(true);
    for (const n of ['adminPass', 'apiKey', 'privateKey', 'sshPrivateKey', 'HMACAccessKey', 'ADMIN_PASS', 'pwd', 'adminPwd', 'db_pwd']) expect(isSecretInput(n), n).toBe(true);
    for (const n of ['cwd', 'key', 'ssh_key', 'auth', 'cert']) expect(isSecretInput(n), n).toBe(false);
  });
});
