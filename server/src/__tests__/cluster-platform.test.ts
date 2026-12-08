import { describe, it, expect, vi } from 'vitest';
import { createPlatform, COS_STANDARD_PLAN } from '../deploy/cluster/platform.js';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const auth = { token: async () => 'SECRET-TOKEN' };

function setup(res: () => Response) {
  const f = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => res());
  return { f, p: createPlatform(auth, { fetch: f as unknown as typeof fetch }) };
}
const call = (f: ReturnType<typeof setup>['f'], n = 0) => ({ url: String(f.mock.calls[n][0]), init: f.mock.calls[n][1] as RequestInit });

describe('platform client', () => {
  it('groupId finds aa-deploy-rg', async () => {
    const { f, p } = setup(() => json({ resources: [{ id: 'rg-1', name: 'aa-deploy-rg' }] }));
    expect(await p.groupId('aa-deploy-rg')).toBe('rg-1');
    expect(call(f).url).toBe('https://resource-controller.cloud.ibm.com/v2/resource_groups?name=aa-deploy-rg');
    expect(call(f).init.redirect).toBe('error');
    const none = setup(() => json({ resources: [] }));
    expect(await none.p.groupId('x')).toBeUndefined();
  });

  it('listInstances follows every page and leaves out removed instances', async () => {
    const pages = [
      json({ resources: Array.from({ length: 100 }, (_, i) => ({ name: `gone-${i}`, state: 'removed' })), next_url: '/v2/resource_instances?resource_group_id=rg-1&limit=100&start=p2' }),
      json({ resources: Array.from({ length: 50 }, (_, i) => ({ name: `live-${i}`, state: 'active', resource_id: 'cos' })) }),
    ];
    const { f, p } = setup(() => pages.shift()!);
    const got = await p.listInstances('rg-1');
    expect(got).toHaveLength(50);
    expect(f).toHaveBeenCalledTimes(2);
    expect(call(f, 1).url).toBe('https://resource-controller.cloud.ibm.com/v2/resource_instances?resource_group_id=rg-1&limit=100&start=p2');
  });
  it('listInstances refuses a next page on another host', async () => {
    const { p } = setup(() => json({ resources: [], next_url: 'https://evil.example/x' }));
    await expect(p.listInstances('rg-1')).rejects.toThrow();
  });
  it('groupName reads a group by ID, and a 404 is undefined', async () => {
    const { f, p } = setup(() => json({ id: 'rg-1', name: 'aa-x' }));
    expect(await p.groupName('rg-1')).toBe('aa-x');
    expect(call(f).url).toBe('https://resource-controller.cloud.ibm.com/v2/resource_groups/rg-1');
    expect(await setup(() => json({}, 404)).p.groupName('rg-1')).toBeUndefined();
  });

  it('createCos posts the standard plan in the group and returns crn and guid', async () => {
    const { f, p } = setup(() => json({ crn: 'crn:v1:cos', guid: 'g-1' }, 201));
    expect(await p.createCos('aa-d1-registry', 'rg-1')).toEqual({ crn: 'crn:v1:cos', guid: 'g-1' });
    const { url, init } = call(f);
    expect(url).toBe('https://resource-controller.cloud.ibm.com/v2/resource_instances');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ name: 'aa-d1-registry', target: 'global', resource_group: 'rg-1', resource_plan_id: COS_STANDARD_PLAN });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer SECRET-TOKEN');
  });

  it('findInstanceByName ignores removed instances', async () => {
    const { f, p } = setup(() =>
      json({ resources: [{ crn: 'c0', guid: 'g0', state: 'removed' }, { crn: 'c1', guid: 'g1', state: 'active' }] }),
    );
    expect(await p.findInstanceByName('aa-d1-registry', 'rg-1')).toEqual({ crn: 'c1', guid: 'g1' });
    expect(call(f).url).toBe('https://resource-controller.cloud.ibm.com/v2/resource_instances?name=aa-d1-registry&resource_group_id=rg-1');
    const gone = setup(() => json({ resources: [{ crn: 'c0', guid: 'g0', state: 'removed' }] }));
    expect(await gone.p.findInstanceByName('n', 'rg')).toBeUndefined();
  });

  it('findInstanceByName ignores instances waiting for reclamation after a delete', async () => {
    const { p } = setup(() => json({ resources: [{ crn: 'c0', guid: 'g0', state: 'pending_reclamation' }] }));
    expect(await p.findInstanceByName('n', 'rg')).toBeUndefined();
  });

  it('deleteCos treats 404 and 410 as done', async () => {
    for (const status of [204, 404, 410]) {
      const { f, p } = setup(() => new Response(null, { status }));
      await expect(p.deleteCos('g-1')).resolves.toBeUndefined();
      expect(call(f).url).toBe('https://resource-controller.cloud.ibm.com/v2/resource_instances/g-1?recursive=true');
      expect(call(f).init.method).toBe('DELETE');
    }
    const bad = setup(() => json({ message: 'nope' }, 500));
    await expect(bad.p.deleteCos('g-1')).rejects.toThrow(/500.*nope/);
  });

  it('getCos returns the state and the group, and undefined on 404', async () => {
    expect(await setup(() => json({ state: 'active', resource_group_id: 'rg-1' })).p.getCos('g')).toEqual({ state: 'active', resource_group_id: 'rg-1' });
    expect(await setup(() => json({}, 404)).p.getCos('g')).toBeUndefined();
  });

  it('createGroup posts the name and the account to the resource controller', async () => {
    const { f, p } = setup(() => json({ id: 'rg-new' }, 201));
    await p.createGroup('aa-d-1', 'acc1');
    const { url, init } = call(f);
    expect(url).toBe('https://resource-controller.cloud.ibm.com/v2/resource_groups');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ name: 'aa-d-1', account_id: 'acc1' });
  });

  it('attachTag posts the tag for the CRN', async () => {
    const { f, p } = setup(() => json({}));
    await p.attachTag('crn:v1:cluster', 'aa-deployment:d1');
    const { url, init } = call(f);
    expect(url).toBe('https://tags.global-search-tagging.cloud.ibm.com/v3/tags/attach?tag_type=user');
    expect(JSON.parse(String(init.body))).toEqual({ resources: [{ resource_id: 'crn:v1:cluster' }], tag_names: ['aa-deployment:d1'] });
  });

  it('an auth failure is not reported as a network failure, and errors never carry the token', async () => {
    const f = vi.fn();
    const p = createPlatform({ token: async () => { throw new Error('auth broke'); } }, { fetch: f as unknown as typeof fetch });
    await expect(p.groupId('x')).rejects.toThrow('auth broke');
    const net = createPlatform(auth, { fetch: (async () => { throw new Error('SECRET-TOKEN'); }) as unknown as typeof fetch });
    await expect(net.groupId('x')).rejects.toThrow(/could not be reached/);
    await expect(net.groupId('x')).rejects.not.toThrow(/SECRET/);
  });
});
