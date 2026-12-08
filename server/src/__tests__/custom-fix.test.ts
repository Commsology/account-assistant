import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUTSIDE_GROUP } from '../deploy/fence.js';
import { describe, expect, it, vi } from 'vitest';
import { createFaults } from '../deploy/custom/faults.js';
import { claudeCall, modelFixer, ruleFixer, type Fixer } from '../deploy/custom/fix.js';
import { readPlan } from '../deploy/custom/planread.js';
import { SchematicsError } from '../deploy/custom/schematics.js';
import { stepCustom } from '../deploy/custom/steps.js';
import { checkTerraform } from '../deploy/custom/tfcheck.js';
import { DeployService } from '../deploy/service.js';
import type { Deployment, TfFiles } from '../deploy/types.js';
import { createMemoryStore } from '../store/memory.js';

const LOG = (f: string) => readFileSync(join(__dirname, 'fixtures/schematics', f), 'utf8');
const T0 = new Date('2026-11-04T10:00:00.000Z');
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
const VPC_A = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-1111aaaa-2222-3333-4444-555566667777';
const VPC_B = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-8888bbbb-9999-0000-1111-222233334444';
const card = readPlan(LOG('plan-tgw-create.log'), 'plan0', T0.toISOString());
const pattern = (): TfFiles => ({ 'main.tf.json': JSON.parse(readFileSync(join(__dirname, '../../../corpus/curated/terraform/transit-gateway.tf.json'), 'utf8')) });
const E503 = 'Error: 503 Service Unavailable. Temporary failure, try again.';
const E_PLAIN = 'Error: the network id is not valid';
const FAILED = `The Schematics apply failed:\n${E_PLAIN}`;

const ledger = [
  { type: 'ibm_tg_gateway', id: 'gw1', crn: 'crn:gw1', name: 'aa-dep1', seen_at: 't' },
  { type: 'ibm_tg_connection', id: 'c1', crn: VPC_A, name: 'aa-d1-0', seen_at: 't' },
  { type: 'ibm_tg_connection', id: 'c2', crn: VPC_B, name: 'aa-d1-1', seen_at: 't' },
];

const base = (over: Partial<NonNullable<Deployment['custom']>> = {}): Deployment => ({
  id: 'd1', iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'pattern:transit-gateway', flavor: 'vpc-join', locator: '', name: 'My Join', region: 'eu-de', resource_group: 'aa-deploy',
  inputs: { name: 'My Join' }, state: 'deploying', engine: 'custom', config_version: 1, approved: { sdd_version: 1, time: '2026-11-04T09:55:00.000Z', model: 'claude' },
  custom: {
    kind: 'transit-gateway', files: pattern(), files_versions: [], outside: [], routing: 'local',
    vpcs: [{ crn: VPC_A, name: 'a', region: 'eu-de', resource_group: 'aa-deploy' }, { crn: VPC_B, name: 'b', region: 'eu-de', resource_group: 'aa-deploy' }],
    workspace_id: 'ws1', template_id: 'tpl1', last_plan: card, approved_plan: card, vpc_before: {}, ledger: [], attempts: [],
    apply_requested: { at: T0.toISOString(), plan_job_id: 'plan0' }, job: { id: 'apply1', kind: 'apply', started: T0.toISOString() }, ...over,
  },
});

type Opts = { fixer?: Fixer; status?: Record<string, 'running' | 'done' | 'failed'>; errors?: Record<string, string>; planLog?: string; busy?: () => string | undefined; stuckGateway?: boolean; faults?: ReturnType<typeof createFaults>; /** What the workspace holds until a fix's apply is sent. */
  workspace?: { type: string; id: string; name: string; crn?: string }[] };

