import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KEY_SETTINGS, readPlan, samePlan } from '../deploy/custom/planread.js';
import type { LedgerItem, PlanSummary } from '../deploy/types.js';

const V1 = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-1111aaaa-2222-3333-4444-555566667777';
const V2 = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-8888bbbb-9999-0000-1111-222233334444';
const V3 = 'crn:v1:bluemix:public:is:eu-de:a/3cf0f1c2d3e44a5b8c9d0e1f2a3b4c5d::vpc:r010-cccc5555-6666-7777-8888-999900001111';
const NOW = '2026-11-04T10:12:33Z';
const read = (file: string, job = 'job1'): PlanSummary => readPlan(readFileSync(join(__dirname, 'fixtures/schematics', file), 'utf8'), job, NOW);
const gwBuilt: LedgerItem = { type: 'ibm_tg_gateway', id: 'gw-1', crn: 'crn:gw', name: 'aa-dep1', seen_at: NOW };
const conn = (vpc: string): string => `ibm_tg_connection.vpc["${vpc}"]`;

describe('KEY_SETTINGS', () => {
  it('names the settings that are compared', () => {
    expect(KEY_SETTINGS.ibm_tg_gateway).toEqual(['name', 'location', 'global', 'resource_group']);
    expect(KEY_SETTINGS.ibm_tg_connection).toEqual(['name', 'network_type', 'network_id']);
  });
});

describe('readPlan', () => {
  it('reads a Schematics create plan: gateway and two connections', () => {
    const p = read('plan-tgw-create.log');
    expect(p.unreadable).toEqual([]);
    expect(p.job_id).toBe('job1');
    expect(p.read_at).toBe(NOW);
    expect(p.resources.map((r) => [r.address, r.type, r.action])).toEqual([
      ['ibm_tg_gateway.this', 'ibm_tg_gateway', 'create'],
      [conn(V1), 'ibm_tg_connection', 'create'],
      [conn(V2), 'ibm_tg_connection', 'create'],
    ]);
    expect(p.resources[0].settings).toEqual({ name: 'aa-dep1', location: 'eu-de', global: 'false', resource_group: '0123456789abcdef0123456789abcdef' });
    expect(p.resources[1].settings).toEqual({ name: 'aa-dep1-0', network_type: 'vpc', network_id: V1 });
  });

  it('reads the same plan with or without the timestamp prefix', () => {
    expect(read('plan-tgw-create-plain.log').resources).toEqual(read('plan-tgw-create.log').resources);
    expect(read('plan-tgw-create-plain.log').unreadable).toEqual([]);
  });

  it('reads "must be replaced" as replace', () => {
    const p = read('plan-tgw-replace.log');
    expect(p.unreadable).toEqual([]);
    expect(p.resources.find((r) => r.address === conn(V1))?.action).toBe('replace');
  });

  it('puts a line it does not recognise in unreadable', () => {
    const p = read('plan-tgw-unknown-block.log');
    expect(p.unreadable.length).toBeGreaterThan(0);
    expect(p.unreadable.join(' ')).toContain('some_new_block');
  });

  it('skips a Changes to Outputs section', () => {
    const p = read('plan-tgw-outputs.log');
    expect(p.unreadable).toEqual([]);
    expect(p.resources).toEqual(read('plan-tgw-create.log').resources);
  });

  it('still checks the Plan count when there is an outputs section', () => {
    const log = readFileSync(join(__dirname, 'fixtures/schematics/plan-tgw-outputs.log'), 'utf8').replace('3 to add', '2 to add');
    expect(readPlan(log, 'j', NOW).unreadable.join(' ')).toContain('Plan:');
  });

  it('reads a Warning block outside the actions as harmless but still flags an Error line', () => {
    expect(read('plan-tgw-warning.log').unreadable).toEqual([]);
    const log = readFileSync(join(__dirname, 'fixtures/schematics/plan-tgw-create-plain.log'), 'utf8') + 'Error: Provider produced inconsistent result\n';
    expect(readPlan(log, 'j', NOW).unreadable.join(' ')).toContain('Error:');
  });

  it('reads "No changes" as an empty plan', () => {
    const p = read('plan-tgw-no-changes.log');
    expect(p.resources).toEqual([]);
    expect(p.unreadable).toEqual([]);
  });

  it('flags a Plan line that does not match the list', () => {
    const log = readFileSync(join(__dirname, 'fixtures/schematics/plan-tgw-create.log'), 'utf8').replace('3 to add', '2 to add');
    expect(readPlan(log, 'j', NOW).unreadable.join(' ')).toContain('Plan:');
  });

  it('flags a list that never reaches its Plan line', () => {
    const log = readFileSync(join(__dirname, 'fixtures/schematics/plan-tgw-create.log'), 'utf8').split('\n').filter((l) => !l.includes('Plan: 3')).join('\n');
    expect(readPlan(log, 'j', NOW).unreadable.length).toBeGreaterThan(0);
  });

  it('flags a resource type it does not know', () => {
    const log = readFileSync(join(__dirname, 'fixtures/schematics/plan-tgw-create-plain.log'), 'utf8').replaceAll('ibm_tg_gateway', 'ibm_is_vpc');
    expect(readPlan(log, 'j', NOW).unreadable.join(' ')).toContain('resource type not understood');
  });

  it('says "no plan found" for an empty log or a log without a list of actions', () => {
    expect(readPlan('', 'j', NOW).unreadable).toEqual(['no plan found']);
    expect(read('plan-tgw-no-plan.log').unreadable).toEqual(['no plan found']);
    expect(read('plan-tgw-no-plan.log').resources).toEqual([]);
  });
});

