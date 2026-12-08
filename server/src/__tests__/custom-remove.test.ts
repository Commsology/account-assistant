import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { startRemove } from '../deploy/actions.js';
import { readPlan } from '../deploy/custom/planread.js';
import { SchematicsError } from '../deploy/custom/schematics.js';
import { stepCustom } from '../deploy/custom/steps.js';
import { DeployService } from '../deploy/service.js';
import type { Deployment, TfFiles } from '../deploy/types.js';
import { createMemoryStore } from '../store/memory.js';

const LOG = (f: string) => readFileSync(join(__dirname, 'fixtures/schematics', f), 'utf8');
const T0 = new Date('2026-11-04T10:00:00.000Z');
const VPC_A = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-1111aaaa-2222-3333-4444-555566667777';
const VPC_B = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-8888bbbb-9999-0000-1111-222233334444';
const card = readPlan(LOG('plan-tgw-create.log'), 'plan0', T0.toISOString());
const pattern = (): TfFiles => ({ 'main.tf.json': JSON.parse(readFileSync(join(__dirname, '../../../corpus/curated/terraform/transit-gateway.tf.json'), 'utf8')) });
const snap = (over: Record<string, unknown> = {}) => JSON.stringify({ address_prefixes: [], name: 'n', routing_tables: 1, status: 'available', ...over });

const ledger = [
  { type: 'ibm_tg_gateway', id: 'gw1', crn: 'crn:gw1', name: 'aa-dep1', seen_at: 't' },
  { type: 'ibm_tg_connection', id: 'c1', crn: VPC_A, name: 'aa-d1-0', seen_at: 't' },
  { type: 'ibm_tg_connection', id: 'c2', crn: VPC_B, name: 'aa-d1-1', seen_at: 't' },
];

const base = (state: Deployment['state'] = 'removing', over: Partial<NonNullable<Deployment['custom']>> = {}): Deployment => ({
  id: 'd1', iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'pattern:transit-gateway', flavor: 'vpc-join', locator: '', name: 'My Join', region: 'eu-de', resource_group: 'aa-deploy',
  inputs: { name: 'My Join' }, state, engine: 'custom', config_version: 1, approved: { sdd_version: 1, time: '2026-11-04T09:55:00.000Z', model: 'claude' },
  ...(state === 'removing' ? { removing_since: T0.toISOString() } : {}),
  custom: {
    kind: 'transit-gateway', files: pattern(), files_versions: [], outside: [], routing: 'local',
    vpcs: [{ crn: VPC_A, name: 'a', region: 'eu-de', resource_group: 'aa-deploy' }, { crn: VPC_B, name: 'b', region: 'eu-de', resource_group: 'aa-deploy' }],
    workspace_id: 'ws1', template_id: 'tpl1', last_plan: card, approved_plan: card, vpc_before: { [VPC_A]: snap(), [VPC_B]: snap() },
    ledger: ledger.map((l) => ({ ...l })), attempts: [], ...(state === 'removing' ? { removal: {} } : {}), ...over,
  },
});

type Opts = { settle?: () => Promise<void>; deleteWorkspaceFails?: boolean; busy?: () => string | undefined; status?: Record<string, 'running' | 'done' | 'failed'>; leave?: string[]; vpc?: () => Promise<unknown> };