async function setup(d: Deployment, o: Opts = {}) {
  const store = createMemoryStore();
  await store.putDeployment(d);
  const clock = { t: T0 };
  const status: Record<string, 'running' | 'done' | 'failed'> = { apply1: 'failed', ...o.status };
  const errors: Record<string, string> = { apply1: E_PLAIN, ...o.errors };
  let applies = 1;
  let plans = 0;
  const sch = {
    upload: vi.fn(async () => undefined),
    setVariables: vi.fn(async () => undefined),
    plan: vi.fn(async () => ({ job_id: `fixplan${++plans}` })),
    apply: vi.fn(async () => ({ job_id: `apply${++applies}` })),
    destroy: vi.fn(async () => ({ job_id: 'destroy1' })),
    busy: vi.fn(async () => (o.busy ? o.busy() : undefined)),
    jobs: vi.fn(async () => [] as { id: string; kind: string; at: string }[]),
    job: vi.fn(async (id: string) => ({ status: status[id] ?? 'done' })),
    log: vi.fn(async () => o.planLog ?? LOG('plan-tgw-create.log')),
    resources: vi.fn(async () => (o.workspace && applies === 1 ? o.workspace : [{ type: 'ibm_tg_gateway', id: 'gw1', crn: 'crn:gw1', name: 'this' }, { type: 'ibm_tg_connection', id: 'gw1/c1', name: 'vpc' }, { type: 'ibm_tg_connection', id: 'gw1/c2', name: 'vpc' }])),
  };
  const gone = new Set<string>();
  const calls: string[] = [];
  const tgw = {
    get: vi.fn(async (id: string) => (gone.has(id) ? undefined : { id, name: 'aa-dep1', crn: 'crn:gw1', status: 'available', location: 'eu-de', global: false, resource_group_id: 'rg-id' })),
    connections: vi.fn(async () => [{ id: 'c1', name: 'aa-d1-0', network_type: 'vpc', network_id: VPC_A, status: 'attached' }, { id: 'c2', name: 'aa-d1-1', network_type: 'vpc', network_id: VPC_B, status: 'attached' }].filter((c) => !gone.has(c.id))),
    deleteConnection: vi.fn(async (_g: string, c: string) => { calls.push(`conn:${c}`); gone.add(c); }),
    deleteGateway: vi.fn(async (g: string) => { calls.push(`gw:${g}`); if (!o.stuckGateway) gone.add(g); }),
  };
  const fetchFn = vi.fn(async (url: string) => {
    const id = /jobs\/([^/]+)\/logs/.exec(url)?.[1] ?? '';
    return new Response(JSON.stringify({ details: errors[id] ?? E_PLAIN }), { status: 200 });
  });
  const svc = new DeployService({ appAccount: 'acct', 
    projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store,
    schematics: sch as never, tgw: tgw as never, vpc: { describe: vi.fn(async () => ({ name: 'n', status: 'available', addressPrefixes: [], routingTables: 1 })) } as never,
    platform: { groupId: vi.fn(async () => 'rg-id') } as never, fetch: fetchFn as never, corpus: { ready: async () => undefined, get: () => undefined },
    now: () => clock.t, leaseOwner: 'copy-a', stepSettle: async () => undefined, fixer: o.fixer, faults: o.faults,
  });
  const stored = async () => (await store.getDeployment('u1', 'd1'))!;
  /** Steps until the state is no longer deploying, or the cap is reached. */
  const run = async (cap = 30, tick = 1) => {
    let cur = await stepCustom(svc, 'u1', 'd1');
    for (let i = 0; i < cap && cur.state === 'deploying'; i++) {
      clock.t = new Date(clock.t.getTime() + tick * 60_000);
      cur = await stepCustom(svc, 'u1', 'd1');
    }
    return cur;
  };
  return { svc, sch, tgw, store, stored, clock, status, errors, calls, gone, step: () => stepCustom(svc, 'u1', 'd1'), run };
}

const none: Fixer = async () => ({ kind: 'none', reason: 'no idea' });

