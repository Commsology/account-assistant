import { describe, expect, it, vi } from 'vitest';
import { IbmClient } from '../ibm/client.js';
import { AbortedError, ApiError } from '../ibm/errors.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600, account: { bss: 'acc1' } })}.sig`;
const TOKEN_URL = 'https://iam.cloud.ibm.com/identity/token';

function setup(handler: (url: string, init: RequestInit) => Response) {
  const f = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: token }), { status: 200 });
    return handler(url, init);
  });
  const delay = vi.fn(async () => {});
  const client = new IbmClient('secret-key', f as unknown as typeof fetch, delay);
  const calls = () => f.mock.calls.filter((c) => String(c[0]) !== TOKEN_URL);
  return { client, calls, delay };
}

const VPC = 'https://eu-de.iaas.cloud.ibm.com/v1';
const TAGS = 'https://tags.global-search-tagging.cloud.ibm.com/v3/tags';
const V = '?version=2026-08-07&generation=2';

const IAM = 'https://iam.cloud.ibm.com';
const RC = 'https://resource-controller.cloud.ibm.com';
const VPC_COLLECTIONS = [
  'security_groups', 'keys', 'vpcs', 'public_gateways', 'images', 'subnets', 'shares',
  'dedicated_hosts', 'load_balancers', 'vpn_gateways', 'endpoint_gateways',
];
const RG = '0123456789abcdef0123456789abcdef';
const TIDY_ALLOWED: (readonly ['DELETE', string])[] = [
  ...VPC_COLLECTIONS.map((c) => ['DELETE', `${VPC}/${c}/r010-aaaa-bbbb${V}`] as const),
  ['DELETE', `${IAM}/v1/serviceids/ServiceId-1234-abcd`],
  ['DELETE', `${IAM}/v2/groups/AccessGroupId-1234-abcd?force=false`],
  ['DELETE', `${RC}/v2/resource_groups/${RG}`],
];

describe('IbmClient.change: tidy-up deletes', () => {
  it.each(TIDY_ALLOWED)('allows %s %s', async (method, url) => {
    const { client } = setup(() => new Response(null, { status: 204 }));
    expect((await client.change(method, url)).call.status).toBe(204);
  });

  it('allows a VPC delete with no query as well', async () => {
    const { client } = setup(() => new Response(null, { status: 204 }));
    await expect(client.change('DELETE', `${VPC}/vpcs/r010-aaaa`)).resolves.toBeTruthy();
  });

  // Every allowed URL is also tried with each kind of change that must not get through.
  const variants = (method: string, url: string): [string, string, string][] => {
    const [base, query] = url.split('?');
    const q = query ? `?${query}` : '';
    const last = base.split('/');
    const host = new URL(base).host;
    const out: [string, string, string][] = [
      ['a second path segment', method, `${base}/extra${q}`],
      ['a nested id', method, `${base}/x/y${q}`],
      ['an extra query', method, `${base}${q}${q ? '&' : '?'}force=true`],
      ['a dotted path', method, `${base.replace(/\/[^/]+$/, '')}/../${last[last.length - 1]}${q}`],
      ['an encoded dot path', method, `${base.replace(/\/[^/]+$/, '')}/%2e%2e/${last[last.length - 1]}${q}`],
      ['an encoded slash', method, `${base}%2Fx${q}`],
      ['a fragment', method, `${base}${q}#f`],
      ['a port', method, `${base.replace(host, `${host}:8443`)}${q}`],
      ['a different host', method, `${base.replace(host, 'evil.example.com')}${q}`],
      ['http', method, `${base.replace('https:', 'http:')}${q}`],
      ['POST instead of DELETE', 'POST', `${base}${q}`],
    ];
    return out;
  };
  const refused = TIDY_ALLOWED.flatMap(([m, u]) => variants(m, u).map(([why, mm, uu]) => [why, mm, uu] as const));
  it.each(refused)('refuses %s: %s %s', async (_why, method, url) => {
    const { client, calls } = setup(() => new Response('{}', { status: 200 }));
    await expect(client.change(method as 'POST' | 'DELETE', url, method === 'POST' ? {} : undefined)).rejects.toThrow(/not allowed/);
    expect(calls()).toHaveLength(0);
  });

  it.each([
    ['access group without force=false', `${IAM}/v2/groups/AccessGroupId-1`],
    ['access group with force=true', `${IAM}/v2/groups/AccessGroupId-1?force=true`],
    ['service id with a query', `${IAM}/v1/serviceids/ServiceId-1?force=false`],
    ['a VPC delete with the wrong version', `${VPC}/vpcs/r010-a?version=2020-01-01&generation=2`],
    ['a VPC delete with another query', `${VPC}/vpcs/r010-a?version=2026-08-07&generation=2&x=1`],
    ['an unlisted IAM path', `${IAM}/v1/apikeys/ApiKey-1`],
    ['an unlisted IAM path (policies)', `${IAM}/v1/policies/abc`],
    ['an unlisted resource-controller path', `${RC}/v2/resource_instances/${RG}`],
    ['the access-groups v1 path', `${IAM}/v1/groups/AccessGroupId-1?force=false`],
    ['a region that is not a VPC region', 'https://evil-region.iaas.cloud.ibm.com/v1/vpcs/r010-a'],
    ['a sibling VPC collection', `${VPC}/instances/r010-a${V}`],
    ['a sibling VPC collection (snapshots)', `${VPC}/snapshots/r010-a${V}`],
  ])('refuses %s', async (_why, url) => {
    const { client, calls } = setup(() => new Response('{}', { status: 200 }));
    await expect(client.change('DELETE', url)).rejects.toThrow(/not allowed/);
    expect(calls()).toHaveLength(0);
  });

  it.each([
    ['POST', `${IAM}/v1/serviceids/ServiceId-1`],
    ['POST', `${RC}/v2/resource_groups/${RG}`],
    ['POST', `${IAM}/v2/groups/AccessGroupId-1?force=false`],
  ])('refuses %s %s', async (method, url) => {
    const { client, calls } = setup(() => new Response('{}', { status: 200 }));
    await expect(client.change(method as 'POST', url, {})).rejects.toThrow(/not allowed/);
    expect(calls()).toHaveLength(0);
  });
});

