import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createLocalApp } from '../local/app.js';
import type { LocalHandle } from '../local/start.js';
import { stubService } from './service-stub.js';
import type { ServiceClient } from '../local/service.js';
import { main } from '../cli/aa.js';
import { installedVersion } from '../cli/update.js';
import type { ClaudeChatArgs } from '../model/claude.js';
import type { SSEEvent } from '../model/sse-types.js';

const IBM = 'sentinel-ibm-key-111';
const BASE_ENV = { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'sentinel-model-key-222' };
const MODEL = 'sentinel-model-key-222';
const OR = 'sentinel-or-key-333';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
  if (url.includes('/coe/v2/accounts/acc1')) return json(200, { entity: { name: 'Acme Prod' } });
  throw new Error(`unexpected ${url}`);
});

const audit = {
  account_id: 'acc1', generated_at: '2026-10-29T00:00:00Z',
  inventory: [], relationships: [], dangling: [], unchecked: [{ scope: 'eu-de', reason: 'denied' }],
};
const happy: SSEEvent[] = [
  { event: 'progress', data: { text: 'Scanning' } },
  { event: 'tool_start', data: { call_id: 'c1', tool_name: 'list_vpcs', tool_input: {} } },
  { event: 'tool_result', data: { call_id: 'c1', tool_name: 'list_vpcs', count: 3, unchecked: [{ scope: 'us-east', reason: 'timeout' }], calls: [], is_error: false } },
  { event: 'audit', data: { summary: { headline: 'h', tiles: [], unchecked: [] }, result: audit } },
  { event: 'text_delta', data: { delta: 'You have ' } },
  { event: 'text_delta', data: { delta: '3 VPCs.' } },
  { event: 'usage', data: { input_tokens: 1, output_tokens: 1, cost_usd: 0.0123 } },
  { event: 'history_append', data: { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'text', text: 'ans', extra: 1 }] }] as never } },
  { event: 'done', data: { turn_count: 1 } },
];

let events: SSEEvent[] = happy;
let seenBodies: { history: unknown[]; message: string }[] = [];
let seenCalls: { via: string; modelKey: string }[] = [];
let servers: http.Server[] = [];
let tmp: string;
let seenHeaders: Record<string, string | string[] | undefined>[] = [];
let opened: boolean[] = [];
let openedUrls: string[] = [];
let fresh = 0;
/** What the shared service answers to a forwarded request, when a test sets it. */
let serviceForward: ServiceClient['forward'] | undefined;

