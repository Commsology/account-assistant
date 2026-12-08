import { inputsDigest } from '../deploy/inputs.js';
import { describe, expect, it, vi } from 'vitest';
import { BUSY, STALE_CARD, UNCONFIRMED, startDeploy, startRemove } from '../deploy/actions.js';
import { SEC_ITEMS } from '../deploy/design.js';
import { DeployService } from '../deploy/service.js';
import { ProjectsError } from '../deploy/projects.js';
import type { Deployment } from '../deploy/types.js';
import type { Proposal } from '../changes/proposal.js';
import { StoreUnavailable } from '../store/types.js';
import { createMemoryStore } from '../store/memory.js';

const design = { intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })) };
const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'IBMid-a', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'rg', inputs: {}, project_id: 'pr', config_id: 'cf', config_version: 2, state: 'validated',
  sdd: [{ version: 1, config_version: 2, written: 't', design }], ...over,
});
const card = (kind: Proposal['kind'], params: Record<string, unknown> = { deployment_id: 'd-1', sdd_version: 1, config_version: 2 }): Proposal => ({
  id: 'p-1', model: 'claude', kind, resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
  account_id: 'acc', iam_id: 'IBMid-a', params: { resource_group: 'rg', inputs_digest: inputsDigest({}), ...params }, risk: 'high', summary: 's', exp: Date.now() + 60_000,
});

async function setup(d: Deployment, projects: Record<string, unknown> = {}, search?: { byTag: (a: string, t: string) => Promise<{ crn: string }[]> }) {
  const store = createMemoryStore();
  await store.putDeployment(d);
  const live = ['deployed', 'deploy_failed', 'remove_failed'].includes(d.state);
  const p = {
    approve: vi.fn(async () => undefined), deploy: vi.fn(async () => undefined), undeploy: vi.fn(async () => undefined), deleteProject: vi.fn(async () => undefined),
    getConfig: vi.fn(async () => ({ state: live ? 'deployed' : 'validated', version: d.config_version ?? 0, ...(live ? {} : { preview: { add: 1, update: 0, destroy: 0, resources: [], validated_at: 't', validated_version: d.config_version ?? 0 } }) })),
    ...projects,
  };
  const service = new DeployService({ appAccount: 'acc',  projects: p as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, search: search as never, corpus: { ready: async () => undefined, get: () => undefined }, stepSettle: async () => undefined });
  const record = vi.fn(async () => undefined);
  return { service, p, store, record };
}

describe('startDeploy', () => {
  it('approves with the comment, then deploys, once each, and moves to deploying', async () => {
    const { service, p, store, record } = await setup(dep());
    const r = await startDeploy(service, card('deploy_package'), record);
    expect(r).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.approve).toHaveBeenCalledExactlyOnceWith('pr', 'cf', 'Approved in Account Assistant by IBMid-a, SDD v1');
    expect(p.deploy).toHaveBeenCalledExactlyOnceWith('pr', 'cf');
    const d = (await store.getDeployment('IBMid-a', 'd-1'))!;
    expect(d.state).toBe('deploying');
    expect(d.approved).toMatchObject({ sdd_version: 1, model: 'claude' });
    expect(record).toHaveBeenCalledWith('apply', expect.objectContaining({ proposal_id: 'p-1', ok: true }));
  });
  it.each([
    ['config_version is behind', dep({ config_version: 3 })],
    ['a newer design exists', dep({ sdd: [{ version: 1, config_version: 2, written: 't', design }, { version: 2, config_version: 2, written: 't', design }] })],
    ['a deploy was already approved', dep({ approved: { sdd_version: 1, time: 't', model: 'claude' } })],
    ['the state is not validated', dep({ state: 'validation_failed' })],
  ])('refuses as stale with no Projects call when %s', async (_n, d) => {
    const { service, p, store, record } = await setup(d);
    const r = await startDeploy(service, card('deploy_package'), record);
    expect(r).toEqual({ ok: false, reason: STALE_CARD });
    expect(p.approve).not.toHaveBeenCalled();
    expect(p.deploy).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe(d.state);
    expect(record).toHaveBeenCalledWith('apply', expect.objectContaining({ ok: false, reason: STALE_CARD }));
  });
  it('gives IBM\'s message and leaves the state when Projects refuses', async () => {
    const { service, p, store, record } = await setup(dep(), { deploy: vi.fn(async () => { throw new ProjectsError(403, 'config is locked'); }) });
    const r = await startDeploy(service, card('deploy_package'), record);
    expect(r).toEqual({ ok: false, reason: 'config is locked' });
    expect(p.approve).toHaveBeenCalledTimes(1);
    const d = (await store.getDeployment('IBMid-a', 'd-1'))!;
    expect(d.state).toBe('validated');
    expect(d.approved).toBeUndefined();
    expect(record).toHaveBeenCalledWith('apply', expect.objectContaining({ ok: false, reason: 'config is locked' }));
  });
});

