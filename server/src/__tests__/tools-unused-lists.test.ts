import { describe, expect, it, vi } from 'vitest';
import { AbortedError } from '../ibm/errors.js';
import { IbmClient } from '../ibm/client.js';
import { VPC_REGIONS } from '../ibm/regions.js';
import { unusedLists } from '../tools/unusedLists.js';
import type { ToolContext } from '../tools/types.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

type Route = (region: string, path: string, url: URL) => Response | undefined;

/** A real IbmClient over a fake fetch. `route` sees the region and the path after /v1/. */
function setup(route: Route) {
  const urls: string[] = [];
  const f = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === 'https://iam.cloud.ibm.com/identity/token') {
      return json(200, { access_token: token });
    }
    urls.push(url);
    const u = new URL(url);
    const region = u.hostname.split('.')[0];
    const path = u.pathname.replace(/^\/v1\//, '');
    return route(region, path, u) ?? json(404, { errors: [] });
  });
  const client = new IbmClient('k', f as unknown as typeof fetch, async () => {});
  const ctx: ToolContext = {
    client,
    apiKey: 'k',
    signal: new AbortController().signal,
    conversationId: 'c1',
    emit: () => {},
  };
  return { ctx, urls };
}

const run = (name: 'floatingIps' | 'volumes', ctx: ToolContext, input: unknown = {}) => {
  const t = unusedLists[name];
  return t.run(ctx, t.input.parse(input));
};

const fipRow = (region: string) => ({ id: `fip-${region}`, name: `n-${region}`, address: '1.1.1.1' });

describe('the lists behind the audit\'s unused counts: every region, counted in code', () => {
  it('covers all 11 regions and counts in code', async () => {
    const { ctx } = setup((region, path) => (path.startsWith('floating_ips') ? json(200, { floating_ips: [fipRow(region)] }) : undefined));
    const r = await run('floatingIps', ctx);
    expect(VPC_REGIONS).toHaveLength(11);
    expect(r.count).toBe(11);
    expect(r.unchecked).toEqual([]);
    expect(new Set((r.data as { region: string }[]).map((x) => x.region))).toEqual(new Set(VPC_REGIONS));
    expect(r.calls).toHaveLength(11);
  });

  it('reports a failed region as unchecked, not empty', async () => {
    const { ctx } = setup((region, path) => {
      if (!path.startsWith('floating_ips')) return undefined;
      return region === 'ca-mon' ? json(503, {}) : json(200, { floating_ips: [fipRow(region)] });
    });
    const r = await run('floatingIps', ctx);
    expect(r.unchecked).toHaveLength(1);
    expect(r.unchecked[0].scope).toBe('region ca-mon');
    expect(r.unchecked[0].reason).toBe('503');
    expect(r.unchecked[0].call?.status).toBe(503);
    expect(r.count).toBe(10);
    expect((r.data as { region: string }[]).some((x) => x.region === 'ca-mon')).toBe(false);
  });

  it('records a thrown non-API error as unchecked too', async () => {
    const { ctx } = setup((region, path) => {
      if (!path.startsWith('volumes')) return undefined;
      return region === 'eu-gb' ? json(200, { nope: [] }) : json(200, { volumes: [] });
    });
    const r = await run('volumes', ctx);
    expect(r.unchecked.map((u) => u.scope)).toEqual(['region eu-gb']);
    expect(r.count).toBe(0);
  });

  it('with region eu-de queries only eu-de', async () => {
    const { ctx, urls } = setup((region, path) => (path.startsWith('floating_ips') ? json(200, { floating_ips: [fipRow(region)] }) : undefined));
    const r = await run('floatingIps', ctx, { region: 'eu-de' });
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.startsWith('https://eu-de.iaas.cloud.ibm.com/'))).toBe(true);
    expect((r.data as { region: string }[]).map((x) => x.region)).toEqual(['eu-de']);
  });

  it('rejects an unknown region as an input error', () => {
    expect(() => unusedLists.floatingIps.input.parse({ region: 'mars-1' })).toThrow();
  });

  it('aborting rejects the list instead of marking regions unchecked', async () => {
    const ac = new AbortController();
    const { ctx } = setup((_r, path) => {
      if (path.startsWith('volumes')) ac.abort();
      return json(200, { volumes: [] });
    });
    await expect(run('volumes', { ...ctx, signal: ac.signal })).rejects.toBeInstanceOf(AbortedError);
  });
});

describe('unattached floating IPs', () => {
  const fips = {
    floating_ips: [
      {
        id: 'a',
        name: 'a',
        address: '1.1.1.1',
        target: { id: 'n1', name: 'nic', resource_type: 'network_interface' },
      },
      { id: 'b', name: 'b', address: '2.2.2.2' },
      { id: 'c', name: 'c', address: '3.3.3.3', target: null },
    ],
  };
  it('unattached_only returns only target == null', async () => {
    const { ctx } = setup((_r, path) =>
      path.startsWith('floating_ips') ? json(200, fips) : undefined,
    );
    const r = await run('floatingIps', ctx, { region: 'eu-de', unattached_only: true });
    const rows = r.data as { id: string; target: unknown }[];
    expect(rows.map((x) => x.id)).toEqual(['b', 'c']);
    expect(rows.every((x) => x.target === null)).toBe(true);
    expect(r.count).toBe(2);
  });
  it('without the filter returns all, with target', async () => {
    const { ctx } = setup((_r, path) =>
      path.startsWith('floating_ips') ? json(200, fips) : undefined,
    );
    const r = await run('floatingIps', ctx, { region: 'eu-de' });
    expect(r.count).toBe(3);
  });
});

describe('unattached volumes', () => {
  const vols = {
    volumes: [
      {
        id: 'v1',
        name: 'v1',
        capacity: 100,
        zone: { name: 'z' },
        volume_attachments: [{ id: 'x' }],
      },
      { id: 'v2', name: 'v2', capacity: 50, zone: { name: 'z' }, volume_attachments: [] },
    ],
  };
  it('unattached_only returns only zero attachments', async () => {
    const { ctx } = setup((_r, path) => (path.startsWith('volumes') ? json(200, vols) : undefined));
    const r = await run('volumes', ctx, { region: 'eu-de', unattached_only: true });
    const rows = r.data as { id: string; volume_attachments: number }[];
    expect(rows.map((x) => x.id)).toEqual(['v2']);
    expect(rows[0].volume_attachments).toBe(0);
    expect(r.count).toBe(1);
  });
});
