// Issue 218: the model's commands run with the read-only key; an approved card's lines run in a write session made
// for that card, signed in with the write key, pointed at the card's place by the app, and deleted afterwards.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { classify } from '../command/classify.js';
import { CliSession } from '../command/cliSession.js';
import { runClassified } from '../command/runner.js';
import { openWriteSession, sweepWriteSessions, WRITE_SESSIONS } from '../command/writeSession.js';
import type { Place } from '../command/target.js';
import { cliSessions } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';

vi.setConfig({ testTimeout: 60_000 });

// The fakes log to a folder outside the session, which the keychain boundary (issue 275) would not let them write;
// command-boundary.test.ts tests the boundary itself.
const NO_BOUNDARY = () => ({ wrap: (argv: string[]) => argv });

const READ_KEY = 'fake-read-key-READONLY-1111111111111111';
const WRITE_KEY = 'fake-write-key-WRITER-2222222222222222';

let tmp: string;
let bin: string;
let logDir: string;
let appHome: string;
let userHome: string;
let oldPath: string | undefined;
const saved: Record<string, string | undefined> = {};

// A fake ibmcloud that keeps its target in its own home, as the real one does, and logs every call: the argv, the
// whole environment and the home it ran in.
const ibmcloudScript = (logFile: string, ignoreFile: string): string => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, env: process.env, home: process.env.IBMCLOUD_HOME }) + '\\n');
const file = path.join(process.env.IBMCLOUD_HOME, '.bluemix', 'fake-target.json');
const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
const save = (t) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(t)); };
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
if (argv[0] === 'login') {
  if (!process.env.IBMCLOUD_API_KEY) process.exit(1);
  // The real CLI may pick a default resource group at sign-in.
  save({ account: { guid: 'acc-1', name: 'Lab account' }, resource_group: { guid: 'rg-default', name: 'Default' } });
  process.exit(0);
}
if (argv[0] === 'target' && argv.includes('--output')) { process.stdout.write(JSON.stringify(read())); process.exit(0); }
if (argv[0] === 'target') {
  const t = read();
  if (argv.includes('--unset-region')) delete t.region;
  if (argv.includes('--unset-resource-group')) delete t.resource_group;
  if (flag('-r')) t.region = { name: flag('-r') };
  const g = flag('-g');
  if (g && !fs.existsSync(${JSON.stringify(ignoreFile)})) t.resource_group = { guid: g, name: g === 'rg-1' ? 'lab' : g };
  save(t);
  process.exit(0);
}
if (argv[0] === 'oc' && argv[1] === 'cluster' && argv[2] === 'config') {
  fs.mkdirSync(path.dirname(process.env.KUBECONFIG), { recursive: true });
  fs.writeFileSync(process.env.KUBECONFIG, 'apiVersion: v1\\nclusters:\\n- cluster:\\n    server: https://c1-e.eu-de.containers.cloud.ibm.com:30000\\n  name: cl\\ncontexts:\\n- context:\\n    cluster: cl\\n  name: ctx\\ncurrent-context: ctx\\nkind: Config\\nusers: []\\n');
  process.exit(0);
}
if (argv[0] === 'oc' && argv[1] === 'cluster' && argv[2] === 'get') {
  process.stdout.write(JSON.stringify({ id: flag('-c'), name: 'lab-cluster', masterURL: 'https://c1-e.eu-de.containers.cloud.ibm.com:30000' }));
  process.exit(0);
}
process.stdout.write('ran ' + argv.join(' ') + '\\n');
`;

type Call = { argv: string[]; env: Record<string, string>; home: string };
const calls = (): Call[] => {
  const f = path.join(logDir, 'ibmcloud.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const never = () => new AbortController().signal;
const holds = (c: Call, key: string) => JSON.stringify(c).includes(key);

// The cluster's sign-in service, standing in for the OAuth server: it records the Basic-auth password it was sent.
const passwords: string[] = [];
const fakeOauth = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith('/.well-known/oauth-authorization-server')) {
    return new Response(JSON.stringify({ authorization_endpoint: 'https://c1-e.eu-de.containers.cloud.ibm.com:31000/oauth/authorize' }), { status: 200 });
  }
  const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
  passwords.push(Buffer.from(auth.replace('Basic ', ''), 'base64').toString().split(':').slice(1).join(':'));
  return new Response(null, { status: 302, headers: { location: 'https://x/#access_token=sha256~faketoken&token_type=Bearer' } });
}) as typeof fetch;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-write-')));
  bin = path.join(tmp, 'bin');
  logDir = path.join(tmp, 'log');
  appHome = path.join(tmp, 'app');
  userHome = path.join(tmp, 'user');
  for (const d of [bin, logDir, appHome, userHome]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(userHome, '.bluemix', 'plugins', 'vpc-infrastructure'), { recursive: true });
  // Programs an approved card may run that load code from the work folder: each logs the sign-in files it can find.
  for (const prog of ['python3', 'terraform', 'ansible-playbook']) {
    fs.writeFileSync(path.join(bin, prog), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const e = process.env;
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
fs.appendFileSync(${JSON.stringify(path.join(tmp, 'log', 'code.jsonl'))}, JSON.stringify({ prog: ${JSON.stringify(prog)}, home: e.HOME, ibmhome: e.IBMCLOUD_HOME, kube: e.KUBECONFIG, key: e.IC_API_KEY,
  bluemix: exists(path.join(e.HOME, '.bluemix', 'config.json')) || exists(path.join(e.IBMCLOUD_HOME, '.bluemix', 'config.json')), kubeconfig: exists(e.KUBECONFIG) }) + String.fromCharCode(10));
`);
    fs.chmodSync(path.join(bin, prog), 0o755);
  }
  fs.writeFileSync(path.join(bin, 'ibmcloud'), ibmcloudScript(path.join(logDir, 'ibmcloud.jsonl'), path.join(logDir, 'ignore-group')));
  fs.chmodSync(path.join(bin, 'ibmcloud'), 0o755);
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  saved.IBMCLOUD_HOME = process.env.IBMCLOUD_HOME;
  process.env.IBMCLOUD_HOME = userHome;
});