async function setup(d: Deployment, o: Opts = {}) {
  const store = createMemoryStore();
  await store.putDeployment(d);
  const clock = { t: T0 };
  const status = { ...o.status };
  const gone = new Set<string>();
  const calls: string[] = [];
  const sch = {
    destroy: vi.fn(async () => {
      for (const id of ['gw1', 'c1', 'c2']) if (!(o.leave ?? []).includes(id)) gone.add(id);
      return { job_id: 'destroy1' };
    }),
    busy: vi.fn(async () => (o.busy ? o.busy() : undefined)),
    jobs: vi.fn(async () => [] as { id: string; kind: string; at: string }[]),
    job: vi.fn(async (id: string) => ({ status: status[id] ?? 'done' })),
    resources: vi.fn(async () => (gone.has('gw1') ? [] : [{ type: 'ibm_tg_gateway', id: 'gw1', crn: 'crn:gw1', name: 'this' }])),
    deleteWorkspace: vi.fn(async () => { if (o.deleteWorkspaceFails) throw new SchematicsError(500, 'down'); calls.push('workspace'); }),
  };
  const tgw = {
    get: vi.fn(async (id: string) => (gone.has(id) ? undefined : { id, name: 'aa-dep1', crn: 'crn:gw1', status: 'available', location: 'eu-de', global: false, resource_group_id: 'rg-id' })),
    connections: vi.fn(async () => [{ id: 'c1', name: 'aa-d1-0', network_type: 'vpc', network_id: VPC_A, status: 'attached' }, { id: 'c2', name: 'aa-d1-1', network_type: 'vpc', network_id: VPC_B, status: 'attached' }].filter((c) => !gone.has(c.id))),
    deleteConnection: vi.fn(async (_g: string, c: string) => { calls.push(`conn:${c}`); gone.add(c); }),
    deleteGateway: vi.fn(async (g: string) => { calls.push(`gw:${g}`); gone.add(g); }),
  };
  const describeVpc = vi.fn(o.vpc ?? (async () => ({ name: 'n', status: 'available', addressPrefixes: [], routingTables: 1 })));
  const svc = new DeployService({ appAccount: 'acct', 
    projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store,
    schematics: sch as never, tgw: tgw as never, vpc: { describe: describeVpc } as never,
    platform: { groupId: vi.fn(async () => 'rg-id') } as never, corpus: { ready: async () => undefined, get: () => undefined },
    now: () => clock.t, leaseOwner: 'copy-a', stepSettle: async () => o.settle?.(),
  });
  const stored = async () => (await store.getDeployment('u1', 'd1'))!;
  const step = () => stepCustom(svc, 'u1', 'd1');
  const run = async (cap = 30) => {
    let cur = await step();
    for (let i = 0; i < cap && cur.state === 'removing'; i++) {
      clock.t = new Date(clock.t.getTime() + 60_000);
      cur = await step();
    }
    return cur;
  };
  return { svc, sch, tgw, store, stored, clock, status, calls, gone, step, run, describeVpc };
}

/** A gateway only the tag search finds; by default it passes every ownership check. */
const tagged = (s: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown> = {}) => {
  const findByTag = vi.fn(async () => ['gw9']);
  const plain = s.tgw.get.getMockImplementation()!;
  s.tgw.get.mockImplementation(async (id: string) => (id === 'gw9' && !s.gone.has(id) ? { id, name: 'my-join', crn: 'crn:gw9', status: 'available', location: 'eu-de', global: false, resource_group_id: 'rg-id', created_at: new Date(T0.getTime() + 60_000).toISOString(), ...over } : plain(id)) as never);
  Object.assign(s.tgw, { findByTag });
  return findByTag;
};

const card1 = (id = 'd1', params: Record<string, unknown> = {}) => ({ id: 'p-1', model: 'claude', kind: 'remove_deployment', resource_id: id, resource_crn: '', resource_name: 'My Join', region: 'eu-de', account_id: 'acct', iam_id: 'u1', params: { deployment_id: id, resource_group: 'aa-deploy', ...params }, risk: 'high', summary: 's', exp: Date.now() + 60_000 }) as never;

