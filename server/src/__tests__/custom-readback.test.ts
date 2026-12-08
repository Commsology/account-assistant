import { describe, expect, it, vi } from 'vitest';
import { readCustom } from '../deploy/custom/readback.js';
import { DeployService } from '../deploy/service.js';
import type { AsBuilt, Deployment } from '../deploy/types.js';
import { createMemoryStore } from '../store/memory.js';

const VPC_A = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-1111aaaa-2222-3333-4444-555566667777';
const VPC_B = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-8888bbbb-9999-0000-1111-222233334444';
const T0 = new Date('2026-11-04T10:00:00.000Z');

const v1: AsBuilt = { written: '2026-11-04T09:00:00.000Z', state_when_written: 'deployed', resources: [{ type: 'ibm_tg_gateway', name: 'aa-dep1', id: 'gw1', crn: 'crn:gw1', region: 'eu-de', resource_group: 'aa-deploy', tags: ['aa-deployment:d1'] }], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };

const deployed = (): Deployment => ({
  id: 'd1', iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'pattern:transit-gateway', flavor: 'vpc-join', locator: '', name: 'My Join', region: 'eu-de', resource_group: 'aa-deploy',
  inputs: {}, state: 'deployed', engine: 'custom', config_version: 1, as_built: [v1],
  custom: {
    kind: 'transit-gateway', files: {}, files_versions: [], outside: [], routing: 'local',
    vpcs: [{ crn: VPC_A, name: 'a', region: 'eu-de', resource_group: 'aa-deploy' }, { crn: VPC_B, name: 'b', region: 'eu-de', resource_group: 'aa-deploy' }],
    workspace_id: 'ws1', ledger: [
      { type: 'ibm_tg_gateway', id: 'gw1', crn: 'crn:gw1', name: 'aa-dep1', seen_at: 't' },
      { type: 'ibm_tg_connection', id: 'c1', crn: VPC_A, name: 'aa-d1-0', seen_at: 't' },
      { type: 'ibm_tg_connection', id: 'c2', crn: VPC_B, name: 'aa-d1-1', seen_at: 't' },
    ], attempts: [],
  },
});

async function setup(o: { gatewayError?: boolean; conns?: string[] } = {}) {
  const store = createMemoryStore();
  await store.putDeployment(deployed());
  const clock = { t: T0 };
  const all = [{ id: 'c1', name: 'aa-d1-0', network_type: 'vpc', network_id: VPC_A, status: 'attached' }, { id: 'c2', name: 'aa-d1-1', network_type: 'vpc', network_id: VPC_B, status: 'pending' }];
  const tgw = {
    get: vi.fn(async (id: string) => { if (o.gatewayError) throw new Error('down'); return { id, name: 'aa-dep1', crn: 'crn:gw1', status: 'available', location: 'eu-de', global: false }; }),
    connections: vi.fn(async () => all.filter((c) => !o.conns || o.conns.includes(c.id))),
  };
  const svc = new DeployService({ appAccount: 'acct', 
    projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store,
    schematics: {} as never, tgw: tgw as never, platform: {} as never, corpus: { ready: async () => undefined, get: () => undefined },
    now: () => clock.t, leaseOwner: 'copy-a', stepSettle: async () => undefined,
  });
  return { svc, store, clock };
}

describe('readCustom', () => {
  it('lists the gateway with its tag, each connection with its state, and the joined VPCs as outside lines', async () => {
    const s = await setup();
    const { live, record } = await readCustom(s.svc, deployed());
    expect(live).toBe(true);
    expect(record.resources).toEqual([
      expect.objectContaining({ type: 'ibm_tg_gateway', id: 'gw1', name: 'aa-dep1', crn: 'crn:gw1', tags: ['aa-deployment:d1'] }),
      expect.objectContaining({ type: 'ibm_tg_connection', id: 'c1', name: 'aa-d1-0', crn: VPC_A, tags: [] }),
      expect.objectContaining({ type: 'ibm_tg_connection', id: 'c2', name: 'aa-d1-1', crn: VPC_B, tags: [] }),
    ]);
    expect(record.parts).toEqual(['c1', 'c2']);
    expect(record.access).toEqual([
      'connection aa-d1-0 (c1) to VPC a: attached',
      'connection aa-d1-1 (c2) to VPC b: pending',
      'outside this build: VPC a (aa-deploy), joined, not changed',
      'outside this build: VPC b (aa-deploy), joined, not changed',
    ]);
    expect(record.missing_from_plan).toEqual([]);
  });

  it('a ledger connection that IBM Cloud no longer shows is listed as missing', async () => {
    const s = await setup({ conns: ['c1'] });
    const { record } = await readCustom(s.svc, deployed());
    expect(record.parts).toEqual(['c1']);
    expect(record.missing_from_plan).toEqual(['c2']);
  });

  it('an unreadable gateway is not live', async () => {
    const s = await setup({ gatewayError: true });
    expect((await readCustom(s.svc, deployed())).live).toBe(false);
  });

  it('regenerate on a custom deployment appends a version read with readCustom and keeps version 1', async () => {
    const s = await setup({ conns: ['c1'] });
    s.clock.t = new Date(T0.getTime() + 3_600_000);
    const out = await s.svc.regenerateAsBuilt('u1', 'd1');
    expect(out.as_built).toHaveLength(2);
    expect(out.as_built![0]).toEqual(v1);
    expect(out.as_built![1].parts).toEqual(['c1']);
    expect(out.as_built![1].changes).toBeDefined();
  });
});
