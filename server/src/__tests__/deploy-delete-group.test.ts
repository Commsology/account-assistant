import { describe, expect, it, vi } from 'vitest';
import { startCreateGroup, startDeleteGroup } from '../deploy/actions.js';
import { DeployService } from '../deploy/service.js';
import type { ProjectsClient } from '../deploy/projects.js';
import type { Deployment } from '../deploy/types.js';
import { signProposal, verifyProposal, type Proposal } from '../changes/proposal.js';
import { KINDS } from '../changes/kinds.js';
import { deployTools } from '../tools/deploy.js';
import type { ToolContext } from '../tools/types.js';
import { createMemoryStore } from '../store/memory.js';

type Held = { name: string; type: string; state: string };

function setup(held: Record<string, Held[]> = {}) {
  const store = createMemoryStore();
  const platform = {
    groupId: vi.fn(async (name: string) => `id-${name}`),
    groupName: vi.fn(async (id: string): Promise<string | undefined> => id.replace(/^id-/, '')),
    createGroup: vi.fn(async () => undefined),
    listInstances: vi.fn(async (id: string) => held[id.replace(/^id-/, '')] ?? []),
    deleteGroup: vi.fn(async () => undefined),
  };
  const svc = new DeployService({
    appAccount: 'acc', projects: {} as unknown as ProjectsClient, platform: platform as never,
    auth: { configured: () => true, apiKey: () => 'k', token: async () => 't', refreshToken: async () => 'r' },
    store, corpus: { ready: async () => undefined, get: () => undefined },
    newId: () => 'd-1', now: () => new Date('2026-12-07T10:00:00.000Z'), stepSettle: async () => undefined,
  });
  return { svc, store, platform };
}

const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', account_id: 'acc', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'aa-d-1', resource_groups: ['aa-d-1', 'net-prod', 'old-shared'], created_groups: ['aa-d-1', 'net-prod'], created_group_ids: { 'aa-d-1': 'id-aa-d-1', 'net-prod': 'id-net-prod' }, inputs: {}, state: 'removed', ...over,
});
const card = (group: string, over: Partial<Proposal> = {}): Proposal => ({
  id: 'p-1', model: 'claude', kind: 'delete_resource_group', resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
  account_id: 'acc', iam_id: 'u1', params: { deployment_id: 'd-1', resource_group: group }, risk: 'high', summary: 's', exp: Date.now() + 60_000, ...over,
});
const rec = () => vi.fn(async () => undefined);

describe('the delete-group card: what it deletes', () => {
  it('deletes a group the build created when it is empty, and stops listing it', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    expect(await startDeleteGroup(s.svc, card('net-prod'), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.deleteGroup).toHaveBeenCalledExactlyOnceWith('id-net-prod');
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['aa-d-1']);
  });
  it('refuses a group that holds something, says what is in it and that the group stays', async () => {
    const s = setup({ 'net-prod': [{ name: 'vpc-tgw', type: 'is.vpc', state: 'active' }, { name: 'cos-1', type: 'cloud-object-storage', state: 'active' }] });
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r.ok).toBe(false);
    const reason = r.ok ? '' : r.reason;
    expect(reason).toContain('vpc-tgw');
    expect(reason).toContain('cos-1');
    expect(reason).toMatch(/left in place/);
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['aa-d-1', 'net-prod']);
  });
  it('a group that is only used, or existed before, is never deleted, even on a card that names it', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('old-shared'), rec());
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('did not create') });
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    expect(s.platform.listInstances).not.toHaveBeenCalled();
  });
  it('a card for group A deletes A and never B', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    await startDeleteGroup(s.svc, card('aa-d-1'), rec());
    expect(s.platform.deleteGroup).toHaveBeenCalledExactlyOnceWith('id-aa-d-1');
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['net-prod']);
  });
  it('the same card used again is refused and deletes nothing more', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    await startDeleteGroup(s.svc, card('net-prod'), rec());
    s.platform.deleteGroup.mockClear();
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r.ok).toBe(false);
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
  });
  it('is refused while the removal has not finished', async () => {
    for (const state of ['deployed', 'removing', 'remove_failed', 'deploying'] as const) {
      const s = setup();
      await s.store.putDeployment(dep({ state }));
      const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
      expect(r.ok, state).toBe(false);
      expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    }
  });
  it('is refused for a card made for another build or another user', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    expect((await startDeleteGroup(s.svc, card('net-prod', { resource_id: 'd-2' }), rec())).ok).toBe(false);
    expect((await startDeleteGroup(s.svc, card('net-prod', { iam_id: 'u2' }), rec())).ok).toBe(false);
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
  });
  it("relays IBM's reason when it refuses the delete, and keeps the group listed", async () => {
    const s = setup();
    s.platform.deleteGroup.mockRejectedValueOnce(new Error('IBM Cloud failed with status 403: not allowed'));
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('status 403') });
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['aa-d-1', 'net-prod']);
  });
});