describe('retry and fix', () => {
  it('a 503 on apply is retried with a new marker and the build ends deployed with one applied attempt', async () => {
    const s = await setup(base(), { planLog: LOG('plan-tgw-no-changes.log'), errors: { apply1: E_PLAIN + '\n' + E503 }, status: { apply2: 'done' } });
    const d1 = await s.step();
    expect(d1.state).toBe('deploying');
    expect(d1.custom!.first_failure_at).toBe(T0.toISOString());
    expect(d1.custom!.ledger.map((l) => l.id).sort()).toEqual(['c1', 'c2', 'gw1']);
    expect(d1.custom!.job).toBeUndefined();
    expect(d1.custom!.apply_requested).toBeUndefined();
    let seenMarker: string | undefined;
    s.sch.apply.mockImplementationOnce(async () => {
      seenMarker = (await s.stored()).custom!.apply_requested?.at;
      return { job_id: 'apply2' };
    });
    const p = await s.step();
    expect(p.custom!.job).toMatchObject({ id: 'fixplan1', kind: 'plan' });
    expect(s.sch.upload).toHaveBeenCalledWith('ws1', 'tpl1', base().custom!.files);
    expect(s.sch.apply).not.toHaveBeenCalled();
    s.clock.t = min(2);
    await s.step();
    s.clock.t = min(3);
    const d2 = await s.step();
    expect(seenMarker).toBe(min(3).toISOString());
    expect(d2.custom!.job).toMatchObject({ id: 'apply2', kind: 'apply' });
    s.clock.t = min(4);
    const d3 = await s.step();
    expect(d3.state).toBe('deployed');
    expect(s.sch.apply).toHaveBeenCalledTimes(1);
    expect(d3.custom!.attempts).toEqual([expect.objectContaining({ kind: 'retry', outcome: 'applied' })]);
    expect(s.sch.destroy).not.toHaveBeenCalled();
  });

  it('a fix that adds a third connection fails the plan comparison: refused, then undo with a destroy', async () => {
    const files = pattern();
    const fixer = vi.fn<Fixer>().mockResolvedValueOnce({ kind: 'terraform', files }).mockResolvedValue({ kind: 'none', reason: 'stop' });
    const s = await setup(base(), { fixer, planLog: LOG('plan-tgw-three-connections.log'), status: { destroy1: 'done' } });
    const d = await s.run();
    expect(s.sch.upload).toHaveBeenCalledWith('ws1', 'tpl1', files);
    expect(s.sch.plan).toHaveBeenCalledTimes(1);
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(d.custom!.attempts).toEqual([expect.objectContaining({ kind: 'terraform', outcome: 'refused', error: FAILED })]);
    expect(d.custom!.attempts[0].reason).toMatch(/not in the approved plan/);
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toBe(`Building failed: ${FAILED}. Tried 1 fix. Removed: gateway aa-dep1 and 2 connections.`);
  });

  it('a fix that is the same plan is applied, becomes the stored files, and the old files are kept', async () => {
    const files = pattern();
    (files['main.tf.json'] as any).locals = { fixed: 'yes' };
    const fixer = vi.fn<Fixer>().mockResolvedValue({ kind: 'terraform', files });
    const before = base().custom!.files;
    const s = await setup(base(), { fixer, workspace: [], status: { apply2: 'done' } });
    const d = await s.run();
    expect(d.state).toBe('deployed');
    expect(s.sch.plan).toHaveBeenCalledTimes(1);
    expect(s.sch.apply).toHaveBeenCalledTimes(1);
    expect(d.custom!.attempts).toEqual([expect.objectContaining({ kind: 'terraform', outcome: 'applied' })]);
    expect(d.custom!.files).toEqual(files);
    expect(d.custom!.files_versions).toEqual([before]);
  });

  it('a fixer that returns a managed ibm_is_vpc is refused by the checker: no plan job, and it counts as an attempt', async () => {
    const bad = pattern();
    (bad['main.tf.json'] as any).resource.ibm_is_vpc = { v: { name: 'x' } };
    const fixer = vi.fn<Fixer>().mockResolvedValueOnce({ kind: 'terraform', files: bad }).mockResolvedValue({ kind: 'none', reason: 'stop' });
    const s = await setup(base(), { fixer, status: { destroy1: 'done' } });
    const d = await s.run();
    expect(s.sch.plan).not.toHaveBeenCalled();
    expect(s.sch.upload).not.toHaveBeenCalled();
    expect(d.custom!.attempts).toEqual([expect.objectContaining({ kind: 'terraform', outcome: 'refused' })]);
    expect(d.custom!.attempts[0].reason).toMatch(/ibm_is_vpc/);
    expect(d.state).toBe('deploy_failed');
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
  });

  it('three failed attempts end in undo', async () => {
    const fixer = vi.fn<Fixer>().mockResolvedValue({ kind: 'retry' });
    const s = await setup(base(), { planLog: LOG('plan-tgw-no-changes.log'), fixer, status: { apply2: 'failed', apply3: 'failed', apply4: 'failed', destroy1: 'done' } });
    const d = await s.run();
    expect(d.custom!.attempts.map((a) => a.outcome)).toEqual(['failed', 'failed', 'failed']);
    expect(fixer).toHaveBeenCalledTimes(3);
    expect(s.sch.apply).toHaveBeenCalledTimes(3);
    expect(s.sch.plan).toHaveBeenCalledTimes(3);
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toMatch(/Tried 3 fixes\./);
  });

  it('31 minutes after the first failure the build is undone without another attempt', async () => {
    const fixer = vi.fn<Fixer>().mockResolvedValue({ kind: 'retry' });
    const s = await setup(base({ first_failure_at: min(-31).toISOString(), attempts: [{ at: min(-31).toISOString(), error: 'e', kind: 'retry', outcome: 'failed' }] }), { fixer, status: { destroy1: 'done' } });
    const d = await s.run();
    expect(fixer).not.toHaveBeenCalled();
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.custom!.attempts).toHaveLength(1);
    expect(d.state).toBe('deploy_failed');
  });

  it('a fixer with nothing to offer goes straight to undo', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'done' } });
    const d = await s.run();
    expect(d.custom!.attempts).toEqual([]);
    expect(d.error).toBe(`Building failed: ${FAILED}. Tried 0 fixes. Removed: gateway aa-dep1 and 2 connections.`);
  });

  it('the rule fixer is asked before the model fixer, and a rule retry does not call the model', async () => {
    const model = vi.fn<Fixer>().mockResolvedValue({ kind: 'none', reason: 'x' });
    const s = await setup(base(), { planLog: LOG('plan-tgw-no-changes.log'), fixer: model, errors: { apply1: E503 }, status: { apply2: 'done' } });
    const d = await s.run();
    expect(model).not.toHaveBeenCalled();
    expect(d.state).toBe('deployed');
  });
});

