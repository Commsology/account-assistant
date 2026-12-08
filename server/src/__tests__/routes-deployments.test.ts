import { KEYS_URL, bearer, routeJwks } from './iam-token-helper.js';
import request from 'supertest';
import { defaultIcons } from '../docs/icons.js';
import { describe, expect, it, vi } from 'vitest';
import { renderDocx } from '../docs/docx.js';
import { createApp } from '../app.js';
import { DeployService } from '../deploy/service.js';
import { SEC_ITEMS } from '../deploy/design.js';
import { createMemoryStore } from '../store/memory.js';
import type { Deployment } from '../deploy/types.js';
import type { Entry } from '../corpus/types.js';

vi.mock('../docs/docx.js', async (orig) => { const m = await orig<typeof import('../docs/docx.js')>(); return { ...m, renderDocx: vi.fn(m.renderDocx) }; });

const net = vi.fn(async (input: string | URL | Request, _init: RequestInit = {}) => {
  const url = String(input);
  if (url === KEYS_URL) return routeJwks.fetch(url);
  throw new Error(`unexpected ${url}`);
});

const entry = {
  id: 'cat-1', title: 'T', type: 'deployable', deploys_with: 'projects', verification: 'documented',
  source: { kind: 'catalog', url: 'https://x.example/o' },
  flavors: [{ name: 'standard', label: 'Standard', version: '1.0.0', version_locator: 'l', inputs: [{ name: 'pw', type: 'password', default: null, required: false, description: '' }] }],
} as unknown as Entry;

const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'IBMid-a', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app',
  region: 'eu-de', resource_group: 'rg', inputs: { prefix: 'abc', pw: 'hunter2' }, state: 'validated', config_version: 2,
  sdd: [{ version: 1, config_version: 2, written: 't', design: {
    intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'],
    security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })) } }],
  ...over,
});

async function app(projects: unknown = {}, first: Partial<Deployment> = {}) {
  const store = createMemoryStore();
  await store.putDeployment(dep(first));
  await store.putDeployment(dep({ id: 'd-2', iam_id: 'IBMid-b' }));
  const corpus = { ready: async () => undefined, get: (id: string) => (id === 'cat-1' ? entry : undefined) };
  const deploy = new DeployService({ appAccount: 'acc',  projects: projects as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus });
  return createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret: Buffer.alloc(32, 5), deploy, corpus: corpus as never });
}
const get = (a: Awaited<ReturnType<typeof app>>, path: string, key = 'key-a') => request(a).get(path).set('Authorization', bearer(key));

describe('deployment routes', () => {
  it('need a key', async () => {
    expect((await request(await app()).get('/api/deployments')).status).toBe(401);
  });
  it('list only the caller\'s deployments', async () => {
    const r = await get(await app(), '/api/deployments');
    expect(r.status).toBe(200);
    expect(r.body.deployments.map((d: { id: string }) => d.id)).toEqual(['d-1']);
  });
  it('the list returns the model that planned each deployment', async () => {
    const r = await get(await app({}, { model: 'bob' }), '/api/deployments');
    expect(r.body.deployments[0].model).toBe('bob');
  });
  it('list the live state of a deployment that is still validating', async () => {
    const projects = { getConfig: vi.fn(async () => ({ state: 'validated', version: 2 })) };
    const r = await get(await app(projects, { state: 'validating', project_id: 'pr', config_id: 'cf' }), '/api/deployments');
    expect(r.body.deployments[0].state).toBe('validated');
  });
  it('list the stored state, still 200, when a refresh fails', async () => {
    const projects = { getConfig: vi.fn(async () => { throw new Error('down'); }) };
    const r = await get(await app(projects, { state: 'validating', project_id: 'pr', config_id: 'cf' }), '/api/deployments');
    expect(r.status).toBe(200);
    expect(r.body.deployments[0].state).toBe('validating');
  });
  it('return one deployment with secret inputs hidden', async () => {
    const r = await get(await app(), '/api/deployments/d-1');
    expect(r.status).toBe(200);
    expect(r.body.inputs).toEqual({ prefix: 'abc', pw: '[held]' });
  });
  it('give 404 for another user\'s deployment and for a bad id', async () => {
    const a = await app();
    expect((await get(a, '/api/deployments/d-2')).status).toBe(404);
    expect((await get(a, '/api/deployments/d-2/sdd/1')).status).toBe(404);
    expect((await get(a, '/api/deployments/..%2Fx')).status).toBe(404);
  });
  it('serve the SDD as locked-down HTML', async () => {
    const r = await get(await app(), '/api/deployments/d-1/sdd/1');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/html/);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.text).toContain('Decisions I made for you');
    expect(r.text).not.toContain('hunter2');
  });
  it('give 404 for a missing or malformed version', async () => {
    const a = await app();
    expect((await get(a, '/api/deployments/d-1/sdd/2')).status).toBe(404);
    expect((await get(a, '/api/deployments/d-1/sdd/abc')).status).toBe(404);
  });
});