describe('removing a custom build', () => {
  it('waits while a job runs on the workspace, then destroys', async () => {
    let free = false;
    const s = await setup(base(), { busy: () => (free ? undefined : 'apply1') });
    for (let i = 0; i < 3; i++) {
      await s.step();
      s.clock.t = new Date(s.clock.t.getTime() + 60_000);
    }
    expect(s.sch.destroy).not.toHaveBeenCalled();
    free = true;
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('removed');
  });

  it('a running apply recorded on the build is waited for, then the removal goes on', async () => {
    let free = false;
    const s = await setup(base('removing', { job: { id: 'apply1', kind: 'apply', started: T0.toISOString() }, apply_requested: { at: T0.toISOString(), plan_job_id: 'plan0' } }), {
      busy: () => (free ? undefined : 'apply1'),
      status: { apply1: 'running' },
    });
    for (let i = 0; i < 3; i++) {
      await s.step();
      s.clock.t = new Date(s.clock.t.getTime() + 60_000);
    }
    expect(s.sch.destroy).not.toHaveBeenCalled();
    free = true;
    s.status.apply1 = 'done';
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('removed');
  });

  it('happy path: destroy, ids gone, VPCs compared, workspace deleted, removed', async () => {
    const s = await setup(base());
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual(['workspace']);
    expect(s.sch.deleteWorkspace).toHaveBeenCalledWith('ws1');
    expect(d.state).toBe('removed');
    expect(d.removed).toBeDefined();
    expect(d.custom!.vpc_after).toEqual(d.custom!.vpc_before);
    expect(d.note).toBeUndefined();
    expect(d.custom!.ledger.every((l) => !!l.gone_at)).toBe(true);
  });

  it('a destroy that leaves a connection is followed by a delete by id', async () => {
    const s = await setup(base(), { leave: ['gw1', 'c2'] });
    const d = await s.run();
    expect(s.calls).toEqual(['conn:c2', 'gw:gw1', 'workspace']);
    expect(d.state).toBe('removed');
  });

  it('a VPC that differs is reported in the note and the build is still removed', async () => {
    const s = await setup(base(), { vpc: async () => ({ name: 'n', status: 'available', addressPrefixes: ['10.0.0.0/24'], routingTables: 1 }) });
    const d = await s.run();
    expect(d.state).toBe('removed');
    expect(d.note).toBe('VPC a changed while the build existed: address_prefixes; VPC b changed while the build existed: address_prefixes');
  });

  it('a VPC that could not be read is reported as not comparable', async () => {
    const s = await setup(base(base().state, { vpc_before: { [VPC_A]: snap(), [VPC_B]: JSON.stringify({ unreadable: true }) } }));
    const d = await s.run();
    expect(d.state).toBe('removed');
    expect(d.note).toBe('VPC b could not be compared');
  });

  it('removing a failed build whose undo finished: the destroy is still sent, then the leftover workspace is deleted', async () => {
    const left = ledger.map((l) => ({ ...l, gone_at: 't' }));
    const s = await setup(base('removing', { ledger: left }));
    s.gone.add('gw1');
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(s.sch.deleteWorkspace).toHaveBeenCalledWith('ws1');
    expect(d.state).toBe('removed');
  });

  it('a gateway found only by the deployment tag is deleted by id before the workspace, never reported clean', async () => {
    const s = await setup(base('removing', { ledger: [], first_apply_at: T0.toISOString() }), { leave: ['gw1', 'c1', 'c2'] });
    s.sch.resources.mockResolvedValue([]);
    const findByTag = tagged(s);
    const d = await s.run();
    expect(findByTag).toHaveBeenCalledWith('acct', 'aa-deployment:d1');
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual(['conn:c1', 'conn:c2', 'gw:gw9', 'workspace']);
    expect(d.state).toBe('removed');
  });

  for (const [why, over] of [
    ['in another resource group', { resource_group_id: 'rg-other' }],
    ['with another name', { name: 'someone-elses' }],
    ['created before the apply was asked for', { created_at: new Date(T0.getTime() - 10 * 60_000).toISOString() }],
  ] as const) {
    it(`a tagged gateway ${why} is left alone, reported in the note, and the build is still removed`, async () => {
      const s = await setup(base('removing', { ledger: [], first_apply_at: T0.toISOString() }), { leave: ['gw1', 'c1', 'c2'] });
      s.sch.resources.mockResolvedValue([]);
      tagged(s, over);
      const d = await s.run();
      expect(s.tgw.deleteGateway).not.toHaveBeenCalled();
      expect(s.tgw.deleteConnection).not.toHaveBeenCalled();
      expect(d.state).toBe('removed');
      const name = 'name' in over ? over.name : 'my-join';
      expect(d.note).toBe(`A Transit Gateway ${name} carries this build's tag but was not made by it; it was left alone.`);
    });
  }

  it('a tag search that fails after a finished destroy is not taken as nothing left: no finish, then a failure after 15 minutes', async () => {
    const s = await setup(base());
    const findByTag = vi.fn(async () => { throw new Error('search down'); });
    Object.assign(s.tgw, { findByTag });
    const early = await s.run(5);
    expect(early.state).toBe('removing');
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
    const d = await s.run(30);
    expect(d.state).toBe('remove_failed');
    expect(d.error).toBe('Could not confirm the Transit Gateway was removed; check aa-deploy for gateway aa-dep1.');
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
  });

  it('a tag search that fails for a while and then answers lets the removal finish', async () => {
    const s = await setup(base());
    let fails = 3;
    Object.assign(s.tgw, { findByTag: vi.fn(async () => { if (fails-- > 0) throw new Error('search down'); return []; }) });
    const d = await s.run();
    expect(d.state).toBe('removed');
  });

  it('a gateway that cannot be deleted ends in remove_failed with its id', async () => {
    const s = await setup(base(), { leave: ['gw1'] });
    s.tgw.deleteGateway.mockImplementation(async () => undefined);
    const d = await s.run();
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('gw1');
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
  });
});