describe('every apply after a failure is planned and compared first', () => {
  it('a retry that follows a refused Terraform fix uploads the approved files, plans and compares before it applies', async () => {
    const fixed = pattern();
    (fixed['main.tf.json'] as any).locals = { fixed: 'yes' };
    const fixer = vi.fn<Fixer>().mockResolvedValueOnce({ kind: 'terraform', files: fixed }).mockResolvedValue({ kind: 'retry' });
    const s = await setup(base(), { fixer, status: { apply2: 'done' } });
    // The fix's plan is not the approved plan; the retry's plan (after the workspace is restored) is.
    s.sch.log.mockResolvedValueOnce(LOG('plan-tgw-three-connections.log')).mockResolvedValue(LOG('plan-tgw-no-changes.log'));
    const d = await s.run();
    expect(d.custom!.attempts.map((a) => [a.kind, a.outcome])).toEqual([['terraform', 'refused'], ['retry', 'applied']]);
    const uploads = s.sch.upload.mock.calls.map((c) => c[2]);
    expect(uploads).toEqual([fixed, base().custom!.files]);
    expect(s.sch.plan).toHaveBeenCalledTimes(2);
    expect(s.sch.upload.mock.invocationCallOrder[1]).toBeLessThan(s.sch.plan.mock.invocationCallOrder[1]);
    expect(s.sch.plan.mock.invocationCallOrder[1]).toBeLessThan(s.sch.apply.mock.invocationCallOrder[0]);
    expect(d.custom!.files).toEqual(base().custom!.files);
  });

  it('a connection the workspace did not list yet when the apply failed is read before the retry plan is compared', async () => {
    const s = await setup(base(), { errors: { apply1: E503 }, planLog: LOG('plan-tgw-no-changes.log'), status: { apply2: 'done' } });
    s.sch.resources.mockResolvedValueOnce([{ type: 'ibm_tg_gateway', id: 'gw1', crn: 'crn:gw1', name: 'this' }, { type: 'ibm_tg_connection', id: 'gw1/c1', name: 'vpc' }]);
    const d1 = await s.step();
    expect(d1.custom!.ledger.map((l) => l.id).sort()).toEqual(['c1', 'gw1']);
    const d = await s.run();
    expect(d.custom!.attempts.map((a) => [a.kind, a.outcome])).toEqual([['retry', 'applied']]);
    expect(d.custom!.ledger.map((l) => l.id).sort()).toEqual(['c1', 'c2', 'gw1']);
    expect(d.state).toBe('deployed');
  });

  it('a retry whose re-plan differs is refused: no apply, then the next attempt or the undo', async () => {
    const s = await setup(base(), { fixer: none, errors: { apply1: E503 }, planLog: LOG('plan-tgw-three-connections.log'), status: { destroy1: 'done' } });
    const d = await s.run();
    expect(s.sch.plan).toHaveBeenCalledTimes(3);
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(d.custom!.attempts.map((a) => [a.kind, a.outcome])).toEqual([['retry', 'refused'], ['retry', 'refused'], ['retry', 'refused']]);
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('deploy_failed');
  });

  it('the rule and model fixers are given only the original error, not refusal reasons or plan values', async () => {
    const bad = pattern();
    (bad['main.tf.json'] as any).resource.ibm_is_vpc = { v: { name: 'x' } };
    const fixer = vi.fn<Fixer>().mockResolvedValueOnce({ kind: 'terraform', files: bad }).mockResolvedValue({ kind: 'none', reason: 'stop' });
    const s = await setup(base(), { fixer, status: { destroy1: 'done' } });
    await s.run();
    expect(fixer).toHaveBeenCalledTimes(2);
    for (const call of fixer.mock.calls) expect(call[0].error).toBe(FAILED);
  });

  it('a setting fix cannot name a variable the app sets, and the app\'s own variables win', async () => {
    const reserved = vi.fn<Fixer>().mockResolvedValueOnce({ kind: 'setting', vars: { vpc_crns: '[]' } }).mockResolvedValue({ kind: 'none', reason: 'stop' });
    const a = await setup(base(), { fixer: reserved, status: { destroy1: 'done' } });
    const da = await a.run();
    expect(da.custom!.attempts).toEqual([expect.objectContaining({ kind: 'setting', outcome: 'refused' })]);
    expect(a.sch.setVariables).not.toHaveBeenCalled();
    const ok = vi.fn<Fixer>().mockResolvedValue({ kind: 'setting', vars: { extra_setting: 'v' } });
    const b = await setup(base(), { fixer: ok, planLog: LOG('plan-tgw-no-changes.log'), status: { apply2: 'done' } });
    await b.run();
    expect(b.sch.setVariables).toHaveBeenCalledWith('ws1', 'tpl1', expect.objectContaining({ extra_setting: 'v', deployment_tag: 'aa-deployment:d1', vpc_crns: JSON.stringify([VPC_A, VPC_B]) }), expect.any(Object));
    const vars = b.sch.setVariables.mock.calls[0][2] as Record<string, string>;
    expect(Object.keys(vars)[0]).toBe('extra_setting');
    expect(vars.name).toBe('my-join');
  });
});