describe('startRemove', () => {
  it('undeploys once and moves to removing', async () => {
    const { service, p, store, record } = await setup(dep({ state: 'deployed' }));
    const r = await startRemove(service, card('remove_deployment'), record);
    expect(r).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.undeploy).toHaveBeenCalledExactlyOnceWith('pr', 'cf');
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removing');
  });
  it('refuses a deployment that is not deployed, with no Projects call', async () => {
    const { service, p, record } = await setup(dep({ state: 'removed' }));
    const r = await startRemove(service, card('remove_deployment'), record);
    expect(r.ok).toBe(false);
    expect(p.undeploy).not.toHaveBeenCalled();
  });
  it('gives IBM\'s message and leaves the state when Projects refuses', async () => {
    const { service, store, record } = await setup(dep({ state: 'deployed' }), { undeploy: vi.fn(async () => { throw new ProjectsError(400, 'boom'); }) });
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: false, reason: 'boom' });
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('deployed');
  });
});

describe('fix round 1', () => {
  it('refuses as stale when the latest design was written for another config_version', async () => {
    const { service, p, record } = await setup(dep({ sdd: [{ version: 1, config_version: 1, written: 't', design }] }));
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: false, reason: STALE_CARD });
    expect(p.approve).not.toHaveBeenCalled();
  });
  it('writes deploying before the Projects calls, so another instance sees it', async () => {
    let seen: string | undefined;
    const { service, store, record } = await setup(dep());
    (service as any).deps.projects.deploy = vi.fn(async () => { seen = (await store.getDeployment('IBMid-a', 'd-1'))!.state; }); // eslint-disable-line @typescript-eslint/no-explicit-any
    await startDeploy(service, card('deploy_package'), record);
    expect(seen).toBe('deploying');
  });
  it('still answers started, marked unrecorded, when the apply record cannot be written; the state is already saved', async () => {
    const { service, store } = await setup(dep());
    const record = vi.fn(async (type: string) => { if (type === 'apply') throw new StoreUnavailable(); });
    const r = await startDeploy(service, card('deploy_package'), record as never);
    expect(r).toEqual({ ok: true, deployment_id: 'd-1', unrecorded: true });
    const d = (await store.getDeployment('IBMid-a', 'd-1'))!;
    expect(d).toMatchObject({ state: 'deploying', approved: { sdd_version: 1 } });
  });
  it('sends nothing to Projects when the new state cannot be saved', async () => {
    const { service, p, record } = await setup(dep());
    service.save = async () => { throw new StoreUnavailable(); };
    const r = await startDeploy(service, card('deploy_package'), record);
    expect(r.ok).toBe(false);
    expect(p.approve).not.toHaveBeenCalled();
  });
  it('remove: unrecorded when the apply record fails', async () => {
    const { service, store } = await setup(dep({ state: 'deployed' }));
    const record = vi.fn(async (type: string) => { if (type === 'apply') throw new StoreUnavailable(); });
    expect(await startRemove(service, card('remove_deployment'), record as never)).toEqual({ ok: true, deployment_id: 'd-1', unrecorded: true });
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removing');
  });
  it('two cards approved at once: exactly one reaches Projects', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { service, p, record } = await setup(dep(), { approve: vi.fn(async () => { await gate; }) });
    const a = startDeploy(service, card('deploy_package'), record);
    const b = startDeploy(service, card('deploy_package', { deployment_id: 'd-1', sdd_version: 1, config_version: 2 }), record);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const rs = await Promise.all([a, b]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.find((r) => !r.ok)).toEqual({ ok: false, reason: BUSY });
    expect(p.approve).toHaveBeenCalledTimes(1);
    expect(p.deploy).toHaveBeenCalledTimes(1);
  });
});

