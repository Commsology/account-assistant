import { inputsDigest } from '../deploy/inputs.js';
import { KEYS_URL, bearer, routeJwks } from './iam-token-helper.js';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILDS_NOT_AVAILABLE } from '../access.js';
import { createApp } from '../app.js';
import { DEPLOY_KINDS, KINDS } from '../changes/kinds.js';
import { signProposal, type Proposal } from '../changes/proposal.js';
import { STALE_CARD } from '../deploy/actions.js';
import { SEC_ITEMS } from '../deploy/design.js';
import { ProjectsError } from '../deploy/projects.js';
import { DeployService } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';
import { deployTools } from '../tools/deploy.js';
import type { ToolContext } from '../tools/types.js';
import { createMemoryStore } from '../store/memory.js';
import type { Store } from '../store/types.js';

const secret = Buffer.alloc(32, 5);
const net = async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = String(input);
  if (url === KEYS_URL) return routeJwks.fetch(url);
  throw new Error(`unexpected ${init.method ?? 'GET'} ${url}`);
};
const design = { intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })) };
const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'IBMid-a', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'rg', inputs: {}, input_set: { sources: {}, not_set: [], secrets: [] }, project_id: 'pr', config_id: 'cf', config_version: 2, state: 'validated',
  preview: { add: 12, update: 0, destroy: 0, resources: [], monthly_cost: '41.20', currency: 'USD', validated_at: 't', validated_version: 2 },
  sdd: [{ version: 1, config_version: 2, written: 't', design }], ...over,
});
const card = (kind: Proposal['kind'] = 'deploy_package', over: Partial<Proposal> = {}): Proposal => ({
  id: 'p-1', model: 'bob', kind, resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
  account_id: 'acc', iam_id: 'IBMid-a', params: { deployment_id: 'd-1', resource_group: 'rg', sdd_version: 1, config_version: 2, inputs_digest: inputsDigest({}) },
  risk: KINDS[kind].risk, summary: 's', exp: Date.now() + 60_000, ...over,
});
const token = (p = card()) => signProposal(p, secret);

let store: Store;
let projects: { approve: ReturnType<typeof vi.fn>; deploy: ReturnType<typeof vi.fn>; undeploy: ReturnType<typeof vi.fn>; getConfig: ReturnType<typeof vi.fn> };
let service: DeployService;
let canCreate: ReturnType<typeof vi.fn>;
const app = () => createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret, deploy: service });
const post = (a: ReturnType<typeof app>, body: unknown, key = 'key-a', account = 'acc') => request(a).post('/api/approve').set('Authorization', bearer(key, account)).send(body as object);

beforeEach(async () => {
  store = createMemoryStore();
  await store.putDeployment(dep());
  canCreate = vi.fn(async () => ({ ok: true, reason: '' }));
  projects = { approve: vi.fn(async () => undefined), deploy: vi.fn(async () => undefined), undeploy: vi.fn(async () => undefined), getConfig: vi.fn(async () => ({ state: 'validated', version: 2, preview: { add: 12, update: 0, destroy: 0, resources: [], validated_at: 't', validated_version: 2 } })) };
  service = new DeployService({ appAccount: 'acc',  projects: projects as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus: { ready: async () => undefined, get: () => undefined }, canCreate });
});

describe('POST /api/approve: create_resource_group', () => {
  it('creates the build group (and goes nowhere near a removal), recording the decision first', async () => {
    const platform = { groupId: vi.fn(async () => 'rg-id').mockResolvedValueOnce(undefined as never), createGroup: vi.fn(async () => undefined) };
    service = new DeployService({ appAccount: 'acc', projects: projects as never, platform: platform as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus: { ready: async () => undefined, get: () => undefined }, canCreate });
    await store.putDeployment(dep({ state: 'planning', project_id: undefined, config_id: undefined }));
    const res = await post(app(), { token: token(card('create_resource_group', { params: { deployment_id: 'd-1', resource_group: 'rg' } })), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: true, started: true, deployment_id: 'd-1' });
    expect(platform.createGroup).toHaveBeenCalledExactlyOnceWith('rg', 'acc');
    expect(projects.undeploy).not.toHaveBeenCalled();
    const kinds = (await store.listRecords('IBMid-a', {})).map((r) => [r.type, (r.detail as { decision?: string }).decision ?? (r.detail as { ok?: boolean }).ok]);
    expect(kinds).toEqual(expect.arrayContaining([['decision', 'approve'], ['apply', true]]));
  });
});