describe('after an undo', () => {
  it('a finished undo clears what could re-apply the build, and stepping it does nothing', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'done' } });
    const d = await s.run();
    expect(d.state).toBe('deploy_failed');
    expect(d.custom!.approved_plan).toBeUndefined();
    expect(d.custom!.apply_requested).toBeUndefined();
    expect(d.custom!.fix).toBeUndefined();
    expect(d.custom!.job).toBeUndefined();
    const before = JSON.stringify(await s.stored());
    for (const m of Object.values(s.sch)) m.mockClear();
    await s.step();
    expect(JSON.stringify(await s.stored())).toBe(before);
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(s.sch.busy).not.toHaveBeenCalled();
  });

  it('a failed removal clears them too', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'failed' }, stuckGateway: true });
    const d = await s.run();
    expect(d.state).toBe('remove_failed');
    expect(d.custom!.approved_plan).toBeUndefined();
    expect(d.custom!.apply_requested).toBeUndefined();
  });

  it('a connection with no gateway in the ledger cannot be deleted by id: the removal fails and lists it', async () => {
    const only = [ledger[1]];
    const s = await setup(base({ ledger: only }), { fixer: none, status: { destroy1: 'failed' }, workspace: [] });
    s.sch.resources.mockResolvedValue([]);
    const d = await s.run();
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('c1');
    expect(s.tgw.deleteConnection).not.toHaveBeenCalled();
  });
});