describe('changed after the card was shown', () => {
  it('an old card for a deployment that was changed and is validating again is refused as stale, nothing deployed', async () => {
    const { service, p, record } = await setup(dep({ state: 'validating', config_version: 4 }), { getConfig: vi.fn(async () => ({ state: 'validating', version: 4 })) });
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: false, reason: STALE_CARD });
    expect(p.approve).not.toHaveBeenCalled();
    expect(p.deploy).not.toHaveBeenCalled();
  });
  it('the old card is still stale once validated again, until a new design is written', async () => {
    const { service, p, record } = await setup(dep({ state: 'validated', config_version: 4 }));
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: false, reason: STALE_CARD });
    expect(p.deploy).not.toHaveBeenCalled();
  });
});

describe('startRemove: discard a deployment that was never deployed', () => {
  const none = { byTag: vi.fn(async () => []) };
  const withAccount = (state: Deployment['state']) => dep({ state, account_id: 'acc' });
  const mocks = (view: { state: string; version: number }) => ({
    getConfig: vi.fn(async () => view),
    resources: vi.fn(async () => [{ id: 'r1', crn: 'c1', type: 'resource-group' }, { id: 'r2', crn: 'c2', type: 'workspace' }]),
    deleteConfig: vi.fn(async () => undefined),
  });
  it.each(['validated', 'validation_failed'] as const)('from %s: no undeploy, leftover check run, config deleted, state removed', async (state) => {
    const m = mocks({ state: 'validated', version: 2 });
    const { service, p, store, record } = await setup(withAccount(state), m, none);
    const r = await startRemove(service, card('remove_deployment'), record);
    expect(r).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.undeploy).not.toHaveBeenCalled();
    expect(m.resources).toHaveBeenCalledWith('pr', 'cf');
    expect(none.byTag).toHaveBeenCalledWith('acc', 'd-1');
    expect(m.deleteConfig).toHaveBeenCalledExactlyOnceWith('pr', 'cf');
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removed');
  });
  it('keeps the config while anything is left', async () => {
    const m = mocks({ state: 'validated', version: 2 });
    const { service, store, record } = await setup(withAccount('validated'), m, { byTag: async () => [{ crn: 'crn:left' }] });
    await startRemove(service, card('remove_deployment'), record);
    expect(m.deleteConfig).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removing');
  });
  it('when Projects shows it deployed, takes the normal undeploy path', async () => {
    const m = mocks({ state: 'deployed', version: 2 });
    const { service, p, store, record } = await setup(withAccount('validated'), m, none);
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.undeploy).toHaveBeenCalledExactlyOnceWith('pr', 'cf');
    expect(m.deleteConfig).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removing');
  });
  it('is refused while validating and Projects is still validating', async () => {
    const m = mocks({ state: 'validating', version: 2 });
    const { service, p, record } = await setup(withAccount('validating'), m, none);
    const r = await startRemove(service, card('remove_deployment'), record);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/wait for validation to finish/i) });
    expect(p.undeploy).not.toHaveBeenCalled();
    expect(m.deleteConfig).not.toHaveBeenCalled();
  });
  it('is allowed while stored as validating once Projects has finished validating', async () => {
    const m = mocks({ state: 'validated', version: 2 });
    const { service, p, store, record } = await setup(withAccount('validating'), m, none);
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.undeploy).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removed');
  });
  it('IBM text about a failed config delete is stored with secrets removed', async () => {
    const m = { ...mocks({ state: 'validated', version: 2 }), deleteConfig: vi.fn(async () => { throw new Error('delete failed: apikey=sEcReTvAlUe123'); }) };
    const { service, store, record } = await setup(withAccount('validated'), m, none);
    await startRemove(service, card('remove_deployment'), record);
    const d = (await store.getDeployment('IBMid-a', 'd-1'))!;
    expect(JSON.stringify(d)).not.toContain('sEcReTvAlUe123');
    expect(d.note).toContain('apikey=[redacted]');
  });
  it('a config Projects no longer has counts as gone: leftover check, then removed', async () => {
    const m = { ...mocks({ state: 'validated', version: 2 }), getConfig: vi.fn(async () => { throw new ProjectsError(404, 'gone'); }) };
    const { service, p, store, record } = await setup(withAccount('validated'), m, none);
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.undeploy).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removed');
  });
});

