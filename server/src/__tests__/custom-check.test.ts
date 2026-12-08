import { describe, expect, it, vi } from 'vitest';
import { checkTransitGateway, MAX_GATEWAYS_PER_VPC } from '../deploy/custom/check.js';
import type { ToolContext } from '../tools/types.js';

const crn = (region: string, id: string) => `crn:v1:bluemix:public:is:${region}:a/acct::vpc:${id}`;
type Fake = { region?: string; group?: string; prefixes?: string[]; unreadable?: boolean };

/** A person's client that answers VPC reads from a table keyed by VPC id. */
function ctxWith(vpcs: Record<string, Fake>) {
  const get = vi.fn(async (url: string) => {
    const id = /\/vpcs\/([^/?]+)/.exec(url)![1];
    const v = vpcs[id];
    if (!v || v.unreadable) throw new Error('403');
    return { data: { id, crn: crn(v.region ?? 'eu-de', id), name: `name-${id}`, resource_group: { id: `rg-${v.group ?? 'aa-deploy'}`, name: v.group ?? 'aa-deploy' } }, call: {} };
  });
  const getAll = vi.fn(async (url: string) => {
    const id = /\/vpcs\/([^/]+)\/address_prefixes/.exec(url)![1];
    return { items: (vpcs[id].prefixes ?? ['10.1.0.0/16']).map((cidr) => ({ cidr })), calls: [] };
  });
  return { ctx: { client: { get, getAll } } as unknown as ToolContext, get, getAll };
}
const tgw = (counts: Record<string, number> = {}) => ({ gatewaysFor: vi.fn(async (c: string) => Array.from({ length: counts[c] ?? 0 }, (_, i) => `gw${i}`)) });
const run = (vpcs: Record<string, Fake>, ids: string[], routing: 'auto' | 'local' | 'global', counts: Record<string, number> = {}, location?: string, canChange: (g: string) => Promise<{ ok: boolean; reason: string }> = async () => ({ ok: true, reason: '' })) => {
  const { ctx, get } = ctxWith(vpcs);
  const t = tgw(counts);
  const crns = ids.map((i) => crn(vpcs[i]?.region ?? 'eu-de', i));
  const out = checkTransitGateway({ vpc_crns: crns, routing }, ctx, { tgw: t, groups: ['aa-deploy'], canChange, ...(location ? { location } : {}) });
  return { out, get, t };
};
const reason = async (p: ReturnType<typeof run>) => {
  const o = await p.out;
  if (o.ok) throw new Error('expected a refusal');
  return o.reason;
};