describe('the delete-group card: which group, which account, which build', () => {
  it('deletes by the stored ID, and only when that ID still has the name', async () => {
    const s = setup();
    s.platform.groupName.mockResolvedValueOnce('renamed');
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r.ok).toBe(false);
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
  });
  it('a group with the same name recreated outside the app (another ID) is refused and no longer listed', async () => {
    const s = setup();
    s.platform.groupName.mockResolvedValue(undefined);
    s.platform.groupId.mockResolvedValue('id-new-one');
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('not the one this build created') });
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    const d = (await s.store.getDeployment('u1', 'd-1'))!;
    expect(d.created_groups).toEqual(['aa-d-1']);
  });
  it('a group already gone under its ID is dropped from the record and nothing is deleted', async () => {
    const s = setup();
    s.platform.groupName.mockResolvedValue(undefined);
    s.platform.groupId.mockResolvedValue(undefined as never);
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r).toEqual({ ok: true, deployment_id: 'd-1', note: expect.stringMatching(/already gone.*nothing was deleted/) });
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['aa-d-1']);
  });
  it('a group that was deleted by this card carries no note', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    expect(await startDeleteGroup(s.svc, card('net-prod'), rec())).not.toHaveProperty('note');
  });
  it('is refused, and the group stays, when a stored record of the user cannot be read', async () => {
    const s = setup();
    s.store.unreadableDeployments = async () => 1;
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/could not be read.*cannot be sure/) });
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['aa-d-1', 'net-prod']);
  });
  it('is refused, and the group stays, when the emptiness listing fails', async () => {
    const s = setup();
    s.platform.listInstances.mockRejectedValueOnce(new Error('IBM Cloud failed with status 500'));
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.reason).toMatch(/status 500/);
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['aa-d-1', 'net-prod']);
  });
  it('a record with no stored ID is never deleted by the app, and says so', async () => {
    const s = setup();
    await s.store.putDeployment(dep({ created_group_ids: undefined }));
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('IBM Cloud console') });
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    expect(s.platform.groupName).not.toHaveBeenCalled();
  });
  it('a card for another account is refused with no call to IBM Cloud', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    const r = await startDeleteGroup(s.svc, card('net-prod', { account_id: 'other-acc' }), rec());
    expect(r.ok).toBe(false);
    expect(s.platform.groupName).not.toHaveBeenCalled();
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
  });
  it('is refused when another build of the user lists the group, naming that build', async () => {
    for (const field of [{ resource_group: 'net-prod' }, { resource_groups: ['x', 'net-prod'] }, { requested_groups: ['net-prod'] }, { created_groups: ['net-prod'] }]) {
      const s = setup();
      await s.store.putDeployment(dep());
      await s.store.putDeployment(dep({ id: 'd-2', name: 'Other build', state: 'deployed', resource_group: 'aa-d-2', resource_groups: undefined, created_groups: undefined, created_group_ids: undefined, ...field }));
      const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
      expect(r, JSON.stringify(field)).toEqual({ ok: false, reason: expect.stringContaining('Other build') });
      expect(s.platform.deleteGroup).not.toHaveBeenCalled();
    }
  });
});

describe('a removed build does not block, a live one does', () => {
  const other = (state: Deployment['state']) => dep({ id: 'd-2', name: 'Other build', state, resource_group: 'aa-d-2', resource_groups: ['aa-d-2', 'net-prod'], created_groups: undefined, created_group_ids: undefined });
  it('a removed build that lists the group does not block', async () => {
    const s = setup();
    await s.store.putDeployment(dep());
    await s.store.putDeployment(other('removed'));
    expect(await startDeleteGroup(s.svc, card('net-prod'), rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.deleteGroup).toHaveBeenCalledExactlyOnceWith('id-net-prod');
  });
  it.each(['deployed', 'deploying', 'removing', 'remove_failed', 'planning', 'validated'] as const)('a build that is %s and lists the group blocks', async (state) => {
    const s = setup();
    await s.store.putDeployment(dep());
    await s.store.putDeployment(other(state));
    const r = await startDeleteGroup(s.svc, card('net-prod'), rec());
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('Other build') });
    expect(s.platform.deleteGroup).not.toHaveBeenCalled();
  });
});

describe('the card is a signed kind', () => {
  it('is a known kind with a fixed risk, and survives signing', () => {
    expect(KINDS.delete_resource_group.risk).toBe('high');
    const secret = Buffer.alloc(32, 1);
    expect(verifyProposal(signProposal(card('net-prod'), secret), secret, Date.now()).params.resource_group).toBe('net-prod');
  });
});