describe('start of a custom removal', () => {
  it('a deployed custom build goes to removing and the steps take over', async () => {
    const s = await setup(base('deployed'));
    const r = await startRemove(s.svc, card1(), async () => undefined);
    expect(r).toMatchObject({ ok: true });
    const d = await s.stored();
    expect(d.state).toBe('removing');
    expect(d.custom!.removal).toBeDefined();
    const done = await s.run();
    expect(done.state).toBe('removed');
  });

  it('a failed build can be removed too', async () => {
    const s = await setup(base('deploy_failed'));
    expect(await startRemove(s.svc, card1(), async () => undefined)).toMatchObject({ ok: true });
    expect((await s.stored()).state).toBe('removing');
  });

  it('a build that is validating is refused', async () => {
    const s = await setup(base('validating'));
    expect(await startRemove(s.svc, card1(), async () => undefined)).toMatchObject({ ok: false });
    expect((await s.stored()).state).toBe('validating');
  });
});

const planned = (state: Deployment['state'], over: Partial<NonNullable<Deployment['custom']>> = {}): Deployment => {
  const { approved: _a, ...d } = base(state, { approved_plan: undefined, vpc_before: undefined, ledger: [], ...over });
  return d as Deployment;
};

describe('discarding a planned custom build', () => {
  for (const state of ['validated', 'validation_failed'] as const) {
    it(`from ${state}: no destroy, the workspace is deleted, removed`, async () => {
      const s = await setup(planned(state));
      expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 1 }), async () => undefined)).toMatchObject({ ok: true });
      const d = await s.run();
      expect(s.sch.destroy).not.toHaveBeenCalled();
      expect(s.sch.deleteWorkspace).toHaveBeenCalledWith('ws1');
      expect(d.state).toBe('removed');
    });
  }

  it('from validating with a plan job running: waits, then deletes the workspace', async () => {
    let free = false;
    const s = await setup(planned('validating', { job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { busy: () => (free ? undefined : 'plan1'), status: { plan1: 'running' } });
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 1 }), async () => undefined)).toMatchObject({ ok: true });
    for (let i = 0; i < 3; i++) {
      await s.step();
      s.clock.t = new Date(s.clock.t.getTime() + 60_000);
    }
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
    free = true;
    s.status.plan1 = 'done';
    const d = await s.run();
    expect(s.sch.destroy).not.toHaveBeenCalled();
    expect(d.state).toBe('removed');
  });

  it('a build that was ever applied is never discarded without a destroy', async () => {
    const s = await setup(planned('validated', { applied_once: true }));
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 1 }), async () => undefined)).toMatchObject({ ok: true });
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('removed');
  });

  it('a plan job that never ends is waited for only until its deadline: once the workspace is free it is deleted', async () => {
    let free = false;
    const s = await setup(planned('validating', { job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { busy: () => (free ? undefined : 'plan1'), status: { plan1: 'running' } });
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 1 }), async () => undefined)).toMatchObject({ ok: true });
    for (let i = 0; i < 31; i++) {
      await s.step();
      s.clock.t = new Date(s.clock.t.getTime() + 60_000);
    }
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
    free = true;
    const d = await s.run();
    expect(s.sch.deleteWorkspace).toHaveBeenCalledWith('ws1');
    expect(d.state).toBe('removed');
  });

  it('a plan job that keeps the workspace busy past its deadline ends remove_failed naming the workspace', async () => {
    const s = await setup(planned('validating', { job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { busy: () => 'plan1', status: { plan1: 'running' } });
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 1 }), async () => undefined)).toMatchObject({ ok: true });
    const d = await s.run(60);
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('ws1');
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
    expect(s.sch.destroy).not.toHaveBeenCalled();
  });

  it('removing an applied build waits on a plan job past the discard deadline, and goes on when it ends', async () => {
    let free = false;
    const s = await setup(base('removing', { job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { busy: () => (free ? undefined : 'plan1'), status: { plan1: 'running' } });
    for (let i = 0; i < 45; i++) {
      await s.step();
      s.clock.t = new Date(s.clock.t.getTime() + 60_000);
    }
    expect((await s.stored()).state).toBe('removing');
    expect(s.sch.destroy).not.toHaveBeenCalled();
    free = true;
    s.status.plan1 = 'done';
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('removed');
  });

  it('removing an applied build whose job never ends fails naming what is recorded, and says not to delete the workspace by hand', async () => {
    const s = await setup(base('removing', { job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { busy: () => 'plan1', status: { plan1: 'running' } });
    const d = await s.run(200);
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('gw1');
    expect(d.error).toContain('c1');
    expect(d.error).toMatch(/do not delete the workspace ws1 by hand/i);
    expect(s.sch.destroy).not.toHaveBeenCalled();
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
  });

  it('a stuck apply whose workspace now lists the gateway reports the gateway as still recorded', async () => {
    const s = await setup(base('removing', { ledger: [], job: { id: 'apply1', kind: 'apply', started: T0.toISOString() } }), { busy: () => 'apply1', status: { apply1: 'running' } });
    const d = await s.run(200);
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('gw1');
    expect(d.error).not.toContain('nothing yet');
    expect(d.error).toMatch(/may still be creating resources/i);
    expect(s.sch.destroy).not.toHaveBeenCalled();
  });

  it('a job the app did not start keeps a removal waiting for 119 minutes, then fails it naming the job', async () => {
    const s = await setup(base('removing'), { busy: () => 'other1' });
    await s.step();
    s.clock.t = new Date(T0.getTime() + 119 * 60_000);
    expect((await s.step()).state).toBe('removing');
    s.clock.t = new Date(T0.getTime() + 121 * 60_000);
    const d = await s.step();
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('The workspace ws1 has been busy with a job the app did not start (other1) for 120 minutes, so the build could not be undone. Still recorded:');
    expect(d.error).toContain('gw1');
    expect(s.sch.destroy).not.toHaveBeenCalled();
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
  });

  it('the unknown-job clock is cleared when the workspace is free', async () => {
    let free = false;
    const s = await setup(base('removing'), { busy: () => (free ? undefined : 'other1') });
    await s.step();
    expect((await s.stored()).custom!.unknown_busy_since).toBe(T0.toISOString());
    free = true;
    s.clock.t = new Date(T0.getTime() + 5 * 60_000);
    await s.step();
    expect((await s.stored()).custom!.unknown_busy_since).toBeUndefined();
  });

  it('a planned build that was approved is refused', async () => {
    const s = await setup({ ...planned('validated'), approved: base().approved });
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 1 }), async () => undefined)).toMatchObject({ ok: false });
  });
});