describe('IbmClient.change: what is sent is what was checked', () => {
  const good = `${VPC}/volumes/r010-aaaa${V}`;
  const bare = `${VPC}/volumes/r010-aaaa`;
  it.each([
    ['a leading space', ` ${good}`, 'sent', good],
    ['an upper-case scheme', good.replace('https', 'HTTPS'), 'sent', good],
    ['an upper-case host', good.replace('eu-de.iaas', 'EU-DE.iaas'), 'refused', ''],
    ['a trailing "?"', `${bare}?`, 'refused', ''],
  ])('with %s, the change is %s', async (_why, url, outcome, sentUrl) => {
    const { client, calls } = setup(() => new Response(null, { status: 204 }));
    const r = await client.change('DELETE', url).then(() => 'sent', () => 'refused');
    expect(r).toBe(outcome);
    if (outcome === 'sent') {
      expect(String(calls()[0][0])).toBe(sentUrl);
    } else {
      expect(calls()).toHaveLength(0);
    }
  });
});

describe('IbmClient.change: queries are pinned', () => {
  it.each([
    ['POST', `${TAGS}/attach`],
    ['POST', `${TAGS}/detach`],
    ['POST', `${TAGS}/attach?tag_type=access`],
    ['POST', `${TAGS}/attach?tag_type=user&x=1`],
    ['POST', `${TAGS}/detach?x=1`],
    ['POST', `${VPC}/instances/i-1/actions`],
    ['POST', `${VPC}/instances/i-1/actions?x=1`],
    ['POST', `${VPC}/instances/i-1/actions?version=2026-08-07`],
    ['POST', `${VPC}/instances/i-1/actions?version=2025-01-01&generation=2`],
  ] as const)('refuses %s %s', async (method, url) => {
    const { client, calls } = setup(() => new Response('{}', { status: 200 }));
    await expect(client.change(method, url, {})).rejects.toThrow(/not allowed/);
    expect(calls()).toHaveLength(0);
  });
});

