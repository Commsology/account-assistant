import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalConfig, type LocalConfig } from '../local/config.js';
import { createLocalApp } from '../local/app.js';
import { stubService } from './service-stub.js';
import { CARD_TTL_MS, signCard, type CommandCard } from '../command/card.js';
import type { ServiceClient } from '../local/service.js';
import type { SSEEvent } from '../model/sse-types.js';
import { parseChatBody } from '../routes/chatBody.js';

const PORT = 47124;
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
  ibmFetch.mockClear();
});

const CID = 'conv-1234-abcd';
const done: SSEEvent = { event: 'done', data: { turn_count: 1 } };

function setup(
  env: Record<string, string> = { IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'fake-ant-key', OPENROUTER_API_KEY: 'fake-or-key' },
  opts: { service?: ServiceClient; secret?: Buffer } = {},
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-chat-'));
  homes.push(home);
  const config: LocalConfig = loadLocalConfig(env, { home });
  const claude = vi.fn(async function* (_a: unknown): AsyncGenerator<SSEEvent> {
    yield done;
  });
  const openrouter = vi.fn(async function* (_a: unknown): AsyncGenerator<SSEEvent> {
    yield done;
  });
  const bob = vi.fn(async function* (_a: unknown): AsyncGenerator<SSEEvent> {
    yield done;
  });
  const runAudit = vi.fn(async () => ({ account_id: 'acc1', generated_at: '', inventory: [], relationships: [], dangling: [], unchecked: [] }));
  const app = createLocalApp({
    config,
    fetch: ibmFetch as never,
    staticDir: '/nonexistent',
    chatByModel: { claude: claude as never, openrouter: openrouter as never, bob: bob as never, ibm: vi.fn() as never },
    runAudit: runAudit as never,
    runTidy: vi.fn() as never,
    service: opts.service ?? stubService(),
    secret: opts.secret ?? randomBytes(32),
    runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
  });
  app.locals.port = PORT;
  return { app, config, claude, openrouter, bob, runAudit };
}

async function login(app: ReturnType<typeof setup>['app']) {
  const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set(HOST);
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
  return (r: request.Test) => r.set(HOST).set('Cookie', cookie).set('X-AA-Session', token);
}

describe('records views on the laptop', () => {
  it('the approvals view and the conversation chain are the shared service\'s: the request is forwarded as it came', async () => {
    const forward = vi.fn(async (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ approvals: [] }));
    const { app } = setup(undefined, { service: stubService({ forward: forward as never }) });
    const authed = await login(app);
    const res = await authed(request(app).get('/api/records/approvals?limit=5'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ approvals: [] });
    expect(forward).toHaveBeenCalledTimes(1);
    expect((forward.mock.calls[0]![0] as { originalUrl: string }).originalUrl).toBe('/api/records/approvals?limit=5');
  });

  it('the cost summary is the shared service\'s too', async () => {
    const forward = vi.fn(async (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ months: [], questions: [], bob_cap_bobcoins: 3 }));
    const { app } = setup(undefined, { service: stubService({ forward: forward as never }) });
    const res = await (await login(app))(request(app).get('/api/records/costs'));
    expect(res.status).toBe(200);
    expect(forward).toHaveBeenCalledTimes(1);
  });
});