describe('Projects errors: roll back only on a definite refusal', () => {
  it.each([[0, 'network'], [408, 'timeout'], [409, 'conflict'], [429, 'rate limit'], [500, 'server error'], [503, 'unavailable']])('deploy: status %i (%s) keeps deploying and says Projects did not confirm', async (status) => {
    const { service, store, record } = await setup(dep(), { deploy: vi.fn(async () => { throw new ProjectsError(status, 'x'); }) });
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: false, reason: UNCONFIRMED });
    expect(UNCONFIRMED).toBe('IBM Cloud Projects did not confirm; follow it on the Deployments page.');
    const d = (await store.getDeployment('IBMid-a', 'd-1'))!;
    expect(d.state).toBe('deploying');
    expect(d.approved).toMatchObject({ sdd_version: 1 });
  });
  it.each([400, 401, 403, 404, 422])('deploy: status %i is a definite refusal and puts the record back', async (status) => {
    const { service, store, record } = await setup(dep(), { deploy: vi.fn(async () => { throw new ProjectsError(status, 'no'); }) });
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: false, reason: 'no' });
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('validated');
  });
  it.each([0, 500, 409])('remove: status %i keeps removing', async (status) => {
    const { service, store, record } = await setup(dep({ state: 'deployed' }), { undeploy: vi.fn(async () => { throw new ProjectsError(status, 'x'); }) });
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: false, reason: UNCONFIRMED });
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removing');
  });
  it('a deploy that never started returns to validated, and a removal that never started to deployed, after 5 minutes', async () => {
    const clock = { t: '2026-11-01T10:00:00.000Z' };
    const a = await setup(dep(), { deploy: vi.fn(async () => { throw new ProjectsError(0, 'timeout'); }) });
    (a.service as any).deps.now = () => new Date(clock.t); // eslint-disable-line @typescript-eslint/no-explicit-any
    await startDeploy(a.service, card('deploy_package'), a.record);
    a.p.getConfig.mockResolvedValue({ state: 'validated', version: 2 } as never);
    expect((await a.service.refresh('IBMid-a', 'd-1')).state).toBe('deploying');
    clock.t = '2026-11-01T10:06:00.000Z';
    expect((await a.service.refresh('IBMid-a', 'd-1')).state).toBe('validated');

    clock.t = '2026-11-01T10:00:00.000Z';
    const b = await setup(dep({ state: 'deployed' }), { undeploy: vi.fn(async () => { throw new ProjectsError(0, 'timeout'); }) });
    (b.service as any).deps.now = () => new Date(clock.t); // eslint-disable-line @typescript-eslint/no-explicit-any
    await startRemove(b.service, card('remove_deployment'), b.record);
    expect((await b.service.refresh('IBMid-a', 'd-1')).state).toBe('removing');
    clock.t = '2026-11-01T10:06:00.000Z';
    expect((await b.service.refresh('IBMid-a', 'd-1')).state).toBe('deployed');
  });
});