describe('IbmClient.change', () => {
  it('sends the allowed change calls with the bearer token and the User-Agent', async () => {
    const { client, calls } = setup(() => new Response('{"ok":1}', { status: 200 }));
    const r = await client.change<{ ok: number }>('POST', `${TAGS}/attach?tag_type=user`, { tag_names: ['a'] });
    expect(r.data).toEqual({ ok: 1 });
    expect(r.call).toEqual({ method: 'POST', url: `${TAGS}/attach?tag_type=user`, status: 200 });
    const init = calls()[0][1]!;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
    expect((init.headers as Record<string, string>)['User-Agent']).toMatch(/account-assistant/);
    expect(init.body).toBe('{"tag_names":["a"]}');
  });

  it.each([
    ['POST', `${TAGS}/attach?tag_type=user`],
    ['POST', `${TAGS}/detach?tag_type=user`],
    ['POST', `${VPC}/instances/0757_abc-123/actions${V}`],
    ['DELETE', `${VPC}/floating_ips/r010-aaaa-bbbb${V}`],
    ['DELETE', `${VPC}/volumes/r010-aaaa-bbbb${V}`],
  ] as const)('allows %s %s', async (method, url) => {
    const { client } = setup(() => new Response(null, { status: 204 }));
    const r = await client.change(method, url, method === 'POST' ? {} : undefined);
    expect(r.call.status).toBe(204);
    expect(r.data).toBeNull();
  });

  it.each([
    ['DELETE', `${VPC}/instances/0757_abc${V}`],
    ['POST', `${VPC}/floating_ips${V}`],
    ['DELETE', `${VPC}/volumes/r010-aaaa/extra${V}`],
    ['DELETE', `https://evil.example.com/v1/volumes/r010-aaaa${V}`],
    ['POST', 'https://api.global-search-tagging.cloud.ibm.com/v3/resources/search'],
    ['POST', `${TAGS}/attach/extra?tag_type=user`],
    ['DELETE', `${TAGS}/attach?tag_type=user`],
    ['DELETE', 'https://eu-de.iaas.cloud.ibm.com:8443/v1/volumes/r010-aaaa'],
    ['DELETE', `${VPC}/floating_ips/../volumes/r010-aaaa${V}`],
    ['DELETE', `${VPC}/floating_ips/%2e%2e/volumes/r010-aaaa${V}`],
    ['DELETE', `${VPC}/floating_ips/%2E%2E/volumes/r010-aaaa${V}`],
    ['DELETE', `${VPC}/volumes/r010-aaaa%2Fx${V}`],
    ['DELETE', `${VPC}/volumes/r010-aaaa#frag`],
    ['POST', `${VPC}/instances/i-1/../i-2/actions${V}`],
  ] as const)('refuses %s %s and sends nothing', async (method, url) => {
    const { client, calls } = setup(() => new Response('{}', { status: 200 }));
    await expect(client.change(method, url, method === 'POST' ? {} : undefined)).rejects.toThrow(/not allowed/);
    expect(calls()).toHaveLength(0);
  });

  it('makes exactly one attempt: a 503 is an error, not a retry', async () => {
    const { client, calls, delay } = setup(() => new Response('{}', { status: 503 }));
    await expect(client.change('DELETE', `${VPC}/volumes/r010-aaaa${V}`)).rejects.toBeInstanceOf(ApiError);
    expect(calls()).toHaveLength(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it('reports a 409 as an ApiError with the status and the call', async () => {
    const { client } = setup(() => new Response('{"errors":[]}', { status: 409 }));
    await expect(client.change('DELETE', `${VPC}/volumes/r010-aaaa${V}`)).rejects.toMatchObject({
      status: 409,
      call: { method: 'DELETE', status: 409 },
    });
  });

  it('does not send when the signal is already aborted', async () => {
    const { client, calls } = setup(() => new Response('{}', { status: 200 }));
    const ac = new AbortController();
    ac.abort();
    await expect(client.change('DELETE', `${VPC}/volumes/r010-aaaa${V}`, undefined, ac.signal)).rejects.toBeInstanceOf(AbortedError);
    expect(calls()).toHaveLength(0);
  });
});
