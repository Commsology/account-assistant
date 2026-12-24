import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';
import { bobVersionReader, modelVersionOf } from '../model/version.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { ChangeContext } from '../tools/types.js';
import { stubService } from './service-stub.js';

afterEach(() => vi.unstubAllEnvs());

describe('modelVersionOf', () => {
  it('Claude: the model id the app sends', async () => {
    expect(await modelVersionOf('claude', 'claude-haiku-5-5')).toBe('claude-haiku-5-5');
    expect(await modelVersionOf('claude', 'not-on-the-list')).toBe('claude-sonnet-5-5');
  });

  it('OpenRouter: the model slug', async () => {
    vi.stubEnv('AA_OPENROUTER_MODEL', 'vendor/model-1');
    expect(await modelVersionOf('openrouter')).toBe('vendor/model-1');
    vi.stubEnv('AA_OPENROUTER_MODEL', '');
    expect(await modelVersionOf('openrouter')).toBe('deepseek/deepseek-v4.1-flash');
  });

  it('Bob: the version from the reader', async () => {
    expect(await modelVersionOf('bob', undefined, async () => '2.1.0')).toBe('2.1.0');
  });
});

describe('bobVersionReader', () => {
  it('reads `bob --version` once and keeps the first line', async () => {
    const run = vi.fn(async () => '2.1.0\ncommit: 8afc0007b\n');
    const read = bobVersionReader(run);
    expect(await read()).toBe('2.1.0');
    expect(await read()).toBe('2.1.0');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(['--version']);
  });

  it('is "unknown" when Bob cannot be run, and is asked again next time', async () => {
    const run = vi.fn<(a: string[]) => Promise<string>>().mockRejectedValueOnce(new Error('ENOENT')).mockResolvedValueOnce('2.2.0\n');
    const read = bobVersionReader(run);
    expect(await read()).toBe('unknown');
    expect(await read()).toBe('2.2.0');
  });

  it('is "unknown" for an empty answer', async () => {
    expect(await bobVersionReader(async () => '\n')()).toBe('unknown');
  });
});

describe('the chat route gives the model run its version', () => {
  const PORT = 47125;
  const HOST = { Host: `127.0.0.1:${PORT}` };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const ibmFetch = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
    if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
    throw new Error(`unexpected ${url}`);
  });
  const homes: string[] = [];
  afterEach(() => {
    for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
  });

  it('changes.modelVersion() answers with the version of the model asked for', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-ver-'));
    homes.push(home);
    const config = loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'fake-ant-key', OPENROUTER_API_KEY: 'fake-or-key' }, { home });
    const seen: Record<string, ChangeContext | undefined> = {};
    const fake = (name: string) =>
      vi.fn(async function* (a: { changes?: ChangeContext }): AsyncGenerator<SSEEvent> {
        seen[name] = a.changes;
        yield { event: 'done', data: { turn_count: 1 } };
      });
    const app = createLocalApp({
      config,
      fetch: ibmFetch as never,
      staticDir: '/nonexistent',
      chatByModel: { claude: fake('claude') as never, openrouter: fake('openrouter') as never, bob: fake('bob') as never, ibm: vi.fn() as never },
      runAudit: vi.fn() as never,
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
    vi.stubEnv('AA_OPENROUTER_MODEL', 'vendor/model-1');
    const ask = (model: string, extra: object = {}) => request(app).post('/api/chat').set(HOST).set('Cookie', cookie).set('X-AA-Session', token).send({ history: [], message: 'hi', conversation_id: 'conv-1234-abcd', model, ...extra });
    await ask('claude', { claude_model: 'claude-haiku-5-5' });
    await ask('openrouter');
    expect(await seen.claude!.modelVersion!()).toBe('claude-haiku-5-5');
    expect(await seen.openrouter!.modelVersion!()).toBe('vendor/model-1');
  });
});
