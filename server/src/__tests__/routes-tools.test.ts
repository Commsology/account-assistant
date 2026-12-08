import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AccessLists } from '../access.js';
import { verifyProposal } from '../changes/proposal.js';
import type { Corpus } from '../corpus/service.js';
import { createApp } from '../app.js';
import { SERVICE_TOOLS, serviceTools, toolsRouter } from '../routes/tools.js';
import { createMemoryStore } from '../store/memory.js';
import type { DeployService } from '../deploy/service.js';
import { corpusTools } from '../tools/corpus.js';
import { issue } from '../tools/propose.js';
import type { ReadTool, ToolContext } from '../tools/types.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const key = makeKey('k1');
const open: AccessLists = { users: [], accounts: [], appAccount: 'acc' };
const SECRET = Buffer.alloc(32, 7);
const token = () => mintToken(key);
const bearer = () => `Bearer ${token()}`;

type Seen = { ctx?: ToolContext; input?: unknown };

function setup(tools: ReadTool[], access: AccessLists = open, seenAuth: string[] = []) {
  const jwks = jwksFetch(() => [key]);
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === KEYS_URL) return jwks.fetch(String(input));
    seenAuth.push(String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ''));
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const store = createMemoryStore();
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', toolsRouter({ fetch: fetchFn, access, store, secret: SECRET, tools }));
  return { app, store };
}

const fake = (name: string, run: ReadTool['run'], input: z.ZodType = z.object({}).passthrough()): ReadTool => ({ name, description: 'd', input, run });
const ok = { data: 'x', unchecked: [], calls: [] };
afterEach(() => vi.restoreAllMocks());

