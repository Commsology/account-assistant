import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RETRY_NOTE } from '../deploy/cluster/steps.js';
import { stepCustom } from '../deploy/custom/steps.js';
import { readPlan } from '../deploy/custom/planread.js';
import { SchematicsError } from '../deploy/custom/schematics.js';
import { inflight } from '../deploy/inflight.js';
import { DeployService } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';
import { createMemoryStore } from '../store/memory.js';

const LOG = (f: string) => readFileSync(join(__dirname, 'fixtures/schematics', f), 'utf8');
const T0 = new Date('2026-11-04T10:00:00.000Z');
const VPC_A = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-1111aaaa-2222-3333-4444-555566667777';
const VPC_B = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-8888bbbb-9999-0000-1111-222233334444';
const card = readPlan(LOG('plan-tgw-create.log'), 'plan0', T0.toISOString());

const base = (over: Partial<Deployment['custom']> = {}, top: Partial<Deployment> = {}): Deployment => ({
  id: 'd1', iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'pattern:transit-gateway', flavor: 'vpc-join', locator: '', name: 'My Join', region: 'eu-de', resource_group: 'aa-deploy',
  inputs: { name: 'My Join' }, state: 'deploying', engine: 'custom', config_version: 1, approved: { sdd_version: 1, time: '2026-11-04T09:55:00.000Z', model: 'claude' },
  custom: {
    kind: 'transit-gateway', files: { 'transit-gateway.tf.json': { resource: { ibm_tg_gateway: { this: {} } } } }, files_versions: [], outside: [], routing: 'local',
    vpcs: [{ crn: VPC_A, name: 'a', region: 'eu-de', resource_group: 'aa-deploy' }, { crn: VPC_B, name: 'b', region: 'eu-de', resource_group: 'aa-deploy' }],
    workspace_id: 'ws1', template_id: 'tpl1', last_plan: card, ledger: [], attempts: [], ...over,
  },
  ...top,
});

const resources = [
  { type: 'ibm_tg_gateway', id: 'gw1', crn: 'crn:gw1', name: 'this' },
  { type: 'ibm_tg_connection', id: 'gw1/c1', name: 'vpc' },
  { type: 'ibm_tg_connection', id: 'gw1/c2', name: 'vpc' },
];

async function setup(d: Deployment, o: { now?: { t: Date }; log?: string; job?: () => Promise<{ status: string }>; busy?: string } = {}) {
  const store = createMemoryStore();
  await store.putDeployment(d);
  const clock = o.now ?? { t: T0 };
  const sch = {
    upload: vi.fn(async () => undefined),
    jobs: vi.fn(async () => [] as { id: string; kind: string; at: string }[]),
    setVariables: vi.fn(async () => undefined),
    plan: vi.fn(async () => ({ job_id: 'plan1' })),
    apply: vi.fn(async () => ({ job_id: 'apply1' })),
    destroy: vi.fn(async () => ({ job_id: 'destroy1' })),
    busy: vi.fn(async () => o.busy as string | undefined),
    job: vi.fn(o.job ?? (async () => ({ status: 'done' }))),
    log: vi.fn(async () => o.log ?? LOG('plan-tgw-create.log')),
    resources: vi.fn(async () => resources),
  };
  const tgw = {
    get: vi.fn(async () => ({ id: 'gw1', name: 'my-join', crn: 'crn:gw1', status: 'available', location: 'eu-de', global: false })),
    connections: vi.fn(async () => [{ id: 'c1', name: 'aa-d1-0', network_type: 'vpc', network_id: VPC_A, status: 'attached' }, { id: 'c2', name: 'aa-d1-1', network_type: 'vpc', network_id: VPC_B, status: 'attached' }]),
  };
  const vpc = { describe: vi.fn(async (_r: string, id: string) => ({ name: `n-${id.slice(0, 8)}`, status: 'available', addressPrefixes: ['10.2.0.0/16', '10.1.0.0/16'], routingTables: 1 })) };
  const make = (owner: string) => new DeployService({ appAccount: 'acct', 
    projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store,
    schematics: sch as never, tgw: tgw as never, vpc: vpc as never, platform: { groupId: vi.fn(async () => 'rg-id') } as never, fetch: (async () => new Response('', { status: 404 })) as never,
    corpus: { ready: async () => undefined, get: () => undefined }, now: () => clock.t, leaseOwner: owner, stepSettle: async () => undefined,
  });
  const svc = make('copy-a');
  const stored = async () => (await store.getDeployment('u1', 'd1'))!;
  return { svc, make, sch, tgw, vpc, store, stored, clock, step: (s = svc) => stepCustom(s, 'u1', 'd1') };
}

