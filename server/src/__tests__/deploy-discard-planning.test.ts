import { describe, expect, it, vi } from 'vitest';
import { STALE_CARD, startDeleteGroup, startRemove } from '../deploy/actions.js';
import { DeployService } from '../deploy/service.js';
import type { ProjectsClient } from '../deploy/projects.js';
import type { Deployment } from '../deploy/types.js';
import type { Proposal } from '../changes/proposal.js';
import { deployTools } from '../tools/deploy.js';
import type { ToolContext } from '../tools/types.js';
import { createMemoryStore } from '../store/memory.js';

function setup() {
  const store = createMemoryStore();
  const projects = { getConfig: vi.fn(), undeploy: vi.fn(), deleteProject: vi.fn(), deleteConfig: vi.fn() };
  const platform = {
    groupId: vi.fn(async (name: string) => `id-${name}`),
    groupName: vi.fn(async (id: string): Promise<string | undefined> => id.replace(/^id-/, '')),
    createGroup: vi.fn(async () => undefined),
    listInstances: vi.fn(async () => []),
    deleteGroup: vi.fn(async () => undefined),
  };
  const svc = new DeployService({
    appAccount: 'acc', projects: projects as unknown as ProjectsClient, platform: platform as never,
    auth: { configured: () => true, apiKey: () => 'k', token: async () => 't', refreshToken: async () => 'r' },
    store, corpus: { ready: async () => undefined, get: () => undefined },
    newId: () => 'd-1', now: () => new Date('2026-12-08T10:00:00.000Z'), stepSettle: async () => undefined,
  });
  return { svc, store, projects, platform };
}

const stuck = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', account_id: 'acc', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'aa-d-1', requested_groups: ['net-prod'], created_groups: ['aa-d-1'], created_group_ids: { 'aa-d-1': 'id-aa-d-1' }, inputs: {},
  pending_groups: [{ name: 'net-prod', exists: false }], state: 'planning', ...over,
});
const card = (kind: Proposal['kind'], params: Record<string, unknown>): Proposal => ({
  id: 'p-1', model: 'claude', kind, resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
  account_id: 'acc', iam_id: 'u1', params: { deployment_id: 'd-1', resource_group: 'aa-d-1', resource_groups: ['aa-d-1'], ...params }, risk: 'high', summary: 's', exp: Date.now() + 60_000,
});
const discard = (over: Record<string, unknown> = {}) => card('remove_deployment', { planned: true, sdd_version: 0, config_version: 0, ...over });
const rec = () => vi.fn(async () => undefined);