describe('POST /api/approve: deploy_package', () => {
  it('calls approve then deploy once each and answers at once with started', async () => {
    const res = await post(app(), { token: token(), decision: 'approve' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, started: true, deployment_id: 'd-1' });
    expect(projects.approve).toHaveBeenCalledTimes(1);
    expect(projects.deploy).toHaveBeenCalledTimes(1);
    expect(projects.approve.mock.invocationCallOrder[0]).toBeLessThan(projects.deploy.mock.invocationCallOrder[0]);
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('deploying');
    const types = (await store.listRecords('IBMid-a', {})).map((e) => e.type).sort();
    expect(types).toEqual(['apply', 'decision']);
  });
  it('refuses a card whose config_version is behind, with no Projects call', async () => {
    await store.putDeployment(dep({ config_version: 3 }));
    const res = await post(app(), { token: token(), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: false, reason: STALE_CARD });
    expect(projects.approve).not.toHaveBeenCalled();
    expect(projects.deploy).not.toHaveBeenCalled();
  });
  it('refuses a second approve of the same token', async () => {
    const a = app();
    expect((await post(a, { token: token(), decision: 'approve' })).status).toBe(200);
    expect((await post(a, { token: token(), decision: 'approve' })).status).toBe(409);
    expect(projects.deploy).toHaveBeenCalledTimes(1);
  });
  it('refuses a card made for another user', async () => {
    const res = await post(app(), { token: token(), decision: 'approve' }, 'key-b');
    expect(res.status).toBe(403);
    expect(projects.approve).not.toHaveBeenCalled();
  });
  it('gives IBM\'s message when Projects refuses, and leaves the state', async () => {
    projects.deploy.mockRejectedValueOnce(new ProjectsError(403, 'config is locked'));
    const res = await post(app(), { token: token(), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: false, reason: 'config is locked' });
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('validated');
  });
  it('decline changes nothing in Projects and records the decision', async () => {
    const res = await post(app(), { token: token(), decision: 'decline' });
    expect(res.body).toMatchObject({ ok: true, declined: true });
    expect(projects.approve).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('validated');
    expect((await store.listRecords('IBMid-a', {})).map((e) => e.type)).toEqual(['decision']);
  });
});

describe('POST /api/approve: deploy_package for a custom build', () => {
  const custom = (): Deployment => dep({ engine: 'custom', project_id: undefined, config_id: undefined, entry_id: 'pattern:transit-gateway',
    custom: { kind: 'transit-gateway', files: {}, files_versions: [], outside: [], routing: 'local', ledger: [], attempts: [],
      vpcs: [{ crn: 'crn:a', name: 'a', region: 'eu-de', resource_group: 'vpc-rg' }], workspace_id: 'ws', template_id: 't',
      last_plan: { job_id: 'j', read_at: 't', unreadable: [], resources: [] } } });
  it('checks the rights again at approval, with the approver\'s client: a lost VPC right refuses and leaves the build validated', async () => {
    await store.putDeployment(custom());
    canCreate.mockImplementation(async (_c: unknown, _i: string, g: string, _a: string, svc?: string) => (g === 'vpc-rg' && svc === 'is' ? { ok: false, reason: 'You can no longer change VPC a.' } : { ok: true, reason: '' }));
    const res = await post(app(), { token: token(), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: false, reason: 'You can no longer change VPC a.' });
    expect(canCreate).toHaveBeenCalledWith(expect.anything(), 'IBMid-a', 'rg', 'acc', 'transit');
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('validated');
    const decisions = (await store.listRecords('IBMid-a', {})).filter((e) => e.type === 'decision');
    expect(decisions.map((e) => e.detail.decision)).toEqual(['refused']);
  });
  it('refuses a person from another account, even with a card made for them, and stores and runs nothing', async () => {
    await store.putDeployment(custom());
    const res = await post(app(), { token: token(card('deploy_package', { account_id: 'other' })), decision: 'approve' }, 'key-a', 'other');
    expect(res.body).toMatchObject({ ok: false, reason: BUILDS_NOT_AVAILABLE });
    expect(canCreate).not.toHaveBeenCalled();
    expect(projects.approve).not.toHaveBeenCalled();
    expect(projects.deploy).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('validated');
    const records = await store.listRecords('IBMid-a', {});
    expect(records.map((e) => e.type)).toEqual(['decision']);
    expect(records[0].detail).toMatchObject({ decision: 'refused', reason: BUILDS_NOT_AVAILABLE });
  });
  it('with the rights still held, the build is approved', async () => {
    await store.putDeployment(custom());
    const res = await post(app(), { token: token(), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: true, started: true });
    expect(canCreate).toHaveBeenCalledWith(expect.anything(), 'IBMid-a', 'vpc-rg', 'acc', 'is');
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('deploying');
  });
});

describe('POST /api/approve: remove_deployment', () => {
  it('calls undeploy once and answers with started', async () => {
    await store.putDeployment(dep({ state: 'deployed' }));
    projects.getConfig.mockResolvedValue({ state: 'deployed', version: 2 });
    const res = await post(app(), { token: token(card('remove_deployment')), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: true, started: true, deployment_id: 'd-1' });
    expect(projects.undeploy).toHaveBeenCalledTimes(1);
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removing');
  });
});

describe('"always" for a deploy kind', () => {
  it.each(DEPLOY_KINDS)('is refused with 400 for %s and the card stays usable', async (kind) => {
    const a = app();
    const res = await post(a, { token: token(card(kind)), decision: 'always' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'The request is not in the expected shape.' });
    expect((await post(a, { token: token(card(kind)), decision: 'decline' })).status).toBe(200);
  });
});