describe('the main group is recorded when the build creates it', () => {
  it('a create-group card for a main group that did not exist adds it to created_groups', async () => {
    const s = setup();
    s.platform.groupId.mockResolvedValueOnce(undefined as never);
    await s.store.putDeployment(dep({ state: 'planning', created_group_ids: undefined, resource_groups: undefined, created_groups: undefined, requested_groups: undefined }));
    const p = { ...card('aa-d-1'), kind: 'create_resource_group' as const };
    expect(await startCreateGroup(s.svc, p, rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.groupId).toHaveBeenCalledTimes(2);
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toEqual(['aa-d-1']);
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_group_ids).toEqual({ 'aa-d-1': 'id-aa-d-1' });
  });
  it('looks the new group up again until IBM Cloud lists it', async () => {
    const s = setup();
    const settle = vi.fn(async () => undefined);
    (s.svc as unknown as { deps: { stepSettle: () => Promise<void> } }).deps.stepSettle = settle;
    s.platform.groupId.mockResolvedValueOnce(undefined as never).mockResolvedValueOnce(undefined as never).mockResolvedValueOnce(undefined as never);
    await s.store.putDeployment(dep({ state: 'planning', created_group_ids: undefined, resource_groups: undefined, created_groups: undefined, requested_groups: undefined }));
    expect(await startCreateGroup(s.svc, { ...card('aa-d-1'), kind: 'create_resource_group' as const }, rec())).toEqual({ ok: true, deployment_id: 'd-1' });
    expect(s.platform.groupId).toHaveBeenCalledTimes(4);
    expect(settle).toHaveBeenCalledTimes(2);
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_group_ids).toEqual({ 'aa-d-1': 'id-aa-d-1' });
  });
  it('after 5 lookups that find nothing, says the group was made and to ask for the card again', async () => {
    const s = setup();
    s.platform.groupId.mockResolvedValue(undefined as never);
    await s.store.putDeployment(dep({ state: 'planning', created_group_ids: undefined, resource_groups: undefined, created_groups: undefined, requested_groups: undefined }));
    const r = await startCreateGroup(s.svc, { ...card('aa-d-1'), kind: 'create_resource_group' as const }, rec());
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/was made.*not list it yet.*Ask for the card again/) });
    expect(s.platform.groupId).toHaveBeenCalledTimes(6);
  });
  it('a main group that already existed is not recorded', async () => {
    const s = setup();
    await s.store.putDeployment(dep({ state: 'planning', resource_groups: undefined, created_groups: undefined, requested_groups: undefined }));
    await startCreateGroup(s.svc, { ...card('aa-d-1'), kind: 'create_resource_group' as const }, rec());
    expect((await s.store.getDeployment('u1', 'd-1'))!.created_groups).toBeUndefined();
  });
});

describe('propose_deployment delete_groups: when a card is offered', () => {
  const issued: Proposal[] = [];
  const cctx = {
    client: {}, emit: (e: { event: string; data: unknown }) => { if (e.event === 'proposal') issued.push((e.data as { proposal: Proposal }).proposal); },
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32), model: 'claude' },
  } as unknown as ToolContext;
  const tool = (d: Deployment) => deployTools({ configured: () => true, refresh: vi.fn(async () => d) } as unknown as DeployService, { passwordInputs: async () => [] })[3];

  it('makes one card per group the build created, and none for a group it only used', async () => {
    issued.length = 0;
    const t = tool(dep());
    await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'delete_groups' }));
    expect(issued.map((p) => [p.kind, p.params.resource_group])).toEqual([['delete_resource_group', 'aa-d-1'], ['delete_resource_group', 'net-prod']]);
    expect(issued.every((p) => p.resource_id === 'd-1')).toBe(true);
    expect(issued[0].summary).toContain('IBM Cloud refuses the delete if anything is left in it');
    expect(issued[0].summary).toContain('no other build of yours uses it');
    expect(issued[0].summary).not.toMatch(/only if it is empty/);
  });
  it('makes no card while the build is not removed, and says why', async () => {
    for (const state of ['deployed', 'removing', 'remove_failed', 'planning'] as const) {
      issued.length = 0;
      const t = tool(dep({ state }));
      const r = await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'delete_groups' }));
      expect(issued, state).toEqual([]);
      expect(JSON.stringify(r.data)).toMatch(/not finished|gone/);
    }
  });
  it('makes no card for a group with no stored ID, and lists it with the reason', async () => {
    issued.length = 0;
    const t = tool(dep({ created_group_ids: { 'net-prod': 'id-net-prod' } }));
    const r = await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'delete_groups' }));
    expect(issued.map((p) => p.params.resource_group)).toEqual(['net-prod']);
    expect(r.data).toMatchObject({ no_card: [{ resource_group: 'aa-d-1', reason: expect.stringContaining('IBM Cloud console') }] });
  });
  it('refuses, with the reason, when no group has a stored ID', async () => {
    issued.length = 0;
    const t = tool(dep({ created_group_ids: undefined }));
    const r = await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'delete_groups' }));
    expect(issued).toEqual([]);
    expect(JSON.stringify(r.data)).toMatch(/before the app kept group IDs/);
    expect(JSON.stringify(r.data)).toContain('aa-d-1');
  });
  it('makes no card when the build created no group', async () => {
    issued.length = 0;
    const t = tool(dep({ created_groups: undefined }));
    const r = await t.run(cctx, t.input.parse({ deployment_id: 'd-1', action: 'delete_groups' }));
    expect(issued).toEqual([]);
    expect(JSON.stringify(r.data)).toMatch(/no resource group/);
  });
});
