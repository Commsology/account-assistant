import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeployService } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';
import { createMemoryStore } from '../store/memory.js';

const stepCluster = vi.fn();
vi.mock('../deploy/cluster/steps.js', () => ({ stepCluster: (...a: unknown[]) => stepCluster(...a) }));
const stepCustom = vi.fn();
vi.mock('../deploy/custom/steps.js', () => ({ stepCustom: (...a: unknown[]) => stepCustom(...a) }));
const { startStepper } = await import('../deploy/cluster/stepper.js');

const dep = (id: string, over: Partial<Deployment> = {}): Deployment => ({
  id, iam_id: 'u1', account_id: 'acct', created: 't', entry_id: 'rovs:cluster', flavor: 'rovs', locator: '', name: id, region: 'eu-de', resource_group: 'rg', inputs: {},
  state: 'deploying', engine: 'cluster', config_version: 1, progress: {}, ...over,
});

async function setup(list: Deployment[]) {
  const store = createMemoryStore();
  for (const d of list) await store.putDeployment(d);
  let tick: () => void = () => {};
  const clear = vi.fn();
  const setTimer = vi.fn((fn: () => void) => { tick = fn; return 7 as never; }) as unknown as typeof setInterval;
  const stepper = startStepper({} as DeployService, store, { setTimer, clearTimer: clear as unknown as typeof clearInterval });
  return { fire: () => tick(), clear, stepper, setTimer };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

afterEach(() => { stepCluster.mockReset(); stepCustom.mockReset(); });

describe('cluster stepper', () => {
  it('tick steps only cluster deployments in deploying or removing', async () => {
    stepCluster.mockImplementation(async (_s, _i, id: string) => dep(id, { state: 'deploying' }));
    const t = await setup([
      dep('a'), dep('b', { state: 'removing' }), dep('c', { state: 'deployed' }), dep('d', { engine: 'projects' }), dep('e', { engine: undefined }),
    ]);
    t.fire();
    await settle();
    expect(stepCluster.mock.calls.map((c) => c[2]).sort()).toEqual(['a', 'b']);
    expect(stepCluster.mock.calls[0][1]).toBe('u1');
  });

  it('tick steps custom builds that are deploying or removing, with stepCustom', async () => {
    stepCustom.mockImplementation(async (_s, _i, id: string) => dep(id, { engine: 'custom' }));
    const t = await setup([dep('a', { engine: 'custom' }), dep('b', { engine: 'custom', state: 'validating' }), dep('c', { engine: 'custom', state: 'deployed' }), dep('d', { engine: 'custom', state: 'removing' })]);
    t.fire();
    await settle();
    expect(stepCustom.mock.calls.map((c) => c[2])).toEqual(['a', 'd']);
    expect(stepCluster).not.toHaveBeenCalled();
  });

  it('overlapping ticks are skipped', async () => {
    let release: () => void = () => {};
    stepCluster.mockImplementation(() => new Promise((r) => { release = () => r(dep('a')); }));
    const t = await setup([dep('a')]);
    t.fire();
    await settle();
    t.fire();
    await settle();
    expect(stepCluster).toHaveBeenCalledTimes(1);
    release();
    await settle();
    t.fire();
    await settle();
    expect(stepCluster).toHaveBeenCalledTimes(2);
  });

  it('an error in one deployment does not stop the others', async () => {
    stepCluster.mockImplementation(async (_s, _i, id: string) => {
      if (id === 'a') throw new Error('secret-key-123');
      return dep(id);
    });
    const t = await setup([dep('a'), dep('b')]);
    t.fire();
    await settle();
    expect(stepCluster.mock.calls.map((c) => c[2]).sort()).toEqual(['a', 'b']);
  });

  it('stop clears the timer', async () => {
    const t = await setup([]);
    t.stepper.stop();
    expect(t.clear).toHaveBeenCalledWith(7);
  });

  it('defaults to every 2 minutes', async () => {
    const t = await setup([]);
    expect((t.setTimer as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe(120000);
  });
});
