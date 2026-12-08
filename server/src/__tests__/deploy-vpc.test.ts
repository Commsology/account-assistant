import { describe, expect, it, vi } from 'vitest';
import { createVpcClient, VPC_API_VERSION, VpcError } from '../deploy/vpc.js';

const HOST = 'https://eu-de.iaas.cloud.ibm.com';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A fake keyed by URL path: each collection answers with its items unless overridden. */
function fake(over: Record<string, (url: string) => Response> = {}, items: Record<string, unknown[]> = {}) {
  return vi.fn(async (url: string) => {
    const path = new URL(url).pathname.replace('/v1/', '');
    if (over[path]) return over[path](url);
    return json({ [path]: items[path] ?? [] });
  });
}
const client = (f: ReturnType<typeof fake>) => createVpcClient({ token: async () => 'tok-123' }, { fetch: f as never });

describe('vpc client', () => {
  it('reads each collection with GET, the version and generation params and the bearer token', async () => {
    const f = fake({}, { vpcs: [{ id: 'v1', crn: 'crn:v1', name: 'my-vpc' }], subnets: [{ id: 's1', crn: 'crn:s1', name: 'sn', vpc: { id: 'v1' }, zone: { name: 'eu-de-1' } }] });
    const inv = await client(f).inventory('eu-de');
    expect(f).toHaveBeenCalledTimes(8);
    const paths = f.mock.calls.map((c) => new URL(c[0]).pathname).sort();
    expect(paths).toEqual(['vpcs', 'subnets', 'instances', 'public_gateways', 'floating_ips', 'security_groups', 'network_acls', 'load_balancers'].map((p) => `/v1/${p}`).sort());
    for (const [url, init] of f.mock.calls as unknown as [string, RequestInit & { headers: Record<string, string> }][]) {
      expect(url.startsWith(`${HOST}/v1/`)).toBe(true);
      expect(new URL(url).searchParams.get('version')).toBe(VPC_API_VERSION);
      expect(new URL(url).searchParams.get('generation')).toBe('2');
      expect(new URL(url).searchParams.get('limit')).toBe('100');
      expect(init.method).toBe('GET');
      expect(init.headers.Authorization).toBe('Bearer tok-123');
    }
    expect(inv.failed).toEqual([]);
    expect(inv.vpcs).toEqual([{ id: 'v1', crn: 'crn:v1', name: 'my-vpc' }]);
    expect(inv.subnets[0]).toMatchObject({ id: 's1', vpc: 'v1', zone: 'eu-de-1' });
  });
  it('vpc Subnet maps cidr and public_gateway', async () => {
    const f = fake({}, { subnets: [
      { id: 's1', crn: 'c1', name: 'a', vpc: { id: 'v1' }, zone: { name: 'eu-de-1' }, ipv4_cidr_block: '10.1.0.0/24', public_gateway: { id: 'pgw-1' } },
      { id: 's2', crn: 'c2', name: 'b', vpc: { id: 'v1' }, zone: { name: 'eu-de-2' }, ipv4_cidr_block: '10.2.0.0/24' },
    ] });
    const inv = await client(f).inventory('eu-de');
    expect(inv.subnets[0]).toMatchObject({ cidr: '10.1.0.0/24', public_gateway: 'pgw-1' });
    expect(inv.subnets[1].cidr).toBe('10.2.0.0/24');
    expect(inv.subnets[1].public_gateway).toBeUndefined();
  });
  it('follows next.href within the region host', async () => {
    const f = fake({
      vpcs: (url) => (url.includes('start=2') ? json({ vpcs: [{ id: 'v2', crn: 'c2', name: 'b' }] }) : json({ vpcs: [{ id: 'v1', crn: 'c1', name: 'a' }], next: { href: `${HOST}/v1/vpcs?start=2&limit=100` } })),
    });
    expect((await client(f).inventory('eu-de')).vpcs.map((v) => v.id)).toEqual(['v1', 'v2']);
  });
  it('a next.href on another host fails that collection, makes no request to it, and keeps the others', async () => {
    const f = fake({ vpcs: () => json({ vpcs: [], next: { href: 'https://evil.example/v1/vpcs?start=2' } }) }, { subnets: [{ id: 's1', crn: 'c', name: 'n', vpc: { id: 'v' }, zone: { name: 'z' } }] });
    const inv = await client(f).inventory('eu-de');
    expect(inv.failed).toEqual(['vpcs']);
    expect(inv.subnets.length).toBe(1);
    expect(f.mock.calls.some((c) => c[0].includes('evil.example'))).toBe(false);
  });
  it('a 403 on load_balancers puts it in failed and keeps the rest', async () => {
    const f = fake({ load_balancers: () => json({ errors: [] }, 403) }, { vpcs: [{ id: 'v1', crn: 'c', name: 'a' }] });
    const inv = await client(f).inventory('eu-de');
    expect(inv.failed).toEqual(['load_balancers']);
    expect(inv.loadBalancers).toEqual([]);
    expect(inv.vpcs.length).toBe(1);
  });
  it('rejects a region like "x/../evil" before any request', async () => {
    const f = fake();
    await expect(client(f).inventory('x/../evil')).rejects.toBeInstanceOf(VpcError);
    expect(f).not.toHaveBeenCalled();
  });
  it('VpcError text holds no body or token', async () => {
    const f = vi.fn(async () => new Response('SECRET-BODY tok-123', { status: 500 }));
    const c = createVpcClient({ token: async () => 'tok-123' }, { fetch: f as never });
    const inv = await c.inventory('eu-de');
    expect(inv.failed.length).toBe(8);
    const err = await createVpcClient({ token: async () => 'tok-123' }, { fetch: (async () => { throw new Error('SECRET-BODY tok-123'); }) as never }).inventory('x/y').catch((e: Error) => e);
    expect(err).toBeInstanceOf(VpcError);
    expect((err as Error).message).not.toMatch(/SECRET-BODY|tok-123/);
  });
  it('sends redirect: error on every request', async () => {
    const f = fake();
    await client(f).inventory('eu-de');
    for (const c of f.mock.calls as unknown as [string, RequestInit][]) expect(c[1].redirect).toBe('error');
  });
  it('a 3xx answer fails that collection and keeps the others', async () => {
    const f = fake({ subnets: () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }) }, { vpcs: [{ id: 'v1', crn: 'c', name: 'a' }] });
    const inv = await client(f).inventory('eu-de');
    expect(inv.failed).toEqual(['subnets']);
    expect(inv.vpcs.length).toBe(1);
  });
  it('a next.href with the right prefix but another origin fails that collection', async () => {
    const f = fake({ vpcs: () => json({ vpcs: [], next: { href: `${HOST}@evil.example/v1/vpcs` } }) });
    const inv = await client(f).inventory('eu-de');
    expect(inv.failed).toEqual(['vpcs']);
    expect(f.mock.calls.some((c) => c[0].includes('evil.example'))).toBe(false);
  });
  it('stops at 20 pages and fails that collection', async () => {
    const f = fake({ vpcs: () => json({ vpcs: [{ id: 'v', crn: 'c', name: 'n' }], next: { href: `${HOST}/v1/vpcs?start=x` } }) });
    const inv = await client(f).inventory('eu-de');
    expect(inv.failed).toEqual(['vpcs']);
    expect(f.mock.calls.filter((c) => c[0].includes('/v1/vpcs')).length).toBe(20);
  });
  it('a page failing partway fails only that collection', async () => {
    const f = fake({ vpcs: (url) => (url.includes('start=2') ? json({}, 500) : json({ vpcs: [{ id: 'v1', crn: 'c', name: 'a' }], next: { href: `${HOST}/v1/vpcs?start=2` } })) }, { subnets: [{ id: 's1', crn: 'c', name: 'n', vpc: { id: 'v' }, zone: { name: 'z' } }] });
    const inv = await client(f).inventory('eu-de');
    expect(inv.failed).toEqual(['vpcs']);
    expect(inv.vpcs).toEqual([]);
    expect(inv.subnets.length).toBe(1);
  });
  it('one deadline covers every page and collection: when it passes, the rest fail', async () => {
    vi.useFakeTimers();
    try {
      // The token never arrives for subnets onward; the deadline must still end the call.
      const f = fake({}, { vpcs: [{ id: 'v1', crn: 'c', name: 'a' }] });
      let n = 0;
      const c = createVpcClient({ token: () => (n++ === 0 ? Promise.resolve('t') : new Promise<string>(() => undefined)) }, { fetch: f as never });
      const p = c.inventory('eu-de');
      await vi.advanceTimersByTimeAsync(91_000);
      const inv = await p;
      expect(inv.failed.length).toBe(7);
      expect(inv.vpcs.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('vpc client describe', () => {
  it('reads one VPC: name, status, sorted address prefixes and the number of routing tables', async () => {
    const f = fake({
      'vpcs/v1': () => json({ id: 'v1', crn: 'c1', name: 'my-vpc', status: 'available' }),
      'vpcs/v1/address_prefixes': () => json({ address_prefixes: [{ cidr: '10.2.0.0/16' }, { cidr: '10.1.0.0/16' }] }),
      'vpcs/v1/routing_tables': () => json({ routing_tables: [{ id: 'r1' }] }),
    });
    expect(await client(f).describe('eu-de', 'v1')).toEqual({ name: 'my-vpc', status: 'available', addressPrefixes: ['10.1.0.0/16', '10.2.0.0/16'], routingTables: 1 });
    expect(f.mock.calls.map((c) => new URL(c[0]).pathname).sort()).toEqual(['/v1/vpcs/v1', '/v1/vpcs/v1/address_prefixes', '/v1/vpcs/v1/routing_tables']);
  });
  it('fails with a VpcError when the VPC is not listed or the id is not safe', async () => {
    await expect(client(fake({ 'vpcs/v1': () => json({}, 404) })).describe('eu-de', 'v1')).rejects.toBeInstanceOf(VpcError);
    const f = fake();
    await expect(client(f).describe('eu-de', 'v1/../x')).rejects.toBeInstanceOf(VpcError);
    expect(f).not.toHaveBeenCalled();
  });
});
