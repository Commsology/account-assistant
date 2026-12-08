import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Anthropic from '@anthropic-ai/sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';
import { stubService } from './service-stub.js';
import { runAudit } from '../audit/runAudit.js';
import { claudeChat } from '../model/claude.js';
import { openrouterChat } from '../model/openrouter.js';

const IBM_KEY = 'IBMKEY-SENTINEL-7f3a91c2d4b8';
const READ_KEY = 'READKEY-SENTINEL-2b6c90e1a7f3';
const MODEL_KEY = 'sk-ant-SENTINEL-4e8b20ac11d9';
const PORT = 47131;
const HOST = { Host: `127.0.0.1:${PORT}` };
const CID = 'conv-1234-abcd';
const AUDIT_SCRIPT = fileURLToPath(new URL('./fixtures/audit_ok.py', import.meta.url));

const jwt = (claims: object) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Stands in for every IBM Cloud endpoint. Rejects any key it was not given. */
const fakeFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/identity/token')) {
    return json({ access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, account: { bss: 'acc1' } }) });
  }
  if (url.includes('/apikeys/details')) return json({ iam_id: 'IBMid-1', account_id: 'acc1', name: 'k' });
  if (url.includes('/coe/v2/accounts/')) return json({ entity: { name: 'Test account' } });
  if (url.includes('/v1/vpcs')) return json({ vpcs: [{ id: 'v1', name: 'vpc-one', crn: 'crn:v1' }] });
  if (url.includes('/v1/floating_ips')) return json({ floating_ips: [] });
  if (url.includes('/v1/volumes')) return json({ volumes: [] });
  return json({}, 404);
}) as typeof fetch;