describe('POST /api/tools/:name', () => {
  it('search_corpus runs on the service for a listed caller', async () => {
    const corpus = {
      ready: async () => undefined,
      search: () => ({ hits: [{ entry: { id: 'docs:a', title: 'A', summary: 's', when_to_use: 'w', type: 'doc', tags: [], source: { kind: 'docs', url: 'https://cloud.ibm.com/docs/a' }, verification: 'documented', last_checked: '2026-10-30' } }], unchecked: [] }),
      sourceDeps: () => ({}),
    } as unknown as Corpus;
    const { app } = setup(corpusTools(corpus));
    const r = await request(app).post('/api/tools/search_corpus').set('Authorization', bearer()).send({ input: { query: 'rovs cluster' }, model: 'claude' });
    expect(r.status).toBe(200);
    expect(r.body.result.count).toBe(1);
    expect(r.body.result.data[0].id).toBe('docs:a');
    expect(r.body.events).toEqual([]);
  });

  it('the conversation and model version the laptop sends are on the proposal and its record', async () => {
    const propose = fake('propose_deployment', (ctx) =>
      issue(ctx, 'deploy_package', 'deploy', { id: 'dep-1', crn: '', name: 'Test build', region: 'eu-de', params: { deployment_id: 'dep-1' }, summary: 'Deploy Test build' }, []),
    );
    const { app, store } = setup([propose]);
    const r = await request(app).post('/api/tools/propose_deployment').set('Authorization', bearer()).send({ input: {}, model: 'bob', conversation_id: 'conv-9', model_version: '2.1.0' });
    const ev = r.body.events.find((e: { event: string }) => e.event === 'proposal');
    expect(verifyProposal(ev.data.token, SECRET, Date.now())).toMatchObject({ conversation_id: 'conv-9', model_version: '2.1.0' });
    expect((await store.listRecords('IBMid-a', {})).find((x) => x.type === 'proposal')).toMatchObject({ conversation_id: 'conv-9', model_version: '2.1.0', model: 'bob' });
  });

  it('an unknown tool name is 404, even for a tool the service holds that is not a service tool', async () => {
    const run = vi.fn(async () => ok);
    const { app } = setup([fake('run_command', run), fake('search_corpus', run)]);
    for (const name of ['run_command', 'nope', '..%2Fapprove']) {
      const r = await request(app).post(`/api/tools/${name}`).set('Authorization', bearer()).send({ input: {}, model: 'claude' });
      expect(r.status).toBe(404);
    }
    expect(run).not.toHaveBeenCalled();
    expect([...SERVICE_TOOLS]).toEqual(['search_corpus', 'read_corpus_entry', 'search_ibm_docs', 'plan_deployment', 'get_deployment', 'write_design', 'propose_deployment']);
  });

  it('propose_deployment returns its proposal event, signed by the service', async () => {
    const propose = fake('propose_deployment', (ctx) =>
      issue(ctx, 'deploy_package', 'deploy', { id: 'dep-1', crn: '', name: 'Test build', region: 'eu-de', params: { deployment_id: 'dep-1' }, summary: 'Deploy Test build' }, []),
    );
    const { app, store } = setup([propose]);
    const r = await request(app).post('/api/tools/propose_deployment').set('Authorization', bearer()).send({ input: {}, model: 'bob' });
    expect(r.status).toBe(200);
    expect(r.body.result.data.status).toBe('awaiting_approval');
    const ev = r.body.events.find((e: { event: string }) => e.event === 'proposal');
    const p = verifyProposal(ev.data.token, SECRET, Date.now());
    expect(p).toMatchObject({ iam_id: 'IBMid-a', account_id: 'acc', kind: 'deploy_package', model: 'bob' });
    expect((await store.listRecords('IBMid-a', {})).map((x) => x.type)).toContain('proposal');
  });

  it('write_design returns its document event', async () => {
    const write = fake('write_design', async (ctx) => {
      ctx.emit({ event: 'document', data: { deployment_id: 'dep-1', kind: 'sdd', version: 1, title: 'Design for X' } });
      return { data: { sdd_version: 1 }, unchecked: [], calls: [] };
    });
    const { app } = setup([write]);
    const r = await request(app).post('/api/tools/write_design').set('Authorization', bearer()).send({ input: {}, model: 'claude' });
    expect(r.status).toBe(200);
    expect(r.body.events).toEqual([{ event: 'document', data: { deployment_id: 'dep-1', kind: 'sdd', version: 1, title: 'Design for X' } }]);
    expect(r.body.result.data).toEqual({ sdd_version: 1 });
  });

  it('the tool never gets a key, and its IBM calls use the caller token', async () => {
    const seen: Seen = {};
    const auth: string[] = [];
    const t = fake('get_deployment', async (ctx, input) => {
      seen.ctx = ctx;
      seen.input = input;
      await ctx.client.get('https://us-south.iaas.cloud.ibm.com/v1/vpcs');
      return ok;
    });
    const { app } = setup([t], open, auth);
    const tok = token();
    const r = await request(app).post('/api/tools/get_deployment').set('Authorization', `Bearer ${tok}`).send({ input: { a: 1 }, model: 'openrouter' });
    expect(r.status).toBe(200);
    expect(seen.ctx!.apiKey).toBe('');
    expect(seen.ctx!.conversationId).toBe('');
    expect(await seen.ctx!.changes!.identity()).toEqual({ iamId: 'IBMid-a', accountId: 'acc' });
    expect(seen.ctx!.changes!.model).toBe('openrouter');
    expect(seen.ctx!.changes!.secret).toBe(SECRET);
    expect(auth).toEqual([`Bearer ${tok}`]);
    expect(JSON.stringify(r.body)).not.toContain(tok);
  });

  it('a caller not on the list is rejected and the tool does not run', async () => {
    const run = vi.fn(async () => ok);
    const { app } = setup([fake('search_corpus', run)], { users: ['ibmid-someone-else'], accounts: [], appAccount: 'acc' });
    const r = await request(app).post('/api/tools/search_corpus').set('Authorization', bearer()).send({ input: {}, model: 'claude' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('not_listed');
    expect(run).not.toHaveBeenCalled();
  });

  it('no token, a bad token, or only a key header is 401 and the tool does not run', async () => {
    const run = vi.fn(async () => ok);
    const { app } = setup([fake('search_corpus', run)]);
    const send = (r: request.Test) => r.send({ input: {}, model: 'claude' });
    expect((await send(request(app).post('/api/tools/search_corpus').set('Authorization', 'Bearer not-a-token'))).status).toBe(401);
    expect((await send(request(app).post('/api/tools/search_corpus').set('Authorization', `Bearer ${mintToken(key, { badSignature: true })}`))).status).toBe(401);
    // The key header is the old path; the tools take the user's token only.
    expect((await send(request(app).post('/api/tools/search_corpus').set('X-IBM-API-Key', 'fake-key-0123456789'))).status).toBe(401);
    expect((await send(request(app).post('/api/tools/search_corpus'))).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it('invalid input is 400 and the tool does not run', async () => {
    const run = vi.fn(async () => ok);
    const { app } = setup([fake('search_corpus', run, z.object({ query: z.string() }))]);
    const bad = [{ input: { query: 5 }, model: 'claude' }, { input: {}, model: 'claude' }, { input: { query: 'x' }, model: 'gpt' }, { model: 'claude' }, { input: { query: 'x' }, model: 'settings page' }];
    for (const body of bad) {
      const r = await request(app).post('/api/tools/search_corpus').set('Authorization', bearer()).send(body);
      expect(r.status).toBe(400);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('an oversized input is turned away before the tool runs', async () => {
    const run = vi.fn(async () => ok);
    const { app } = setup([fake('write_design', run)]);
    const r = await request(app).post('/api/tools/write_design').set('Authorization', bearer()).send({ input: { big: 'x'.repeat(1024 * 1024 + 1) }, model: 'claude' });
    expect(r.status).toBe(413);
    expect(run).not.toHaveBeenCalled();
  });

  it('a tool that throws gives 502 with the class and status and no message text', async () => {
    const leak = 'Bearer eyJhbGciOiJSUzI1NiJ9.secretpayload.sig apikey=sk-ant-' + 'a'.repeat(30);
    class UpstreamThing extends Error {
      status = 503;
    }
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app } = setup([fake('plan_deployment', async () => { throw new UpstreamThing(leak); })]);
    const r = await request(app).post('/api/tools/plan_deployment').set('Authorization', bearer()).send({ input: {}, model: 'claude' });
    expect(r.status).toBe(502);
    expect(r.body).toEqual({ error: 'plan_deployment failed: UpstreamThing 503' });
    expect(r.text).not.toContain('secretpayload');
    expect(JSON.stringify(err.mock.calls)).not.toContain('secretpayload');
    expect(JSON.stringify(err.mock.calls)).not.toContain('sk-ant-');
  });

  it('a thrown error with no status gives just the class', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app } = setup([fake('get_deployment', async () => { throw new TypeError('private detail'); })]);
    const r = await request(app).post('/api/tools/get_deployment').set('Authorization', bearer()).send({ input: {}, model: 'claude' });
    expect(r.status).toBe(502);
    expect(r.body).toEqual({ error: 'get_deployment failed: TypeError' });
  });
});

describe('what the tool is given and what comes back', () => {
  it('the tool gets the checked input, with its defaults', async () => {
    let got: unknown;
    const { app } = setup([fake('get_deployment', async (_c, i) => { got = i; return ok; }, z.object({ n: z.string().default('dflt') }))]);
    await request(app).post('/api/tools/get_deployment').set('Authorization', bearer()).send({ input: {}, model: 'claude' });
    expect(got).toEqual({ n: 'dflt' });
  });

  it('the caller token is removed from a successful answer, result and events', async () => {
    const tok = token();
    const t = fake('get_deployment', async (ctx) => {
      ctx.emit({ event: 'progress', data: { text: `using ${tok}` } });
      return { data: { echoed: tok }, unchecked: [], calls: [] };
    });
    const { app } = setup([t]);
    const r = await request(app).post('/api/tools/get_deployment').set('Authorization', `Bearer ${tok}`).send({ input: {}, model: 'claude' });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(tok);
  });

  it('real service tools run end to end through the route, with the stub IBM client', async () => {
    const corpus = {
      ready: async () => undefined,
      search: () => ({ hits: [{ entry: { id: 'docs:a', title: 'A', summary: 's', when_to_use: 'w', type: 'doc', tags: [], source: { kind: 'docs', url: 'https://cloud.ibm.com/docs/a' }, verification: 'documented', last_checked: '2026-10-30' } }], unchecked: [] }),
      get: () => undefined,
      sourceDeps: () => ({}),
    } as unknown as Corpus;
    const deploy = { configured: () => false } as unknown as DeployService;
    const store = createMemoryStore();
    const tools = serviceTools({ corpus, deploy, store });
    expect(tools.map((t) => t.name)).toEqual([...SERVICE_TOOLS]);
    const { app } = setup(tools);
    const a = await request(app).post('/api/tools/search_corpus').set('Authorization', bearer()).send({ input: { query: 'rovs' }, model: 'claude' });
    expect(a.status).toBe(200);
    expect(a.body.result.data[0].id).toBe('docs:a');
    const b = await request(app).post('/api/tools/get_deployment').set('Authorization', bearer()).send({ input: { deployment_id: 'dep-1' }, model: 'claude' });
    expect(b.status).toBe(200);
    expect(b.body.result.data.refused).toBe(true);
  });
});

describe('the service app', () => {
  it('mounts the tools route: a call with no token is 401, not 404', async () => {
    const r = await request(createApp()).post('/api/tools/search_corpus').send({ input: { query: 'x' }, model: 'claude' });
    expect(r.status).toBe(401);
  });
});