describe('checkTransitGateway', () => {
  it('reads each VPC with the person client and returns the spec parts', async () => {
    const p = run({ a: { prefixes: ['10.1.0.0/16'] }, b: { prefixes: ['10.2.0.0/16'] } }, ['a', 'b'], 'auto');
    const o = await p.out;
    expect(o).toMatchObject({ ok: true, routing: 'local', outside: [] });
    expect(o.ok && o.vpcs).toEqual([
      { crn: crn('eu-de', 'a'), name: 'name-a', region: 'eu-de', resource_group: 'aa-deploy' },
      { crn: crn('eu-de', 'b'), name: 'name-b', region: 'eu-de', resource_group: 'aa-deploy' },
    ]);
    expect(p.get).toHaveBeenCalledTimes(2);
  });

  it('names both VPCs and both ranges when address ranges overlap', async () => {
    const r = await reason(run({ a: { prefixes: ['10.1.0.0/16'] }, b: { prefixes: ['10.1.5.0/24'] } }, ['a', 'b'], 'auto'));
    expect(r).toContain('name-a');
    expect(r).toContain('10.1.0.0/16');
    expect(r).toContain('name-b');
    expect(r).toContain('10.1.5.0/24');
  });

  it('refuses local routing across regions', async () => {
    const r = await reason(run({ a: {}, b: { region: 'us-south', prefixes: ['10.2.0.0/16'] } }, ['a', 'b'], 'local'));
    expect(r).toMatch(/local routing/i);
    expect(r).toContain('global');
  });

  it('auto picks global across regions, and local in one region', async () => {
    const o = await run({ a: {}, b: { region: 'us-south', prefixes: ['10.2.0.0/16'] } }, ['a', 'b'], 'auto').out;
    expect(o).toMatchObject({ ok: true, routing: 'global' });
    expect(await run({ a: {}, b: { region: 'us-south', prefixes: ['10.2.0.0/16'] } }, ['a', 'b'], 'global').out).toMatchObject({ ok: true, routing: 'global' });
  });

  it('refuses local routing when the VPCs are outside the gateway location', async () => {
    const vpcs = { a: { region: 'us-south' }, b: { region: 'us-south', prefixes: ['10.2.0.0/16'] } };
    expect(await reason(run(vpcs, ['a', 'b'], 'local', {}, 'eu-de'))).toMatch(/eu-de/);
  });

  it('lists VPCs from another resource group as outside resources', async () => {
    const o = await run({ a: {}, b: { group: 'other', prefixes: ['10.2.0.0/16'] } }, ['a', 'b'], 'auto').out;
    expect(o.ok && o.outside).toEqual([
      { crn: crn('eu-de', 'b'), name: 'name-b', kind: 'vpc', resource_group: 'other', action: 'joined to the gateway by a new connection; the VPC itself is not changed' },
    ]);
  });

  describe('any existing VPC the user can read', () => {
    const vpcs = { a: {}, b: { group: 'other', prefixes: ['10.2.0.0/16'] } };
    it('is joined, and listed as an outside change with the group the lookup returned, not one the request gave', async () => {
      const o = await run(vpcs, ['a', 'b'], 'auto').out;
      expect(o.ok && o.outside.map((x) => [x.name, x.resource_group])).toEqual([['name-b', 'other']]);
    });
    it('is refused when the lookup of its group fails', async () => {
      const p = run({ a: {}, b: { unreadable: true } }, ['a', 'b'], 'auto');
      expect(await reason(p)).toContain(crn('eu-de', 'b'));
      expect(p.t.gatewaysFor).not.toHaveBeenCalled();
    });
  });

  it('needs change rights on every VPC, including those outside the deployment group', async () => {
    const vpcs = { a: {}, b: { group: 'other', prefixes: ['10.2.0.0/16'] } };
    const canChange = vi.fn(async (g: string) => (g === 'other' ? { ok: false, reason: 'no' } : { ok: true, reason: '' }));
    expect(await reason(run(vpcs, ['a', 'b'], 'auto', {}, undefined, canChange))).toBe('You need change rights on VPC name-b to join it to a gateway.');
    expect(canChange).toHaveBeenCalledWith('other');
    const all = vi.fn(async () => ({ ok: true, reason: '' }));
    expect((await run(vpcs, ['a', 'b'], 'auto', {}, undefined, all).out).ok).toBe(true);
    expect(all).toHaveBeenCalledWith('aa-deploy');
    expect(all).toHaveBeenCalledWith('other');
  });

  it('refuses a VPC the person cannot read, naming it', async () => {
    expect(await reason(run({ a: {}, b: { unreadable: true } }, ['a', 'b'], 'auto'))).toContain(crn('eu-de', 'b'));
  });

  it('refuses a VPC already on the most gateways IBM allows', async () => {
    const r = await reason(run({ a: {}, b: { prefixes: ['10.2.0.0/16'] } }, ['a', 'b'], 'auto', { [crn('eu-de', 'b')]: MAX_GATEWAYS_PER_VPC }));
    expect(r).toContain('name-b');
    expect(r).toContain(String(MAX_GATEWAYS_PER_VPC));
  });

  it('refuses fewer than 2 and more than 10 VPCs, a repeated VPC and a bad CRN, before any read', async () => {
    const { ctx, get } = ctxWith({ a: {} });
    const t = tgw();
    const deps = { tgw: t, groups: ['aa-deploy'], canChange: async () => ({ ok: true, reason: '' }) };
    const ask = async (ids: string[]) => {
      const o = await checkTransitGateway({ vpc_crns: ids, routing: 'auto' }, ctx, deps);
      return o.ok ? 'ok' : o.reason;
    };
    expect(await ask([crn('eu-de', 'a')])).toMatch(/2 to 10/);
    expect(await ask(Array.from({ length: 11 }, (_, i) => crn('eu-de', `v${i}`)))).toMatch(/2 to 10/);
    expect(await ask([crn('eu-de', 'a'), crn('eu-de', 'a')])).toMatch(/more than once/);
    expect(await ask([crn('eu-de', 'a'), 'nonsense'])).toContain('nonsense');
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses an unknown routing value', async () => {
    const { ctx } = ctxWith({ a: {}, b: {} });
    const o = await checkTransitGateway({ vpc_crns: [crn('eu-de', 'a'), crn('eu-de', 'b')], routing: 'sideways' as never }, ctx, { tgw: tgw(), groups: ['g'], canChange: async () => ({ ok: true, reason: '' }) });
    expect(o.ok).toBe(false);
  });
});
