import { describe, expect, it, vi } from 'vitest';
import { IbmClient } from '../ibm/client.js';
import { objectStorageBucketsTool } from '../tools/objectStorage.js';
import type { ToolContext } from '../tools/types.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const xml = (body: string) => new Response(body, { status: 200 });

type Req = { url: URL; headers: Record<string, string> };
type Route = (r: Req) => Response | undefined;

function setup(route: Route) {
  const reqs: Req[] = [];
  const f = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === 'https://iam.cloud.ibm.com/identity/token') return json(200, { access_token: token });
    const r: Req = { url: new URL(url), headers: (init.headers ?? {}) as Record<string, string> };
    reqs.push(r);
    return route(r) ?? json(404, {});
  });
  const client = new IbmClient('k', f as unknown as typeof fetch, async () => {});
  const ctx: ToolContext = { client, apiKey: 'k', signal: new AbortController().signal, conversationId: 'c1', emit: () => {} };
  return { ctx, reqs };
}

const COS_ID = 'dff97f5c-bc5e-4455-b470-411c3edbe49c';
const listXml = (names: string[]) =>
  `<?xml version="1.0"?><ListAllMyBucketsResult><IsTruncated>false</IsTruncated><Buckets>${names
    .map((n) => `<Bucket><Name>${n}</Name><LocationConstraint>us-geo</LocationConstraint><CreationDate>2025-01-01T00:00:00.000Z</CreationDate></Bucket>`)
    .join('')}</Buckets></ListAllMyBucketsResult>`;
const instances = (...guids: string[]) =>
  json(200, { resources: guids.map((g) => ({ guid: g, name: `cos-${g}`, crn: `crn:${g}`, resource_group_id: `rg-${g}` })) });

type Data = { total_buckets: number; instances: { name: string; guid: string; bucket_count: number | null }[] };
const run = (ctx: ToolContext) => {
  const t = objectStorageBucketsTool();
  return t.run(ctx, t.input.parse({}));
};

describe('count_object_storage_buckets', () => {
  it('lists every instance with its bucket count and adds the total in code', async () => {
    const { ctx, reqs } = setup((r) => {
      if (r.url.pathname === '/v2/resource_instances') return instances('g1', 'g2', 'g3');
      const id = r.headers['ibm-service-instance-id'];
      return xml(listXml(id === 'g1' ? ['a', 'b', 'c'] : id === 'g2' ? ['d'] : []));
    });
    const r = await run(ctx);
    const d = r.data as Data;
    expect(d.instances.map((i) => [i.name, i.bucket_count])).toEqual([['cos-g1', 3], ['cos-g2', 1], ['cos-g3', 0]]);
    expect(d.total_buckets).toBe(4);
    expect(r.count).toBe(4);
    expect(r.unchecked).toEqual([]);
    expect(reqs[0].url.searchParams.get('resource_id')).toBe(COS_ID);
  });

  it('follows pagination with the marker', async () => {
    const { ctx } = setup((r) => {
      if (r.url.pathname === '/v2/resource_instances') return instances('g1');
      return r.url.searchParams.get('marker')
        ? xml(listXml(['b2']))
        : xml(listXml(['b1']).replace('<IsTruncated>false</IsTruncated>', '<IsTruncated>true</IsTruncated><NextMarker>b1</NextMarker>'));
    });
    expect((await run(ctx)).count).toBe(2);
  });

  it('an instance it cannot read has no count, is listed as unchecked and is left out of the total', async () => {
    const { ctx } = setup((r) => {
      if (r.url.pathname === '/v2/resource_instances') return instances('g1', 'g2');
      return r.headers['ibm-service-instance-id'] === 'g1' ? xml(listXml(['a'])) : new Response('denied', { status: 403 });
    });
    const r = await run(ctx);
    expect((r.data as Data).instances.map((i) => i.bucket_count)).toEqual([1, null]);
    expect((r.data as Data).total_buckets).toBe(1);
    expect(r.unchecked[0]).toMatchObject({ scope: 'object storage instance g2', reason: '403' });
  });

  it('a failed instance listing is unchecked, with no total', async () => {
    const { ctx } = setup(() => json(500, {}));
    const r = await run(ctx);
    expect(r.unchecked[0].scope).toBe('object storage instances');
    expect(r.count).toBeUndefined();
  });

  it('tells the model to quote the app\'s total', () => {
    expect(objectStorageBucketsTool().description).toMatch(/quote total_buckets/);
  });
});