describe('as-built route', () => {
  const asBuilt = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: ['a'], day2: ['d'] };
  async function withAsBuilt() {
    const store = createMemoryStore();
    await store.putDeployment(dep({ state: 'deployed', as_built: [asBuilt] }));
    await store.putDeployment(dep({ id: 'd-2', iam_id: 'IBMid-b', state: 'deployed', as_built: [asBuilt] }));
    await store.putDeployment(dep({ id: 'd-3', state: 'deployed' }));
    const corpus = { ready: async () => undefined, get: (id: string) => (id === 'cat-1' ? entry : undefined) };
    const deploy = new DeployService({ appAccount: 'acc',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus });
    return createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret: Buffer.alloc(32, 5), deploy, corpus: corpus as never });
  }
  it('serves the as-built as locked-down HTML to its owner', async () => {
    const r = await get(await withAsBuilt(), '/api/deployments/d-1/as-built');
    expect(r.status).toBe(200);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.text).toContain('What exists');
  });
  it('serves a version, with the diagram-ready CSP', async () => {
    const a = await withAsBuilt();
    const r = await get(a, '/api/deployments/d-1/as-built/1');
    expect(r.status).toBe(200);
    expect(r.text).toContain('What exists');
    expect(r.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    expect((await get(a, '/api/deployments/d-1/as-built')).headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  });
  it('gives 404 for a version a one-version record does not have, or a malformed one', async () => {
    const a = await withAsBuilt();
    expect((await get(a, '/api/deployments/d-1/as-built/2')).status).toBe(404);
    expect((await get(a, '/api/deployments/d-1/as-built/abc')).status).toBe(404);
    expect((await get(a, '/api/deployments/d-1/as-built/0')).status).toBe(404);
    expect((await get(a, '/api/deployments/d-2/as-built/1')).status).toBe(404);
  });
  it('gives 404 for another user\'s and for one with no as-built', async () => {
    const a = await withAsBuilt();
    expect((await get(a, '/api/deployments/d-2/as-built')).status).toBe(404);
    expect((await get(a, '/api/deployments/d-3/as-built')).status).toBe(404);
  });
});

describe('diagram download routes', () => {
  const get = (a: Awaited<ReturnType<typeof app>>, path: string) => request(a).get(path).set('Authorization', bearer('key-a')).buffer(true)
    .parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); })
    .then((r) => Object.assign(r, { text: Buffer.isBuffer(r.body) ? r.body.toString('utf8') : '' }));
  const vpcCrn = 'crn:v1:bluemix:public:is:eu-de:a/acc::vpc:v1';
  const asBuilt = { written: 'w', resources: [{ type: 'vpc', name: 'v', id: vpcCrn, crn: vpcCrn, region: 'eu-de', resource_group: 'rg', tags: [], placement: { vpc: { id: 'v1', name: 'v' } } }], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
  async function seeded(name = 'My app') {
    const store = createMemoryStore();
    await store.putDeployment(dep({ name, state: 'deployed', as_built: [asBuilt, asBuilt], preview: { add: 1, update: 0, destroy: 0, resources: ['ibm_is_vpc.vpc'], validated_at: 't', validated_version: 2 } }));
    await store.putDeployment(dep({ id: 'd-2', iam_id: 'IBMid-b', state: 'deployed', as_built: [asBuilt] }));
    const corpus = { ready: async () => undefined, get: (id: string) => (id === 'cat-1' ? entry : undefined) };
    const deploy = new DeployService({ appAccount: 'acc',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus });
    return createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret: Buffer.alloc(32, 5), deploy, corpus: corpus as never });
  }
  const mx = (svg: string) => {
    const enc = /content="([^"]*)"/.exec(svg)![1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    return enc;
  };
  it('serves the planned diagram as a .drawio.svg attachment holding the source', async () => {
    const r = await get(await seeded(), '/api/deployments/d-1/sdd/1/diagram');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('image/svg+xml');
    expect(r.headers['content-disposition']).toBe('attachment; filename="my-app-planned.drawio.svg"');
    expect(r.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    const vpcPayload = defaultIcons().vpc.replace('data:image/svg+xml;base64,', '');
    expect(mx(r.text)).toContain('<mxfile');
    expect(mx(r.text)).toContain(vpcPayload);
  });
  it('serves the as-built diagram per version', async () => {
    const a = await seeded();
    const r = await get(a, '/api/deployments/d-1/as-built/2/diagram');
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toBe('attachment; filename="my-app-as-built-v2.drawio.svg"');
    expect(mx(r.text)).toContain(defaultIcons().vpc.replace('data:image/svg+xml;base64,', ''));
  });
  it('is owner only and 404 for a missing version', async () => {
    const a = await seeded();
    for (const p of ['/api/deployments/d-2/sdd/1/diagram', '/api/deployments/d-2/as-built/1/diagram', '/api/deployments/d-1/sdd/9/diagram', '/api/deployments/d-1/as-built/3/diagram', '/api/deployments/d-1/as-built/x/diagram']) {
      expect((await get(a, p)).status, p).toBe(404);
    }
  });
  it('caps the file name base at 60 characters', async () => {
    const r = await get(await seeded('a'.repeat(500)), '/api/deployments/d-1/sdd/1/diagram');
    expect(r.headers['content-disposition']).toBe(`attachment; filename="${'a'.repeat(60)}-planned.drawio.svg"`);
  });
  it('reduces the file name to a-z, 0-9 and hyphen', async () => {
    const r = await get(await seeded('x"; rm -rf /'), '/api/deployments/d-1/sdd/1/diagram');
    expect(r.headers['content-disposition']).toBe('attachment; filename="x-rm-rf-planned.drawio.svg"');
  });
});