describe('startDeploy reads Projects before approving', () => {
  const pv = (version: number, validated_version?: number) => ({ add: 1, update: 0, destroy: 0, resources: [], validated_at: 't', ...(validated_version === undefined ? {} : { validated_version }), version });
  it.each([
    ['the Projects version differs from the card', { state: 'validated', version: 3 }],
    ['the Projects state is draft', { state: 'draft', version: 2 }],
    ['the validated version differs from the card', { state: 'validated', version: 2, preview: pv(2, 1) }],
  ])('refuses as stale, with no approve or deploy, when %s', async (_n, view) => {
    const { service, p, store, record } = await setup(dep(), { getConfig: vi.fn(async () => view) });
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: false, reason: STALE_CARD });
    expect(p.approve).not.toHaveBeenCalled();
    expect(p.deploy).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('validated');
  });
  it('goes on from approved (an earlier approve worked, the deploy did not)', async () => {
    const { service, p, record } = await setup(dep(), { getConfig: vi.fn(async () => ({ state: 'approved', version: 2, preview: pv(2, 2) })) });
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.deploy).toHaveBeenCalledTimes(1);
  });
  it('goes on when the preview has no validated version', async () => {
    const { service, p, record } = await setup(dep(), { getConfig: vi.fn(async () => ({ state: 'validated', version: 2, preview: { add: 1, update: 0, destroy: 0, resources: [], validated_at: 't' } })) });
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.approve).toHaveBeenCalledTimes(1);
  });
  it('sends nothing when Projects cannot be read', async () => {
    const { service, p, record } = await setup(dep(), { getConfig: vi.fn(async () => { throw new ProjectsError(500, 'down'); }) });
    expect(await startDeploy(service, card('deploy_package'), record)).toMatchObject({ ok: false });
    expect(p.approve).not.toHaveBeenCalled();
  });
});

describe('a discard card is only good for the plan it showed', () => {
  const discard = (over: Record<string, unknown> = {}) => card('remove_deployment', { deployment_id: 'd-1', sdd_version: 1, config_version: 2, planned: true, ...over });
  it.each(['deployed', 'deploy_failed', 'remove_failed'] as const)('is refused as stale once the deployment is %s, and undeploys nothing', async (state) => {
    const { service, p, store, record } = await setup(dep({ state }));
    expect(await startRemove(service, discard(), record)).toEqual({ ok: false, reason: STALE_CARD });
    expect(p.undeploy).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe(state);
  });
  it('is refused as stale when the config version moved on', async () => {
    const { service, p, record } = await setup(dep({ config_version: 3 }), { getConfig: vi.fn(async () => ({ state: 'validated', version: 3 })) });
    expect(await startRemove(service, discard(), record)).toEqual({ ok: false, reason: STALE_CARD });
    expect(p.undeploy).not.toHaveBeenCalled();
  });
  it('still discards a plan that is unchanged', async () => {
    const m = { getConfig: vi.fn(async () => ({ state: 'validated', version: 2 })), resources: vi.fn(async () => []), deleteConfig: vi.fn(async () => undefined) };
    const { service, store, record } = await setup(dep({ account_id: 'acc' }), m, { byTag: async () => [] });
    expect(await startRemove(service, discard(), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removed');
  });
});

describe('startRemove reads Projects for every state', () => {
  const m = (view: Record<string, unknown>) => ({ getConfig: vi.fn(async () => view), resources: vi.fn(async () => []), deleteConfig: vi.fn(async () => undefined) });
  it('remove_failed after Projects finished undeploying (approved, undeploy succeeded): no undeploy, straight to the leftover check, removed', async () => {
    const mocks = m({ state: 'approved', version: 2, undeployed: { result: 'succeeded' } });
    const { service, p, store, record } = await setup(dep({ state: 'remove_failed', account_id: 'acc', error: 'old' }), mocks, { byTag: async () => [] });
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.undeploy).not.toHaveBeenCalled();
    expect(mocks.deleteConfig).toHaveBeenCalledTimes(1);
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('removed');
  });
  it('removing a failed deployment keeps the reason it failed', async () => {
    const last_failure = { state: 'deploy_failed' as const, time: 't0', reason: 'Error: quota exceeded' };
    const mocks = m({ state: 'approved', version: 2, undeployed: { result: 'succeeded' } });
    const { service, store, record } = await setup(dep({ state: 'deploy_failed', account_id: 'acc', error: 'Error: quota exceeded', last_failure }), mocks, { byTag: async () => [] });
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    const gone = (await store.getDeployment('IBMid-a', 'd-1'))!;
    expect(gone.state).toBe('removed');
    expect(gone.error).toBeUndefined();
    expect(gone.last_failure).toEqual(last_failure);
  });
  it.each(['deployed', 'deploying_failed', 'undeploying_failed'])('undeploys when Projects shows %s', async (state) => {
    const { service, p, record } = await setup(dep({ state: 'remove_failed' }), m({ state, version: 2 }));
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.undeploy).toHaveBeenCalledTimes(1);
  });
  it.each(['deploying', 'undeploying'])('refuses while Projects is %s, touching nothing', async (state) => {
    const { service, p, store, record } = await setup(dep({ state: 'remove_failed' }), m({ state, version: 2 }));
    const r = await startRemove(service, card('remove_deployment'), record);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining(state) });
    expect(p.undeploy).not.toHaveBeenCalled();
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe('remove_failed');
  });
});