describe('re-plan before apply', () => {
  it('sets the variables again, then starts a plan job and records it', async () => {
    const s = await setup(base());
    const d = await s.step();
    expect(s.sch.setVariables).toHaveBeenCalledExactlyOnceWith('ws1', 'tpl1', {
      resource_group_id: 'rg-id', deployment_tag: 'aa-deployment:d1', vpc_crns: JSON.stringify([VPC_A, VPC_B]), global: 'false', name: 'my-join',
    }, expect.any(Object));
    expect(s.sch.plan).toHaveBeenCalledExactlyOnceWith('ws1');
    expect(s.sch.setVariables.mock.invocationCallOrder[0]).toBeLessThan(s.sch.plan.mock.invocationCallOrder[0]);
    // The workspace holds exactly the stored, checked files when the compare plan runs.
    expect(s.sch.upload).toHaveBeenCalledExactlyOnceWith('ws1', 'tpl1', { 'transit-gateway.tf.json': { resource: { ibm_tg_gateway: { this: {} } } } });
    expect(s.sch.upload.mock.invocationCallOrder[0]).toBeLessThan(s.sch.plan.mock.invocationCallOrder[0]);
    expect(d.custom!.job).toEqual({ id: 'plan1', kind: 'plan', started: T0.toISOString() });
    expect((await s.stored()).custom!.job!.id).toBe('plan1');
    expect(s.sch.apply).not.toHaveBeenCalled();
  });

  it('a plan equal to the card records the approved plan and the VPC snapshot, and starts no apply in the same pass', async () => {
    const s = await setup(base({ job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }));
    const d = await s.step();
    expect(d.custom!.approved_plan).toEqual(card);
    expect(d.custom!.job).toBeUndefined();
    expect(Object.keys(d.custom!.vpc_before!)).toEqual([VPC_A, VPC_B]);
    expect(JSON.parse(d.custom!.vpc_before![VPC_A])).toEqual({ address_prefixes: ['10.1.0.0/16', '10.2.0.0/16'], name: 'n-r010-111', routing_tables: 1, status: 'available' });
    expect(Object.keys(JSON.parse(d.custom!.vpc_before![VPC_A]))).toEqual(['address_prefixes', 'name', 'routing_tables', 'status']);
    expect(s.vpc.describe).toHaveBeenCalledWith('eu-de', 'r010-1111aaaa-2222-3333-4444-555566667777');
    expect(s.sch.apply).not.toHaveBeenCalled();
  });

  it('a re-plan that adds a resource fails the build with the differences and no apply', async () => {
    const s = await setup(base({ job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { log: LOG('plan-tgw-three-connections.log') });
    const d = await s.step();
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toMatch(/^The plan changed after you approved it: .*is in the new plan \(create\) but was not in the approved plan.*\. Nothing was built\.$/s);
    expect(d.error).not.toMatch(/\.\./);
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect((await s.stored()).state).toBe('deploy_failed');
  });

  it('a joined VPC changed between the card and the apply fails the build with no apply', async () => {
    const s = await setup(base({ job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { log: LOG('plan-tgw-other-network.log') });
    const d = await s.step();
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toMatch(/^The plan changed after you approved it: .*network_id.*\. Nothing was built\.$/s);
    expect(s.sch.apply).not.toHaveBeenCalled();
  });

  it('a plan job that fails, or is still unknown after 30 minutes, fails the build and builds nothing', async () => {
    const failed = await setup(base({ job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { job: async () => ({ status: 'failed' }) });
    expect((await failed.step()).error).toMatch(/^The plan failed after you approved it, so nothing was built\./);
    const early = await setup(base({ job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }), { job: async () => ({ status: 'queued' }) });
    expect((await early.step()).state).toBe('deploying');
    const late = await setup(base({ job: { id: 'plan1', kind: 'plan', started: '2026-11-04T09:29:00.000Z' } }), { job: async () => { throw new Error('boom'); } });
    const d = await late.step();
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toMatch(/30 minutes.*Nothing was built/);
    expect(late.sch.apply).not.toHaveBeenCalled();
  });
});

describe('applying', () => {
  const approved = (over: Partial<Deployment['custom']> = {}) => base({ approved_plan: card, vpc_before: {}, ...over });

  it('starts the apply once the plan is approved and records the job', async () => {
    const s = await setup(approved());
    const d = await s.step();
    expect(s.sch.apply).toHaveBeenCalledExactlyOnceWith('ws1');
    expect(d.custom!.job).toEqual({ id: 'apply1', kind: 'apply', started: T0.toISOString() });
  });

  it('happy path: plan, apply, then deployed with 3 ledger items and the built mark', async () => {
    const s = await setup(base({ job: { id: 'plan1', kind: 'plan', started: T0.toISOString() } }));
    await s.step();
    await s.step();
    s.sch.job.mockResolvedValueOnce({ status: 'running' });
    const running = await s.step();
    expect(running.state).toBe('deploying');
    expect(running.custom!.ledger).toHaveLength(3);
    const d = await s.step();
    expect(s.sch.plan).not.toHaveBeenCalled();
    expect(s.sch.apply).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('deployed');
    expect(d.custom!.job).toBeUndefined();
    expect(d.custom!.ledger).toHaveLength(3);
    expect(d.custom!.ledger.find((l) => l.type === 'ibm_tg_gateway')).toMatchObject({ id: 'gw1', name: 'my-join', crn: 'crn:gw1' });
    const conns = d.custom!.ledger.filter((l) => l.type === 'ibm_tg_connection');
    expect(conns.map((c) => [c.id, c.crn])).toEqual([['c1', VPC_A], ['c2', VPC_B]]);
    expect(d.as_built).toHaveLength(1);
    expect(await s.store.listEntryMarks()).toEqual([expect.objectContaining({ entry_id: 'pattern:transit-gateway', deployment_id: 'd1' })]);
  });

  it('while the apply runs, resources are added to the ledger and never dropped', async () => {
    const s = await setup(approved({ job: { id: 'apply1', kind: 'apply', started: T0.toISOString() }, ledger: [{ type: 'ibm_tg_gateway', id: 'old', name: 'kept', seen_at: 't' }] }), { job: async () => ({ status: 'running' }) });
    const d = await s.step();
    expect(d.state).toBe('deploying');
    expect(d.custom!.ledger.map((l) => l.id)).toEqual(['old', 'gw1', 'c1', 'c2']);
  });

  it('after a restart (new service, same store) a running apply is only followed: no second apply, ledger filled', async () => {
    const s = await setup(approved({ job: { id: 'apply1', kind: 'apply', started: T0.toISOString() } }), { job: async () => ({ status: 'running' }), busy: 'apply1' });
    const fresh = s.make('copy-b');
    const d = await s.step(fresh);
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(s.sch.plan).not.toHaveBeenCalled();
    expect(s.sch.setVariables).not.toHaveBeenCalled();
    expect(d.custom!.job!.id).toBe('apply1');
    expect(d.custom!.ledger).toHaveLength(3);
  });

  it('an apply requested but not recorded adopts the job running on the workspace, and never sends another', async () => {
    const s = await setup(approved({ apply_requested: { at: T0.toISOString(), plan_job_id: card.job_id } }), { busy: 'lost1', job: async () => ({ status: 'running' }) });
    const d = await s.step();
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(d.custom!.job).toEqual({ id: 'lost1', kind: 'apply', started: T0.toISOString() });
  });

  it('a job running on the workspace that this build did not record is waited for, never adopted as a plan or started over', async () => {
    const p = await setup(base(), { busy: 'lost2' });
    const d = await p.step();
    expect(d.custom!.job).toBeUndefined();
    expect(p.sch.plan).not.toHaveBeenCalled();
    expect(p.sch.upload).not.toHaveBeenCalled();
    const a = await setup(approved(), { busy: 'lost3' });
    expect((await a.step()).custom!.job).toBeUndefined();
    expect(a.sch.apply).not.toHaveBeenCalled();
  });

  it('saves the apply_requested marker before the apply is sent', async () => {
    const s = await setup(approved());
    let seen: unknown;
    let once: unknown;
    s.sch.apply.mockImplementationOnce(async () => { const c = (await s.stored()).custom!; seen = c.apply_requested; once = c.applied_once; return { job_id: 'apply1' }; });
    await s.step();
    expect(seen).toEqual({ at: T0.toISOString(), plan_job_id: card.job_id });
    expect(once).toBe(true);
    expect((await s.stored()).custom!.apply_requested).toBeDefined();
  });

  it('with the marker and no job, a lost answer is found in the workspace history and adopted: the apply is not resent', async () => {
    const s = await setup(approved());
    s.sch.apply.mockRejectedValueOnce(new SchematicsError(0, 'IBM Cloud Schematics could not be reached.'));
    const r = await s.step();
    expect(r).toMatchObject({ state: 'deploying', note: RETRY_NOTE });
    expect(r.custom!.apply_requested).toBeDefined();
    s.sch.jobs.mockResolvedValue([{ id: 'old-plan', kind: 'plan', at: T0.toISOString() }, { id: 'older-apply', kind: 'apply', at: '2026-11-04T09:00:00.000Z' }, { id: 'apply9', kind: 'apply', at: '2026-11-04T10:00:30.000Z' }]);
    s.clock.t = new Date(T0.getTime() + 60_000);
    const d = await s.step();
    expect(s.sch.apply).toHaveBeenCalledTimes(1);
    expect(d.custom!.job).toMatchObject({ id: 'apply9', kind: 'apply' });
  });

  it('with the marker, no job and nothing in the history after 10 minutes, the build is failed and the apply is never resent', async () => {
    const s = await setup(approved({ apply_requested: { at: T0.toISOString(), plan_job_id: card.job_id } }));
    s.clock.t = new Date(T0.getTime() + 9 * 60_000);
    expect((await s.step()).state).toBe('deploying');
    s.clock.t = new Date(T0.getTime() + 10 * 60_000);
    s.sch.resources.mockResolvedValue([]);
    // The failure starts the undo; the apply was asked for, so the destroy is sent even though the workspace holds nothing.
    expect((await s.step()).state).toBe('deploying');
    let d = await s.step();
    for (let i = 11; i < 15 && d.state === 'deploying'; i++) {
      s.clock.t = new Date(T0.getTime() + i * 60_000);
      d = await s.step();
    }
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toMatch(/apply/i);
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
  });

  it('a 409 with a job that started at or after the marker adopts it, and is never a failure', async () => {
    const s = await setup(approved());
    s.sch.apply.mockRejectedValueOnce(new SchematicsError(409, 'IBM Cloud Schematics failed with status 409: workspace is locked'));
    s.sch.busy.mockResolvedValueOnce(undefined).mockResolvedValueOnce('job-409');
    s.sch.jobs.mockResolvedValue([{ id: 'job-409', kind: 'apply', at: T0.toISOString() }]);
    const d = await s.step();
    expect(d.state).toBe('deploying');
    expect(d.custom!.job).toEqual({ id: 'job-409', kind: 'apply', started: T0.toISOString() });
  });

  it('a 409 with a busy job dated within the clock slack before the marker is still ours: adopted, no second ask', async () => {
    const s = await setup(approved());
    s.sch.apply.mockRejectedValueOnce(new SchematicsError(409, 'locked'));
    s.sch.busy.mockResolvedValueOnce(undefined).mockResolvedValueOnce('skewed');
    s.sch.jobs.mockResolvedValue([{ id: 'skewed', kind: 'apply', at: '2026-11-04T09:58:30.000Z' }]);
    const d = await s.step();
    expect(d.custom!.job!.id).toBe('skewed');
    expect(d.custom!.apply_refusals).toBeUndefined();
    expect(s.sch.apply).toHaveBeenCalledTimes(1);
  });

  it('a 409 with nothing running means nothing was sent: the marker is cleared and the next pass sends the apply again', async () => {
    const s = await setup(approved());
    s.sch.apply.mockRejectedValueOnce(new SchematicsError(409, 'locked'));
    const d = await s.step();
    expect(d.state).toBe('deploying');
    expect(d.custom!.apply_requested).toBeUndefined();
    expect(d.custom!.apply_refusals).toBe(1);
    const again = await s.step();
    expect(s.sch.apply).toHaveBeenCalledTimes(2);
    expect(again.custom!.job!.id).toBe('apply1');
    expect(again.custom!.apply_requested).toBeDefined();
  });

  it('the third 409 fails the build with a plain reason', async () => {
    const s = await setup(approved({ apply_refusals: 2 }));
    s.sch.apply.mockRejectedValueOnce(new SchematicsError(409, 'locked'));
    s.sch.resources.mockResolvedValue([]);
    let d = await s.step();
    for (let i = 1; i < 6 && d.state === 'deploying'; i++) {
      s.clock.t = new Date(T0.getTime() + i * 60_000);
      d = await s.step();
    }
    expect(d.state).toBe('deploy_failed');
    // The apply was asked for, so the destroy is sent even though nothing is listed.
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.error).toBe('Building failed: Schematics kept refusing the build. Tried 0 fixes. Nothing had been built.');
  });

  it('a 409 with a job that started before the marker is not ours: not adopted, the build waits, then asks again', async () => {
    const s = await setup(approved());
    s.sch.apply.mockRejectedValueOnce(new SchematicsError(409, 'locked'));
    s.sch.busy.mockResolvedValueOnce(undefined).mockResolvedValueOnce('foreign');
    s.sch.jobs.mockResolvedValue([{ id: 'foreign', kind: 'apply', at: '2026-11-04T09:57:00.000Z' }]);
    const d = await s.step();
    expect(d.custom!.job).toBeUndefined();
    expect(d.custom!.apply_requested).toBeUndefined();
    s.sch.busy.mockResolvedValue('foreign');
    await s.step();
    expect(s.sch.apply).toHaveBeenCalledTimes(1);
    s.sch.busy.mockResolvedValue(undefined);
    expect((await s.step()).custom!.job!.id).toBe('apply1');
    expect(s.sch.apply).toHaveBeenCalledTimes(2);
  });

  it('the history lookup accepts an apply up to 2 minutes before the marker time, not 3', async () => {
    const marker = { at: T0.toISOString(), plan_job_id: card.job_id };
    const near = await setup(approved({ apply_requested: marker }));
    near.sch.jobs.mockResolvedValue([{ id: 'skewed', kind: 'apply', at: '2026-11-04T09:58:30.000Z' }]);
    expect((await near.step()).custom!.job!.id).toBe('skewed');
    const far = await setup(approved({ apply_requested: marker }));
    far.sch.jobs.mockResolvedValue([{ id: 'old', kind: 'apply', at: '2026-11-04T09:56:30.000Z' }]);
    expect((await far.step()).custom!.job).toBeUndefined();
  });

  it('a refused apply start fails the build', async () => {
    const s = await setup(approved());
    s.sch.apply.mockRejectedValueOnce(new SchematicsError(403, 'IBM Cloud Schematics failed with status 403.'));
    s.sch.resources.mockResolvedValue([]);
    let d = await s.step();
    for (let i = 1; i < 6 && d.state === 'deploying'; i++) {
      s.clock.t = new Date(T0.getTime() + i * 60_000);
      d = await s.step();
    }
    expect(d.state).toBe('deploy_failed');
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.error).toMatch(/403/);
  });

  it('a poll pass does not overwrite a job another copy recorded meanwhile', async () => {
    const s = await setup(approved({ job: { id: 'apply1', kind: 'apply', started: T0.toISOString() } }));
    s.sch.job.mockImplementationOnce(async () => {
      const cur = await s.stored();
      await s.store.putDeployment({ ...cur, custom: { ...cur.custom!, job: { id: 'other', kind: 'apply', started: T0.toISOString() } } });
      return { status: 'running' };
    });
    await s.step();
    expect((await s.stored()).custom!.job!.id).toBe('other');
  });
});

describe('refresh', () => {
  it('steps a deploying custom build and leaves other states alone', async () => {
    const s = await setup(base());
    expect((await s.svc.refresh('u1', 'd1')).custom!.job?.kind).toBe('plan');
    const done = await setup(base({}, { state: 'deployed' }));
    await done.svc.refresh('u1', 'd1');
    expect(done.sch.busy).not.toHaveBeenCalled();
  });
});

describe('leases', () => {
  it('holds the lease from the compare plan until the apply is sent, so another copy does nothing', async () => {
    const s = await setup(base());
    await s.step();
    expect((await s.stored()).custom!.lease?.owner).toBe('copy-a');
    const other = s.make('copy-b');
    s.sch.job.mockResolvedValue({ status: 'done' });
    const d = await s.step(other);
    expect(s.sch.upload).toHaveBeenCalledTimes(1);
    expect(s.sch.plan).toHaveBeenCalledTimes(1);
    expect(d.custom!.approved_plan).toBeUndefined();
    await s.step();
    await s.step();
    expect((await s.stored()).custom!.job!.kind).toBe('apply');
    expect((await s.stored()).custom!.lease).toBeUndefined();
  });
  it('a re-plan holding the lease makes the step do nothing', async () => {
    const s = await setup(base({ lease: { owner: 'copy-b:plan:1', until: '2026-11-04T10:03:00.000Z' } }));
    await s.step();
    for (const fn of [s.sch.busy, s.sch.upload, s.sch.setVariables, s.sch.plan, s.sch.apply]) expect(fn).not.toHaveBeenCalled();
  });
  it('writes nothing when another copy holds the lease', async () => {
    const s = await setup(base({ lease: { owner: 'copy-b', until: '2026-11-04T10:03:00.000Z' } }));
    const d = await s.step();
    expect(s.sch.plan).not.toHaveBeenCalled();
    expect(d.custom!.job).toBeUndefined();
  });
  it('does not step a build that is not deploying, and the stepper guard skips a second run at once', async () => {
    const s = await setup(base({}, { state: 'deployed' }));
    await s.step();
    expect(s.sch.busy).not.toHaveBeenCalled();
    const t = await setup(base());
    inflight.add('u1/d1');
    await t.step();
    inflight.delete('u1/d1');
    expect(t.sch.busy).not.toHaveBeenCalled();
  });
});
