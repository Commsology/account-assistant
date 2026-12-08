import { describe, expect, it } from 'vitest';
import { createMemoryStore } from '../store/memory.js';
import { createCosStore } from '../store/cos.js';
import { StoreUnavailable } from '../store/types.js';
import type { Deployment } from '../deploy/types.js';

const dep = (iam_id: string, id: string, extra: Partial<Deployment> = {}): Deployment => ({
  id, iam_id, created: '2026-11-01T10:00:00.000Z', entry_id: 'e', flavor: 'f', locator: 'l', name: 'n', region: 'eu-de',
  resource_group: 'rg', inputs: { a: 1 }, state: 'validating', ...extra,
});

const clusterFields: Partial<Deployment> = {
  engine: 'cluster',
  cluster: {
    vpc_deployment_id: 'd-0', vpc_id: 'vpc-1', vpc_crn: 'crn:v1:vpc-1',
    zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'sn1', cidr: '10.0.0.0/24' }],
    flavor: 'bx2.16x64', workers_per_zone: 1, version: '4.21', storage: 'odf', cluster_name: 'c1',
  },
  cluster_preview: {
    creates: ['cluster c1'], checked_at: '2026-11-02T10:00:00.000Z',
    price: { worker_part: 1, licence_part: 2, per_worker_hour: 3, workers: 3, per_hour: 9, per_month: 6570, currency: 'USD' },
  },
  progress: { cos_crn: 'crn:cos', cluster_id: 'abc', tagged: true },
};

const customFields: Partial<Deployment> = {
  engine: 'custom',
  custom: {
    kind: 'transit-gateway',
    files: { 'main.tf.json': { resource: {} } },
    files_versions: [{ 'main.tf.json': { resource: {} } }],
    outside: [{ crn: 'crn:v1:vpc-1', name: 'v1', kind: 'vpc', resource_group: 'rg', action: 'gets a connection to the gateway' }],
    routing: 'local',
    vpcs: [{ crn: 'crn:v1:vpc-1', name: 'v1', region: 'eu-de', resource_group: 'rg' }],
    last_plan: { resources: [{ address: 'ibm_tg_gateway.this', type: 'ibm_tg_gateway', action: 'create', settings: { name: 'g' } }], unreadable: [], job_id: 'j1', read_at: '2026-11-04T10:00:00.000Z' },
    ledger: [{ type: 'ibm_tg_gateway', id: 'tg-1', name: 'g', seen_at: '2026-11-04T10:00:00.000Z' }],
    attempts: [{ at: '2026-11-04T10:00:00.000Z', error: 'e', kind: 'retry', outcome: 'applied' }],
    price: { connections: 2, routing: 'local', currency: 'USD', gateway_per_month: 1 },
  },
};

describe('memory store deployments', () => {
  it('round-trips and lists only that user\'s', async () => {
    const s = createMemoryStore();
    await s.putDeployment(dep('u1', 'd-1'));
    await s.putDeployment(dep('u1', 'd-2'));
    await s.putDeployment(dep('u2', 'd-3'));
    expect((await s.getDeployment('u1', 'd-1'))?.inputs).toEqual({ a: 1 });
    expect((await s.listDeployments('u1')).map((d) => d.id).sort()).toEqual(['d-1', 'd-2']);
  });
  it('another IAM ID gets undefined', async () => {
    const s = createMemoryStore();
    await s.putDeployment(dep('u1', 'd-1'));
    expect(await s.getDeployment('u2', 'd-1')).toBeUndefined();
  });
  it('put replaces and stores a copy', async () => {
    const s = createMemoryStore();
    const d = dep('u1', 'd-1');
    await s.putDeployment(d);
    d.state = 'deployed';
    expect((await s.getDeployment('u1', 'd-1'))?.state).toBe('validating');
    await s.putDeployment(d);
    expect((await s.getDeployment('u1', 'd-1'))?.state).toBe('deployed');
  });
});

describe('memory store, cluster engine', () => {
  it('listAllDeployments returns deployments of two users', async () => {
    const s = createMemoryStore();
    await s.putDeployment(dep('u1', 'd-1'));
    await s.putDeployment(dep('u2', 'd-2'));
    expect((await s.listAllDeployments()).map((d) => d.id).sort()).toEqual(['d-1', 'd-2']);
  });
  it('a deployment with engine cluster round-trips', async () => {
    const s = createMemoryStore();
    const d = dep('u1', 'd-1', clusterFields);
    await s.putDeployment(d);
    expect(await s.getDeployment('u1', 'd-1')).toEqual(d);
  });
});