describe('removal edge cases', () => {
  it('a workspace that cannot be deleted for 10 minutes ends remove_failed naming the workspace', async () => {
    const s = await setup(base(), { deleteWorkspaceFails: true });
    const d = await s.run(40);
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('ws1');
  });

  it('a ledger read that fails after a job ended keeps the job and tries again', async () => {
    const s = await setup(base('removing', { job: { id: 'apply1', kind: 'apply', started: T0.toISOString() } }), { status: { apply1: 'done' } });
    s.sch.resources.mockRejectedValueOnce(new SchematicsError(500, 'down'));
    const d1 = await s.step();
    expect(d1.custom!.job).toMatchObject({ id: 'apply1' });
    const d = await s.run();
    expect(d.state).toBe('removed');
  });

  it('a step that wrote over the record while the removal was saved: the decision is made again from what is stored', async () => {
    let hit = false;
    let s!: Awaited<ReturnType<typeof setup>>;
    s = await setup(base('deployed'), {
      settle: async () => {
        if (hit) return;
        hit = true;
        const cur = await s.stored();
        await s.store.putDeployment({ ...cur, state: 'deployed', custom: { ...cur.custom!, ledger: cur.custom!.ledger.slice(0, 2), removal: undefined } });
      },
    });
    expect(await startRemove(s.svc, card1(), async () => undefined)).toMatchObject({ ok: true });
    expect((await s.stored()).state).toBe('removing');
  });

  it('a write that moved the build to a state that cannot be removed refuses safely', async () => {
    let hit = false;
    let s!: Awaited<ReturnType<typeof setup>>;
    s = await setup(base('deployed'), {
      settle: async () => {
        if (hit) return;
        hit = true;
        const cur = await s.stored();
        await s.store.putDeployment({ ...cur, state: 'validating' });
      },
    });
    expect(await startRemove(s.svc, card1(), async () => undefined)).toMatchObject({ ok: false });
    expect((await s.stored()).state).toBe('validating');
  });
});

