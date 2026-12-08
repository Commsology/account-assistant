import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { classify, type Classified } from '../command/classify.js';
import { CliSession } from '../command/cliSession.js';
import { runClassified } from '../command/runner.js';

vi.setConfig({ testTimeout: 120_000 });

const KEY = 'fake-ibm-key-not-real-0000000000000000000000';
const never = () => new AbortController().signal;

let tmp: string;
let bin: string;
let logDir: string;
let appHome: string;
let userHome: string;
let oldPath: string | undefined;
let server: http.Server;
// The address the cluster is known by. The app only talks to IBM Cloud hosts over https, so the fake fetch below sends
// any such address to the fake server on 127.0.0.1 and counts it in `reached`.
let pub: string;
let port: number;
let reached: string[] = [];
let badToken: string | undefined;
let endpointOverride: string | undefined;
const fakeFetch = (async (u: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(u));
  reached.push(url.host);
  return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
}) as typeof fetch;
// What the fake OAuth server saw and how it answers.
let seen: { path: string; auth: string | undefined }[] = [];
let issued = 0;
let mode: 'ok' | 'deny' = 'ok';
// The fake oc accepts only one token; any other makes it answer as system:anonymous.
// Like a real OpenShift token: long enough for the output check to treat it as a value.
const tok = (i: number) => `sha256~fake-oc-token-not-real-${i}-0000000000000000`;
function fakeOc(accepts: string): void {
  fake('oc', `const argv = process.argv.slice(2);
log({ argv, env: process.env });
const cfg = fs.readFileSync(process.env.KUBECONFIG, 'utf8');
if (cfg.includes('token: "${accepts}"')) { process.stdout.write('node-1 Ready\\n'); }
else { process.stderr.write('Error from server (Forbidden): nodes is forbidden: User "system:anonymous" cannot list resource "nodes"\\n'); process.exit(1); }`);
}