describe('the autonomy ladder on the laptop', () => {
  it('the list, a promote and a demote are the shared service\'s: each is forwarded as it came, behind the sign-in', async () => {
    const forward = vi.fn(async (_req: unknown, res: { json: (b: unknown) => void }) => res.json({ ok: true }));
    const { app } = setup(undefined, { service: stubService({ forward: forward as never }) });
    expect((await request(app).get('/api/autonomy').set(HOST)).status).toBe(401);
    expect((await request(app).post('/api/autonomy/promote').set(HOST).send({ action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(401);
    expect(forward).not.toHaveBeenCalled();
    const authed = await login(app);
    expect((await authed(request(app).get('/api/autonomy'))).status).toBe(200);
    expect((await authed(request(app).post('/api/autonomy/promote')).send({ action: 'is instance-stop', to_level: 2, confirm: true })).status).toBe(200);
    expect((await authed(request(app).post('/api/autonomy/demote')).send({ action: 'is instance-stop' })).status).toBe(200);
    expect(forward.mock.calls.map((c) => [(c[0] as { method: string }).method, (c[0] as { originalUrl: string }).originalUrl])).toEqual([
      ['GET', '/api/autonomy'],
      ['POST', '/api/autonomy/promote'],
      ['POST', '/api/autonomy/demote'],
    ]);
  });
});

describe('local chat', () => {
  it('local chat uses the config keys', async () => {
    const { app, config, claude } = setup();
    const authed = await login(app);
    const res = await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', conversation_id: CID });
    expect(res.status).toBe(200);
    const args = claude.mock.calls[0]![0] as { modelKey: string; ibmKey: string; conversationId?: string };
    expect(args.modelKey).toBe(config.keys.anthropic);
    // Issue 218: the tools act with the read-only key.
    expect(args.ibmKey).toBe(config.keys.ibmRead);
    expect(args.conversationId).toBe(CID);
  });

  it('local chat offers run_command to every model', async () => {
    const { app, claude, openrouter, bob } = setup({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'fake-ant-key', OPENROUTER_API_KEY: 'fake-or-key', BOB_API_KEY: 'fake-bob-key' });
    const authed = await login(app);
    for (const model of ['claude', 'openrouter', 'bob'] as const) {
      const res = await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', model, conversation_id: CID });
      expect(res.status).toBe(200);
    }
    for (const m of [claude, openrouter, bob]) {
      const tools = (m.mock.calls[0]![0] as { tools: { name: string }[] }).tools;
      expect(tools.map((t) => t.name)).toContain('run_command');
      expect(tools.map((t) => t.name)).toContain('run_account_audit');
      expect(tools.map((t) => t.name)).not.toContain('list_vpcs');
    }
  });

  it('ignores key headers sent by the caller', async () => {
    const { app, config, claude } = setup();
    const authed = await login(app);
    await authed(request(app).post('/api/chat'))
      .set('X-IBM-API-Key', 'other-ibm')
      .set('X-Model-Key', 'other-model')
      .send({ history: [], message: 'hi', conversation_id: CID });
    const args = claude.mock.calls[0]![0] as { modelKey: string; ibmKey: string };
    expect(args.modelKey).toBe(config.keys.anthropic);
    expect(args.ibmKey).toBe(config.keys.ibmRead);
  });

  it('a model with no key is 400 "No key for Bob: set BOB_API_KEY and restart aa."', async () => {
    const { app, bob } = setup();
    const authed = await login(app);
    const res = await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', model: 'bob', conversation_id: CID });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'No key for Bob: set BOB_API_KEY and restart aa.' });
    expect(bob).not.toHaveBeenCalled();
  });

  it('uses the key of the chosen model', async () => {
    const { app, config, openrouter } = setup();
    const authed = await login(app);
    await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', model: 'openrouter', conversation_id: CID });
    expect((openrouter.mock.calls[0]![0] as { modelKey: string }).modelKey).toBe(config.keys.openrouter);
  });

  it('a chat without conversation_id is 400', async () => {
    const { app, claude } = setup();
    const authed = await login(app);
    const res = await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi' });
    expect(res.status).toBe(400);
    expect(claude).not.toHaveBeenCalled();
  });

  it('run_account_audit runs locally with the read-only key', async () => {
    const { app, config, claude, runAudit } = setup();
    claude.mockImplementation(async function* (a: unknown) {
      const args = a as { tools: { name: string; run: (ctx: unknown, raw: unknown) => Promise<unknown> }[]; ibmKey: string; ibm: unknown };
      const tool = args.tools.find((t) => t.name === 'run_account_audit')!;
      try {
        await tool.run({ apiKey: args.ibmKey, ibm: args.ibm, signal: new AbortController().signal, emit: () => undefined, conversationId: CID }, {});
      } catch {
        // the floating IP and volume reads are not stubbed; only the audit call matters here
      }
      yield done;
    });
    const authed = await login(app);
    await authed(request(app).post('/api/chat')).send({ history: [], message: 'audit', conversation_id: CID });
    expect(runAudit).toHaveBeenCalledWith(config.keys.ibmRead, expect.anything());
  });
});

describe('GET /api/session', () => {
  it('session lists the models that have keys', async () => {
    const { app } = setup();
    const authed = await login(app);
    const res = await authed(request(app).get('/api/session'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      identity: { iamId: 'iam-u1', accountId: 'acc1', keyName: 'mykey' },
      accountName: 'Acme Prod',
      read_identity: { key: 'IC_API_KEY_READ', iam_id: null, name: null, service_id: false },
      models: ['claude', 'openrouter'],
      claude: {
        default: 'claude-sonnet-5-5',
        choices: [
          { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
          { id: 'claude-opus-5-5', label: 'Opus 5.5' },
          { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
        ],
      },
      service: 'ok',
    });
  });

  it('looks the identity up once and caches it', async () => {
    const { app } = setup();
    const authed = await login(app);
    await authed(request(app).get('/api/session'));
    const calls = ibmFetch.mock.calls.length;
    await authed(request(app).get('/api/session'));
    expect(ibmFetch.mock.calls.length).toBe(calls);
  });

  it('never contains a key', async () => {
    const { app } = setup();
    const authed = await login(app);
    const res = await authed(request(app).get('/api/session'));
    expect(res.text).not.toContain('fake-ibm-key');
    expect(res.text).not.toContain('fake-ant-key');
  });
});

describe('Claude model choice in a chat request', () => {
  it('passes an allowed model to Claude', async () => {
    const { app, claude } = setup();
    const authed = await login(app);
    await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', claude_model: 'claude-opus-5-5', conversation_id: CID });
    expect((claude.mock.calls[0]![0] as { claudeModel?: string }).claudeModel).toBe('claude-opus-5-5');
  });

  it('passes nothing for an unknown model, and the request still succeeds', async () => {
    const { app, claude } = setup();
    const authed = await login(app);
    const res = await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', claude_model: 'gpt-4', conversation_id: CID });
    expect(res.status).toBe(200);
    expect((claude.mock.calls[0]![0] as { claudeModel?: string }).claudeModel).toBeUndefined();
  });

  it('does not pass it to the other models', async () => {
    const { app, openrouter } = setup();
    const authed = await login(app);
    await authed(request(app).post('/api/chat')).send({ history: [], message: 'hi', model: 'openrouter', claude_model: 'claude-opus-5-5', conversation_id: CID });
    expect(openrouter.mock.calls[0]![0]).not.toHaveProperty('claudeModel');
  });
});

describe('parseChatBody', () => {
  const ok = { history: [], message: 'hi', model: 'claude', conversation_id: CID };

  it('accepts a good body', () => {
    expect(parseChatBody(ok)).toEqual({ ok: true, model: 'claude', history: [], message: 'hi', conversationId: CID });
  });

  it('keeps claude_model only when it is on the allow-list', () => {
    for (const id of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']) {
      expect(parseChatBody({ ...ok, claude_model: id })).toMatchObject({ ok: true, claudeModel: id });
    }
    for (const bad of ['gpt-4', 'Claude-Opus-5-5', ' claude-opus-5-5', 'claude-opus-5-5; rm', '', 7, null, {}, ['claude-opus-5-5']]) {
      const r = parseChatBody({ ...ok, claude_model: bad });
      expect(r).toMatchObject({ ok: true });
      expect(r).not.toHaveProperty('claudeModel');
    }
  });

  it('ignores claude_model for another model', () => {
    expect(parseChatBody({ ...ok, model: 'bob', claude_model: 'claude-opus-5-5' })).not.toHaveProperty('claudeModel');
  });

  it('defaults the model to claude', () => {
    const { model: _m, ...rest } = ok;
    expect(parseChatBody(rest)).toMatchObject({ ok: true, model: 'claude' });
  });

  it('requires conversation_id and checks its shape', () => {
    const { conversation_id: _c, ...rest } = ok;
    expect(parseChatBody(rest)).toMatchObject({ ok: false, status: 400 });
    for (const bad of ['short', 'has space in it', 'a'.repeat(65), 'semi;colon-1234']) {
      expect(parseChatBody({ ...ok, conversation_id: bad })).toMatchObject({ ok: false, status: 400 });
    }
  });

  it('refuses a message or history that holds an exact value', () => {
    const r = parseChatBody({ ...ok, message: 'my key is fake-ant-key ok' }, ['fake-ant-key']);
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(JSON.stringify(r)).not.toContain('fake-ant-key');
    const h = parseChatBody({ ...ok, history: [{ role: 'user', content: 'fake-ant-key' }] }, ['fake-ant-key']);
    expect(h).toMatchObject({ ok: false, status: 400 });
  });

  it('refuses a bad history', () => {
    expect(parseChatBody({ ...ok, history: [{ role: 'system', content: 'x' }] })).toMatchObject({ ok: false, status: 400 });
  });

  it('a value too short to be a key does not make ordinary messages fail', () => {
    expect(parseChatBody({ ...ok, message: 'a plain message' }, ['a'])).toMatchObject({ ok: true });
  });
});

describe('approve on the laptop', () => {
  const secret = Buffer.alloc(32, 3);
  const card = (over: Partial<CommandCard> = {}): CommandCard => ({
    id: 'card-l1', lines: ['ibmcloud is vpc-create v1'], targets: ['IBM Cloud account'], why: 'w', risk: 'medium', deletes: false,
    conversation_id: CID, iam_id: 'iam-u1', account_id: 'acc1', model: 'claude', named: [], exp: Date.now() + CARD_TTL_MS, place: null, work: createHash('sha256').update('').digest('hex'), preview: 'no preview available', fingerprint: null, delete_checks: null, confirm: null, ...over,
  });

  it('a command card is decided on the laptop and its decision recorded in the shared service', async () => {
    const service = stubService();
    const { app, config } = setup(undefined, { service, secret });
    const authed = await login(app);
    expect(fs.existsSync(path.join(config.home, 'sessions', CID))).toBe(false);
    const res = await authed(request(app).post('/api/approve')).send({ token: signCard(card(), secret), decision: 'decline' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, declined: true });
    expect(service.appendRecord).toHaveBeenCalledWith(expect.objectContaining({ type: 'decision', detail: expect.objectContaining({ card_id: 'card-l1', decision: 'decline' }) }));
    expect(service.approve).not.toHaveBeenCalled();
  });

  it("an approved line runs in the conversation's own folder, and a refused one does not run", async () => {
    const service = stubService();
    const { app, config } = setup(undefined, { service, secret });
    const authed = await login(app);
    const res = await authed(request(app).post('/api/approve')).send({ token: signCard(card({ id: 'card-l2', lines: ['cat ~/.aws/credentials'] }), secret), decision: 'approve' });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ line: 'cat ~/.aws/credentials', ok: false, exit_code: null });
    expect(fs.existsSync(path.join(config.home, 'work', CID))).toBe(true);
  });

  it('a card the service made is forwarded to it', async () => {
    const service = stubService({ approve: vi.fn(async () => ({ ok: true, started: true })) });
    const { app } = setup(undefined, { service, secret });
    const authed = await login(app);
    const res = await authed(request(app).post('/api/approve')).send({ token: 'svcbody.svcmac', decision: 'approve' });
    expect(res.body).toEqual({ ok: true, started: true });
    expect(service.approve).toHaveBeenCalledWith('svcbody.svcmac', 'approve');
  });
});