describe('the kinds', () => {
  it('are labelled and high risk', () => {
    expect(KINDS.deploy_package).toEqual({ label: 'Deploy an IBM package', risk: 'high' });
    expect(KINDS.remove_deployment).toEqual({ label: 'Remove a deployment and everything it created', risk: 'high' });
  });

});

describe('propose_deployment', () => {
  const emitted: { event: string; data: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const ctx = () => {
    emitted.length = 0;
    return { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: (e: { event: string; data: unknown }) => emitted.push(e as never),
      changes: { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store, secret, model: 'bob' } } as unknown as ToolContext;
  };
  const tool = () => deployTools(service, { passwordInputs: async () => [] }).find((t) => t.name === 'propose_deployment')!;
  const run = (input: unknown) => tool().run(ctx(), tool().input.parse(input));

  it('makes a deploy card with the cost, the add count and the versions', async () => {
    const r = await run({ deployment_id: 'd-1', action: 'deploy' });
    expect(r.data).toMatchObject({ status: 'awaiting_approval' });
    expect(emitted).toHaveLength(1);
    const p = emitted[0].data.proposal as Proposal;
    expect(p).toMatchObject({ kind: 'deploy_package', resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de', params: { deployment_id: 'd-1', sdd_version: 1, config_version: 2 } });
    expect(p.summary).toContain('41.20');
    expect(p.summary).toContain('12');
    expect(projects.deploy).not.toHaveBeenCalled();
  });
  it('refuses a deploy card when the user can no longer create in the group, with the plan-time text', async () => {
    canCreate.mockResolvedValueOnce({ ok: false, reason: 'No Editor role.' });
    const r = await run({ deployment_id: 'd-1', action: 'deploy' });
    expect(r.data).toEqual({ refused: true, reason: 'No Editor role.' });
    expect(canCreate).toHaveBeenCalledWith(expect.anything(), 'IBMid-a', 'rg', 'acc', 'is');
    expect(emitted).toHaveLength(0);
  });
  it('says "cost not reported" when there is no cost', async () => {
    await store.putDeployment(dep({ preview: undefined }));
    await run({ deployment_id: 'd-1', action: 'deploy' });
    expect(emitted[0].data.proposal.summary).toContain('cost not reported');
  });
  it('refuses a deploy unless validated, with an SDD for this config version, and not approved before', async () => {
    for (const over of [{ state: 'validation_failed' as const }, { sdd: [] }, { sdd: [{ version: 1, config_version: 1, written: 't', design }] }, { approved: { sdd_version: 1, time: 't', model: 'bob' } }]) {
      await store.putDeployment(dep(over));
      const r = await run({ deployment_id: 'd-1', action: 'deploy' });
      expect(r.data, JSON.stringify(over)).toMatchObject({ refused: true });
    }
    expect(emitted).toHaveLength(0);
  });
  it('makes a remove card only for deployed, deploy_failed, remove_failed or a planned deployment', async () => {
    projects.getConfig.mockResolvedValueOnce({ state: 'deploying', version: 2 });
    await store.putDeployment(dep({ state: 'deploying' }));
    expect((await run({ deployment_id: 'd-1', action: 'remove' })).data).toMatchObject({ refused: true });
    await store.putDeployment(dep({ state: 'remove_failed' }));
    expect((await run({ deployment_id: 'd-1', action: 'remove' })).data).toMatchObject({ status: 'awaiting_approval' });
    expect(emitted[0].data.proposal).toMatchObject({ kind: 'remove_deployment', summary: 'Remove My app and everything it created. Resource group: rg.' });
    expect((emitted[0].data.proposal as { params: Record<string, unknown> }).params.planned).toBeUndefined();
  });
  it.each(['validated', 'validation_failed'] as const)('makes a discard card for a %s deployment', async (state) => {
    await store.putDeployment(dep({ state }));
    expect((await run({ deployment_id: 'd-1', action: 'remove' })).data).toMatchObject({ status: 'awaiting_approval' });
    expect(emitted[0].data.proposal).toMatchObject({ kind: 'remove_deployment', risk: 'high', summary: 'Discard the planned deployment My app. Nothing was deployed. Resource group: rg.' });
    expect((emitted[0].data.proposal as { params: Record<string, unknown> }).params).toMatchObject({ planned: true, config_version: 2 });
  });
  it('refuses a discard while Projects is still validating', async () => {
    (service as any).deps.projects.getConfig = vi.fn(async () => ({ state: 'validating', version: 2 })); // eslint-disable-line @typescript-eslint/no-explicit-any
    await store.putDeployment(dep({ state: 'validating' }));
    const r = await run({ deployment_id: 'd-1', action: 'remove' });
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringMatching(/wait for validation to finish/i) });
    expect(emitted).toHaveLength(0);
  });
  it('does not find another user\'s deployment', async () => {
    await store.putDeployment(dep({ id: 'd-9', iam_id: 'IBMid-b' }));
    expect((await run({ deployment_id: 'd-9', action: 'deploy' })).data).toMatchObject({ refused: true });
  });
});
