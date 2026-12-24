// Task 20 (plan 8): the fixed list tools, the single change tools, the old routes and the key fallback are gone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createLocalApp } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';
import { signProposal, type Proposal } from '../changes/proposal.js';
import { promptFor, systemPrompt } from '../model/systemPrompt.js';
import { loadSkills } from '../skills/load.js';
import type { SSEEvent } from '../model/sse-types.js';
import { stubService } from './service-stub.js';

const RETIRED = [
  'list_vpcs', 'list_subnets', 'list_open_security_group_rules', 'list_security_group_rules', 'list_subnet_attachments',
  'list_floating_ips', 'list_volumes', 'list_resource_groups', 'list_clusters', 'list_cluster_workers', 'list_cos_buckets',
  'find_resource', 'propose_tag', 'propose_untag', 'propose_stop_server', 'propose_start_server',
  'propose_delete_floating_ip', 'propose_delete_volume', 'propose_tidy_up',
];

// The laptop offers these. Task 21 added write_as_is_document, Task 22 write_design_document and Task 23 query_audit.
const LAPTOP_TOOLS = [
  'run_command', 'read_skill', 'write_as_is_document', 'write_design_document', 'query_audit', 'count_object_storage_buckets', 'run_account_audit', 'find_tidy_ups',
  'search_corpus', 'read_corpus_entry', 'search_ibm_docs', 'plan_deployment', 'get_deployment', 'write_design', 'propose_deployment',
];

const PORT = 47129;
const HOST = { Host: `127.0.0.1:${PORT}` };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
  if (url.includes('/coe/v2/accounts/acc1')) return json(200, { entity: { name: 'Acme Prod' } });
  throw new Error(`unexpected ${url}`);
});

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const done: SSEEvent = { event: 'done', data: { turn_count: 1 } };
const CID = 'conv-1234-abcd';
const secret = Buffer.alloc(32, 7);

function laptop(service = stubService()) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-retired-'));
  homes.push(home);
  const claude = vi.fn(async function* (_a: unknown): AsyncGenerator<SSEEvent> {
    yield done;
  });
  const app = createLocalApp({
    config: loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'fake-ant-key', OPENROUTER_API_KEY: 'fake-or-key', BOB_API_KEY: 'fake-bob-key' }, { home }),
    fetch: ibmFetch as never,
    staticDir: '/nonexistent',
    chatByModel: { claude: claude as never, openrouter: claude as never, bob: claude as never, ibm: vi.fn() as never },
    runAudit: vi.fn(async () => ({ account_id: 'acc1', generated_at: '', inventory: [], relationships: [], dangling: [], unchecked: [] })) as never,
    runTidy: vi.fn() as never,
    service,
    secret,
    runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
  });
  app.locals.port = PORT;
  return { app, claude, service };
}

async function login(app: ReturnType<typeof laptop>['app']) {
  const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set(HOST);
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
  return (r: request.Test) => r.set(HOST).set('Cookie', cookie).set('X-AA-Session', token);
}

function serviceApp(fetchFn: unknown = ibmFetch) {
  return createApp({ staticDir: '/nonexistent', fetch: fetchFn as never, access: { users: [], accounts: [], appAccount: 'acc1' } });
}

describe('the laptop tools', () => {
  it('the laptop offers exactly these tools, to every model', async () => {
    const { app, claude } = laptop();
    const authed = await login(app);
    for (const model of ['claude', 'openrouter', 'bob']) {
      claude.mockClear();
      const res = await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', conversation_id: CID, model });
      expect(res.status, model).toBe(200);
      const tools = (claude.mock.calls[0]![0] as { tools: { name: string }[] }).tools.map((t) => t.name);
      expect([...tools].sort(), model).toEqual([...LAPTOP_TOOLS].sort());
      for (const name of RETIRED) expect(tools, `${model} ${name}`).not.toContain(name);
    }
  });
});