describe('undo', () => {
  it('no resources in the ledger or the workspace: the apply was asked for, so the destroy is still sent', async () => {
    const s = await setup(base(), { fixer: none, workspace: [] });
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toBe(`Building failed: ${FAILED}. Tried 0 fixes. Nothing had been built.`);
  });

  it('an apply that finished but lists no resources is undone with a destroy', async () => {
    const s = await setup(base(), { fixer: none, workspace: [], status: { apply1: 'done' } });
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('deploy_failed');
  });

  /** A gateway only the tag search finds; by default it passes every ownership check. */
  const tagged = (s: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown> = {}) => {
    const findByTag = vi.fn(async () => ['gw9']);
    const plain = s.tgw.get.getMockImplementation()!;
    s.tgw.get.mockImplementation(async (id: string) => (id === 'gw9' && !s.gone.has(id) ? { id, name: 'my-join', crn: 'crn:gw9', status: 'available', location: 'eu-de', global: false, resource_group_id: 'rg-id', created_at: min(1).toISOString(), ...over } : plain(id)) as never);
    Object.assign(s.tgw, { findByTag });
    return findByTag;
  };

  it('a gateway found only by the deployment tag, and made by this build, is deleted by id, never reported clean', async () => {
    const s = await setup(base({ first_apply_at: T0.toISOString() }), { fixer: none, workspace: [] });
    const findByTag = tagged(s);
    const d = await s.run();
    expect(findByTag).toHaveBeenCalledWith('acct', 'aa-deployment:d1');
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual(['conn:c1', 'conn:c2', 'gw:gw9']);
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toBe(`Building failed: ${FAILED}. Tried 0 fixes. Removed: gateway my-join and 2 connections.`);
  });

  for (const [why, over] of [
    ['in another resource group', { resource_group_id: 'rg-other' }],
    ['with another name', { name: 'someone-elses' }],
    ['created before the apply was asked for', { created_at: min(-10).toISOString() }],
  ] as const) {
    it(`a tagged gateway ${why} is left alone and reported, and does not block the end of the undo`, async () => {
      const s = await setup(base({ first_apply_at: T0.toISOString() }), { fixer: none, workspace: [] });
      tagged(s, over);
      const d = await s.run();
      expect(s.sch.destroy).toHaveBeenCalledTimes(1);
      expect(s.calls).toEqual([]);
      expect(d.state).toBe('deploy_failed');
      expect(d.custom!.ledger.map((l) => l.id)).not.toContain('gw9');
      const name = 'name' in over ? over.name : 'my-join';
      expect(d.error).toBe(`Building failed: ${FAILED}. Tried 0 fixes. Nothing had been built. A Transit Gateway ${name} carries this build's tag but was not made by it; it was left alone.`);
    });
  }

  it('when the workspace cannot be read, the tag search still runs and an owned gateway is handled', async () => {
    const s = await setup(base({ first_apply_at: T0.toISOString() }), { fixer: none, workspace: [] });
    tagged(s);
    s.sch.resources.mockRejectedValueOnce(new SchematicsError(500, 'down'));
    const d1 = await s.step();
    expect(d1.custom!.ledger.map((l) => l.id)).toContain('gw9');
    const d = await s.run();
    expect(s.calls).toContain('gw:gw9');
    expect(d.state).toBe('deploy_failed');
  });

  it('a tag search that keeps failing never ends the undo as clean: after 15 minutes it fails naming the gateway', async () => {
    const s = await setup(base(), { fixer: none, workspace: [] });
    Object.assign(s.tgw, { findByTag: vi.fn(async () => { throw new Error('search down'); }) });
    const d = await s.run(40);
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toBe(`Building failed: ${FAILED}. Tried 0 fixes. Could not confirm the Transit Gateway was removed; check aa-deploy for gateway my-join.`);
  });

  it('a tagged gateway on a record with no apply time is left alone', async () => {
    const s = await setup(base(), { fixer: none, workspace: [] });
    tagged(s);
    const d = await s.run();
    expect(s.calls).toEqual([]);
    expect(d.error).toContain('it was left alone');
  });

  it('a destroy that fails is followed by deletes by id: connections in order, then the gateway', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'failed' } });
    const d = await s.run();
    expect(s.calls).toEqual(['conn:c1', 'conn:c2', 'gw:gw1']);
    expect(d.state).toBe('deploy_failed');
    expect(d.custom!.ledger.every((l) => !!l.gone_at)).toBe(true);
    expect(d.error).toBe(`Building failed: ${FAILED}. Tried 0 fixes. Removed: gateway aa-dep1 and 2 connections.`);
  });

  it('deletes nothing by id when the gateway is not in the build group, and says so', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'failed' } });
    const real = s.tgw.get.getMockImplementation()!;
    s.tgw.get.mockImplementation(async (id: string) => { const g = await real(id); return g && { ...g, resource_group_id: 'rg-other' }; });
    const d = await s.run();
    expect(s.calls).toEqual([]);
    expect(d.state).toBe('remove_failed');
    expect(d.error).toBe(`${OUTSIDE_GROUP} The Transit Gateway aa-dep1 (gw1) is not in aa-deploy, so the app did not delete it or its connections.`);
  });

  it('a destroy that cannot be started is also followed by deletes by id', async () => {
    const s = await setup(base(), { fixer: none });
    s.sch.destroy.mockRejectedValue(new SchematicsError(400, 'IBM Cloud Schematics failed with status 400.'));
    const d = await s.run();
    expect(s.calls).toEqual(['conn:c1', 'conn:c2', 'gw:gw1']);
    expect(d.state).toBe('deploy_failed');
  });

  it('a gateway that is still there after the deletes fails the removal and lists its id', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'failed' }, stuckGateway: true });
    const d = await s.run();
    expect(d.state).toBe('remove_failed');
    expect(d.error).toContain('gateway aa-dep1 (gw1)');
    expect(d.error).not.toContain('c1');
    expect(d.custom!.ledger.find((l) => l.id === 'gw1')!.gone_at).toBeUndefined();
  });

  it('a destroy that succeeds but leaves the gateway is followed by deletes by id', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'done' } });
    s.tgw.get.mockResolvedValueOnce({ id: 'gw1', name: 'aa-dep1', crn: 'crn:gw1', status: 'available', location: 'eu-de', global: false });
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(s.calls).toContain('gw:gw1');
    expect(d.state).toBe('deploy_failed');
  });

  it('an apply that hit its deadline while still running: no destroy until the workspace is free', async () => {
    let free = false;
    const s = await setup(base({ job: { id: 'apply1', kind: 'apply', started: min(-61).toISOString() } }), { fixer: none, status: { apply1: 'running', destroy1: 'done' }, busy: () => (free ? undefined : 'apply1') });
    await s.step();
    for (let i = 1; i <= 3; i++) {
      s.clock.t = min(i);
      await s.step();
    }
    expect(s.sch.destroy).not.toHaveBeenCalled();
    free = true;
    const d = await s.run();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(d.state).toBe('deploy_failed');
  });

  it('a destroy whose answer was lost is found in the workspace history, never sent again', async () => {
    const s = await setup(base({ undo: { error: 'e', requested: { at: T0.toISOString() } } }), { fixer: none, status: { destroy9: 'done' } });
    s.sch.jobs.mockResolvedValue([{ id: 'destroy9', kind: 'destroy', at: '2026-11-04T10:00:20.000Z' }]);
    s.sch.job.mockImplementation(async (id: string) => ({ status: id === 'apply1' ? 'failed' : 'done' }) as never);
    const base0 = await s.stored();
    await s.store.putDeployment({ ...base0, custom: { ...base0.custom!, job: undefined, apply_requested: undefined } });
    const d = await s.run();
    expect(s.sch.destroy).not.toHaveBeenCalled();
    expect(d.state).toBe('deploy_failed');
  });

  it('the destroy request is saved before it is sent and is never sent twice', async () => {
    const s = await setup(base(), { fixer: none, status: { destroy1: 'running' } });
    let seen: unknown;
    s.sch.destroy.mockImplementation(async () => {
      seen = (await s.stored()).custom!.undo;
      return { job_id: 'destroy1' };
    });
    await s.step();
    s.clock.t = min(1);
    await s.step();
    expect(seen).toMatchObject({ requested: { at: min(1).toISOString() } });
    for (let i = 2; i < 6; i++) {
      s.clock.t = min(i);
      await s.step();
    }
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('ruleFixer', () => {
  const ask = (error: string) => ruleFixer({ kind: 'transit-gateway', files: {}, error });
  it('retries temporary errors', async () => {
    for (const e of ['Error: 503 Service Unavailable', 'status 500', 'HTTP 429 too many requests', 'request timeout', 'timed out waiting', 'please try again later', 'the resource is locked', 'Gateway is locked by another operation']) {
      expect(await ask(e), e).toEqual({ kind: 'retry' });
    }
  });
  it('has nothing for anything else', async () => {
    expect(await ask(E_PLAIN)).toEqual({ kind: 'none', reason: expect.any(String) });
    expect(await ask('The Schematics apply job failed.')).toMatchObject({ kind: 'none' });
  });
});

describe('modelFixer', () => {
  const input = { kind: 'transit-gateway' as const, files: { 'main.tf.json': { resource: {} } } as TfFiles, error: E_PLAIN };
  it('sends only the redacted error and the files, with a system text that forbids new resources', async () => {
    const call = vi.fn(async () => 'NONE');
    await modelFixer(call)({ ...input, error: 'failed with apikey: abcdef1234567890abcdef' });
    const [system, user] = call.mock.calls[0] as unknown as [string, string];
    expect(system).toMatch(/NONE/);
    expect(system).toMatch(/never add resources/i);
    expect(user).not.toContain('abcdef1234567890abcdef');
    expect(user).toContain('"main.tf.json"');
  });
  it('reads NONE, JSON (also in a code fence), and anything else as no fix', async () => {
    expect(await modelFixer(async () => ' none \n')(input)).toMatchObject({ kind: 'none' });
    expect(await modelFixer(async () => '{"a.tf.json":{"locals":{}}}')(input)).toEqual({ kind: 'terraform', files: { 'a.tf.json': { locals: {} } } });
    expect(await modelFixer(async () => '```json\n{"a.tf.json":{"locals":{}}}\n```')(input)).toMatchObject({ kind: 'terraform' });
    for (const bad of ['I think the problem is', '[1,2]', '{}', '{"a.tf.json":"text"}']) expect(await modelFixer(async () => bad)(input), bad).toMatchObject({ kind: 'none' });
  });
  it('a failed call is no fix, never an error', async () => {
    expect(await modelFixer(async () => { throw new Error('down'); })(input)).toMatchObject({ kind: 'none' });
  });
});

describe('claudeCall', () => {
  it('makes one non-streaming Messages call with no tools and returns the text', async () => {
    const seen: { url: string; key: string | null; body: Record<string, unknown> }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), key: new Headers(init.headers as Headers).get('x-api-key') ?? new Headers(init.headers as Headers).get('authorization'), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'NONE' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    expect(await claudeCall('k-test', 'claude-opus-5-5', fake)('sys', 'usr')).toBe('NONE');
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toMatch(/\/v1\/messages$/);
    expect(seen[0].key).toContain('k-test');
    expect(seen[0].body).toMatchObject({ model: 'claude-opus-5-5', system: 'sys', messages: [{ role: 'user', content: 'usr' }] });
    expect(seen[0].body.tools).toBeUndefined();
    expect(seen[0].body.stream).toBeUndefined();
  });
});

describe('test faults', () => {
  const on = { AA_TEST_FAULTS: '1' };
  const named = (name: string) => ({ ...base(), name });
  const fixInput = (error: string) => ({ kind: 'transit-gateway' as const, files: pattern(), error });
  it('are ignored unless AA_TEST_FAULTS=1, whatever the name', async () => {
    for (const env of [{}, { AA_TEST_FAULTS: '0' }, { AA_FAULT_ONCE: 'apply-503', AA_FAULT_FIX: 'third-connection' }]) {
      const f = createFaults(env);
      expect(f.failFirstApply({ id: 'd1', name: 'aafault-503-x' })).toBeUndefined();
      expect(f.failFirstApply({ id: 'd2', name: 'aafault-fail-x' })).toBeUndefined();
      const inner = vi.fn<Fixer>(async () => ({ kind: 'none', reason: 'inner' }));
      expect(await f.fixer(inner)(fixInput('Error: creating connection: invalid network'))).toEqual({ kind: 'none', reason: 'inner' });
    }
  });
  it('fire only for a name with a fault prefix, once per deployment', async () => {
    const f = createFaults(on);
    expect(f.failFirstApply({ id: 'd0', name: 'My Join' })).toBeUndefined();
    expect(f.failFirstApply({ id: 'd0', name: 'x-aafault-503-' })).toBeUndefined();
    const text = f.failFirstApply({ id: 'd1', name: 'aafault-503-a' });
    expect(await ruleFixer(fixInput(text!))).toEqual({ kind: 'retry' });
    expect(f.failFirstApply({ id: 'd1', name: 'aafault-503-a' })).toBeUndefined();
    expect(f.failFirstApply({ id: 'd2', name: 'aafault-503-b' })).toBeDefined();
    const fail = f.failFirstApply({ id: 'd3', name: 'aafault-fail-a' });
    expect(fail).toBeDefined();
    expect(await ruleFixer(fixInput(fail!))).toMatchObject({ kind: 'none' });
    expect(f.failFirstApply({ id: 'd3', name: 'aafault-fail-a' })).toBeUndefined();
  });
  it('the fixer adds exactly one extra connection for the aafault-fail error only, and the checker refuses it', async () => {
    const f = createFaults(on);
    const inner = async (): Promise<Awaited<ReturnType<Fixer>>> => ({ kind: 'none', reason: 'inner' });
    expect(await f.fixer(inner)(fixInput('Error: something else'))).toEqual({ kind: 'none', reason: 'inner' });
    const r = await f.fixer(inner)(fixInput(`The Schematics apply failed:\n${f.failFirstApply({ id: 'dx', name: 'aafault-fail-x' })}`));
    expect(r.kind).toBe('terraform');
    if (r.kind !== 'terraform') return;
    const conns = (files: TfFiles) => (files['main.tf.json'] as any).resource.ibm_tg_connection as Record<string, Record<string, unknown>>;
    expect(Object.keys(conns(r.files))).toEqual([...Object.keys(conns(pattern())), 'extra']);
    // One connection, not one per VPC: no for_each, and a single network.
    expect(conns(r.files).extra.for_each).toBeUndefined();
    expect(conns(r.files).extra.count).toBeUndefined();
    expect(conns(r.files).extra.network_id).toBe('${var.vpc_crns[0]}');
    const checked = checkTerraform(r.files, { kind: 'transit-gateway', deploymentId: 'd1', outsideCrns: [VPC_A] });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.reasons.join(' ')).toContain('exactly one ibm_tg_connection');
  });
  it('an aafault-fail build: every fix is refused, the build is undone and ends deploy_failed with nothing left', async () => {
    const faults = createFaults(on);
    const s = await setup(named('aafault-fail-1'), { planLog: LOG('plan-tgw-three-connections.log'), faults, status: { apply1: 'done', destroy1: 'done' }, fixer: faults.fixer(none) });
    const d = await s.run();
    expect(d.state).toBe('deploy_failed');
    expect(d.custom!.attempts.length).toBeGreaterThan(0);
    expect(d.custom!.attempts.every((a) => a.kind === 'terraform' && a.outcome === 'refused')).toBe(true);
    expect(s.sch.apply).not.toHaveBeenCalled();
    expect(s.sch.destroy).toHaveBeenCalledTimes(1);
    expect(await s.tgw.get('gw1')).toBeUndefined();
  });
  it('an aafault-503 build fails its first apply once and the retry then succeeds', async () => {
    const faults = createFaults(on);
    const s = await setup(named('aafault-503-1'), { planLog: LOG('plan-tgw-no-changes.log'), faults, status: { apply1: 'done', apply2: 'done' }, fixer: faults.fixer(none) });
    const d = await s.run();
    expect(d.state).toBe('deployed');
    expect(d.custom!.attempts).toEqual([expect.objectContaining({ kind: 'retry', outcome: 'applied' })]);
  });
  it('a build with any other name is not touched by the faults', async () => {
    const faults = createFaults(on);
    const s = await setup(base(), { planLog: LOG('plan-tgw-no-changes.log'), faults, status: { apply1: 'done' }, fixer: faults.fixer(none) });
    const d = await s.run();
    expect(d.state).toBe('deployed');
    expect(d.custom!.attempts).toEqual([]);
  });

  it('an undo that finds a job the app did not start waits 119 minutes, then fails naming the job and sends no destroy', async () => {
    const s = await setup(base({ job: undefined, apply_requested: undefined, undo: { error: 'e' } }), { fixer: none, busy: () => 'other1' });
    await s.step();
    s.clock.t = min(119);
    expect((await s.step()).state).toBe('deploying');
    s.clock.t = min(121);
    const d = await s.step();
    expect(d.state).toBe('deploy_failed');
    expect(d.error).toContain('The workspace ws1 has been busy with a job the app did not start (other1) for 120 minutes, so the build could not be undone. Still recorded:');
    expect(s.sch.destroy).not.toHaveBeenCalled();
  });
});