describe('Word download routes', () => {
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const getBin = (a: Awaited<ReturnType<typeof app>>, path: string, key = 'key-a') => request(a).get(path).set('Authorization', bearer(key)).buffer(true)
    .parse((res, cb) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => cb(null, Buffer.concat(c))); });
  it('serves the design as a docx attachment', async () => {
    const r = await getBin(await app(), '/api/deployments/d-1/sdd/1/word');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe(docx);
    expect(r.headers['content-disposition']).toBe('attachment; filename="my-app-design-v1.docx"');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect((r.body as Buffer).subarray(0, 2).toString()).toBe('PK');
  });
  it('serves the as-built document as a docx attachment', async () => {
    const asBuilt = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
    const r = await getBin(await app({}, { state: 'deployed', as_built: [asBuilt] }), '/api/deployments/d-1/as-built/1/word');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe(docx);
    expect(r.headers['content-disposition']).toBe('attachment; filename="my-app-as-built-v1.docx"');
    expect((r.body as Buffer).subarray(0, 2).toString()).toBe('PK');
  });
  it('gives 404 for another user, a missing version and a bad version', async () => {
    const asBuilt = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
    const a = await app({}, { state: 'deployed', as_built: [asBuilt] });
    for (const p of ['/api/deployments/d-2/sdd/1/word', '/api/deployments/d-2/as-built/1/word', '/api/deployments/d-1/sdd/9/word', '/api/deployments/d-1/as-built/2/word', '/api/deployments/d-1/as-built/x/word']) {
      expect((await getBin(a, p)).status).toBe(404);
    }
    expect((await getBin(await app(), '/api/deployments/d-1/as-built/1/word')).status).toBe(404);
  });
  it('sanitises and caps the filename', async () => {
    const r = await getBin(await app({}, { name: 'a'.repeat(500) }), '/api/deployments/d-1/sdd/1/word');
    expect(r.headers['content-disposition']).toBe(`attachment; filename="${'a'.repeat(60)}-design-v1.docx"`);
  });
  it('answers 500 with a plain error when the file cannot be built', async () => {
    for (const path of ['/api/deployments/d-1/sdd/1/word', '/api/deployments/d-1/as-built/1/word']) {
      vi.mocked(renderDocx).mockRejectedValueOnce(new Error('boom at /srv/secret.ts'));
      const asBuilt = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
      const r = await getBin(await app({}, { state: 'deployed', as_built: [asBuilt] }), path);
      expect(r.status).toBe(500);
      expect(JSON.parse((r.body as Buffer).toString())).toEqual({ error: 'The Word file could not be built.' });
    }
  });
});