describe('custom deployments', () => {
  it('custom deployment round-trips through the memory store', async () => {
    const s = createMemoryStore();
    const d = dep('u1', 'd-1', customFields);
    await s.putDeployment(d);
    expect(await s.getDeployment('u1', 'd-1')).toEqual(d);
  });
});

describe('cos store deployments', () => {
  const mk = (handler: (m: string, url: string, body?: string) => Response) => {
    const seen: { method: string; url: string }[] = [];
    const fetchFn = (async (url: string, init: RequestInit = {}) => {
      seen.push({ method: init.method ?? 'GET', url });
      return handler(init.method ?? 'GET', url, init.body as string | undefined);
    }) as unknown as typeof fetch;
    return { seen, store: createCosStore({ endpoint: 'https://s3.example', bucket: 'recs', credential: async () => 't', fetchFn }) };
  };
  it('puts at deployments/<iam>/<id>.json', async () => {
    const { seen, store } = mk(() => new Response('', { status: 200 }));
    await store.putDeployment(dep('IBMid-a', 'd-1'));
    expect(seen[0]).toEqual({ method: 'PUT', url: 'https://s3.example/recs/deployments/IBMid-a/d-1.json' });
  });
  it('gets one, undefined on 404, and refuses unsafe ids', async () => {
    const d = dep('IBMid-a', 'd-1');
    const { store } = mk((_m, url) => (url.endsWith('d-1.json') ? new Response(JSON.stringify(d), { status: 200 }) : new Response('', { status: 404 })));
    expect(await store.getDeployment('IBMid-a', 'd-1')).toEqual(d);
    expect(await store.getDeployment('IBMid-a', 'd-9')).toBeUndefined();
    await expect(store.getDeployment('IBMid-a', '../x')).rejects.toThrow();
  });
  it('lists only under the user\'s prefix and drops records that name another user', async () => {
    const a = dep('IBMid-a', 'd-1');
    const { seen, store } = mk((_m, url) => {
      if (url.includes('list-type=2')) {
        return new Response('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>deployments/IBMid-a/d-1.json</Key></Contents><Contents><Key>deployments/IBMid-b/d-2.json</Key></Contents></ListBucketResult>', { status: 200 });
      }
      return new Response(JSON.stringify(a), { status: 200 });
    });
    const got = await store.listDeployments('IBMid-a');
    expect(got.map((d) => d.id)).toEqual(['d-1']);
    expect(seen[0].url).toContain('prefix=deployments%2FIBMid-a%2F');
    expect(seen.some((r) => r.url.includes('IBMid-b'))).toBe(false);
  });
  it('a 503 is StoreUnavailable', async () => {
    const { store } = mk(() => new Response('', { status: 503 }));
    await expect(store.getDeployment('IBMid-a', 'd-1')).rejects.toBeInstanceOf(StoreUnavailable);
  });
});
describe('cos store, cluster engine', () => {
  const mkCos = () => {
    const files = new Map<string, string>();
    const fetchFn = (async (url: string, init: RequestInit = {}) => {
      const m = init.method ?? 'GET';
      if (m === 'PUT') { files.set(new URL(url).pathname.replace('/recs/', ''), init.body as string); return new Response('', { status: 200 }); }
      if (url.includes('list-type=2')) {
        const prefix = new URLSearchParams(url.split('?')[1]).get('prefix') ?? '';
        const keys = [...files.keys()].filter((k) => decodeURIComponent(k).startsWith(prefix));
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${decodeURIComponent(k)}</Key></Contents>`).join('')}</ListBucketResult>`, { status: 200 });
      }
      const body = files.get(new URL(url).pathname.replace('/recs/', ''));
      return body === undefined ? new Response('', { status: 404 }) : new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    return createCosStore({ endpoint: 'https://s3.example', bucket: 'recs', credential: async () => 't', fetchFn });
  };
  it('listAllDeployments returns deployments of two users', async () => {
    const s = mkCos();
    await s.putDeployment(dep('IBMid-a', 'd-1'));
    await s.putDeployment(dep('IBMid-b', 'd-2'));
    expect((await s.listAllDeployments()).map((d) => d.id).sort()).toEqual(['d-1', 'd-2']);
  });
  it('a deployment with engine cluster round-trips', async () => {
    const s = mkCos();
    const d = dep('IBMid-a', 'd-1', clusterFields);
    await s.putDeployment(d);
    expect(await s.getDeployment('IBMid-a', 'd-1')).toEqual(d);
  });
  it('a custom deployment round-trips', async () => {
    const s = mkCos();
    const d = dep('IBMid-a', 'd-1', customFields);
    await s.putDeployment(d);
    expect(await s.getDeployment('IBMid-a', 'd-1')).toEqual(d);
  });
});
