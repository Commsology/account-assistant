import { describe, it, expect, vi } from 'vitest';
import { createTgwClient, TgwError } from '../deploy/custom/tgw.js';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const auth = { token: async () => 'SECRET-TOKEN' };
const BASE = 'https://transit.cloud.ibm.com/v1';
const V = 'version=2024-12-04';

function setup(search?: { byTag: ReturnType<typeof vi.fn> }, ...responses: (() => Response)[]) {
  let i = 0;
  const f = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => responses[Math.min(i++, responses.length - 1)]());
  const tgw = createTgwClient(auth, { fetch: f as unknown as typeof fetch, ...(search ? { search: search as never } : {}) });
  return { f, tgw };
}
const call = (f: ReturnType<typeof setup>['f'], n = 0) => ({ url: String(f.mock.calls[n][0]), init: f.mock.calls[n][1] as RequestInit });

describe('Transit Gateway client', () => {
  it('get reads a gateway with bearer auth and the version query', async () => {
    const { f, tgw } = setup(undefined, () => json({ id: 'gw-1', name: 'n', crn: 'crn:gw', status: 'available', location: 'eu-de', global: false, resource_group: { id: 'rg-1' }, created_at: '2026-11-04T10:00:00Z', extra: 1 }));
    expect(await tgw.get('gw-1')).toEqual({ id: 'gw-1', name: 'n', crn: 'crn:gw', status: 'available', location: 'eu-de', global: false, resource_group_id: 'rg-1', created_at: '2026-11-04T10:00:00Z' });
    const { url, init } = call(f);
    expect(url).toBe(`${BASE}/transit_gateways/gw-1?${V}`);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer SECRET-TOKEN');
  });

  it('get returns undefined on 404', async () => {
    const { tgw } = setup(undefined, () => json({ errors: [] }, 404));
    expect(await tgw.get('gw-1')).toBeUndefined();
  });

  it('connections follows pagination', async () => {
    const { f, tgw } = setup(
      undefined,
      () => json({ connections: [{ id: 'c1', name: 'a', network_type: 'vpc', network_id: 'crn:vpc1', status: 'attached' }], next: { start: 'tok', href: 'x' } }),
      () => json({ connections: [{ id: 'c2', name: 'b', network_type: 'vpc', network_id: 'crn:vpc2', status: 'attached' }] }),
    );
    const c = await tgw.connections('gw-1');
    expect(c.map((x) => x.id)).toEqual(['c1', 'c2']);
    expect(call(f, 0).url).toBe(`${BASE}/transit_gateways/gw-1/connections?${V}&limit=50`);
    expect(call(f, 1).url).toBe(`${BASE}/transit_gateways/gw-1/connections?${V}&limit=50&start=tok`);
  });

  it('deleteConnection and deleteGateway use DELETE, and a 404 counts as done', async () => {
    const a = setup(undefined, () => new Response('', { status: 404 }));
    await a.tgw.deleteConnection('gw-1', 'c1');
    expect(call(a.f).url).toBe(`${BASE}/transit_gateways/gw-1/connections/c1?${V}`);
    expect(call(a.f).init.method).toBe('DELETE');
    const b = setup(undefined, () => new Response(null, { status: 204 }));
    await b.tgw.deleteGateway('gw-1');
    expect(call(b.f).url).toBe(`${BASE}/transit_gateways/gw-1?${V}`);
    expect(call(b.f).init.method).toBe('DELETE');
  });

  it('a failure is a TgwError with the status and IBM description, no secrets', async () => {
    const { tgw } = setup(undefined, () => json({ errors: [{ message: 'gateway has connections' }] }, 409));
    const err = await tgw.deleteGateway('gw-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TgwError);
    expect((err as TgwError).status).toBe(409);
    expect((err as TgwError).message).toContain('gateway has connections');
    expect((err as TgwError).message).not.toContain('SECRET-TOKEN');
  });

  it('gatewaysFor lists the gateways that have a connection to the VPC, once each', async () => {
    const { f, tgw } = setup(undefined, () =>
      json({ connections: [{ id: 'c1', transit_gateway: { id: 'gw-1' } }, { id: 'c2', transit_gateway: { id: 'gw-2' } }, { id: 'c3', transit_gateway: { id: 'gw-1' } }] }),
    );
    expect(await tgw.gatewaysFor('crn:v1:vpc 1')).toEqual(['gw-1', 'gw-2']);
    expect(call(f).url).toBe(`${BASE}/connections?${V}&limit=50&network_id=${encodeURIComponent('crn:v1:vpc 1')}`);
  });

  it('findByTag uses the injected search and keeps only transit gateways', async () => {
    const byTag = vi.fn(async () => [
      { crn: 'crn:v1:bluemix:public:transit:global:a/x::gateway:gw-1', type: 'gateway' },
      { crn: 'crn:v1:bluemix:public:is:eu-de:a/x::vpc:vpc-1', type: 'vpc' },
      { crn: 'crn:v1:bluemix:public:transit:global:a/x::connection:gw-1/c1', type: 'connection' },
    ]);
    const { tgw } = setup({ byTag });
    expect(await tgw.findByTag('acct-1', 'aa-deployment:d1')).toEqual(['gw-1']);
    expect(byTag).toHaveBeenCalledWith('acct-1', 'd1');
    expect(await tgw.findByTag('acct-2', 'd2')).toEqual(['gw-1']);
    expect(byTag).toHaveBeenLastCalledWith('acct-2', 'd2');
  });

  it('findByTag without a search client says so', async () => {
    const { tgw } = setup();
    await expect(tgw.findByTag('acct-1', 'd1')).rejects.toThrow(/search/i);
  });
});