describe('samePlan', () => {
  const created = read('plan-tgw-create.log');

  it('is same for an identical plan, even when the job and time differ', () => {
    expect(samePlan(created, read('plan-tgw-create-plain.log', 'job2'), [])).toEqual({ same: true });
  });

  it('is different when a connection would be replaced', () => {
    const r = samePlan(created, read('plan-tgw-replace.log'), []);
    expect(r.same).toBe(false);
    if (!r.same) expect(r.differences.join(' ')).toContain(conn(V1));
  });

  it('is different when part of either plan could not be read', () => {
    for (const [a, b] of [[created, read('plan-tgw-unknown-block.log')], [read('plan-tgw-unknown-block.log'), created]]) {
      const r = samePlan(a, b, []);
      expect(r.same).toBe(false);
      if (!r.same) expect(r.differences.join(' ')).toContain('could not be read');
    }
  });

  it('is different when the new log has no plan', () => {
    expect(samePlan(created, readPlan('', 'j', NOW), []).same).toBe(false);
  });

  it('does not count (known after apply) values as differences', () => {
    const a = read('plan-tgw-known-after-apply.log');
    expect(samePlan(a, read('plan-tgw-known-after-apply.log', 'job9'), [])).toEqual({ same: true });
  });

  it('counts a value that was known and is now unknown as a difference', () => {
    expect(samePlan(created, read('plan-tgw-known-after-apply.log'), []).same).toBe(false);
  });

  it('is same when the gateway is built and the new plan has only the two connections', () => {
    expect(samePlan(created, read('plan-tgw-connections-only.log'), [gwBuilt])).toEqual({ same: true });
  });

  it('is different when the gateway is not built (or is gone) and the plan has only the connections', () => {
    expect(samePlan(created, read('plan-tgw-connections-only.log'), []).same).toBe(false);
    expect(samePlan(created, read('plan-tgw-connections-only.log'), [{ ...gwBuilt, gone_at: NOW }]).same).toBe(false);
  });

  it('does not treat a gateway item with another name as built', () => {
    expect(samePlan(created, read('plan-tgw-connections-only.log'), [{ ...gwBuilt, name: 'other' }]).same).toBe(false);
  });

  it('subtracts a built connection matched by its network_id, and only that one', () => {
    const c1: LedgerItem = { type: 'ibm_tg_connection', id: 'c1', crn: V1, name: 'aa-dep1-0', seen_at: NOW };
    const lines = readFileSync(join(__dirname, 'fixtures/schematics/plan-tgw-connections-only.log'), 'utf8').split('\n');
    const first = lines.findIndex((l) => l.includes('# ibm_tg_connection') && l.includes(V1));
    const end = lines.findIndex((l, i) => i > first && l.endsWith('|     }'));
    const withoutV1 = [...lines.slice(0, first), ...lines.slice(end + 2)].join('\n').replace('Plan: 2 to add', 'Plan: 1 to add');
    const onlySecond = readPlan(withoutV1, 'j', NOW);
    expect(onlySecond.unreadable).toEqual([]);
    expect(onlySecond.resources.map((r) => r.address)).toEqual([conn(V2)]);
    expect(samePlan(created, onlySecond, [gwBuilt, c1])).toEqual({ same: true });
    expect(samePlan(created, onlySecond, [gwBuilt]).same).toBe(false);
    expect(samePlan(created, onlySecond, [gwBuilt, { ...c1, gone_at: NOW }]).same).toBe(false);
    expect(samePlan(created, onlySecond, [gwBuilt, { ...c1, crn: undefined }]).same).toBe(false);
  });

  it('is different when the new plan adds a third connection, naming its address', () => {
    const r = samePlan(created, read('plan-tgw-three-connections.log'), []);
    expect(r.same).toBe(false);
    if (!r.same) expect(r.differences.join(' ')).toContain(conn(V3));
  });

  it('is same for a create plan with a Warning block after the Plan line', () => {
    expect(samePlan(created, read('plan-tgw-warning.log'), [])).toEqual({ same: true });
  });

  it('is same for a create plan with an outputs section', () => {
    expect(samePlan(created, read('plan-tgw-outputs.log'), [])).toEqual({ same: true });
  });

  it('is same when everything is built and the new log says no changes; not same with an empty ledger', () => {
    const none = read('plan-tgw-no-changes.log');
    const c = (vpc: string, i: number): LedgerItem => ({ type: 'ibm_tg_connection', id: `c${i}`, crn: vpc, name: `aa-dep1-${i}`, seen_at: NOW });
    expect(samePlan(created, none, [gwBuilt, c(V1, 0), c(V2, 1)])).toEqual({ same: true });
    expect(samePlan(created, none, []).same).toBe(false);
  });

  it('is different when a connection has another network_id', () => {
    const r = samePlan(created, read('plan-tgw-other-network.log'), []);
    expect(r.same).toBe(false);
    if (!r.same) expect(r.differences.join(' ')).toContain('network_id');
  });
});