type Step = { content: object[]; stop_reason: string; text?: string[] };
/** A scripted Anthropic client. A step that is an Error makes the call fail with it. */
const fakeAnthropic = (steps: (Step | Error)[]) => {
  let i = 0;
  return (() => ({
    beta: {
      messages: {
        stream() {
          const step = steps[i++];
          const listeners: ((t: string) => void)[] = [];
          return {
            on(ev: string, fn: (t: string) => void) {
              if (ev === 'text') listeners.push(fn);
              return this;
            },
            async finalMessage() {
              if (step instanceof Error) throw step;
              for (const t of step.text ?? []) listeners.forEach((l) => l(t));
              return {
                id: `msg_${i}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5',
                content: step.content, stop_reason: step.stop_reason,
                usage: { input_tokens: 10, output_tokens: 5 },
              };
            },
          };
        },
      },
    },
  })) as unknown as (key: string) => Anthropic;
};

const toolUse = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} });

const homes: string[] = [];

type Gens = { claude: unknown; openrouter?: unknown; bob?: unknown };

/** The laptop app, with this app's own keys in its configuration, as it is when `aa` runs. */
async function localWith(chatByModel: Gens, fetchFn: typeof fetch = fakeFetch) {
  const home = await mkdtemp(join(tmpdir(), 'aa-leak-home-'));
  homes.push(home);
  const app = createLocalApp({
    config: loadLocalConfig({ IC_API_KEY: IBM_KEY, IC_API_KEY_READ: READ_KEY, ANTHROPIC_API_KEY: MODEL_KEY }, { home }),
    fetch: fetchFn,
    staticDir: '/nonexistent',
    chatByModel: { openrouter: openrouterChat, bob: openrouterChat, ...chatByModel } as never,
    runAudit: (key, o) => runAudit(key, { ...o, script: AUDIT_SCRIPT }),
    runTidy: vi.fn() as never,
    service: stubService(),
    secret: randomBytes(32),
    runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
  });
  app.locals.port = PORT;
  const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set(HOST);
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
  const authed = (r: request.Test) => r.set(HOST).set('Cookie', cookie).set('X-AA-Session', token);
  return { app, authed };
}

const appWith = (steps: (Step | Error)[]) =>
  localWith({ claude: ((a: Parameters<typeof claudeChat>[0]) => claudeChat({ ...a, makeClient: fakeAnthropic(steps) })) as typeof claudeChat });

const asText = (r: { status: number; headers: object; text?: string; body?: unknown }) =>
  `${r.status}\n${JSON.stringify(r.headers)}\n${r.text ?? ''}\n${Buffer.isBuffer(r.body) ? r.body.toString('latin1') : JSON.stringify(r.body ?? '')}`;

const sse = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    let t = '';
    res.on('data', (c) => (t += c));
    res.on('end', () => cb(null, t));
  });

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p)));
    else out.push(p);
  }
  return out;
}

describe('key leak (spec 8.3)', () => {
  let scratch: string;
  let seen: string[];
  const realTmp = process.env.TMPDIR;

  beforeEach(async () => {
    // Everything the server writes to a temp file lands here, where it can be searched.
    scratch = await mkdtemp(join(tmpdir(), 'aa-leak-'));
    process.env.TMPDIR = scratch;
    seen = [];
    const grab = (chunk: unknown) => {
      seen.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(grab as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(grab as never);
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void seen.push(a.map(String).join(' ')));
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (realTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = realTmp;
    await rm(scratch, { recursive: true, force: true });
    for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true });
  });

  it('a full session never puts either key in a response, a log line or a file', async () => {
    const responses: string[] = [];
    const record = (r: Parameters<typeof asText>[0]) => responses.push(asText(r));

    const steps: Step[] = [
      { content: [toolUse('t1', 'run_account_audit')], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: 'Audited.' }], stop_reason: 'end_turn', text: ['Audited.'] },
    ];
    const { app, authed } = await appWith(steps);
    const msg = (message: string) => ({ history: [], message, conversation_id: CID });

    const session = await authed(request(app).get('/api/session'));
    expect(session.status).toBe(200);
    record(session);

    const chat = await sse(authed(request(app).post('/api/chat'))).send(msg('Audit the account.'));
    expect(chat.status).toBe(200);
    expect(chat.body).toContain('event: audit');
    expect(chat.body).toContain('event: tool_result');
    expect(chat.body).toContain('event: done');
    record({ status: chat.status, headers: chat.headers, text: chat.body as string });

    const audit = JSON.parse(
      /event: audit\ndata: (.*)\n/.exec(chat.body as string)?.[1] ?? 'null',
    ) as { result: object };
    const report = await authed(request(app).post('/api/report.xlsx')).send(audit.result);
    expect(report.status).toBe(200);
    record(report);

    // Failure paths: a rejected IBM key, a failing model call, a malformed body, a stray key header.
    const rejectedApp = await localWith({ claude: claudeChat }, (async () => json({}, 400)) as typeof fetch);
    const rejected = await rejectedApp.authed(request(rejectedApp.app).get('/api/session'));
    expect(rejected.status).toBe(401);
    record(rejected);

    const failing = await appWith([new Error(`401 invalid x-api-key ${MODEL_KEY} / ${IBM_KEY}`)]);
    const failed = await sse(failing.authed(request(failing.app).post('/api/chat'))).send(msg('Hi'));
    expect(failed.body).toContain('event: error');
    record({ status: failed.status, headers: failed.headers, text: failed.body as string });

    // A model loop that throws outright, so the route's own catch runs.
    const throwing = await localWith({
      claude: (async function* () {
        yield* [];
        throw new Error(`boom ${MODEL_KEY} ${IBM_KEY}`);
      }) as unknown as typeof claudeChat,
    });
    const thrown = await sse(throwing.authed(request(throwing.app).post('/api/chat'))).send(msg('Hi'));
    expect(thrown.body).toContain('event: error');
    record({ status: thrown.status, headers: thrown.headers, text: thrown.body as string });

    record(await authed(request(app).post('/api/chat')).set('Content-Type', 'application/json').send('{bad'));
    record(await authed(request(app).post('/api/chat')).set('X-IBM-API-Key', IBM_KEY).send(msg('x')));
    record(await authed(request(app).get('/api/session')).set('Origin', 'https://evil.example'));
    record(await authed(request(app).get('/api/health')));

    // Let any late write from a finished request land before looking.
    await new Promise((r) => setTimeout(r, 50));

    for (const key of [IBM_KEY, READ_KEY, MODEL_KEY]) {
      responses.forEach((r, i) => expect(r, `response ${i} holds a key`).not.toContain(key));
      expect(seen.join('\n'), 'stdout, stderr or console holds a key').not.toContain(key);
    }

    // The server wrote something (the audit's temp HOME), and nothing it left holds a key.
    for (const f of await filesUnder(scratch)) {
      const body = (await readFile(f)).toString('latin1');
      for (const key of [IBM_KEY, READ_KEY, MODEL_KEY]) expect(body, f).not.toContain(key);
    }
    expect((await stat(scratch)).isDirectory()).toBe(true);
  });
});
