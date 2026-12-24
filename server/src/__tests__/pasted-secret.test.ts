import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';
import { redactEntry } from '../keyGuard.js';
import { PASTED_REFUSAL, pastedSecret } from '../model/pasted.js';
import type { SSEEvent } from '../model/sse-types.js';
import { stubService } from './service-stub.js';
import { expectLinear, repeatTo } from './timing.js';

// A busy machine makes every spawn and every timed run slow, so no test in this file may rely on the 5 s default.
vi.setConfig({ testTimeout: 120_000 });

// Every value is fake.
const PORT = 47125;
const HOST = { Host: `127.0.0.1:${PORT}` };
const CID = 'conv-1234-abcd';
const OWN_IBM = 'own-ibm-key-fake-0123456789abcdef-zz';
const ANT = `sk-ant-${'a1B2'.repeat(8)}`;
const PEM = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----';
const K44 = 'AbCd1234'.repeat(6).slice(0, 44);
const JWT = `eyJ${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}`;
const CRN = 'crn:v1:bluemix:public:is:us-south:a/0123456789abcdef0123456789abcdef::vpc:r006-01234567-89ab-cdef-0123-456789abcdef';
const PROFILE = 'Profile-01234567-89ab-cdef-0123-456789abcdef';

const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return reply({ iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return reply({ access_token: 'tok' });
  if (url.includes('/coe/v2/accounts/acc1')) return reply({ entity: { name: 'Acme Prod' } });
  throw new Error(`unexpected ${url}`);
});

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-pasted-'));
  homes.push(home);
  const config = loadLocalConfig({ IC_API_KEY: OWN_IBM, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'fake-ant-key' }, { home });
  const claude = vi.fn(async function* (_a: unknown): AsyncGenerator<SSEEvent> {
    yield { event: 'done', data: { turn_count: 1 } };
  });
  const app = createLocalApp({
    config,
    fetch: ibmFetch as never,
    staticDir: '/nonexistent',
    chatByModel: { claude: claude as never, openrouter: claude as never, bob: claude as never, ibm: vi.fn() as never },
    runAudit: vi.fn() as never,
    runTidy: vi.fn() as never,
    service: stubService(),
    secret: randomBytes(32),
    runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
  });
  app.locals.port = PORT;
  return { app, claude };
}

async function post(message: string, model?: string) {
  const { app, claude } = setup();
  const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set(HOST);
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
  const res = await request(app)
    .post('/api/chat')
    .set(HOST)
    .set('Cookie', cookie)
    .set('X-AA-Session', token)
    .send({ history: [], message, conversation_id: CID, ...(model ? { model } : {}) });
  return { res, claude };
}

describe('pastedSecret', () => {
  it('names the rule for each kind of secret', () => {
    expect(pastedSecret(`here: ${ANT}`, [])).toBe('anthropic');
    expect(pastedSecret(`use this\n${PEM}`, [])).toBe('private_key_block');
    expect(pastedSecret(`apikey: ${K44}`, [])).toBe('ibm_api_key');
    expect(pastedSecret(`my token ${JWT}`, [])).toBe('jwt');
    expect(pastedSecret('x ghp_' + 'A1b2'.repeat(9), [])).toBe('github');
    expect(pastedSecret('x github_pat_' + 'A1b2_'.repeat(17), [])).toBe('github');
    expect(pastedSecret('x glpat-' + 'A1b2-'.repeat(5), [])).toBe('gitlab');
    expect(pastedSecret(`mine is ${OWN_IBM}`, [OWN_IBM])).toBe('exact');
  });

  it('a CRN or a 44-character profile ID with no credential word passes', () => {
    expect(pastedSecret(`list the subnets of ${CRN}`, [])).toBeNull();
    expect(pastedSecret(`trusted profile ${K44}`, [])).toBeNull();
    expect(pastedSecret(`profile ${PROFILE} and ${K44}`, [])).toBeNull();
    expect(pastedSecret('commit 5f0a96e1d788134a2f7c1c2b9d4e8f0a1b2c3d4e is the one', [])).toBeNull();
    expect(pastedSecret('what is a private key and how do I rotate my API key?', [])).toBeNull();
    expect(pastedSecret('a JWT is a token with three parts', [])).toBeNull();
    expect(pastedSecret('the ghp_ prefix marks a GitHub token', [])).toBeNull();
    expect(pastedSecret('short exact', ['x'])).toBeNull();
  });
});