describe('the service after the old routes went', () => {
  const OLD: [string, string][] = [
    ['post', '/api/chat'], ['post', '/api/session'], ['get', '/api/permissions'], ['put', '/api/permissions'],
    ['post', '/api/report.xlsx'], ['post', '/api/report-diagram.docx'], ['post', '/api/report-diagram.drawio'],
  ];

  it('the service has no /api/chat, /api/session, /api/permissions or /api/report.xlsx', async () => {
    const app = serviceApp();
    for (const [method, url] of OLD) {
      const res = await (request(app) as never as Record<string, (u: string) => request.Test>)[method](url)
        .set('X-IBM-API-Key', 'fake-key').set('X-Model-Key', 'fake-model').set('Authorization', 'Bearer not-a-real-token')
        .send({ history: [], message: 'hi', group: 'tags', auto: true });
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.body).toEqual({ error: 'Not found' });
    }
  });

  it('an unmatched /api path is a JSON 404', async () => {
    const res = await request(serviceApp()).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not found' });
  });

  it('an X-IBM-API-Key header alone is 401 on the service', async () => {
    // Any call out at all would mean the key was looked up: the service must not even try.
    const net = vi.fn(async () => json(200, { iam_id: 'iam-u1', account_id: 'acc1', access_token: 'tok' }));
    const app = serviceApp(net);
    const key = { 'X-IBM-API-Key': 'fake-key' };
    const calls: [string, request.Test][] = [
      ['POST /api/approve', request(app).post('/api/approve').send({ token: 'x.y', decision: 'approve' })],
      ['GET /api/records', request(app).get('/api/records')],
      ['POST /api/records', request(app).post('/api/records').send({ type: 'decision', detail: {} })],
      ['GET /api/deployments', request(app).get('/api/deployments')],
      ['POST /api/tools/search_corpus', request(app).post('/api/tools/search_corpus').send({ model: 'claude', input: {} })],
    ];
    for (const [name, r] of calls) {
      const res = await r.set(key);
      expect(res.status, name).toBe(401);
    }
    expect(net).not.toHaveBeenCalled();
  });
});

describe('the laptop after the old routes went', () => {
  it('has no /api/permissions: 404 with a session, 401 without', async () => {
    const { app } = laptop();
    expect((await request(app).get('/api/permissions').set(HOST)).status).toBe(401);
    expect((await request(app).put('/api/permissions').set(HOST).send({ group: 'tags', auto: true })).status).toBe(401);
    const authed = await login(app);
    expect((await authed(request(app).get('/api/permissions'))).status).toBe(404);
    expect((await authed(request(app).put('/api/permissions')).send({ group: 'tags', auto: true })).status).toBe(404);
  });

  it('keeps the report downloads behind the session, and they need no key header', async () => {
    const { app } = laptop();
    for (const p of ['/api/report.xlsx', '/api/report-diagram.docx', '/api/report-diagram.drawio']) {
      expect((await request(app).post(p).set(HOST).send({})).status, `${p} without a session`).toBe(401);
    }
    const authed = await login(app);
    for (const p of ['/api/report.xlsx', '/api/report-diagram.docx', '/api/report-diagram.drawio']) {
      const res = await authed(request(app).post(p)).send({ not: 'an audit' });
      // Past the guard and the key check: the body is what is wrong.
      expect(res.status, p).toBe(400);
      expect(res.body).toEqual({ error: 'The audit result is not in the expected shape.' });
    }
  });

  it('keeps approve and chat behind the session', async () => {
    const { app } = laptop();
    expect((await request(app).post('/api/approve').set(HOST).send({ token: 'x.y', decision: 'approve' })).status).toBe(401);
    expect((await request(app).post('/api/chat').set(HOST).send({ history: [], message: 'hi', conversation_id: CID })).status).toBe(401);
  });

  it('a token for a proposal this app signed is refused with a clear message and is not forwarded', async () => {
    const service = stubService();
    const { app } = laptop(service);
    const authed = await login(app);
    const p: Proposal = {
      id: 'p1', model: 'claude', kind: 'delete_volume' as unknown as Proposal['kind'], resource_id: 'vol-1', resource_crn: 'crn:v1:x', resource_name: 'v', region: 'eu-de',
      account_id: 'acc1', iam_id: 'iam-u1', params: {}, risk: 'high', summary: 'Delete volume v', exp: Date.now() + 60_000,
    };
    const res = await authed(request(app).post('/api/approve')).send({ token: signProposal(p, secret), decision: 'approve' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/older version of the app/);
    expect(service.approve).not.toHaveBeenCalled();
    expect(service.appendRecord).not.toHaveBeenCalled();
  });
});

describe('the prompts', () => {
  const names = (text: string) => RETIRED.filter((n) => new RegExp(`\\b${n}\\b`).test(text));

  it('the prompt names no retired tool', () => {
    const skills = loadSkills(path.join(fileURLToPath(new URL('../../..', import.meta.url)), 'skills'));
    const all = [
      systemPrompt([]), systemPrompt(skills), systemPrompt(skills, { commands: true }), systemPrompt([], { commands: true }),
      promptFor({ skills, tools: [{ name: 'run_command' }, { name: 'read_skill' }] }),
    ];
    for (const text of all) expect(names(text)).toEqual([]);
  });
});