describe('discarding a build stuck in planning', () => {
  it('ends it as removed with no call to IBM Cloud Projects, keeping what it created', async () => {
    const s = setup();
    await s.store.putDeployment(stuck());
    expect(await startRemove(s.svc, discard(), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    const d = (await s.store.getDeployment('u1', 'd-1'))!;
    expect(d).toMatchObject({ state: 'removed', removed: '2026-12-08T10:00:00.000Z', created_groups: ['aa-d-1'], created_group_ids: { 'aa-d-1': 'id-aa-d-1' } });
    expect(d.pending_groups).toBeUndefined();
    for (const f of Object.values(s.projects)) expect(f).not.toHaveBeenCalled();
  });
  it('a card not marked as a discard is refused as out of date', async () => {
    const s = setup();
    await s.store.putDeployment(stuck());
    expect(await startRemove(s.svc, card('remove_deployment', {}), rec())).toEqual({ ok: false, reason: STALE_CARD });
    expect((await s.store.getDeployment('u1', 'd-1'))!.state).toBe('planning');
  });
  it.each([
    ['a Projects project is stored', { project_id: 'pr', config_id: 'cf' }],
    ['a cluster step has recorded progress', { engine: 'cluster' as const, progress: { cos_crn: 'crn:x' } }],
  ])('is not treated as nothing deployed when %s', async (_n, over) => {
    const s = setup();
    await s.store.putDeployment(stuck(over));
    const r = await startRemove(s.svc, discard(), rec());
    expect(r.ok).toBe(false);
    expect((await s.store.getDeployment('u1', 'd-1'))!.state).toBe('planning');
  });
  it('a card made while it was planning is refused once it has moved on to validating', async () => {
    const s = setup();
    await s.store.putDeployment(stuck({ state: 'validating', project_id: 'pr', config_id: 'cf', config_version: 1 }));
    s.projects.getConfig.mockResolvedValue({ state: 'validating', version: 1 });
    const r = await startRemove(s.svc, discard(), rec());
    expect(r.ok).toBe(false);
    expect((await s.store.getDeployment('u1', 'd-1'))!.state).toBe('validating');
  });
});

const issued: Proposal[] = [];
const cctx = {
  client: {}, emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') issued.push((e.data as { proposal: Proposal }).proposal); },
  changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' },
} as unknown as ToolContext;
const toolOver = (svc: unknown) => deployTools(svc as DeployService, { passwordInputs: async () => [] })[3];

describe('after the discard, the group-deletion card', () => {
  it('is offered for the group the build created, and is refused if another live build lists it', async () => {
    const s = setup();
    await s.store.putDeployment(stuck());
    await startRemove(s.svc, discard(), rec());
    issued.length = 0;
    const t = toolOver({ configured: () => true, refresh: (i: string, id: string) => s.svc.refresh(i, id) });
    await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'delete_groups' }));
    expect(issued.map((p) => [p.kind, p.params.resource_group])).toEqual([['delete_resource_group', 'aa-d-1']]);
    await s.store.putDeployment(stuck({ id: 'd-2', name: 'Other build', state: 'deployed', resource_group: 'aa-d-2', resource_groups: ['aa-d-2', 'aa-d-1'], created_groups: undefined, created_group_ids: undefined, pending_groups: undefined }));
    const del = await startDeleteGroup(s.svc, card('delete_resource_group', { resource_group: 'aa-d-1' }), rec());
    expect(del).toEqual({ ok: false, reason: expect.stringContaining('Other build') });
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
  });
  it('deletes the created group once nothing else lists it', async () => {
    const s = setup();
    await s.store.putDeployment(stuck());
    await startRemove(s.svc, discard(), rec());
    expect(await startDeleteGroup(s.svc, card('delete_resource_group', { resource_group: 'aa-d-1' }), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.deleteGroup).toHaveBeenCalledExactlyOnceWith('id-aa-d-1');
  });
  it('is not offered while the build is still planning', async () => {
    issued.length = 0;
    const t = toolOver({ configured: () => true, refresh: async () => stuck() });
    const r = await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'delete_groups' }));
    expect(JSON.stringify(r)).toMatch(/not finished/);
    expect(issued).toEqual([]);
  });
});

describe('propose_deployment remove for a planning build', () => {
  const tool = (d: Deployment) => toolOver({ configured: () => true, refresh: async () => d, vpcInUse: async () => undefined });
  it('offers a discard card', async () => {
    issued.length = 0;
    const t = tool(stuck());
    await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'remove' }));
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({ kind: 'remove_deployment', summary: expect.stringContaining('Discard the planned deployment My app. Nothing was deployed.'), params: { planned: true } });
  });
  it('refuses when the record shows something may have been deployed', async () => {
    issued.length = 0;
    const t = tool(stuck({ project_id: 'pr', config_id: 'cf' }));
    const r = await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'remove' }));
    expect(JSON.stringify(r)).toMatch(/Only a deployed/);
    expect(issued).toEqual([]);
  });
  it('still refuses a build that is deploying (catalog)', async () => {
    issued.length = 0;
    const t = tool(stuck({ state: 'deploying', project_id: 'pr', config_id: 'cf' }));
    const r = await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'remove' }));
    expect(JSON.stringify(r)).toMatch(/Only a deployed/);
    expect(issued).toEqual([]);
  });
});