describe('startRemove: a ROVS cancel decides from the newest record', () => {
  const rovs = (over: Partial<Deployment> = {}) => dep({ engine: 'cluster', state: 'deploying', project_id: undefined, config_id: undefined, ...over });
  it('create sent but no id yet goes to removing, not removed', async () => {
    const { service, store, record } = await setup(rovs({ progress: { cluster_create_sent_at: '2026-11-02T10:00:00.000Z' } }));
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(await store.getDeployment('IBMid-a', 'd-1')).toMatchObject({ state: 'removing', progress: { cluster_create_sent_at: '2026-11-02T10:00:00.000Z' } });
  });
  it('no progress goes straight to removed', async () => {
    const { service, store, record } = await setup(rovs({ progress: {} }));
    await startRemove(service, card('remove_deployment'), record);
    expect((await store.getDeployment('IBMid-a', 'd-1'))?.state).toBe('removed');
  });
  it('gives up after three moves and saves nothing', async () => {
    const { service, store, record } = await setup(rovs({ progress: {} }));
    const put = vi.spyOn(store, 'putDeployment');
    const real = service.get.bind(service);
    let n = 0;
    vi.spyOn(service, 'get').mockImplementation(async (i, id) => {
      const d = await real(i, id);
      return d ? { ...d, progress: { cos_guid: `g${n++}` } } : d;
    });
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: false, reason: 'The build moved on while this was being cancelled. Ask again to remove it.' });
    expect(put).not.toHaveBeenCalled();
  });
  it('a state-only change between the first read and the fresh read is decided again', async () => {
    const { service, store, record } = await setup(rovs({ progress: {} }));
    const real = service.refresh.bind(service);
    vi.spyOn(service, 'refresh').mockImplementation(async (i, id) => {
      const d = await real(i, id);
      await store.putDeployment({ ...d, state: 'deploy_failed' });
      return d;
    });
    expect(await startRemove(service, card('remove_deployment'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect((await store.getDeployment('IBMid-a', 'd-1'))?.state).toBe('removed');
  });
});

describe('startDeploy: a custom build', () => {
  const plan = { resources: [], unreadable: [], job_id: 'j', read_at: 't' };
  const custom = (over: Partial<NonNullable<Deployment['custom']>> = {}): NonNullable<Deployment['custom']> =>
    ({ kind: 'transit-gateway', files: {}, files_versions: [], outside: [], routing: 'local', vpcs: [], workspace_id: 'ws1', template_id: 't1', last_plan: plan, ledger: [], attempts: [], ...over });
  const tgwDep = (over: Partial<Deployment> = {}) => dep({ engine: 'custom', project_id: undefined, config_id: undefined, custom: custom(), ...over });

  it('approves with only the state written: no Projects call, no Schematics job', async () => {
    const { service, p, store, record } = await setup(tgwDep());
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(p.approve).not.toHaveBeenCalled();
    expect(p.deploy).not.toHaveBeenCalled();
    const d = (await store.getDeployment('IBMid-a', 'd-1'))!;
    expect(d).toMatchObject({ state: 'deploying', approved: { sdd_version: 1, model: 'claude' } });
  });
  it.each([
    ['the design version moved on', tgwDep({ sdd: [{ version: 2, config_version: 2, written: 't', design }] })],
    ['the config version is behind', tgwDep({ config_version: 3, sdd: [{ version: 1, config_version: 3, written: 't', design }] })],
    ['it was already approved', tgwDep({ approved: { sdd_version: 1, time: 't', model: 'claude' } })],
    ['the plan shown is gone', tgwDep({ custom: custom({ last_plan: undefined }) })],
    ['a job is still running', tgwDep({ custom: custom({ job: { id: 'j1', kind: 'plan', started: 't' } }) })],
    ['it is not validated', tgwDep({ state: 'validating' })],
  ])('refuses as stale when %s', async (_n, d) => {
    const { service, store, record } = await setup(d);
    expect(await startDeploy(service, card('deploy_package'), record)).toEqual({ ok: false, reason: STALE_CARD });
    expect((await store.getDeployment('IBMid-a', 'd-1'))!.state).toBe(d.state);
  });
  it('refuses a card for another design version', async () => {
    const { service, record } = await setup(tgwDep());
    expect(await startDeploy(service, card('deploy_package', { deployment_id: 'd-1', sdd_version: 2, config_version: 2 }), record)).toEqual({ ok: false, reason: STALE_CARD });
  });
});

describe('createRefusal: a custom build', () => {
  const vpcs = (...groups: string[]) => groups.map((g, i) => ({ crn: `crn:v${i}`, name: `v${i}`, region: 'eu-de', resource_group: g }));
  const customDep = (groups: string[]) => dep({ engine: 'custom', custom: { kind: 'transit-gateway', files: {}, files_versions: [], outside: [], routing: 'local', vpcs: vpcs(...groups), ledger: [], attempts: [] } });
  const make = (refuse: (group: string, service?: string) => string | undefined) => {
    const canCreate = vi.fn(async (_c: unknown, _i: string, g: string, _a: string, service?: string) => { const r = refuse(g, service); return r ? { ok: false, reason: r } : { ok: true, reason: '' }; });
    const service = new DeployService({ appAccount: 'acc',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store: createMemoryStore(), canCreate: canCreate as never, corpus: { ready: async () => undefined, get: () => undefined } });
    return { canCreate, service };
  };
  const ctx = { client: {}, changes: { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }) } } as never;

  it('needs the Transit Gateway right in the app\'s group', async () => {
    const { service, canCreate } = make((_g, svc) => (svc === 'transit' ? 'no transit right' : undefined));
    expect(await service.createRefusal(ctx, customDep(['vpc-rg']))).toBe('no transit right');
    expect(canCreate).toHaveBeenCalledWith({}, 'IBMid-a', 'rg', 'acc', 'transit');
  });

  it('needs VPC change rights in each distinct group of the joined VPCs, and not in the app\'s own group unless a VPC is there', async () => {
    const { service, canCreate } = make(() => undefined);
    expect(await service.createRefusal(ctx, customDep(['vpc-a', 'vpc-b', 'vpc-a']))).toBeUndefined();
    const isCalls = canCreate.mock.calls.filter((c) => c[4] === 'is').map((c) => c[2]);
    expect(isCalls).toEqual(['vpc-a', 'vpc-b']);
    expect(canCreate.mock.calls.filter((c) => c[2] === 'rg').map((c) => c[4])).toEqual(['transit', 'schematics']);
    const both = make(() => undefined);
    await both.service.createRefusal(ctx, customDep(['rg', 'vpc-b']));
    expect(both.canCreate.mock.calls.filter((c) => c[4] === 'is').map((c) => c[2])).toEqual(['rg', 'vpc-b']);
  });

  it('refuses with the reason when one VPC group lacks the right', async () => {
    const { service } = make((g, svc) => (g === 'vpc-b' && svc === 'is' ? 'no change right on vpc-b' : undefined));
    expect(await service.createRefusal(ctx, customDep(['vpc-a', 'vpc-b']))).toBe('no change right on vpc-b');
  });

  it('a catalog deployment needs VPC, Projects and Schematics rights in its own group', async () => {
    const { service, canCreate } = make(() => undefined);
    expect(await service.createRefusal(ctx, dep())).toBeUndefined();
    expect(canCreate.mock.calls.map((c) => [c[2], c[4]])).toEqual([['rg', 'is'], ['rg', 'project'], ['rg', 'schematics']]);
  });
  it('a custom build needs the Schematics right in its own group, named when missing', async () => {
    const { service } = make((g, svc) => (g === 'rg' && svc === 'schematics' ? 'no Schematics right' : undefined));
    expect(await service.createRefusal(ctx, customDep(['rg']))).toBe('no Schematics right');
  });
});