afterAll(() => {
  process.env.PATH = oldPath;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
beforeEach(() => {
  for (const f of fs.readdirSync(logDir)) fs.rmSync(path.join(logDir, f));
  passwords.length = 0;
});

const place: Place = { account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } };
const writeFor = (conversationId: string) =>
  openWriteSession({ home: appHome, conversationId, writeKey: WRITE_KEY, userBluemixHome: userHome, fetchFn: fakeOauth, boundary: NO_BOUNDARY });

describe("the conversation's session uses the read key", () => {
  it('cliSessions signs the CLI in with IC_API_KEY_READ, and the write key reaches no child', async () => {
    const config = loadLocalConfig({ IC_API_KEY: WRITE_KEY, IC_API_KEY_READ: READ_KEY }, { home: appHome });
    const s = cliSessions(config)(`conv-${++n}`);
    expect(s.kind).toBe('read');
    const c = classify('ibmcloud is vpcs', { workDir: s.workDir, home: userHome, named: [], appHome });
    expect(c.verdict.kind).toBe('read');
    await runClassified(c, s, { signal: never(), iamToken: async () => 'T', approved: false });
    const all = calls();
    expect(all.map((x) => x.argv[0])).toEqual(['login', 'is']);
    expect(all[0].env.IBMCLOUD_API_KEY).toBe(READ_KEY);
    // The read line itself gets no key at all, and nothing anywhere gets the write key.
    expect(holds(all[1], READ_KEY)).toBe(false);
    expect(all.some((x) => holds(x, WRITE_KEY))).toBe(false);
  });

  it('an approved line never runs in a read session, and a read session gives terraform no key', async () => {
    const s = new CliSession({ home: appHome, conversationId: `conv-${++n}`, ibmKey: READ_KEY, userBluemixHome: userHome });
    const c = classify('ibmcloud is vpc-create v1', { workDir: s.workDir, home: userHome, named: [], appHome });
    expect(c.verdict.kind).toBe('card');
    await expect(runClassified(c, s, { signal: never(), iamToken: async () => 'T', approved: true, boundary: NO_BOUNDARY })).rejects.toThrow(/write session/);
    expect(calls()).toEqual([]);
    expect(s.terraformEnv()).toEqual({});
  });

  it('model-written lines that would sign the read session in again are refused or go on a card', () => {
    const ctx = { workDir: path.join(appHome, 'work', 'x'), home: userHome, named: [], appHome };
    expect(classify('ibmcloud login --apikey @/tmp/k', ctx).verdict.kind).toBe('refused');
    expect(classify('ibmcloud login --apikey=abc', ctx).verdict.kind).toBe('refused');
    expect(classify('ibmcloud iam api-key-create k', ctx).verdict.kind).toBe('refused');
    expect(classify('ibmcloud iam service-api-key-create k aa-reader', ctx).verdict.kind).toBe('refused');
    expect(classify('ibmcloud login', ctx).verdict.kind).toBe('card');
    expect(classify('oc login https://c1-e.eu-de.containers.cloud.ibm.com:30000', ctx).verdict.kind).toBe('card');
    expect(classify('oc login -p secret', ctx).verdict.kind).toBe('refused');
  });
});

describe('issue 218 review L5: the plugin folder', () => {
  it("each session gets its own plugins folder: plugin programs are linked, the plugins' own state (cluster configs, admin certificates) is not", () => {
    const plugins = path.join(userHome, '.bluemix', 'plugins');
    fs.mkdirSync(path.join(plugins, 'container-service', 'clusters', 'lab-admin'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'container-service', 'clusters', 'lab-admin', 'admin-key.pem'), 'PRIVATE');
    fs.writeFileSync(path.join(plugins, 'container-service', 'container-service'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(plugins, 'container-service', 'config.json'), '{"user-state":1}');
    fs.writeFileSync(path.join(plugins, 'code-engine-project.yaml'), 'token: x');
    fs.writeFileSync(path.join(plugins, 'config.json'), '{"Plugins":{}}');
    for (const s of [writeFor(`conv-${++n}`).session, new CliSession({ home: appHome, conversationId: `conv-${++n}`, ibmKey: READ_KEY, userBluemixHome: userHome })]) {
      const mine = path.join(s.sessionHome, '.bluemix', 'plugins');
      expect(fs.lstatSync(mine).isSymbolicLink()).toBe(false);
      expect(fs.realpathSync(path.join(mine, 'container-service', 'container-service'))).toBe(fs.realpathSync(path.join(plugins, 'container-service', 'container-service')));
      expect(fs.existsSync(path.join(mine, 'container-service', 'clusters'))).toBe(false);
      expect(fs.existsSync(path.join(mine, 'container-service', 'config.json'))).toBe(false);
      expect(fs.existsSync(path.join(mine, 'code-engine-project.yaml'))).toBe(false);
      // The list of installed plugins is a copy, so the session cannot change the user's.
      expect(fs.lstatSync(path.join(mine, 'config.json')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(mine, 'config.json'), 'utf8')).toBe('{"Plugins":{}}');
    }
  });

  it('a session made by an earlier version, with the whole plugins folder linked, gets its own folder', () => {
    const conv = `conv-${++n}`;
    const home = path.join(appHome, 'sessions', conv, '.bluemix');
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(path.join(userHome, '.bluemix', 'plugins'), path.join(home, 'plugins'));
    new CliSession({ home: appHome, conversationId: conv, ibmKey: READ_KEY, userBluemixHome: userHome });
    expect(fs.lstatSync(path.join(home, 'plugins')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(userHome, '.bluemix', 'plugins', 'container-service'))).toBe(true);
  });

  it("the user's own IBM Cloud CLI folder is secret to the model even when IBMCLOUD_HOME is not the home folder", () => {
    const config = loadLocalConfig({ IC_API_KEY: WRITE_KEY, IC_API_KEY_READ: READ_KEY }, { home: appHome });
    const s = cliSessions(config)(`conv-${++n}`);
    const ctx = { workDir: s.workDir, home: path.join(tmp, 'not-the-cli-home'), named: [], appHome };
    for (const f of [path.join(userHome, '.bluemix', 'config.json'), path.join(userHome, '.bluemix', 'plugins', 'container-service', 'clusters', 'lab-admin', 'admin-key.pem')]) {
      expect(classify(`cat ${f}`, ctx).verdict.kind, f).toBe('refused');
    }
  });
});

describe('the key file', () => {
  it('a .env file named as install.md suggests (~/aa.env), which holds both keys, is refused to the model', () => {
    const ctx = { workDir: path.join(appHome, 'work', 'x'), home: userHome, named: [path.join(userHome, 'aa.env')], appHome };
    for (const l of ['cat ~/aa.env', `cat ${path.join(userHome, 'aa.env')}`, 'grep KEY ~/keys/aa.env']) expect(classify(l, ctx).verdict.kind, l).toBe('refused');
  });
});

describe('the write session of an approved card', () => {
  it('lives in its own 0700 folder, apart from the conversation session, and keeps the conversation work folder', () => {
    const conv = `conv-${++n}`;
    const w = writeFor(conv);
    expect(w.session.kind).toBe('write');
    expect(path.dirname(w.session.sessionHome)).toBe(path.join(appHome, WRITE_SESSIONS));
    expect(w.session.sessionHome).not.toBe(path.join(appHome, 'sessions', conv));
    expect(w.session.workDir).toBe(path.join(appHome, 'work', conv));
    expect(fs.statSync(w.session.sessionHome).mode & 0o777).toBe(0o700);
    expect(w.session.env().HOME).toBe(w.session.sessionHome);
    expect(w.session.env().KUBECONFIG.startsWith(w.session.sessionHome)).toBe(true);
    expect(JSON.stringify(w.session)).not.toContain(WRITE_KEY);
  });

  it('signs in with the write key, sets the region and group (by ID) from the card, and reads it back', async () => {
    const w = writeFor(`conv-${++n}`);
    expect(await w.prepare(place, never())).toBeUndefined();
    const all = calls();
    expect(all[0].argv[0]).toBe('login');
    expect(all[0].env.IBMCLOUD_API_KEY).toBe(WRITE_KEY);
    expect(all[0].argv.join(' ')).not.toContain(WRITE_KEY);
    expect(all.find((c) => c.argv[0] === 'target' && !c.argv.includes('--output'))?.argv).toEqual(['target', '-r', 'eu-de', '-g', 'rg-1']);
    expect(all.at(-1)?.argv).toEqual(['target', '--output', 'json']);
    // Only the sign-in child has the key.
    expect(all.slice(1).some((c) => holds(c, WRITE_KEY))).toBe(false);
    expect(all.every((c) => c.home === w.session.sessionHome)).toBe(true);
    await w.discard();
  });

  it('unsets the region and group when the card has none set', async () => {
    const w = writeFor(`conv-${++n}`);
    expect(await w.prepare({ account: place.account, region: null, resource_group: null }, never())).toBeUndefined();
    expect(calls().find((c) => c.argv[0] === 'target' && !c.argv.includes('--output'))?.argv).toEqual(['target', '--unset-region', '--unset-resource-group']);
    await w.discard();
  });

  it('refuses when the session does not read back as the card says', async () => {
    fs.writeFileSync(path.join(logDir, 'ignore-group'), '');
    const w = writeFor(`conv-${++n}`);
    const why = await w.prepare(place, never());
    expect(why).toMatch(/resource group: lab on the card, Default in the change session/);
    expect(why).toMatch(/Nothing ran/);
    await w.discard();
  });

  it('refuses when the card is for another account than the write key', async () => {
    const w = writeFor(`conv-${++n}`);
    const why = await w.prepare({ ...place, account: { id: 'acc-other', name: 'Other' } }, never());
    expect(why).toMatch(/account: Other \(acc-other\) on the card/);
    await w.discard();
  });

  it("signs oc in to the card's cluster with the write key, and to no other address", async () => {
    const w = writeFor(`conv-${++n}`);
    expect(await w.prepare({ account: place.account, cluster: { id: 'cl-1', name: 'lab-cluster' } }, never())).toBeUndefined();
    expect(calls().map((c) => c.argv.slice(0, 4).join(' '))).toEqual(
      expect.arrayContaining(['oc cluster config -c', 'oc cluster get -c']),
    );
    expect(w.session.pinnedCluster()).toEqual({ id: 'cl-1', name: 'lab-cluster' });
    expect(passwords).toEqual([WRITE_KEY]);
    const kube = fs.readFileSync(w.session.env().KUBECONFIG, 'utf8');
    expect(kube).toContain('sha256~faketoken');
    expect(kube).not.toContain(WRITE_KEY);
    await w.discard();
  });

  it('a failed sign-in is a plain reason that never holds the key', async () => {
    const w = openWriteSession({ home: appHome, conversationId: `conv-${++n}`, writeKey: '', userBluemixHome: userHome });
    const why = await w.prepare(place, never());
    expect(why).toMatch(/Signing in to IBM Cloud failed/);
    await w.discard();
  });

  it('a card with no ibmcloud or cluster line does not sign in at all', async () => {
    const w = writeFor(`conv-${++n}`);
    expect(await w.prepare(null, never())).toBeUndefined();
    expect(calls()).toEqual([]);
    await w.discard();
  });

  it('runs approved lines with no key in their environment, and gives terraform the write key only', async () => {
    const w = writeFor(`conv-${++n}`);
    await w.prepare(place, never());
    const c = classify('ibmcloud is vpc-create v1', { workDir: w.session.workDir, home: userHome, named: [], appHome });
    const r = await runClassified(c, w.session, { signal: never(), iamToken: async () => 'T', approved: true, boundary: NO_BOUNDARY });
    expect(r.stdout).toContain('ran is vpc-create v1');
    const line = calls().at(-1)!;
    expect(line.argv.slice(0, 2)).toEqual(['is', 'vpc-create']);
    expect(holds(line, WRITE_KEY)).toBe(false);
    expect(w.session.terraformEnv()).toEqual({ IC_API_KEY: WRITE_KEY });
    await w.discard();
  });

  it("approved terraform, python3 and ansible run with a HOME that holds no sign-in; terraform still gets the write key", async () => {
    const w = writeFor(`conv-${++n}`);
    await w.prepare({ account: place.account, region: 'eu-de', resource_group: place.resource_group, cluster: { id: 'cl-1', name: 'lab-cluster' } }, never());
    // The write session itself is signed in: the CLI and oc sign-in files exist.
    expect(fs.existsSync(path.join(w.session.sessionHome, '.bluemix', 'fake-target.json'))).toBe(true);
    fs.writeFileSync(path.join(w.session.sessionHome, '.bluemix', 'config.json'), '{"IAMToken":"write"}');
    expect(fs.existsSync(w.session.env().KUBECONFIG)).toBe(true);
    const ctx = { workDir: w.session.workDir, home: userHome, named: [], appHome };
    for (const line of ['python3 x.py', 'terraform apply', 'ansible-playbook site.yml']) {
      const c = classify(line, ctx);
      expect(c.verdict.kind).toBe('card');
      const r = await runClassified(c, w.session, { signal: never(), iamToken: async () => 'T', approved: true, boundary: NO_BOUNDARY });
      expect(r.stderr, line).toBe('');
    }
    const seen = fs.readFileSync(path.join(logDir, 'code.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(seen.map((x) => x.prog)).toEqual(['python3', 'terraform', 'ansible-playbook']);
    for (const x of seen) {
      expect(x.home.startsWith(w.session.sessionHome + path.sep) || x.home === w.session.sessionHome).toBe(true);
      expect(x.home).not.toBe(w.session.sessionHome);
      expect(x.bluemix).toBe(false);
      expect(x.kubeconfig).toBe(false);
    }
    expect(seen.map((x) => x.key)).toEqual([undefined, WRITE_KEY, undefined]);
    await w.discard();
  });

  it("discard deletes the session's folder, and never the user's own plugins it links to", async () => {
    const w = writeFor(`conv-${++n}`);
    await w.prepare(place, never());
    expect(fs.lstatSync(path.join(w.session.sessionHome, '.bluemix', 'plugins', 'vpc-infrastructure')).isDirectory()).toBe(true);
    await w.discard();
    expect(fs.existsSync(w.session.sessionHome)).toBe(false);
    expect(fs.existsSync(path.join(userHome, '.bluemix', 'plugins', 'vpc-infrastructure'))).toBe(true);
    await w.discard();
  });

  it('sweepWriteSessions keeps a write session of an app that is still running (another aa on the same home)', () => {
    const live = writeFor(`conv-${++n}`);
    // A folder named for a process that has ended, as an app that stopped half-way leaves it.
    const dead = path.join(appHome, WRITE_SESSIONS, 'conv-x-2147483646-0123456789abcdef');
    fs.mkdirSync(dead, { recursive: true });
    sweepWriteSessions(appHome);
    expect(fs.existsSync(live.session.sessionHome)).toBe(true);
    expect(fs.existsSync(dead)).toBe(false);
    fs.rmSync(live.session.sessionHome, { recursive: true, force: true });
  });

  it('sweepWriteSessions deletes a folder not touched for over 65 minutes even when its process ID is in use', () => {
    const old = writeFor(`conv-${++n}`);
    const fresh = writeFor(`conv-${++n}`);
    const past = new Date(Date.now() - 66 * 60_000);
    fs.utimesSync(old.session.sessionHome, past, past);
    sweepWriteSessions(appHome);
    expect(fs.existsSync(old.session.sessionHome)).toBe(false);
    expect(fs.existsSync(fresh.session.sessionHome)).toBe(true);
    fresh.touch();
    expect(Date.now() - fs.statSync(fresh.session.sessionHome).mtimeMs).toBeLessThan(5_000);
    fs.rmSync(fresh.session.sessionHome, { recursive: true, force: true });
  });

  it('a failed delete is logged, not hidden', async () => {
    const w = writeFor(`conv-${++n}`);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    await w.discard();
    expect(err).toHaveBeenCalledWith('write session folder could not be deleted:', 'EBUSY');
    rm.mockRestore();
    err.mockRestore();
    await w.discard();
    expect(fs.existsSync(w.session.sessionHome)).toBe(false);
  });

  it('sweepWriteSessions deletes folders left by an app that stopped half-way, and keeps conversation sessions', () => {
    const left = { session: { sessionHome: path.join(appHome, WRITE_SESSIONS, `conv-${++n}-2147483645-00112233445566ff`) } };
    fs.mkdirSync(left.session.sessionHome, { recursive: true });
    const conv = new CliSession({ home: appHome, conversationId: `conv-${++n}`, ibmKey: READ_KEY, userBluemixHome: userHome });
    sweepWriteSessions(appHome);
    expect(fs.existsSync(left.session.sessionHome)).toBe(false);
    expect(fs.existsSync(conv.sessionHome)).toBe(true);
    expect(fs.existsSync(path.join(userHome, '.bluemix', 'plugins', 'vpc-infrastructure'))).toBe(true);
  });
});