describe('cards and the nothing-was-applied shortcut', () => {
  it('a discard card from an older config version is refused', async () => {
    const s = await setup(planned('validated'));
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 0 }), async () => undefined)).toMatchObject({ ok: false });
    expect((await s.stored()).state).toBe('validated');
  });

  it('a validating build is refused unless the card names its config version', async () => {
    const s = await setup(planned('validating', { job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }));
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 7 }), async () => undefined)).toMatchObject({ ok: false });
    expect((await s.stored()).state).toBe('validating');
  });

  it('a removal card made for a deployed build cannot discard a re-planned one', async () => {
    const s = await setup(planned('validated'));
    expect(await startRemove(s.svc, card1(), async () => undefined)).toMatchObject({ ok: false });
    expect((await s.stored()).state).toBe('validated');
  });

  it('a discard card cannot remove a deployed build', async () => {
    const s = await setup(base('deployed'));
    expect(await startRemove(s.svc, card1('d1', { planned: true, config_version: 1 }), async () => undefined)).toMatchObject({ ok: false });
    expect(s.sch.destroy).not.toHaveBeenCalled();
  });

  it('a failed build with an empty ledger still reads the workspace and runs the destroy', async () => {
    const s = await setup(base('deploy_failed', { ledger: [] }));
    expect(await startRemove(s.svc, card1(), async () => undefined)).toMatchObject({ ok: true });
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('removed');
  });

  it('a ledger read that keeps failing after an apply ends remove_failed after 10 minutes', async () => {
    const s = await setup(base('removing', { job: { id: 'apply1', kind: 'apply', started: T0.toISOString() } }), { status: { apply1: 'done' } });
    s.sch.resources.mockRejectedValue(new SchematicsError(500, 'down'));
    const d = await s.run(30);
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('IBM Cloud');
    expect(s.sch.destroy).not.toHaveBeenCalled();
  });

  it('a discard waits while a re-plan holds the lease, then goes on', async () => {
    const lease = { owner: 'other:plan:1', until: new Date(T0.getTime() + 5 * 60_000).toISOString() };
    const s = await setup(planned('removing', { lease, removal: { planned: true } }));
    for (let i = 0; i < 3; i++) {
      await s.step();
      s.clock.t = new Date(s.clock.t.getTime() + 60_000);
    }
    expect(s.sch.deleteWorkspace).not.toHaveBeenCalled();
    const d = await s.run();
    expect(d.state).toBe('removed');
  });
});
