import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ApiError } from '../ibm/errors.js';
import { canCreate } from '../ibm/canCreate.js';
import type { IbmClient } from '../ibm/client.js';

const fx = (n: string) => (JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf-8')) as { policies: unknown[] }).policies;
const ADMIN = fx('iam-policies-admin-group.json');
const VPC = fx('iam-policies-vpc-group.json');

const ACC = 'acc1';
const base = 'https://iam.cloud.ibm.com';
const rg = (id: string, name: string) => ({ id, name });

type Routes = Record<string, unknown[] | number>;
function fake(routes: Routes) {
  const seen: string[] = [];
  const client = {
    async getAll(url: string, key: string) {
      seen.push(url);
      const hit = routes[url];
      if (hit === undefined) throw new ApiError(404, { method: 'GET', url, status: 404 });
      if (typeof hit === 'number') throw new ApiError(hit, { method: 'GET', url, status: hit });
      void key;
      return { items: hit, calls: [] };
    },
  } as unknown as IbmClient;
  return { client, seen };
}
const RG_URL = `https://resource-controller.cloud.ibm.com/v2/resource_groups?account_id=${ACC}`;
const GROUPS = `${base}/v2/groups?account_id=${ACC}&iam_id=u1`;
const DIRECT = `${base}/v1/policies?account_id=${ACC}&iam_id=u1&type=access`;
const GP = (g: string) => `${base}/v1/policies?account_id=${ACC}&access_group_id=${g}&type=access`;

const pol = (roles: string[], attrs: [string, string][], extra: object = {}) => ({
  id: 'p',
  roles: roles.map((r) => ({ role_id: `crn:v1:bluemix:public:iam::::role:${r}` })),
  resources: [{ attributes: [{ name: 'accountId', value: ACC, operator: 'stringEquals' }, ...attrs.map(([name, value]) => ({ name, value, operator: 'stringEquals' }))] }],
  ...extra,
});

const routes = (direct: unknown[], group: unknown[] = []): Routes => ({
  [RG_URL]: [rg('rg1', 'target'), rg('rg2', 'other')],
  [GROUPS]: [{ id: 'g1' }],
  [DIRECT]: direct,
  [GP('g1')]: group,
});
const run = (r: Routes) => canCreate(fake(r).client, 'u1', 'target', ACC);

describe('canCreate', () => {
  it('says yes for the real admin group policies', async () => {
    expect((await run(routes([], ADMIN))).ok).toBe(true);
  });
  it('says no for the real is.instance-only group', async () => {
    const r = await run(routes([], VPC));
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Editor or Administrator/);
  });
  it('makes the calls in order, with the user, group and policy reads', async () => {
    const f = fake(routes([], ADMIN));
    await canCreate(f.client, 'u1', 'target', ACC);
    expect(f.seen).toEqual([RG_URL, GROUPS, DIRECT, GP('g1')]);
  });
  it('counts a direct Editor on service is, serviceType service, or either with the target group', async () => {
    for (const attrs of [[], [['serviceName', 'is']], [['serviceType', 'service']], [['serviceName', 'is'], ['resourceGroupId', 'rg1']], [['serviceType', 'service'], ['resourceGroupId', 'rg1']], [['resourceGroupId', 'rg1']]] as [string, string][][]) {
      expect((await run(routes([pol(['Editor'], attrs)]))).ok, JSON.stringify(attrs)).toBe(true);
    }
    expect((await run(routes([pol(['Administrator'], [])]))).ok).toBe(true);
  });
  it('does not count other resource groups, other attributes, rules, sub-services or lesser roles', async () => {
    const no: object[] = [
      pol(['Editor'], [['resourceGroupId', 'rg2']]),
      pol(['Editor'], [['serviceName', 'is'], ['resourceGroupId', 'rg2']]),
      pol(['Editor'], [['serviceName', 'is.instance']]),
      pol(['Editor'], [['serviceName', 'is'], ['resourceType', 'vpc']]),
      pol(['Editor'], [['serviceName', 'is'], ['serviceInstance', 'x']]),
      pol(['Editor'], [['serviceName', 'is'], ['region', 'us-south']]),
      pol(['Editor'], [['serviceName', 'is'], ['tag:owner', 'x']]),
      pol(['Editor'], [['serviceName', 'is'], ['serviceType', 'service']]),
      pol(['Editor'], [['serviceName', 'cos']]),
      pol(['Editor'], [], { rule: { operator: 'and' } }),
      pol(['Viewer', 'Operator'], []),
    ];
    for (const p of no) expect((await run(routes([p]))).ok, JSON.stringify(p)).toBe(false);
  });
  it('reads a failure as "could not check"', async () => {
    const r = routes([]);
    r[DIRECT] = 503;
    expect(await run(r)).toEqual({ ok: false, reason: 'Could not check your access: status 503.' });
    const r2 = routes([]);
    r2[GP('g1')] = 403;
    expect((await run(r2)).reason).toBe('Could not check your access: status 403.');
  });
  it('says so when the group is not in the account', async () => {
    const r = routes([]);
    r[RG_URL] = [rg('rg2', 'other')];
    const out = await run(r);
    expect(out.ok).toBe(false);
    expect(out.reason).toMatch(/target/);
  });

  it('containers-kubernetes Operator in the group qualifies', async () => {
    const r = routes([], [pol(['Operator'], [['serviceName', 'containers-kubernetes'], ['resourceGroupId', 'rg1']])]);
    expect((await canCreate(fake(r).client, 'u1', 'target', ACC, 'containers-kubernetes')).ok).toBe(true);
  });
  it('is Editor alone does not qualify for containers-kubernetes', async () => {
    const r = await canCreate(fake(routes([pol(['Editor'], [['serviceName', 'is']])])).client, 'u1', 'target', ACC, 'containers-kubernetes');
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/Operator, Editor or Administrator role on Kubernetes Service/);
  });
  it('Operator alone does not qualify for is', async () => {
    expect((await run(routes([pol(['Operator'], [['serviceName', 'is']])]))).ok).toBe(false);
  });
  it('schematics needs the Manager service role as well as Editor or Administrator, and names whichever is missing', async () => {
    const svc = (roles: string[]) => ({ ...pol([], [['serviceName', 'schematics'], ['resourceGroupId', 'rg1']]), roles: roles.map((r) => ({ role_id: `crn:v1:bluemix:public:iam::::${r}` })) });
    const check = (policies: unknown[]) => canCreate(fake(routes([], policies)).client, 'u1', 'target', ACC, 'schematics');
    expect(await check([svc(['role:Editor'])])).toEqual({ ok: false, reason: 'You do not have the Manager service role on Schematics in the resource group target. Ask an administrator for it.' });
    expect(await check([svc(['serviceRole:Manager'])])).toEqual({ ok: false, reason: 'You do not have the Editor or Administrator role on Schematics in the resource group target. Ask an administrator for it.' });
    expect((await check([svc(['role:Editor', 'serviceRole:Manager'])])).ok).toBe(true);
    expect((await check([svc(['role:Administrator']), svc(['serviceRole:Manager'])])).ok).toBe(true);
    expect((await check([svc(['role:Editor']), { ...svc(['serviceRole:Manager']), resources: [{ attributes: [{ name: 'serviceName', value: 'schematics' }, { name: 'resourceGroupId', value: 'rg-other' }] }] }])).ok).toBe(false);
  });
  it.each([
    ['project', 'IBM Cloud Projects'],
  ] as const)('%s needs Editor or Administrator on its own service in the group, and names it when missing', async (service, name) => {
    const ok = routes([], [pol(['Editor'], [['serviceName', service], ['resourceGroupId', 'rg1']])]);
    expect((await canCreate(fake(ok).client, 'u1', 'target', ACC, service)).ok).toBe(true);
    const r = await canCreate(fake(routes([pol(['Editor'], [['serviceName', 'is']])])).client, 'u1', 'target', ACC, service);
    expect(r).toEqual({ ok: false, reason: `You do not have the Editor or Administrator role on ${name} in the resource group target. Ask an administrator for it.` });
  });
});
