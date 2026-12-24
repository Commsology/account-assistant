import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../local/app.js';
import type { LocalHandle } from '../local/start.js';
import { stubService } from './service-stub.js';
import { main } from '../cli/aa.js';
import type { BobChatArgs } from '../model/bob.js';
import type { SSEEvent } from '../model/sse-types.js';
import { LICENCE_TTL_MS, signLicenceCard, type LicenceCard } from '../bob/licenceCard.js';

const ENV = { IC_API_KEY: 'sentinel-ibm-key-111', IC_API_KEY_READ: 'fake-read-key-0001', BOB_API_KEY: 'sentinel-bob-key-444' };
const FILES = ['/opt/bob/ibm-licence/license.txt', '/opt/bob/ibm-licence/notices.txt'];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
  throw new Error(`unexpected ${url}`);
});

/** What Bob does on each question, in order: refuse for the licence, or answer. */
let script: ('refuse' | 'answer')[];
let questions: string[];
let accepted: number;
let licenceCalls: string[];
let servers: http.Server[];
let tmp: string;

async function* bob(a: BobChatArgs): AsyncGenerator<SSEEvent> {
  questions.push(a.userMessage);
  if ((script.shift() ?? 'answer') === 'refuse') {
    const who = await a.changes!.identity();
    const card: LicenceCard = { id: randomUUID(), kind: 'bob_licence', files: FILES, conversation_id: a.conversationId ?? '', iam_id: who.iamId, account_id: who.accountId, exp: Date.now() + LICENCE_TTL_MS };
    yield { event: 'licence_card', data: { token: signLicenceCard(card, a.changes!.secret), card } };
    yield { event: 'history_append', data: { messages: [] } };
  } else {
    yield { event: 'text_delta', data: { delta: 'Two VPCs.' } };
    yield { event: 'history_append', data: { messages: [{ role: 'user', content: a.userMessage }, { role: 'assistant', content: 'Two VPCs.' }] } };
  }
  yield { event: 'done', data: { turn_count: 1 } };
}

async function startLocal(config: Parameters<NonNullable<Parameters<typeof main>[1]['startLocal']>>[0]): Promise<LocalHandle> {
  const runToken = randomBytes(8).toString('hex');
  const app = createLocalApp({
    config,
    fetch: ibmFetch as never,
    staticDir: '/nonexistent',
    chatByModel: { claude: vi.fn() as never, openrouter: vi.fn() as never, bob: bob as never, ibm: vi.fn() as never },
    runAudit: vi.fn() as never,
    runTidy: vi.fn() as never,
    service: stubService(),
    secret: randomBytes(32),
    runToken,
    newCode: () => randomBytes(32).toString('hex'),
    acceptBobLicence: async () => {
      accepted++;
      return true;
    },
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  app.locals.port = port;
  return { url: '', port, runToken, newCodeUrl: () => '', close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

const spyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input).endsWith('/api/bob/licence')) licenceCalls.push(JSON.parse(String(init?.body)).decision);
  return fetch(input, init);
}) as typeof fetch;

async function run(argv: string[], input: string, isTTY: boolean) {
  let out = '';
  let err = '';
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, {
    env: { AA_HOME: tmp, ...ENV },
    stdout: { write: (s: string) => ((out += s), true) },
    stderr: { write: (s: string) => ((err += s), true) },
    stdin: stdin as never,
    isTTY,
    fetch: spyFetch,
    startLocal,
  });
  return { code, out, err };
}

beforeEach(() => {
  script = ['refuse', 'answer'];
  questions = [];
  accepted = 0;
  licenceCalls = [];
  servers = [];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-cli-lic-'));
});
afterEach(async () => {
  await Promise.all(servers.map((sv) => new Promise((r) => { sv.closeAllConnections(); sv.close(r); })));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('aa ask and the Bob licence (issue 207)', () => {
  it('in a terminal: shows the paths, accepts on a typed accept, and asks the question again once', async () => {
    const r = await run(['ask', '--model', 'bob', 'How many VPCs?'], 'accept\n', true);
    for (const f of FILES) expect(r.err).toContain(f);
    expect(r.err).toMatch(/type accept/i);
    expect(licenceCalls).toEqual(['accept']);
    expect(accepted).toBe(1);
    expect(questions).toEqual(['How many VPCs?', 'How many VPCs?']);
    expect(r.out).toContain('Two VPCs.');
    expect(r.code).toBe(0);
  });

  it('in a terminal: anything but accept declines, and Bob stays unaccepted', async () => {
    const r = await run(['ask', '--model', 'bob', 'How many VPCs?'], 'yes\n', true);
    expect(licenceCalls).toEqual(['decline']);
    expect(accepted).toBe(0);
    expect(questions).toHaveLength(1);
    expect(r.err).toMatch(/not accepted/i);
    expect(r.code).toBe(1);
  });

  it('not in a terminal: never accepts, even when stdin says accept', async () => {
    const r = await run(['ask', '--model', 'bob', 'How many VPCs?'], 'accept\n', false);
    for (const f of FILES) expect(r.err).toContain(f);
    expect(licenceCalls).toEqual([]);
    expect(accepted).toBe(0);
    expect(r.err).toMatch(/in a terminal/i);
    expect(r.code).toBe(1);
  });

  it('with --json: never asks and never accepts', async () => {
    const r = await run(['ask', '--model', 'bob', '--json', 'How many VPCs?'], 'accept\n', true);
    expect(licenceCalls).toEqual([]);
    expect(accepted).toBe(0);
    expect(JSON.parse(r.out).error).toMatch(/licence/i);
    expect(r.code).toBe(1);
  });

  it('a second refusal after Accept is an error, not a second prompt', async () => {
    script = ['refuse', 'refuse'];
    const r = await run(['ask', '--model', 'bob', 'How many VPCs?'], 'accept\naccept\n', true);
    expect(accepted).toBe(1);
    expect(questions).toHaveLength(2);
    expect(r.err).toMatch(/still says its licence is not accepted/i);
    expect(r.code).toBe(1);
  });
});

describe('aa chat and the Bob licence', () => {
  it('in a terminal: reads the typed accept from the same input and asks the question again', async () => {
    const r = await run(['chat', '--model', 'bob'], 'How many VPCs?\naccept\n\n', true);
    expect(accepted).toBe(1);
    expect(questions).toEqual(['How many VPCs?', 'How many VPCs?']);
    expect(r.out).toContain('Two VPCs.');
    expect(r.code).toBe(0);
  });

  it('not in a terminal: a piped accept does not count', async () => {
    const r = await run(['chat', '--model', 'bob'], 'How many VPCs?\naccept\n', false);
    expect(licenceCalls).toEqual([]);
    expect(accepted).toBe(0);
    expect(r.code).toBe(1);
  });
});