describe('regenerate route', () => {
  const found = [{ name: 'v', type: 'vpc', region: 'eu-de', resource_group_id: 'g', tags: ['aa-deployment:d-1'], crn: 'crn:vpc1', family: 'is' }];
  const first = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: ['a'], day2: ['d'] };
  async function regen(read: 'ok' | 'down' = 'ok', state: Deployment['state'] = 'deployed') {
    const store = createMemoryStore();
    await store.putDeployment(dep({ state, account_id: 'acc', project_id: 'pr', config_id: 'cf', as_built: [first] }));
    await store.putDeployment(dep({ id: 'd-2', iam_id: 'IBMid-b', state: 'deployed', account_id: 'acc', project_id: 'pr', config_id: 'cf', as_built: [first] }));
    const corpus = { ready: async () => undefined, get: (id: string) => (id === 'cat-1' ? entry : undefined) };
    const projects = { resources: vi.fn(async () => [{ id: 'crn:vpc1', crn: 'crn:vpc1', type: 'vpc' }]) };
    const search = { byTag: vi.fn(async () => { if (read === 'down') throw new Error('down'); return found; }) };
    const deploy = new DeployService({ appAccount: 'acc',  projects: projects as never, search, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus });
    return createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret: Buffer.alloc(32, 5), deploy, corpus: corpus as never });
  }
  const post = (a: Awaited<ReturnType<typeof app>>, path: string) => request(a).post(path).set('Authorization', bearer('key-a'));
  it('answers 200 with the new version and the number of changes, and version 1 is unchanged', async () => {
    const a = await regen();
    const before = (await get(a, '/api/deployments/d-1/as-built/1')).text;
    const r = await post(a, '/api/deployments/d-1/as-built/regenerate');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ version: 2, changes: 1 });
    expect((await get(a, '/api/deployments/d-1/as-built/1')).text).toBe(before);
    expect((await get(a, '/api/deployments/d-1/as-built/2')).text).toContain('Changes since the build');
  });
  it('adds reused: true when the version under a minute old is returned', async () => {
    const a = await regen();
    expect((await post(a, '/api/deployments/d-1/as-built/regenerate')).body).toEqual({ version: 2, changes: 1 });
    expect((await post(a, '/api/deployments/d-1/as-built/regenerate')).body).toEqual({ version: 2, changes: 1, reused: true });
  });
  it('serves version 2 as a Word file after a regenerate', async () => {
    const a = await regen();
    await post(a, '/api/deployments/d-1/as-built/regenerate');
    const r = await get(a, '/api/deployments/d-1/as-built/2/word');
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toContain('-as-built-v2.docx');
  });
  it('needs a key', async () => {
    expect((await request(await regen()).post('/api/deployments/d-1/as-built/regenerate')).status).toBe(401);
  });
  it('gives 404 for another user\'s deployment', async () => {
    const r = await post(await regen(), '/api/deployments/d-2/as-built/regenerate');
    expect(r.status).toBe(404);
    expect(r.body.error).toBeTruthy();
  });
  it('gives 409 for a validated deployment', async () => {
    const r = await post(await regen('ok', 'validated'), '/api/deployments/d-1/as-built/regenerate');
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('Only a deployed deployment can be regenerated; this one is validated.');
  });
  it('gives 502 for an unreadable account', async () => {
    const a = await regen('down');
    const r = await post(a, '/api/deployments/d-1/as-built/regenerate');
    expect(r.status).toBe(502);
    expect(r.body.error).toBe('IBM Cloud could not be read, so no new version was added.');
  });
});

describe('comments on the not-built section', () => {
  const rovs = { ...entry, id: 'rovs:cluster', title: 'ROVS', verification: 'documented', source: { kind: 'built-in' }, flavors: [] } as unknown as Entry;
  async function setup() {
    const store = createMemoryStore();
    await store.putDeployment(dep({ entry_id: 'rovs:cluster', engine: 'cluster', cluster: { vpc_deployment_id: 'v', vpc_id: 'vp', vpc_crn: 'c', zones: [{ zone: 'eu-de-1', subnet_id: 's', subnet_name: 'n', cidr: '10.0.0.0/24' }], flavor: 'f', workers_per_zone: 3, version: '4.21', storage: 'odf', cluster_name: 'x' } }));
    const corpus = { ready: async () => undefined, get: () => rovs };
    const deploy = new DeployService({ appAccount: 'acc',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus });
    return { store, a: createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret: Buffer.alloc(32, 5), deploy, corpus: corpus as never }) };
  }
  const post = (a: Awaited<ReturnType<typeof setup>>['a']) => request(a).post('/api/deployments/d-1/sdd/1/comments').set('Authorization', bearer('key-a')).send({ section: 'Not yet built for real', text: 'hi' });
  it('is a section until the entry has a mark, then it is gone and refused', async () => {
    const { store, a } = await setup();
    let r = await get(a, '/api/deployments/d-1/sdd/1/comments');
    expect(r.body.sections.some((x: { title?: string; heading?: string } | string) => JSON.stringify(x).includes('Not yet built for real'))).toBe(true);
    expect((await post(a)).status).toBe(201);
    await store.putEntryMark({ entry_id: 'rovs:cluster', date: '2026-11-02', deployment_id: 'x' });
    r = await get(a, '/api/deployments/d-1/sdd/1/comments');
    expect(JSON.stringify(r.body.sections)).not.toContain('Not yet built for real');
    expect((await post(a)).status).toBe(400);
  });
});