function fake(name: string, body: string): void {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!${process.execPath}\nconst fs = require('node:fs');\nconst LOG = ${JSON.stringify(logDir)};\n` +
    `const log = (o) => fs.appendFileSync(LOG + '/${name}.jsonl', JSON.stringify(o) + '\\n');\n${body}\n`);
  fs.chmodSync(file, 0o755);
}
function logOf(name: string): { argv: string[]; env: Record<string, string> }[] {
  const file = path.join(logDir, `${name}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-ocsign-')));
  bin = path.join(tmp, 'bin');
  logDir = path.join(tmp, 'log');
  appHome = path.join(tmp, 'app');
  userHome = path.join(tmp, 'user');
  for (const d of [bin, logDir, appHome, userHome]) fs.mkdirSync(d, { recursive: true });

  server = http.createServer((req, res) => {
    seen.push({ path: req.url ?? '', auth: req.headers.authorization });
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ issuer: pub, authorization_endpoint: endpointOverride ?? `${pub}/oauth/authorize` }));
      return;
    }
    if (req.url?.startsWith('/oauth/authorize')) {
      const want = `Basic ${Buffer.from(`apikey:${KEY}`).toString('base64')}`;
      if (mode === 'deny' || req.headers.authorization !== want) {
        res.statusCode = 401;
        res.end(`denied, you sent ${req.headers.authorization}`);
        return;
      }
      issued += 1;
      res.statusCode = 302;
      res.setHeader('location', `${pub}/oauth/token/implicit#access_token=${badToken ?? tok(issued)}&expires_in=86400&token_type=Bearer`);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  pub = `https://c1-e.eu-de.containers.cloud.ibm.com:${port}`;
  fs.writeFileSync(path.join(tmp, 'master'), pub);

  // ibmcloud: `oc cluster config` writes a signed-out kubeconfig, like the real one.
  const config = `apiVersion: v1\nclusters:\n- cluster:\n    server: ${pub}\n  name: lab/abc\ncontexts:\n- context:\n    cluster: lab/abc\n    namespace: default\n    user: ""\n  name: lab/abc/admin\ncurrent-context: lab/abc/admin\nkind: Config\npreferences: {}\nusers: null\n`;
  fake('ibmcloud', `const argv = process.argv.slice(2);
log({ argv, env: process.env });
if (argv[0] === 'oc' && argv[1] === 'cluster' && argv[2] === 'config') {
  fs.writeFileSync(process.env.KUBECONFIG, ${JSON.stringify(config)});
  process.stdout.write('OK\\n');
}
if (argv[0] === 'oc' && argv[1] === 'cluster' && argv[2] === 'get') {
  if (fs.existsSync(${JSON.stringify(path.join(tmp, 'get-fails'))})) { process.stderr.write('FAILED\\n'); process.exit(1); }
  const master = fs.readFileSync(${JSON.stringify(path.join(tmp, 'master'))}, 'utf8');
  process.stdout.write(JSON.stringify({ id: 'id-' + argv[argv.indexOf('-c') + 1], name: argv[argv.indexOf('-c') + 1], masterURL: master }));
}
if (argv[0] === 'target' && argv.includes('--output')) {
  process.stdout.write(JSON.stringify({ account: { guid: 'acc-1', name: 'Lab account', owner: 'o@example.com' }, region: { name: 'eu-de' }, user: { user_email: 'u@example.com' } }));
}`);
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
let session: CliSession;
beforeEach(() => {
  oldPath ??= process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  for (const f of fs.readdirSync(logDir)) fs.rmSync(path.join(logDir, f));
  seen = [];
  issued = 0;
  mode = 'ok';
  reached = [];
  badToken = undefined;
  endpointOverride = undefined;
  fs.writeFileSync(path.join(tmp, 'master'), pub);
  fs.rmSync(path.join(tmp, 'get-fails'), { force: true });
  fakeOc(tok(1));
  session = new CliSession({ home: appHome, conversationId: `o${++n}`, ibmKey: KEY, userBluemixHome: userHome, fetchFn: fakeFetch });
});
afterAll(() => {
  process.env.PATH = oldPath;
});

const ctx = () => ({ workDir: session.workDir, home: userHome, named: [] as string[], appHome });
const sorted = (line: string): Classified => classify(line, ctx());
const run = (line: string) => runClassified(sorted(line), session, { signal: never(), iamToken: async () => 'T', approved: false });
const kubeconfig = () => fs.readFileSync(session.env().KUBECONFIG, 'utf8');
// What the app handed to children and what they printed: every argv, and every env except the one `ibmcloud login`
// gets (the app's own sign-in, which holds the key in that child's environment only).
const everything = () =>
  JSON.stringify([logOf('ibmcloud').map((e) => (e.argv[0] === 'login' ? { argv: e.argv } : e)), logOf('oc')]);

describe('the app signs oc in', () => {
  it('writes a user token into the conversation kubeconfig after cluster config, mode 0600', async () => {
    const r = await run('ibmcloud oc cluster config -c lab');
    expect(r.exitCode).toBe(0);
    expect(kubeconfig()).toContain(`token: "${tok(1)}"`);
    expect(kubeconfig()).not.toContain('users: null');
    expect(kubeconfig()).not.toMatch(/user: ""/);
    expect(fs.statSync(session.env().KUBECONFIG).mode & 0o777).toBe(0o600);
    const o = await run('oc get nodes');
    expect(o.stdout).toContain('node-1 Ready');
  });

  it('asked for the token with Basic auth from the app, and the key never reaches argv, env, output or the kubeconfig', async () => {
    const a = await run('ibmcloud oc cluster config -c lab');
    const b = await run('oc get nodes');
    expect(seen.some((s) => s.path.startsWith('/oauth/authorize'))).toBe(true);
    const all = everything() + a.stdout + a.stderr + b.stdout + b.stderr + kubeconfig();
    expect(all).not.toContain(KEY);
    expect(everything()).not.toContain(tok(1));
    expect(a.stdout + a.stderr + b.stdout + b.stderr).not.toContain(tok(1));
    // The kubeconfig holds the token (that is the sign-in) but never the key.
    expect(kubeconfig()).not.toContain(KEY);
    expect(session.toJSON()).not.toHaveProperty('ocToken');
    expect(JSON.stringify(session)).not.toContain(tok(1));
  });

  it('removes the token from output if a program prints it', () => {
    return run('ibmcloud oc cluster config -c lab').then(() => {
      expect(session.check(`the token is ${tok(1)} ok`).text).not.toContain(tok(1));
      expect(session.check(`key ${KEY}`).text).not.toContain(KEY);
    });
  });

  it('signs in before the first oc command when the kubeconfig has no user', async () => {
    fs.writeFileSync(session.env().KUBECONFIG, `apiVersion: v1\nclusters:\n- cluster:\n    server: ${pub}\n  name: lab/abc\ncontexts:\n- context:\n    cluster: lab/abc\n    user: ""\n  name: ctx\ncurrent-context: ctx\nusers: null\n`);
    await session.pinCluster('lab', never());
    const r = await run('oc get nodes');
    expect(r.stdout).toContain('node-1 Ready');
    expect(logOf('oc')).toHaveLength(1);
  });

  it('signs in once more when oc answers as system:anonymous', async () => {
    await run('ibmcloud oc cluster config -c lab');
    fakeOc(tok(2));
    const r = await run('oc get nodes');
    expect(r.stdout).toContain('node-1 Ready');
    expect(logOf('oc')).toHaveLength(2);
    expect(issued).toBe(2);
  });

  it('gives a plain error without the key when sign-in fails', async () => {
    mode = 'deny';
    const r = await run('ibmcloud oc cluster config -c lab');
    const text = r.stdout + r.stderr;
    expect(text).toMatch(/could not sign oc in/i);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(Buffer.from(`apikey:${KEY}`).toString('base64'));
    expect(kubeconfig()).toContain('users: null');
  });

  it('a model-written oc login with a password is still refused', () => {
    for (const line of ['oc login -u apikey -p x', 'oc login -u apikey -p x --server=https://a.b', 'kubectl login -p x']) {
      expect(sorted(line).verdict.kind).toBe('refused');
    }
  });

  it('oc whoami -t and --show-token stay refused', () => {
    expect(sorted('oc whoami -t').verdict.kind).toBe('refused');
    expect(sorted('oc whoami --show-token').verdict.kind).toBe('refused');
  });
});

describe('the app sends the key only to the cluster\'s own IBM Cloud host', () => {
  // The app's own record is set to the same address, so the allow-list is the only check that can refuse it.
  const signedOut = (serverUrl: string) => {
    fs.writeFileSync(path.join(tmp, 'master'), serverUrl);
    fs.writeFileSync(session.env().KUBECONFIG, `apiVersion: v1\nclusters:\n- cluster:\n    server: ${serverUrl}\n  name: lab/abc\ncontexts:\n- context:\n    cluster: lab/abc\n    user: ""\n  name: ctx\ncurrent-context: ctx\nusers: null\n`);
    return session.pinCluster('lab', never());
  };
  const refused = async (message: RegExp, keySent = false) => {
    const before = kubeconfig();
    await expect(session.ensureOcSignedIn(never(), true)).rejects.toThrow(message);
    expect(kubeconfig()).toBe(before);
    if (!keySent) expect(seen.filter((s) => s.auth !== undefined)).toEqual([]);
  };

  it.each([
    ['another host', `https://evil.example.com:${'PORT'}`],
    ['a look-alike host', `https://c1-e.eu-de.containers.cloud.ibm.com.evil.example:${'PORT'}`],
    ['a host that only ends the same way', `https://evilcontainers.cloud.ibm.com:${'PORT'}`],
    ['a numeric address', `https://127.0.0.1:${'PORT'}`],
    ['a name with credentials', `https://c1-e.eu-de.containers.cloud.ibm.com@evil.example:${'PORT'}`],
  ])('sends nothing when the kubeconfig server is %s', async (_n, url) => {
    await signedOut(url.replace('PORT', String(port)));
    await refused(/not an IBM Cloud cluster address/i);
    expect(reached).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('refuses an http server address and sends nothing', async () => {
    await signedOut(`http://c1-e.eu-de.containers.cloud.ibm.com:${port}`);
    await refused(/https/i);
    expect(reached).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('accepts the private-service address form', async () => {
    await signedOut(`https://c113.private.eu-de.containers.cloud.ibm.com:${port}`);
    await expect(session.ensureOcSignedIn(never(), true)).resolves.toBe(true);
  });

  it('refuses an authorize address on another host and never sends the key to it', async () => {
    endpointOverride = `https://evil.example.com:${port}/oauth/authorize`;
    await signedOut(pub);
    await refused(/not an IBM Cloud/i);
    expect(reached).toEqual([pub.replace('https://', '')]);
  });

  it('refuses an http authorize address', async () => {
    endpointOverride = `http://c1-e.eu-de.containers.cloud.ibm.com:${port}/oauth/authorize`;
    await signedOut(pub);
    await refused(/https/i);
    expect(reached).toHaveLength(1);
  });

  it.each([
    ['a newline', 'sha256~abc\nusers: []'],
    ['a colon', 'sha256~abc:def'],
    ['a quote', 'sha256~abc%22def'],
    ['a space', 'sha256~abc%20def'],
    ['a carriage return', 'sha256~abc%0Dx'],
    ['a newline escape', 'sha256~abc%0Ax'],
    ['nothing', ''],
  ])('refuses a token with %s and leaves the kubeconfig unchanged', async (_n, token) => {
    badToken = token.includes('\n') ? encodeURIComponent(token) : token;
    await signedOut(pub);
    await refused(/token/i, true);
  });

  it('writes the token as a quoted string', async () => {
    await signedOut(pub);
    await session.ensureOcSignedIn(never(), true);
    expect(kubeconfig()).toMatch(/^ {4}token: "sha256~[A-Za-z0-9._~+/=-]+"$/m);
  });
});

describe('the app sends the key only to the address it got from cluster config', () => {
  const other = () => `https://c9-e.eu-de.containers.cloud.ibm.com:${port}`;
  const point = (url: string) =>
    fs.writeFileSync(session.env().KUBECONFIG, kubeconfig().replace(pub, url).replace(/^users:[\s\S]*$/m, 'users: null\n'));

  it('sends nothing when the kubeconfig is edited after cluster config to another IBM Cloud host', async () => {
    await run('ibmcloud oc cluster config -c lab');
    seen = [];
    reached = [];
    point(other());
    const before = kubeconfig();
    await expect(session.ensureOcSignedIn(never(), true)).rejects.toThrow(/not the address.*ibmcloud oc cluster config -c <cluster>/is);
    expect(seen).toEqual([]);
    expect(reached).toEqual([]);
    expect(kubeconfig()).toBe(before);
  });

  it('sends nothing for an oc command run on the edited kubeconfig', async () => {
    await run('ibmcloud oc cluster config -c lab');
    seen = [];
    reached = [];
    point(other());
    const r = await run('oc get nodes');
    expect(r.stdout + r.stderr).toMatch(/ibmcloud oc cluster config -c <cluster>/);
    expect(seen).toEqual([]);
    expect(reached).toEqual([]);
  });

  it('refuses a conversation that never ran cluster config, and says to run it', async () => {
    fs.writeFileSync(session.env().KUBECONFIG, `apiVersion: v1\nclusters:\n- cluster:\n    server: ${pub}\n  name: lab/abc\ncontexts:\n- context:\n    cluster: lab/abc\n    user: ""\n  name: ctx\ncurrent-context: ctx\nusers: null\n`);
    await expect(session.ensureOcSignedIn(never(), true)).rejects.toThrow(/run `ibmcloud oc cluster config -c <cluster>` first/);
    expect(seen).toEqual([]);
    expect(reached).toEqual([]);
  });

  it('another conversation does not inherit the record', async () => {
    await run('ibmcloud oc cluster config -c lab');
    const second = new CliSession({ home: appHome, conversationId: `p${n}`, ibmKey: KEY, userBluemixHome: userHome, fetchFn: fakeFetch });
    fs.copyFileSync(session.env().KUBECONFIG, second.env().KUBECONFIG);
    seen = [];
    await expect(second.ensureOcSignedIn(never(), true)).rejects.toThrow(/run `ibmcloud oc cluster config -c <cluster>` first/);
    expect(seen).toEqual([]);
  });

  it('records nothing and sends nothing when the app cannot get the address', async () => {
    fs.writeFileSync(path.join(tmp, 'get-fails'), '');
    const r = await run('ibmcloud oc cluster config -c lab');
    expect(r.stdout + r.stderr).toMatch(/could not .*address/i);
    expect(seen).toEqual([]);
    expect(kubeconfig()).toContain('users: null');
  });
});

describe('issue 219: what the session says about where it is pointed', () => {
  it('the cluster oc is signed in to is the ID and name IBM Cloud gave the app, and a failed cluster config clears it', async () => {
    expect(session.pinnedCluster()).toBeUndefined();
    await run('ibmcloud oc cluster config -c lab');
    expect(session.pinnedCluster()).toEqual({ id: 'id-lab', name: 'lab' });
    fs.writeFileSync(path.join(tmp, 'get-fails'), '');
    await run('ibmcloud oc cluster config -c other');
    expect(session.pinnedCluster()).toBeUndefined();
  });

  it('readTarget reads ibmcloud target in the session, without the user', async () => {
    const t = await session.readTarget(never());
    expect(t).toEqual({ account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: null });
    expect(logOf('ibmcloud').some((l) => l.argv.join(' ') === 'target --output json')).toBe(true);
    expect(JSON.stringify(logOf('ibmcloud').map((l) => l.argv))).not.toContain(KEY);
  });
});