/** Stands in for startLocal: the real local app on a real 127.0.0.1 port, with stub models. */
async function stubStartLocal(config: Parameters<NonNullable<Parameters<typeof main>[1]['startLocal']>>[0], o: { open: boolean }): Promise<LocalHandle> {
  opened.push(o.open);
  const via = (name: string) =>
    async function* (a: ClaudeChatArgs) {
      seenBodies.push({ history: JSON.parse(JSON.stringify(a.history)), message: a.userMessage });
      seenCalls.push({ via: name, modelKey: a.modelKey });
      for (const e of events) yield e;
    };
  const runToken = randomBytes(8).toString('hex');
  const app = createLocalApp({
    config,
    fetch: ibmFetch as never,
    staticDir: '/nonexistent',
    chatByModel: { claude: via('claude') as never, openrouter: via('openrouter') as never, bob: via('bob') as never, ibm: via('ibm') as never },
    runAudit: vi.fn() as never,
    runTidy: vi.fn() as never,
    service: stubService(serviceForward ? { forward: serviceForward } : {}),
    secret: randomBytes(32),
    runToken,
    newCode: () => randomBytes(32).toString('hex'),
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  app.locals.port = port;
  return {
    url: `http://127.0.0.1:${port}/auth?code=${app.locals.code}`,
    port,
    runToken,
    newCodeUrl: () => `http://127.0.0.1:${port}/auth?code=fresh${++fresh}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

beforeEach(() => {
  events = happy;
  seenBodies = [];
  seenCalls = [];
  seenHeaders = [];
  opened = [];
  openedUrls = [];
  fresh = 0;
  serviceForward = undefined;
  servers = [];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-cli-'));
});
afterEach(async () => {
  await Promise.all(servers.map((sv) => new Promise((r) => { sv.closeAllConnections(); sv.close(r); })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const spyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  seenHeaders.push({ ...(init?.headers as Record<string, string>) });
  return fetch(input, init);
}) as typeof fetch;

async function run(argv: string[], env: Record<string, string | undefined> = BASE_ENV, input = '') {
  let out = '';
  let err = '';
  const stdout = { write: (s: string) => ((out += s), true) };
  const stderr = { write: (s: string) => ((err += s), true) };
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, { env: { AA_HOME: tmp, ...env }, stdout, stderr, stdin: stdin as never, fetch: spyFetch, startLocal: stubStartLocal, openUrl: (u: string) => { openedUrls.push(u); } });
  return { code, out, err };
}

describe('aa', () => {
  it('health prints the version', async () => {
    const r = await run(['health']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/\d+\.\d+\.\d+/);
  });

  it('--version prints the installed version and starts nothing', async () => {
    const r = await run(['--version']);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(r.out.trim()).toBe(installedVersion());
  });

  it('whoami prints account name and IAM ID', async () => {
    const r = await run(['whoami']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Acme Prod');
    expect(r.out).toContain('acc1');
    expect(r.out).toContain('iam-u1');
    expect(r.out).toMatch(/Key name:\s+mykey/);
    // Issue 218: which key runs the model's commands and which runs approved changes, by name only.
    expect(r.out).toMatch(/Read key: +IC_API_KEY_READ/);
    expect(r.out).toMatch(/Write key: +IC_API_KEY, used only for a card you approve/);
    expect(r.out).not.toContain('fake-read-key-0001');
    expect(r.out).not.toContain(IBM);
  });

  it('ask prints the streamed answer to stdout and tool lines to stderr', async () => {
    const r = await run(['ask', 'How many VPCs?']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('You have 3 VPCs.');
    expect(r.out).not.toContain('list_vpcs');
    expect(r.err).toContain('→ list_vpcs: 3');
    expect(r.err).toContain('Scanning');
    expect(r.err).toMatch(/\$0\.0123/);
    expect(seenBodies[0]).toEqual({ history: [], message: 'How many VPCs?' });
  });

  it('ask --json prints one JSON object with answer, tools, unchecked, cost_usd', async () => {
    const r = await run(['ask', 'q', '--json']);
    expect(r.code).toBe(0);
    const o = JSON.parse(r.out);
    expect(o.answer).toBe('You have 3 VPCs.');
    expect(o.tools).toEqual([{ name: 'list_vpcs', count: 3, unchecked: [{ scope: 'us-east', reason: 'timeout' }], calls: [], is_error: false }]);
    expect(o.cost_usd).toBe(0.0123);
    expect(o.error).toBeNull();
    expect(o.audit_summary).toEqual({ headline: 'h', tiles: [], unchecked: [] });
  });

  it('ask after a Bob answer shows Bobcoins, not a dollar figure, in text and in --json', async () => {
    events = happy.map((e) => (e.event === 'usage' ? { event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 0.37 } } : e)) as SSEEvent[];
    const h = await run(['ask', 'q']);
    expect(h.err).toContain('estimated cost: 0.370 Bobcoins');
    expect(h.err).not.toMatch(/\$0\.0000/);
    const j = JSON.parse((await run(['ask', 'q', '--json'])).out);
    expect(j.bobcoins).toBe(0.37);
    expect(j.cost_usd).toBeNull();
    events = happy;
  });

  it('ask for Claude shows dollars and no Bobcoins in --json', async () => {
    const j = JSON.parse((await run(['ask', 'q', '--json'])).out);
    expect(j.cost_usd).toBe(0.0123);
    expect(j.bobcoins).toBeNull();
  });

  it('ask reports not-checked scopes on stderr and in --json', async () => {
    const h = await run(['ask', 'q']);
    expect(h.err).toContain('not checked: us-east (timeout)');
    const j = JSON.parse((await run(['ask', 'q', '--json'])).out);
    expect(j.unchecked).toContainEqual({ scope: 'us-east', reason: 'timeout' });
  });

  it('ask --save-audit writes the audit result with mode 600 and refuses to overwrite', async () => {
    const f = path.join(tmp, 'audit.json');
    const r = await run(['ask', 'q', '--save-audit', f]);
    expect(r.code).toBe(0);
    expect(JSON.parse(fs.readFileSync(f, 'utf-8'))).toEqual(audit);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    const again = await run(['ask', 'q', '--save-audit', f]);
    expect(again.code).toBe(2);
    expect(again.err).toContain('--force');
    expect((await run(['ask', 'q', '--save-audit', f, '--force'])).code).toBe(0);
  });

  it('ask exits 1 on an error event', async () => {
    events = [{ event: 'text_delta', data: { delta: 'part' } }, { event: 'error', data: { message: 'Model overloaded', recoverable: true } }];
    const r = await run(['ask', 'q']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('Model overloaded');
    const j = JSON.parse((await run(['ask', 'q', '--json'])).out);
    expect(j.error).toBe('Model overloaded');
  });

  it('ask exits 1 on a stream that ends without done', async () => {
    events = [{ event: 'text_delta', data: { delta: 'part' } }];
    const r = await run(['ask', 'q']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/ended|cut off/i);
  });

  it('whoami leaves out the Key name line when IBM Cloud gives no name for the key', async () => {
    const original = ibmFetch.getMockImplementation()!;
    ibmFetch.mockImplementation(async (input: string | URL | Request) =>
      String(input).includes('/v1/apikeys/details') ? json(200, { iam_id: 'iam-u1', account_id: 'acc1' }) : original(input));
    try {
      const r = await run(['whoami']);
      expect(r.code).toBe(0);
      expect(r.out).toContain('iam-u1');
      expect(r.out).not.toContain('Key name');
    } finally {
      ibmFetch.mockImplementation(original);
    }
  });

  it('exits 3 with a clear message when the server answers 401', async () => {
    ibmFetch.mockImplementationOnce(async () => json(400, {}));
    const r = await run(['whoami']);
    expect(r.code).toBe(3);
    expect(r.err).toContain('not accepted');
  });

  it('exits 2 and names the variables when a key is missing', async () => {
    const a = await run(['ask', 'q'], { ANTHROPIC_API_KEY: MODEL });
    expect(a.code).toBe(2);
    expect(a.err).toContain('IC_API_KEY');
    const b = await run(['ask', 'q'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' });
    expect(b.code).toBe(2);
    expect(b.err).toContain('ANTHROPIC_API_KEY');
    expect(seenCalls).toEqual([]);
  });

  it('the older key names still work', async () => {
    expect((await run(['ask', 'q'], { AA_IBM_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', AA_MODEL_KEY: MODEL })).code).toBe(0);
  });

  it('ask --model openrouter sends model and the OpenRouter key', async () => {
    const r = await run(['ask', 'q', '--model', 'openrouter'], {
      IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: MODEL, OPENROUTER_API_KEY: OR,
    });
    expect(r.code).toBe(0);
    expect(seenCalls).toEqual([{ via: 'openrouter', modelKey: OR }]);
    const fallback = await run(['ask', 'q', '--model', 'openrouter'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', OPENROUTER_API_KEY: OR });
    expect(fallback.code).toBe(0);
    expect(seenCalls[1]).toEqual({ via: 'openrouter', modelKey: OR });
  });

  it('ask --model bob sends the Bob key, from AA_BOB_KEY or BOB_API_KEY', async () => {
    const r = await run(['ask', 'q', '--model', 'bob'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: MODEL, BOB_API_KEY: 'bob-key-1' });
    expect(r.code).toBe(0);
    expect(seenCalls).toEqual([{ via: 'bob', modelKey: 'bob-key-1' }]);
    const fallback = await run(['ask', 'q', '--model', 'bob'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', BOB_API_KEY: 'bob-key-2' });
    expect(fallback.code).toBe(0);
    expect(seenCalls[1]).toEqual({ via: 'bob', modelKey: 'bob-key-2' });
  });

  it('ask --model ibm needs the inference key and project, and sends the key; cost shows as unknown', async () => {
    const P = '0b8f6a52-1c3d-4e7a-9f21-3a5c7d9e1b44';
    const env = { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' };
    const none = await run(['ask', 'q', '--model', 'ibm'], { ...env, ANTHROPIC_API_KEY: MODEL });
    expect(none.code).toBe(2);
    expect(none.err).toContain('AA_IBM_INFERENCE_KEY');
    expect(none.err).toContain('AA_IBM_INFERENCE_PROJECT');
    const keyOnly = await run(['ask', 'q', '--model', 'ibm'], { ...env, AA_IBM_INFERENCE_KEY: 'inf-key-12345' });
    expect(keyOnly.code).toBe(2);
    events = happy.map((e) => (e.event === 'usage' ? { event: 'usage', data: { input_tokens: 5, output_tokens: 6, cost_usd: null } } : e)) as SSEEvent[];
    const ok = await run(['ask', 'q', '--model', 'ibm'], { ...env, AA_IBM_INFERENCE_KEY: 'inf-key-12345', AA_IBM_INFERENCE_PROJECT: P });
    expect(ok.code).toBe(0);
    expect(seenCalls).toEqual([{ via: 'ibm', modelKey: 'inf-key-12345' }]);
    expect(ok.err).toContain('estimated cost: unknown');
    const j = JSON.parse((await run(['ask', 'q', '--model', 'ibm', '--json'], { ...env, AA_IBM_INFERENCE_KEY: 'inf-key-12345', AA_IBM_INFERENCE_PROJECT: P })).out);
    expect(j.cost_usd).toBeNull();
    expect(j.bobcoins).toBeNull();
    events = happy;
  });

  it('--model bob with no Bob key exits 2 naming its variables', async () => {
    const r = await run(['ask', 'q', '--model', 'bob'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: MODEL });
    expect(r.code).toBe(2);
    expect(r.err).toContain('BOB_API_KEY');
    expect(seenCalls).toEqual([]);
  });

  it('the default model is claude, and --model claude is the same', async () => {
    await run(['ask', 'q']);
    await run(['ask', 'q', '--model', 'claude']);
    expect(seenCalls.map((c) => c.via)).toEqual(['claude', 'claude']);
  });

  it('--model openrouter with no OpenRouter key exits 2 naming its variables, not the Anthropic ones', async () => {
    const r = await run(['ask', 'q', '--model', 'openrouter'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: MODEL });
    expect(r.code).toBe(2);
    expect(r.err).toContain('OPENROUTER_API_KEY');
    expect(r.err).not.toContain('No Anthropic key');
    expect(seenCalls).toEqual([]);
  });

  it('an unknown --model value exits 2', async () => {
    const r = await run(['ask', 'q', '--model', 'gpt']);
    expect(r.code).toBe(2);
    expect(seenCalls).toEqual([]);
  });

  it('--json adds the model', async () => {
    expect(JSON.parse((await run(['ask', 'q', '--json'])).out).model).toBe('claude');
    const o = JSON.parse(
      (await run(['ask', 'q', '--json', '--model', 'openrouter'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', OPENROUTER_API_KEY: OR })).out,
    );
    expect(o.model).toBe('openrouter');
    const missing = JSON.parse((await run(['ask', 'q', '--json', '--model', 'openrouter'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' })).out);
    expect(missing.model).toBe('openrouter');
  });

  it('--json with an invalid --model reports the raw value', async () => {
    const r = await run(['ask', 'q', '--json', '--model', 'gpt']);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).model).toBe('gpt');
  });

  it('chat --model openrouter uses the OpenRouter generator for every turn', async () => {
    events = [
      { event: 'text_delta', data: { delta: 'ok' } },
      { event: 'history_append', data: { messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'ok' }] } },
      { event: 'done', data: { turn_count: 1 } },
    ];
    const r = await run(['chat', '--model', 'openrouter'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', OPENROUTER_API_KEY: OR }, 'a\nb\n\n');
    expect(r.code).toBe(0);
    expect(seenCalls).toEqual([
      { via: 'openrouter', modelKey: OR },
      { via: 'openrouter', modelKey: OR },
    ]);
  });

  it('never prints the OpenRouter key', async () => {
    events = [{ event: 'error', data: { message: 'bad', recoverable: false } }];
    const env = { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', OPENROUTER_API_KEY: OR };
    for (const r of [await run(['ask', 'q', '--model', 'openrouter'], env), await run(['ask', 'q', '--model', 'openrouter', '--json'], env)]) {
      expect(r.out).not.toContain(OR);
      expect(r.err).not.toContain(OR);
    }
  });

  it('falls back to IBMCLOUD_API_KEY and ANTHROPIC_API_KEY', async () => {
    expect((await run(['ask', 'q'], { IBMCLOUD_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: MODEL })).code).toBe(0);
  });

  it('never accepts a key as an argument', async () => {
    for (const argv of [['ask', 'q', '--key', 'abc'], ['whoami', '--ibm-key=abc'], ['bogus']]) {
      const r = await run(argv);
      expect(r.code).toBe(2);
    }
  });

  it('never prints either key, on success or failure', async () => {
    events = [{ event: 'error', data: { message: 'bad', recoverable: false } }];
    const runs = [
      await run(['ask', 'q']), await run(['ask', 'q', '--json']), await run(['whoami']),
      await run(['ask', 'q', '--key', IBM]), await run(['ask', 'q'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' }),
    ];
    for (const r of runs) {
      for (const k of [IBM, MODEL]) {
        expect(r.out).not.toContain(k);
        expect(r.err).not.toContain(k);
      }
    }
  });

  it('chat appends history_append messages unchanged between turns', async () => {
    const r = await run(['chat'], undefined, 'first\nsecond\n\n');
    expect(r.code).toBe(0);
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[1]!.message).toBe('second');
    expect(seenBodies[1]!.history).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'text', text: 'ans', extra: 1 }] },
    ]);
    expect(r.out).toContain('You have 3 VPCs.');
  });

  it('report writes the xlsx returned by the server', async () => {
    const inFile = path.join(tmp, 'a.json');
    const outFile = path.join(tmp, 'a.xlsx');
    fs.writeFileSync(inFile, JSON.stringify(audit));
    const r = await run(['report', inFile, '-o', outFile], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' });
    expect(r.code).toBe(0);
    expect(fs.readFileSync(outFile).subarray(0, 2).toString()).toBe('PK');
  });

  it('--json: a rejected request prints JSON with error and keeps exit 3', async () => {
    ibmFetch.mockImplementationOnce(async () => json(400, {}));
    const r = await run(['ask', 'q', '--json']);
    expect(r.code).toBe(3);
    const o = JSON.parse(r.out);
    expect(o.error).toContain('not accepted');
    expect(o.answer).toBe('');
    expect(o.audit_saved).toBe(false);
    expect(r.err).toContain('not accepted');
  });

  it('--json: pre-flight exit-2 cases still print one JSON object', async () => {
    const missing = await run(['ask', 'q', '--json'], { ANTHROPIC_API_KEY: MODEL });
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.out).error).toContain('IC_API_KEY');
    const f = path.join(tmp, 'x.json');
    fs.writeFileSync(f, 'old');
    const exists = await run(['ask', 'q', '--json', '--save-audit', f]);
    expect(exists.code).toBe(2);
    expect(JSON.parse(exists.out).error).toContain('--force');
    expect(fs.readFileSync(f, 'utf-8')).toBe('old');
    const count = await run(['ask', 'a', 'b', '--json']);
    expect(count.code).toBe(2);
    expect(JSON.parse(count.out).error).toBeTruthy();
  });

  it('--save-audit with no audit event writes nothing and says so', async () => {
    events = [{ event: 'text_delta', data: { delta: 'hi' } }, { event: 'done', data: { turn_count: 1 } }];
    const f = path.join(tmp, 'none.json');
    const h = await run(['ask', 'q', '--save-audit', f]);
    expect(h.code).toBe(0);
    expect(h.err).toContain('No audit result in this answer; nothing saved.');
    expect(fs.existsSync(f)).toBe(false);
    const j = await run(['ask', 'q', '--json', '--save-audit', f]);
    expect(JSON.parse(j.out).audit_saved).toBe(false);
    events = happy;
    const g = path.join(tmp, 'some.json');
    expect(JSON.parse((await run(['ask', 'q', '--json', '--save-audit', g])).out).audit_saved).toBe(true);
  });

  it('report refuses to overwrite without --force, and writes mode 600', async () => {
    const inFile = path.join(tmp, 'a.json');
    const outFile = path.join(tmp, 'a.xlsx');
    fs.writeFileSync(inFile, JSON.stringify(audit));
    expect((await run(['report', inFile, '-o', outFile], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' })).code).toBe(0);
    expect(fs.statSync(outFile).mode & 0o777).toBe(0o600);
    fs.writeFileSync(outFile, 'keep');
    const again = await run(['report', inFile, '-o', outFile], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' });
    expect(again.code).toBe(2);
    expect(again.err).toContain('--force');
    expect(fs.readFileSync(outFile, 'utf-8')).toBe('keep');
    expect((await run(['report', inFile, '-o', outFile, '--force'], { IC_API_KEY: IBM, IC_API_KEY_READ: 'fake-read-key-0001' })).code).toBe(0);
    expect(fs.readFileSync(outFile).subarray(0, 2).toString()).toBe('PK');
  });

  it('ask sends the question to the local app and never sends a key header', async () => {
    const r = await run(['ask', 'q', '--json']);
    expect(r.code).toBe(0);
    expect(seenBodies[0]).toEqual({ history: [], message: 'q' });
    expect(seenHeaders.length).toBeGreaterThan(0);
    for (const h of seenHeaders) {
      const names = Object.keys(h).map((n) => n.toLowerCase());
      expect(names).not.toContain('x-ibm-api-key');
      expect(names).not.toContain('x-model-key');
      expect(String(h.Authorization)).toMatch(/^Bearer [0-9a-f]{16}$/);
    }
    expect(opened).toEqual([false]);
    expect(JSON.stringify(seenHeaders)).not.toContain(IBM);
  });

  it('aa with no command starts the app with the browser open and prints the address', async () => {
    const r = await run([], BASE_ENV, '\n');
    expect(r.code).toBe(0);
    expect(opened).toEqual([true]);
    expect(r.out).toMatch(/http:\/\/127\.0\.0\.1:\d+\/auth\?code=[0-9a-f]{64}/);
  });

  it('Enter in the terminal prints and opens a fresh address', async () => {
    const r = await run([], BASE_ENV, '\n');
    expect(r.out).toContain('/auth?code=fresh1');
    expect(openedUrls).toEqual([expect.stringContaining('code=fresh1')]);
  });

  it('aa with no command and no key exits 2', async () => {
    expect((await run([], {})).code).toBe(2);
  });
});

describe('issue 218 review M1: the app does not start with keys that are not a read and a write identity', () => {
  it('a refusal at start is shown in plain words with exit 2, for aa, aa ask and aa whoami', async () => {
    const { ConfigError } = await import('../local/config.js');
    for (const argv of [[], ['ask', 'q'], ['whoami']]) {
      let err = '';
      const code = await main(argv, {
        env: { AA_HOME: tmp, ...BASE_ENV },
        stdout: { write: () => true } as never,
        stderr: { write: (s: string) => ((err += s), true) } as never,
        stdin: new PassThrough() as never,
        startLocal: async () => {
          throw new ConfigError('IC_API_KEY_READ and IC_API_KEY are the same identity. Run aa doctor.');
        },
      });
      expect(code).toBe(2);
      expect(err).toContain('IC_API_KEY_READ and IC_API_KEY are the same identity');
      expect(err).not.toContain('Usage:');
    }
  });
});

describe('aa autonomy', () => {
  type Seen = { method: string; url: string; body: unknown };
  let seen: Seen[];
  const LIST = {
    actions: [
      { action: 'is instance-stop', level: 1, can_leave_level_1: true, eligible_for_next: true, next_level: 2, uses: 20, days: 14, missing: [], evidence: [], proposal: '"is instance-stop" had 20 approved uses over 14 days. You can move it to level 2.' },
      { action: 'is vpc-delete', level: 1, can_leave_level_1: false, eligible_for_next: false, next_level: null, uses: 3, days: 2, missing: ['"is vpc-delete" never leaves level 1.'], evidence: [], proposal: null },
    ],
    levels: { 1: 'a card with a preview for every change', 2: 'automatic only in named resource groups, and only with a read-back', 3: 'automatic anywhere your access allows' },
    note: 'Levels are recorded only. Nothing acts on them yet: every change still gets a card.',
  };
  const answer = (over: Record<string, [number, unknown]> = {}) => {
    seen = [];
    serviceForward = vi.fn(async (req, res) => {
      seen.push({ method: req.method, url: req.originalUrl, body: req.body });
      const key = `${req.method} ${req.path}`;
      const [status, body] = over[key] ?? (key === 'GET /api/autonomy' ? [200, LIST] : [200, { action: 'is instance-stop', level: 2, previous_level: 1, note: LIST.note }]);
      res.status(status).json(body);
    }) as ServiceClient['forward'];
  };

  it('lists each action with its level, what is missing, the proposal and the note', async () => {
    answer();
    const r = await run(['autonomy']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/is instance-stop\s+level 1/);
    expect(r.out).toContain('You can move it to level 2.');
    expect(r.out).toContain('never leaves level 1');
    expect(r.out).toContain('every change still gets a card');
    expect(seen.map((x) => `${x.method} ${x.url}`)).toEqual(['GET /api/autonomy']);
  });

  it('promote with --yes asks for one level up from the current level, with confirm', async () => {
    answer();
    const r = await run(['autonomy', 'promote', 'is', 'instance-stop', '--yes']);
    expect(r.code).toBe(0);
    expect(seen.map((x) => `${x.method} ${x.url}`)).toEqual(['GET /api/autonomy', 'POST /api/autonomy/promote']);
    expect(seen[1]!.body).toEqual({ action: 'is instance-stop', to_level: 2, confirm: true });
    expect(r.out).toMatch(/now at level 2/);
  });

  it('promote without --yes changes nothing and says how to confirm', async () => {
    answer();
    const r = await run(['autonomy', 'promote', 'is instance-stop']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--yes/);
    expect(seen.filter((x) => x.method === 'POST')).toEqual([]);
  });

  it('promote of an action already at the top level says so and sends nothing', async () => {
    answer({ 'GET /api/autonomy': [200, { ...LIST, actions: [{ ...LIST.actions[0], level: 3, eligible_for_next: false, next_level: null, proposal: null }] }] });
    const r = await run(['autonomy', 'promote', 'is instance-stop', '--yes']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/top level/);
    expect(seen.filter((x) => x.method === 'POST')).toEqual([]);
  });

  it('a refusal from the service is shown in its own words, with exit 1', async () => {
    answer({ 'POST /api/autonomy/promote': [403, { error: '"is instance-stop" needs 1 more approved use.' }] });
    const r = await run(['autonomy', 'promote', 'is instance-stop', '--yes']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('needs 1 more approved use');
  });

  it('demote moves an action down one level', async () => {
    answer({ 'POST /api/autonomy/demote': [200, { action: 'is instance-stop', level: 1, previous_level: 2, note: LIST.note }] });
    const r = await run(['autonomy', 'demote', 'is', 'instance-stop']);
    expect(r.code).toBe(0);
    expect(seen.map((x) => `${x.method} ${x.url}`)).toEqual(['POST /api/autonomy/demote']);
    expect(seen[0]!.body).toEqual({ action: 'is instance-stop' });
    expect(r.out).toMatch(/now at level 1/);
  });

  it('an unknown subcommand or a missing action is a usage error', async () => {
    answer();
    expect((await run(['autonomy', 'bogus'])).code).toBe(2);
    expect((await run(['autonomy', 'promote', '--yes'])).code).toBe(2);
    expect((await run(['autonomy', 'demote'])).code).toBe(2);
  });
});