describe('a message that holds a key is refused before the model sees it', () => {
  it('an Anthropic key in the message is 400 with PASTED_REFUSAL and the model is not called', async () => {
    const { res, claude } = await post(`please use ${ANT} for this`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(PASTED_REFUSAL);
    expect(JSON.stringify(res.body)).not.toContain(ANT);
    expect(claude).not.toHaveBeenCalled();
  });

  it('a private key block (-----BEGIN OPENSSH PRIVATE KEY-----) is 400 and the model is not called', async () => {
    const { res, claude } = await post(`here is my key\n${PEM}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(PASTED_REFUSAL);
    expect(JSON.stringify(res.body)).not.toContain('b3BlbnNz');
    expect(claude).not.toHaveBeenCalled();
  });

  it('"apikey: <44 chars>" is 400 and the model is not called', async () => {
    const { res, claude } = await post(`apikey: ${K44}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(PASTED_REFUSAL);
    expect(JSON.stringify(res.body)).not.toContain(K44);
    expect(claude).not.toHaveBeenCalled();
  });

  it("the user's own IBM key is 400 and the model is not called", async () => {
    const { res, claude } = await post(`my key is ${OWN_IBM}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(PASTED_REFUSAL);
    expect(JSON.stringify(res.body)).not.toContain(OWN_IBM);
    expect(claude).not.toHaveBeenCalled();
  });

  it('a JWT next to the word token is 400 and the model is not called', async () => {
    const { res, claude } = await post(`token ${JWT}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(PASTED_REFUSAL);
    expect(claude).not.toHaveBeenCalled();
  });

  it('a GitHub token is 400 and the model is not called', async () => {
    const { res, claude } = await post(`push with ghp_${'A1b2'.repeat(9)}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(PASTED_REFUSAL);
    expect(claude).not.toHaveBeenCalled();
  });

  it('a CRN or a 44-character profile ID with no credential word reaches the model', async () => {
    const { res, claude } = await post(`list the subnets of ${CRN} and profile ${PROFILE} ${K44}`);
    expect(res.status).toBe(200);
    expect(claude).toHaveBeenCalledTimes(1);
  });
});

describe('keyGuard log behaviour', () => {
  it('still redacts the old rules as before and now removes whole private key blocks and git tokens', () => {
    const { entry, rules } = redactEntry({ msg: `a ${ANT} b ghp_${'A1b2'.repeat(9)} c ${PEM}` });
    expect(JSON.stringify(entry)).not.toContain(ANT);
    expect(JSON.stringify(entry)).not.toContain('ghp_');
    expect(JSON.stringify(entry)).not.toContain('b3BlbnNz');
    expect(rules).toEqual(['private_key_block', 'anthropic', 'github']);
    expect(redactEntry({ msg: `profile ${K44}` }).rules).toEqual(['ibm_api_key']);
    expect(redactEntry({ msg: CRN }).rules).toEqual([]);
  });
});

describe('fix round 1', () => {
  it('I1: a key on the line after its label is refused', () => {
    expect(pastedSecret(`Here is my API key:\n${K44}`, [])).toBe('ibm_api_key');
    expect(pastedSecret(`{\n "apikey":\n  "${K44}"\n}`, [])).toBe('ibm_api_key');
    expect(pastedSecret(`Here is my API key:\n\n${K44}`, [])).toBe('ibm_api_key');
  });

  it('I1: far from any credential word, or a Profile ID next to the word key, passes', () => {
    expect(pastedSecret(`my key is in the safe.${' x'.repeat(80)}\n${K44}`, [])).toBeNull();
    expect(pastedSecret(`which API keys can use trusted profile ${PROFILE} ?`, [])).toBeNull();
  });

  it('I2: credential-shaped values under secret-named keys are refused', () => {
    expect(pastedSecret('DB_HOST=db\nDB_PASSWORD=Hunter2!xyz\n', [])).toBe('secret_value');
    expect(pastedSecret('url is postgres://admin:S3cretPw@db.example.com/app', [])).toBe('secret_value');
    expect(pastedSecret('{"cos_hmac_keys": {"access_key_id": "abc", "secret_access_key": "0123456789abcdef0123456789abcdef"}}', [])).toBe('secret_value');
    expect(pastedSecret('kind: Secret\ndata:\n  apikey: aGVsbG8td29ybGQtMTIzNDU2\n', [])).toBe('secret_value');
    expect(pastedSecret('kind: Secret\ndata:\n  tls.crt: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t\n', [])).toBe('secret_value');
    expect(pastedSecret('kubectl create secret generic db --from-literal=password=Hunter2xyz', [])).toBe('secret_value');
    expect(pastedSecret('aws_secret_access_key = 0123456789abcdef0123', [])).toBe('secret_value');
  });

  it('I2: prose and placeholders under the same names pass', () => {
    for (const m of [
      'token: what is it for?',
      'password: required',
      'the password: <your password>',
      'DB_PASSWORD=${DB_PASSWORD}',
      'password=changeme',
      'token_type: Bearer',
      'postgres://admin:password@db.example.com/app',
      'https://user@host/path',
      'secret_group_id: 0123456789abcdef0123456789abcdef',
      'kind: Secret\nmetadata:\n  name: my-secret\n',
      'password: [redacted]',
    ]) expect(pastedSecret(m, [])).toBeNull();
  });

  it('I2: the refusal for a .env paste does not echo it', async () => {
    const { res, claude } = await post('DB_PASSWORD=Hunter2!xyz');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(PASTED_REFUSAL);
    expect(JSON.stringify(res.body)).not.toContain('Hunter2');
    expect(claude).not.toHaveBeenCalled();
  });

  it('M2: a base64 form of the own key is refused', () => {
    const own = 'own-ibm-key-fake-0123456789abcdef-zz';
    expect(pastedSecret(`b64 ${Buffer.from(own).toString('base64')}`, [own])).toBe('exact');
  });
});

describe('follow-up', () => {
  it('a 1 MB string of repeated URL fragments is checked quickly', () => {
    for (const frag of ['a:', '://a:', 'a://a:a', 'password=', 'a@', "a='", '"a="', 'a:"']) {
      expectLinear((n) => pastedSecret(repeatTo(frag, n), []), 250_000, JSON.stringify(frag));
    }
  }, 120_000);
});

describe('values longer than the scan cap', () => {
  const v = 'Ab1'.repeat(1000);
  it('a 3,000-character value is still refused', () => {
    for (const m of [
      `kubectl create secret generic db --from-literal=password=${v}`,
      `kubectl create secret generic db --from-literal=password="${v}"`,
      `kubectl create secret generic db --from-literal=password='${v}'`,
      `https://admin:${v}@db.example.com/app`,
      `DB_PASSWORD=${v}`,
      `DB_PASSWORD="${v}"`,
      `{"secret_access_key": "${v}"}`,
    ]) expect(pastedSecret(m, [])).toBe('secret_value');
  });
});

describe('final review I1: spaced and quoted pairs', () => {
  const V = 'Qz7fakePw-final-I1';
  const shapes = [
    `password:${' '.repeat(40)}${V}`,
    `password${'\t'.repeat(40)}=${' \t'.repeat(20)}${V}`,
    `level=info msg='connecting password=${V}`,
    `x=' DB_PASSWORD=${V}`,
    `note="see DB_PASSWORD=${V}`,
    `level=info msg='connecting password=${V}'`,
    `kubectl create secret generic db --from-literal=a='x --from-literal=password=${V}`,
    `kubectl create secret generic db --from-literal=a=x--from-literal=password=${V}`,
  ];

  it('each shape is refused on the chat route, for every model, and nothing reaches the model or the logs', async () => {
    for (const message of shapes) {
      for (const model of [undefined, 'bob']) {
        const logs: string[] = [];
        const spies = ['log', 'info', 'warn', 'error'].map((m) => vi.spyOn(console, m as 'log').mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); }));
        const { res, claude } = await post(message, model);
        spies.forEach((s) => s.mockRestore());
        expect(res.status, message).toBe(400);
        expect(res.body.error).toBe(PASTED_REFUSAL);
        expect(claude).not.toHaveBeenCalled();
        expect(JSON.stringify({ body: res.body, logs })).not.toContain(V);
      }
    }
  });

  it('prose after a quote and a spaced placeholder still pass', () => {
    for (const m of [
      `password:${' '.repeat(40)}required`,
      "level=info msg='connecting to the database'",
      "x=' token: what is it for?",
      "msg='the password: <your password>'",
    ]) expect(pastedSecret(m, []), m).toBeNull();
  });

  it('1 MB runs of spaces, tabs and repeated quote starts are checked quickly', () => {
    for (const frag of [' ', '\t', ' \t', 'password: ', 'password\t', "a='", "a='b ", 'a="b ', "x='", "x=' ", 'a=', 'a=b ', 'a:', 'a:AAAAAAAAAAAAAAAAAAAA', '--from-literal=a=', '--from-literal=a=b', "--from-literal=a='", 'password=$']) {
      for (const wrap of [(run: string) => run, (run: string) => `kind: Secret\na: ${run}`]) {
        expectLinear((n) => pastedSecret(wrap(repeatTo(frag, n)), []), 250_000, JSON.stringify(frag));
      }
    }
  }, 120_000);
});
