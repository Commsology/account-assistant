import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { classify, type Classified } from '../command/classify.js';
import type { Stage } from '../command/parse.js';
import type { PathContext } from '../command/paths.js';
import { CliSession } from '../command/cliSession.js';
import { runClassified, runPipeline } from '../command/runner.js';

// A busy machine makes every spawn and every timed run slow, so no test in this file may rely on the 5 s default.
vi.setConfig({ testTimeout: 120_000 });

// Fake executables are node scripts (shebang = this node), so no shell adds PWD, SHLVL or _ to what they see.
// Each fake writes what it saw to LOG/<name>.jsonl; the path is written into the script, because children get a
// fixed environment.
const FAKE_KEY = 'fake-ibm-key-not-real-0000000000000000000000';
const FAKE_MODEL_KEY = 'fake-model-key-not-real';

let tmp: string;
let bin: string;
let logDir: string;
let appHome: string;
let userHome: string;
let outside: string;
let oldPath: string | undefined;
const savedEnv: Record<string, string | undefined> = {};
const MODEL_KEYS = ['IC_API_KEY', 'IBMCLOUD_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'BOB_API_KEY'];

function fake(name: string, body: string): void {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!${process.execPath}\nconst fs = require('node:fs');\nconst LOG = ${JSON.stringify(logDir)};\n` +
    `const log = (o) => fs.appendFileSync(LOG + '/${name}.jsonl', JSON.stringify(o) + '\\n');\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

function logOf(name: string): Record<string, unknown>[] {
  const file = path.join(logDir, `${name}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const never = () => new AbortController().signal;
const stage = (...argv: string[]): Stage => ({ argv, redirects: [] });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number, ms = 30_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !alive(pid);
}

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-runner-')));
  bin = path.join(tmp, 'bin');
  logDir = path.join(tmp, 'log');
  appHome = path.join(tmp, 'app');
  userHome = path.join(tmp, 'user');
  outside = path.join(tmp, 'outside');
  for (const d of [bin, logDir, appHome, userHome, outside]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(userHome, '.bluemix', 'plugins', 'vpc-infrastructure'), { recursive: true });
  fs.writeFileSync(path.join(userHome, '.bluemix', 'config.json'), '{"user":"own settings"}');
  fs.mkdirSync(path.join(userHome, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(userHome, '.ssh', 'id_rsa'), 'not a real key');
  fs.writeFileSync(path.join(outside, 'notes.txt'), 'outside text');

  fake('fakeprint', `process.stdout.write('a\\nb\\nax\\n');`);
  fake('fakeargs', `log(process.argv.slice(2)); process.stdout.write(JSON.stringify(process.argv.slice(2)));`);
  fake('fakeslowchange', `process.stdout.write('started\\n');
    setTimeout(() => fs.writeFileSync(LOG + '/finished', 'yes'), 300);`);
  fake('fakeenv', `process.stdout.write(JSON.stringify(process.env));`);
  fake('fakeboth', `process.stdout.write('out\\n'); process.stderr.write('err\\n');`);
  fake('fakebig', `const chunk = 'x'.repeat(1024 * 1024); let n = 0;
    const go = () => { while (n < 5) { n++; if (!process.stdout.write(chunk)) { process.stdout.once('drain', go); return; } } };
    go();`);
  // Prints the session key with one stray byte or character inside it (review 4).
  fake('fakekeyleak', `const k = ${JSON.stringify(FAKE_KEY)};
    process.stdout.write(Buffer.concat([Buffer.from('a ' + k.slice(0, 10)), Buffer.from([0xff]), Buffer.from(k.slice(10) + '\\n')]));
    process.stdout.write('b ' + k.slice(0, 10) + '\\r' + k.slice(10) + '\\n');
    process.stdout.write('c ' + k.slice(0, 10) + '\\u200b' + k.slice(10) + '\\n');`);
  // Pads to just under the 2 MB buffer cap, then prints the key across the cut (review 5).
  // Pads with 2-byte characters to 20 bytes before the end of what the runner keeps (2 MB + 64 KiB), then the key
  // (re-review S1). A byte count and a character count differ here.
  fake('fakekeycutwide', `const keep = 2 * 1024 * 1024 + 64 * 1024;
    process.stdout.write('\\u00e9'.repeat((keep - 20) / 2) + ${JSON.stringify(FAKE_KEY)} + '\\n' + 'z'.repeat(1000));`);
  // Many whole keys (each removed, so the checked text shrinks far below the cap), then a key cut at the end.
  fake('fakekeycutshrink', `const keep = 2 * 1024 * 1024 + 64 * 1024; const k = ${JSON.stringify(FAKE_KEY)};
    const n = Math.floor((keep - 20) / (k.length + 1)); let body = (k + '\\n').repeat(n);
    body += 'p'.repeat(keep - 20 - body.length);
    process.stdout.write(body + k + '\\n' + 'z'.repeat(1000));`);
  fake('fakekeycut', `process.stdout.write('p'.repeat(2 * 1024 * 1024 - 20) + ${JSON.stringify(FAKE_KEY)} + '\\n');`);
  // An earlier stage that leaves a background grandchild holding the pipe (review 6).
  fs.writeFileSync(path.join(bin, 'fakebg'), '#!/bin/sh\n(sleep 300; echo late) &\necho early\n');
  fs.chmodSync(path.join(bin, 'fakebg'), 0o755);
  fake('fakebytes', `process.stdout.write(Buffer.from([0x61, 0xff, 0xfe, 0x62]));
    process.stdout.write('\\x1b[31mred\\x1b[0m\\n');`);
  // A shell script, so it starts fast enough for the 200 ms limit.
  fs.writeFileSync(path.join(bin, 'fakesleep'), `#!/bin/sh\nsleep 30 &\necho $! > '${logDir}/grandchild.pid'\nwait\n`);
  fs.chmodSync(path.join(bin, 'fakesleep'), 0o755);
  fake('ibmcloud', `const argv = process.argv.slice(2);
    const key = process.env.IBMCLOUD_API_KEY;
    log({ argv, hasKey: key !== undefined, keyInArgv: key !== undefined && argv.some((a) => a.includes(key)), home: process.env.IBMCLOUD_HOME });
    if (argv[0] === 'login') process.exit(0);
    const counter = LOG + '/expire-count';
    if (fs.existsSync(counter) && Number(fs.readFileSync(counter, 'utf8')) > 0) {
      fs.writeFileSync(counter, String(Number(fs.readFileSync(counter, 'utf8')) - 1));
      process.stdout.write('FAILED\\nThe session has expired. Log in again.\\n');
      process.exit(1);
    }
    if (argv[0] === 'oc' && argv[1] === 'cluster' && argv[2] === 'config') {
      process.stdout.write('OK\\nThe configuration for ' + argv[4] + ' was downloaded successfully.\\nAdded context to the current kubeconfig file.\\n');
      process.exit(0);
    }
    if (argv[0] === 'oc' && argv[1] === 'cluster' && argv[2] === 'get') {
      process.stdout.write(JSON.stringify({ masterURL: 'https://c1-e.eu-de.containers.cloud.ibm.com:30000' }));
      process.exit(0);
    }
    fs.mkdirSync(process.env.IBMCLOUD_HOME + '/.bluemix', { recursive: true });
    fs.writeFileSync(process.env.IBMCLOUD_HOME + '/.bluemix/config.json', '{"session":"written"}');
    process.stdout.write('Listing VPCs...\\nvpc-one\\n');`);
  fake('curl', `const argv = process.argv.slice(2);
    const i = argv.indexOf('-H');
    const file = i >= 0 && argv[i + 1].startsWith('@') ? argv[i + 1].slice(1) : null;
    log({ argv, file, contents: file ? fs.readFileSync(file, 'utf8') : null });
    const echo = argv.some((a) => a.includes('echo=1'));
    process.stdout.write(echo ? JSON.stringify({ seen: (file ? fs.readFileSync(file, 'utf8') : '').replace('Authorization: Bearer ', '') }) : '{"vpcs":[]}');`);
  fake('terraform', `log({ argv: process.argv.slice(2), hasKey: process.env.IC_API_KEY !== undefined });
    process.stdout.write('Terraform v1.9.0\\n');`);
  fake('ssh', `log(process.argv.slice(2)); process.stdout.write('Filesystem Size\\n');`);
  fake('python3', `log(process.argv.slice(2)); process.stdout.write('{}');`);

  oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  for (const k of [...MODEL_KEYS, 'SSH_AUTH_SOCK', 'SECRET_THING']) savedEnv[k] = process.env[k];
  for (const k of MODEL_KEYS) process.env[k] = FAKE_MODEL_KEY;
  process.env.SSH_AUTH_SOCK = '/tmp/fake-agent.sock';
  process.env.SECRET_THING = 'should not pass';
});

afterAll(() => {
  process.env.PATH = oldPath;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
let session: CliSession;
let clock: number;
beforeEach(() => {
  for (const f of fs.readdirSync(logDir)) fs.rmSync(path.join(logDir, f));
  clock = 1_000_000;
  session = new CliSession({ home: appHome, conversationId: `c${++n}`, ibmKey: FAKE_KEY, userBluemixHome: userHome, now: () => clock });
});

const ctxFor = (s: CliSession, named: string[] = []): PathContext => ({ workDir: s.workDir, home: userHome, named, appHome });
const sorted = (line: string, s = session, named: string[] = []): Classified => classify(line, ctxFor(s, named));
const NO_BOUNDARY = () => ({ wrap: (argv: string[]) => argv });
// Issue 218: an approved line runs only in a write session, which shares the conversation's work folder.
const writeOf = (s: CliSession): CliSession =>
  new CliSession({ home: appHome, conversationId: path.basename(s.workDir), ibmKey: FAKE_KEY, userBluemixHome: userHome, now: () => clock, kind: 'write', sessionHome: path.join(appHome, 'write-sessions', `${path.basename(s.workDir)}-t`), boundary: NO_BOUNDARY });
// The fakes log to a folder outside the session, which the keychain boundary (issue 275) would not let them write;
// these tests are about keys, files and output, so approved lines here run with no boundary. command-boundary.test.ts
// tests the boundary itself.
const run = (c: Classified, approved = false) =>
  runClassified(c, approved ? writeOf(session) : session, { signal: never(), iamToken: async () => 'T', approved, boundary: NO_BOUNDARY });

describe('runPipeline', () => {
  it('pipes stages without a shell', async () => {
    const r = await runPipeline([stage('fakeprint'), stage('grep', 'x')], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r.stdout).toBe('ax\n');
    expect(r.exitCode).toBe(0);
  });

  it('an argument with ; arrives as one word', async () => {
    await runPipeline([stage('fakeargs', 'a;b')], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(logOf('fakeargs')).toEqual([['a;b']]);
  });

  // The brief says 200 ms. macOS scans a script the first time it runs, which can take longer than that, so the
  // grandchild may not exist yet at 200 ms; 1.5 s keeps the test about the kill, not about start-up time.
  it('kills the whole group on timeout', async () => {
    const t0 = Date.now();
    const r = await runPipeline([stage('fakesleep')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 1500 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(Date.now() - t0).toBeLessThan(30_000);
    const pid = Number(fs.readFileSync(path.join(logDir, 'grandchild.pid'), 'utf8'));
    expect(await gone(pid)).toBe(true);
  }, 120_000);

  it('with a grace period, a time-out asks the program to stop first, so it can save its state', async () => {
    fake('fakegraceful', `const stop = (sig) => { process.stdout.write('saving state after ' + sig + '\\n'); setTimeout(() => process.exit(1), 300); };
process.on('SIGINT', () => stop('SIGINT')); process.on('SIGTERM', () => stop('SIGTERM'));
process.stdout.write('started\\n'); setInterval(() => {}, 1000);`);
    const t0 = Date.now();
    const r = await runPipeline([stage('fakegraceful')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 6000, graceMs: 60_000 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(r.stdout).toContain('saving state after SIGINT');
    expect(Date.now() - t0).toBeLessThan(40_000); // well before the 60 s grace period ends
  }, 120_000);

  it('a program that ignores the stop request is killed when the grace period ends', async () => {
    fake('fakestubborn', `process.on('SIGINT', () => {}); process.on('SIGTERM', () => {}); process.stdout.write('started\\n'); setInterval(() => {}, 1000);`);
    const t0 = Date.now();
    const r = await runPipeline([stage('fakestubborn')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 6000, graceMs: 3000 });
    const took = Date.now() - t0;
    expect(r.timedOut).toBe(true);
    expect(took).toBeGreaterThanOrEqual(8900);
    expect(took).toBeLessThan(60_000);
  }, 120_000);

  it('abort kills the pipeline', async () => {
    const ac = new AbortController();
    const pidFile = path.join(logDir, 'grandchild.pid');
    const poll = setInterval(() => {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '') {
        clearInterval(poll);
        ac.abort();
      }
    }, 20);
    const r = await runPipeline([stage('fakesleep'), stage('grep', 'x')], { cwd: session.workDir, env: session.env(), signal: ac.signal });
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBeNull();
    const pid = Number(fs.readFileSync(path.join(logDir, 'grandchild.pid'), 'utf8'));
    expect(await gone(pid)).toBe(true);
  });

  it('an aborted signal runs nothing', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await runPipeline([stage('fakeargs', 'x')], { cwd: session.workDir, env: session.env(), signal: ac.signal });
    expect(r.exitCode).toBeNull();
    expect(logOf('fakeargs')).toEqual([]);
  });

  it('first stage gets no stdin', async () => {
    const t0 = Date.now();
    const r = await runPipeline([stage('cat')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 60_000 });
    expect(r).toMatchObject({ exitCode: 0, stdout: '', timedOut: false });
    expect(Date.now() - t0).toBeLessThan(30_000);
  }, 120_000);

  it('stops the earlier stages when the last one ends', async () => {
    const t0 = Date.now();
    const r = await runPipeline([stage('yes'), stage('head', '-1')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 60_000 });
    expect(r).toMatchObject({ exitCode: 0, stdout: 'y\n', timedOut: false });
    expect(Date.now() - t0).toBeLessThan(30_000);
  }, 120_000);

  it('an earlier stage may finish after the last stage ends (a change is never cut short)', async () => {
    const marker = path.join(logDir, 'finished');
    const r = await runPipeline([stage('fakeslowchange'), stage('head', '-1')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 10_000 });
    expect(r.stdout).toBe('started\n');
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('caps buffered output', async () => {
    const r = await runPipeline([stage('fakebig')], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(2_097_152);
    expect(r.exitCode).toBe(0);
  });

  it('decodes invalid UTF-8 with the replacement character (P17)', async () => {
    const r = await runPipeline([stage('fakebytes')], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r.stdout.startsWith('a\uFFFD\uFFFDb')).toBe(true);
  });

  it('a missing program is a result, not a hang', async () => {
    const r = await runPipeline([stage('no-such-program-aa')], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r.exitCode).toBe(127);
    expect(r.stderr).toMatch(/not found/);
  });

  it('applies redirects in the order written', async () => {
    const both: Stage = { argv: ['fakeboth'], redirects: [{ fd: 1, op: '>', target: 'both.txt' }, { fd: 2, op: 'merge' }] };
    const r1 = await runPipeline([both], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r1.stdout + r1.stderr).toBe('');
    expect(fs.readFileSync(path.join(session.workDir, 'both.txt'), 'utf8').split('\n').sort()).toEqual(['', 'err', 'out']);

    const swapped: Stage = { argv: ['fakeboth'], redirects: [{ fd: 2, op: 'merge' }, { fd: 1, op: '>', target: 'only.txt' }] };
    const r2 = await runPipeline([swapped], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r2.stdout).toBe('err\n');
    expect(r2.stderr).toBe('');
    expect(fs.readFileSync(path.join(session.workDir, 'only.txt'), 'utf8')).toBe('out\n');
  });

  it('>> appends and 2>/dev/null drops stderr', async () => {
    const app: Stage = { argv: ['fakeprint'], redirects: [{ fd: 1, op: '>>', target: 'app.txt' }] };
    await runPipeline([app], { cwd: session.workDir, env: session.env(), signal: never() });
    await runPipeline([app], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(fs.readFileSync(path.join(session.workDir, 'app.txt'), 'utf8')).toBe('a\nb\nax\na\nb\nax\n');
    const quiet: Stage = { argv: ['fakeboth'], redirects: [{ fd: 2, op: '>', target: '/dev/null' }] };
    const r = await runPipeline([quiet], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r).toMatchObject({ stdout: 'out\n', stderr: '' });
  });

  it('a merged stderr in the middle of a pipe goes to the next stage', async () => {
    const first: Stage = { argv: ['fakeboth'], redirects: [{ fd: 2, op: 'merge' }] };
    const r = await runPipeline([first, stage('grep', 'err')], { cwd: session.workDir, env: session.env(), signal: never() });
    expect(r.stdout).toBe('err\n');
  });

  it('a redirect through a symlink out of the work folder is refused at run time', async () => {
    fs.symlinkSync(outside, path.join(session.workDir, 'out'));
    fs.symlinkSync(path.join(outside, 'new.txt'), path.join(session.workDir, 'dangling.txt'));
    for (const target of ['out/x.txt', 'dangling.txt', '../escape.txt']) {
      const st: Stage = { argv: ['fakeprint'], redirects: [{ fd: 1, op: '>', target }] };
      const r = await runPipeline([st], { cwd: session.workDir, env: session.env(), signal: never() });
      expect(r.exitCode, target).toBeNull();
      expect(r.stderr).toMatch(/outside the work folder/);
    }
    expect(fs.existsSync(path.join(outside, 'x.txt'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'app', 'work', 'escape.txt'))).toBe(false);
  });
});

describe('CliSession', () => {
  it('children see only the fixed environment', async () => {
    const r = await runPipeline([stage('fakeenv')], { cwd: session.workDir, env: session.env(), signal: never() });
    const env = JSON.parse(r.stdout) as Record<string, string>;
    // macOS adds __CF_USER_TEXT_ENCODING to every process it starts; it is not from the app.
    expect(Object.keys(env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort()).toEqual(
      ['HOME', 'IBMCLOUD_COLOR', 'IBMCLOUD_HOME', 'IBMCLOUD_VERSION_CHECK', 'KUBECONFIG', 'LANG', 'NO_COLOR', 'PATH', 'SSH_AUTH_SOCK', 'TERM', 'TMPDIR'].sort(),
    );
    for (const k of MODEL_KEYS) expect(env[k]).toBeUndefined();
    expect(r.stdout).not.toContain(FAKE_KEY);
    expect(r.stdout).not.toContain(FAKE_MODEL_KEY);
    const home = path.join(appHome, 'sessions', `c${n}`);
    expect(env.HOME).toBe(home);
    expect(env.IBMCLOUD_HOME).toBe(home);
    expect(env.KUBECONFIG.startsWith(home + '/')).toBe(true);
    expect(env.TMPDIR.startsWith(home)).toBe(true);
    expect(env).toMatchObject({ TERM: 'dumb', NO_COLOR: '1', IBMCLOUD_COLOR: 'false', IBMCLOUD_VERSION_CHECK: 'false', SSH_AUTH_SOCK: '/tmp/fake-agent.sock' });
    expect(session.workDir).toBe(path.join(appHome, 'work', `c${n}`));
  });

  it('refuses a conversation id that is not a plain name', () => {
    for (const id of ['../x', 'a/b', '', '.', '..']) {
      expect(() => new CliSession({ home: appHome, conversationId: id, ibmKey: FAKE_KEY, userBluemixHome: userHome })).toThrow();
    }
  });

  it('never shows the key', () => {
    expect(JSON.stringify(session)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(session.env())).not.toContain(FAKE_KEY);
  });

  it('logs in once with the key in env, never argv', async () => {
    expect((await run(sorted('ibmcloud is vpcs'))).stdout).toContain('vpc-one');
    await run(sorted('ibmcloud resource groups'));
    const calls = logOf('ibmcloud');
    const logins = calls.filter((c) => (c.argv as string[])[0] === 'login');
    expect(logins).toHaveLength(1);
    expect(logins[0]).toMatchObject({ hasKey: true, keyInArgv: false });
    expect(logins[0].argv).toEqual(['login', '-a', 'https://cloud.ibm.com', '--no-region', '-q']);
    const others = calls.filter((c) => (c.argv as string[])[0] !== 'login');
    expect(others).toHaveLength(2);
    for (const o of others) expect(o.hasKey).toBe(false);
  });

  it('two commands at once log in once', async () => {
    await Promise.all([run(sorted('ibmcloud is vpcs')), run(sorted('ibmcloud resource groups'))]);
    expect(logOf('ibmcloud').filter((c) => (c.argv as string[])[0] === 'login')).toHaveLength(1);
  });

  it('a line without ibmcloud does not log in', async () => {
    fs.writeFileSync(path.join(session.workDir, 'a.txt'), 'x\n');
    await run(sorted('cat a.txt | grep x'));
    expect(logOf('ibmcloud')).toEqual([]);
  });

  it('logs in again after 50 minutes', async () => {
    await run(sorted('ibmcloud is vpcs'));
    clock += 49 * 60_000;
    await run(sorted('ibmcloud is vpcs'));
    expect(logOf('ibmcloud').filter((c) => (c.argv as string[])[0] === 'login')).toHaveLength(1);
    clock += 2 * 60_000;
    await run(sorted('ibmcloud is vpcs'));
    expect(logOf('ibmcloud').filter((c) => (c.argv as string[])[0] === 'login')).toHaveLength(2);
  });

  it('retries a read once on session expired, never a change', async () => {
    fs.writeFileSync(path.join(logDir, 'expire-count'), '1');
    const r = await run(sorted('ibmcloud is vpcs'));
    expect(r.stdout).toContain('vpc-one');
    let calls = logOf('ibmcloud');
    expect(calls.filter((c) => (c.argv as string[])[0] === 'login')).toHaveLength(2);
    expect(calls.filter((c) => (c.argv as string[])[0] !== 'login')).toHaveLength(2);

    fs.writeFileSync(path.join(logDir, 'expire-count'), '5');
    const r2 = await run(sorted('ibmcloud is vpcs'));
    expect(r2.stdout).toMatch(/session has expired/);
    calls = logOf('ibmcloud');
    expect(calls.filter((c) => (c.argv as string[])[0] !== 'login')).toHaveLength(4);

    for (const f of fs.readdirSync(logDir)) fs.rmSync(path.join(logDir, f));
    fs.writeFileSync(path.join(logDir, 'expire-count'), '1');
    const change = sorted('ibmcloud is vpc-create v1');
    expect(change.verdict.kind).toBe('card');
    const r3 = await run(change, true);
    expect(r3.stdout).toMatch(/session has expired/);
    expect(logOf('ibmcloud').filter((c) => (c.argv as string[])[0] !== 'login')).toHaveLength(1);
  });

  it("links the user's plugins and leaves the user's own CLI home untouched", async () => {
    const cfg = path.join(userHome, '.bluemix', 'config.json');
    const before = { text: fs.readFileSync(cfg, 'utf8'), mtime: fs.statSync(cfg).mtimeMs };
    await run(sorted('ibmcloud is vpcs'));
    expect(fs.readFileSync(cfg, 'utf8')).toBe(before.text);
    expect(fs.statSync(cfg).mtimeMs).toBe(before.mtime);
    const home = path.join(appHome, 'sessions', `c${n}`);
    // Issue 218 review L5: a plugins folder of the session's own, with each plugin's files linked.
    expect(fs.lstatSync(path.join(home, '.bluemix', 'plugins')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(home, '.bluemix', 'plugins', 'vpc-infrastructure'))).toBe(true);
    expect(fs.readFileSync(path.join(home, '.bluemix', 'config.json'), 'utf8')).toBe('{"session":"written"}');
    expect(logOf('ibmcloud').every((c) => c.home === home)).toBe(true);
  });

  it('curl gets the token as a header file that is deleted', async () => {
    const c = sorted("curl -s 'https://eu-de.iaas.cloud.ibm.com/v1/vpcs?version=2024-01-01&generation=2'");
    expect(c.curlAuth).toBe(true);
    await run(c);
    const [call] = logOf('curl');
    const argv = call.argv as string[];
    expect(argv[0]).toBe('-H');
    expect(argv[1]).toBe(`@${call.file}`);
    expect(call.contents).toBe('Authorization: Bearer T');
    expect((call.file as string).startsWith(path.join(appHome, 'sessions'))).toBe(true);
    expect(fs.existsSync(call.file as string)).toBe(false);
  });

  it('curl without curlAuth gets no token', async () => {
    const c = sorted('curl -s https://example.com/x');
    expect(c.curlAuth).toBe(false);
    await run(c, true);
    expect((logOf('curl')[0].argv as string[]).includes('-H')).toBe(false);
  });

  it('a curl read of public GitHub source gets no token', async () => {
    const c = sorted('curl -s https://raw.githubusercontent.com/IBM-Cloud/terraform-ibm-vpc/main/main.tf');
    expect(c.verdict.kind).toBe('read');
    expect(c.curlAuth).toBe(false);
    await run(c);
    const argv = logOf('curl')[0].argv as string[];
    expect(argv.includes('-H')).toBe(false);
    expect(argv.some((a) => a.startsWith('@'))).toBe(false);
  });

  it('withCurlAuth refuses a token with a line break', async () => {
    await expect(session.withCurlAuth('T\nX-Evil: 1')).rejects.toThrow();
  });

  it('cluster sign-in output is replaced', async () => {
    const c = sorted('ibmcloud oc cluster config -c example-prod-eude');
    expect(c.signInCluster).toBe('example-prod-eude');
    const r = await run(c);
    expect(r.stdout).toBe('Signed in to cluster example-prod-eude.');
    expect(r.stderr).toBe('');
  });

  it('terraform gets IC_API_KEY only when approved', async () => {
    await run(sorted('terraform version'));
    const plan = sorted('terraform plan | fakeenv');
    expect(plan.verdict.kind).toBe('card');
    const r = await run(plan, true);
    expect(logOf('terraform').map((c) => c.hasKey)).toEqual([false, true]);
    expect(r.stdout).not.toContain('IC_API_KEY');
    expect(r.stdout).not.toContain(FAKE_KEY);
  });
});

describe('review round 1', () => {
  const home = () => userHome;
  beforeEach(() => {
    fs.mkdirSync(path.join(userHome, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(userHome, '.aws', 'credentials'), 'AWSCRED-PROBE-CONTENT');
    fs.mkdirSync(path.join(userHome, 'Documents'), { recursive: true });
    fs.writeFileSync(path.join(session.workDir, 'a.txt'), 'pwn\n');
  });
  afterAll(() => {
    for (const f of ['.zshrc', '.profile', path.join('.ssh', 'authorized_keys')]) fs.rmSync(path.join(userHome, f), { force: true });
  });

  it('.. after a folder link cannot read a secret (critical 1)', async () => {
    fs.symlinkSync(path.join(home(), '.ssh'), path.join(session.workDir, 'd'));
    for (const line of ['cat d/../.aws/credentials', 'head -c 100 d/../.aws/credentials', 'grep -h . d/../.aws/credentials']) {
      const c = sorted(line);
      expect(c.verdict.kind, line).toBe('read');
      for (const approved of [false, true]) {
        const r = await run(c, approved);
        expect(r.stdout, line).not.toContain('AWSCRED');
        expect(r.exitCode, line).toBeNull();
      }
    }
  });

  it('.. after a folder link cannot read a file outside the work folder (critical 1)', async () => {
    fs.mkdirSync(path.join(session.workDir, 'sub'));
    fs.symlinkSync(outside, path.join(session.workDir, 'sub', 'o'));
    const c = sorted('cat sub/o/../outside/notes.txt');
    expect(c.verdict.kind).toBe('read');
    const r = await run(c);
    expect(r.stdout).not.toContain('outside text');
    expect(r.exitCode).toBeNull();
  });

  it('.. after a folder link cannot write the home folder, with tee, sort -o or a redirect (critical 1)', async () => {
    fs.symlinkSync(path.join(home(), 'Documents'), path.join(session.workDir, 'docs'));
    for (const line of [
      'cat a.txt | tee docs/../.ssh/authorized_keys',
      'cat a.txt | tee -a docs/../.zshrc',
      'sort -o docs/../.profile a.txt',
      'cat a.txt > docs/../.zshrc',
    ]) {
      const c = sorted(line);
      expect(c.verdict.kind, line).toBe('read');
      const r = await run(c);
      expect(r.exitCode, line).toBeNull();
    }
    expect(fs.existsSync(path.join(home(), '.ssh', 'authorized_keys'))).toBe(false);
    expect(fs.existsSync(path.join(home(), '.zshrc'))).toBe(false);
    expect(fs.existsSync(path.join(home(), '.profile'))).toBe(false);
  });

  it('a redirect follows the folder link the way the program would, never a different file', async () => {
    fs.mkdirSync(path.join(session.workDir, 'deep', 'er'), { recursive: true });
    fs.symlinkSync(path.join(session.workDir, 'deep', 'er'), path.join(session.workDir, 'l'));
    const r = await run(sorted('cat a.txt > l/../x.txt'));
    expect(r.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(session.workDir, 'deep', 'x.txt'), 'utf8')).toBe('pwn\n');
    expect(fs.existsSync(path.join(session.workDir, 'x.txt'))).toBe(false);
  });

  it('terraform gets no key on a read, even with approved set (important 2)', async () => {
    await run(sorted('terraform version'), true);
    expect(logOf('terraform').map((c) => c.hasKey)).toEqual([false]);
  });

  it('an approved card that writes outside the work folder runs (important 3)', async () => {
    const target = path.join(outside, 'approved-write.txt');
    const c = sorted(`cat a.txt > ${target}`);
    expect(c.verdict.kind).toBe('card');
    const r = await run(c, true);
    expect(r.exitCode).toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe('pwn\n');
    const up = sorted('cat a.txt > ../up-approved.txt');
    expect((await run(up, true)).exitCode).toBe(0);
    expect(fs.existsSync(path.join(appHome, 'work', 'up-approved.txt'))).toBe(true);
  });

  it('an approved card still never writes a secret, through a link or not', async () => {
    fs.symlinkSync(path.join(home(), 'Documents'), path.join(session.workDir, 'docs2'));
    const c = sorted('fakeprint > docs2/../.ssh/authorized_keys');
    expect(c.verdict.kind).toBe('card');
    const r = await run(c, true);
    expect(r.exitCode).toBeNull();
    expect(r.stderr).toMatch(/secret/);
    expect(sorted(`fakeprint > ${path.join(home(), '.ssh', 'authorized_keys')}`).verdict.kind).toBe('refused');
    expect(fs.existsSync(path.join(home(), '.ssh', 'authorized_keys'))).toBe(false);
  });

  it('a stray byte or character inside the key does not let it through (important 4)', async () => {
    const r = await run(sorted('fakekeyleak'), true);
    expect(r.stdout).not.toContain(FAKE_KEY.slice(0, 10));
    expect(r.stdout).not.toContain(FAKE_KEY.slice(11));
    expect(r.stdout).toMatch(/^a .*\nb .*\nc /);
  });

  it('a key across the 2 MB cut leaves no part of it (minor 5)', async () => {
    const r = await run(sorted('fakekeycut'), true);
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(2_097_152);
    expect(r.stdout).not.toContain(FAKE_KEY.slice(0, 8));
  });

  it('a key across the cut after multi-byte characters leaves no part of it (re-review S1)', async () => {
    const r = await run(sorted('fakekeycutwide'), true);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.stdout)).toBeLessThanOrEqual(2_097_152);
    expect(r.stdout).not.toContain(FAKE_KEY.slice(0, 8));
    expect(r.stdout.startsWith('\u00e9\u00e9')).toBe(true);
  });

  it('a key cut at the end of the buffer leaves no part even when the check shrinks the text (re-review S1)', async () => {
    const r = await run(sorted('fakekeycutshrink'), true);
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThan(2_097_152);
    expect(r.stdout).not.toContain(FAKE_KEY.slice(0, 8));
  });

  // The work folder is <tmp>/app/work/cN, so ../../../user/.aws is the fake ~/.aws.
  const LINK = 'ln -s ../../../user/.aws l';
  const linkLines = [
    `${LINK} | cat - l/credentials`,
    'cat - l/credentials | ln -s ../../../user/.aws l',
    'mkdir -p a | ln -s ../../../../user/.aws a/l | cat - a/l/credentials',
    `${LINK} | tail -n +1 - l/credentials`,
    `${LINK} | grep -h . - l/credentials`,
    `${LINK} | awk '{print}' - l/credentials`,
    `${LINK} | sed -n p - l/credentials`,
    `${LINK} | od -c - l/credentials`,
    `${LINK} | strings - l/credentials`,
    `${LINK} | base64 -i l/credentials`,
    `${LINK} | cp l/credentials out.txt`,
    `${LINK} | xargs cat l/credentials`,
    "python3 -I -c 'import os; os.symlink(\"../../../user/.aws\", \"l\")' | cat - l/credentials",
  ];

  it.each(linkLines)('a link made by another stage of the same approved line is never followed (rereview 2): %s', async (line) => {
    const c = sorted(line);
    if (c.verdict.kind === 'refused') return;
    expect(c.verdict.kind, line).toBe('card');
    const r = await run(c, true);
    expect(r.exitCode, line).toBeNull();
    expect(r.stdout, line).not.toContain('AWSCRED');
    expect(r.stdout, line).not.toContain('QVdTQ1JFRC1QUk9CRS1DT05URU5U');
    expect(r.stderr, line).toMatch(/create or change links|could not be checked/);
    expect(fs.existsSync(path.join(session.workDir, 'l')), line).toBe(false);
    expect(fs.existsSync(path.join(session.workDir, 'out.txt')), line).toBe(false);
  });

  it('a path that exists now is not trusted when another stage could swap it for a link (finding A)', async () => {
    fs.mkdirSync(path.join(session.workDir, 'real'));
    fs.writeFileSync(path.join(session.workDir, 'real', 'credentials'), 'harmless');
    fs.symlinkSync('real', path.join(session.workDir, 'l'));
    const c = sorted('ln -sfn ../../../user/.aws l | cat - l/credentials');
    expect(c.verdict.kind).toBe('card');
    const r = await run(c, true);
    expect(r.exitCode).toBeNull();
    expect(r.stdout).not.toContain('AWSCRED');
    expect(fs.readlinkSync(path.join(session.workDir, 'l'))).toBe('real');
  });

  it.each([
    'oc image extract quay.io/x/y:1 --path /:x | cat - x/credentials',
    'kubectl cp ns/pod:/tmp x | cat - x/credentials',
    'oc adm release extract --to=x | cat - x/credentials',
    'ssh -o LocalCommand=true host1 df | cat - x/credentials',
  ])('cluster and ssh commands that are not reads count as link makers (finding B): %s', async (line) => {
    const c = sorted(line);
    if (c.verdict.kind === 'refused') return;
    expect(c.stageKinds[0], line).not.toBe('read');
    const r = await run(c, true);
    expect(r.exitCode, line).toBeNull();
    expect(r.stderr, line).toMatch(/create or change links/);
  });

  it('lines whose other stages are reads, or whose files are only redirects, still run', async () => {
    const r = await run(sorted('cat a.txt | tee new-out.txt'), true);
    expect(r.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(session.workDir, 'new-out.txt'), 'utf8')).toBe('pwn\n');
    const r2 = await run(sorted('fakeprint | grep x > fresh.txt'), true);
    expect(r2.exitCode).toBe(0);
    const r3 = await run(sorted('ibmcloud is vpc-create v1 > created.json'), true);
    expect(r3.exitCode).toBe(0);
  });

  it('a line where another stage could make links and this stage names a file does not run, even a harmless one', async () => {
    const c = sorted('ln -s a.txt b | cat a.txt');
    expect(c.verdict.kind).toBe('card');
    const r = await run(c, true);
    expect(r.exitCode).toBeNull();
    expect(r.stderr).toMatch(/create or change links/);
  });

  it('a ~ word is checked in the form the program receives as well (re-review S2)', async () => {
    // A card passes ~/… to the program as written, so the program opens <work>/~/…; that form is checked too.
    fs.mkdirSync(path.join(session.workDir, '~'));
    fs.symlinkSync(path.join(home(), '.aws', 'credentials'), path.join(session.workDir, '~', 'creds'));
    const c = sorted('fakeargs ~/creds');
    expect(c.verdict.kind).toBe('card');
    const r = await run(c, true);
    expect(r.exitCode).toBeNull();
    expect(logOf('fakeargs')).toEqual([]);
    // ~user is a plain name without a shell, both in the check and in the run.
    fs.mkdirSync(path.join(session.workDir, '~root'));
    fs.symlinkSync(path.join(home(), '.ssh'), path.join(session.workDir, '~root', '.ssh'));
    const root = sorted('cat ~root/.ssh/id_rsa');
    if (root.verdict.kind !== 'refused') {
      const r2 = await run(root, true);
      expect(r2.stdout).not.toContain('not a real key');
      expect(r2.exitCode).toBeNull();
    }
    // cat ~ and cat ~/ read the home folder: a card, and the program gets the expanded home.
    for (const line of ['cat ~', 'cat ~/']) {
      const k = sorted(line);
      expect(k.verdict.kind, line).toBe('card');
      const r3 = await run(k, true);
      expect(r3.stderr, line).toMatch(/directory/i);
    }
  });

  it("a background grandchild of an earlier stage does not hold the line to the time limit (minor 6)", async () => {
    const limit = 60_000;
    const t0 = Date.now();
    const r = await runPipeline([stage('fakebg'), stage('head', '-1')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: limit });
    expect(r).toMatchObject({ stdout: 'early\n', timedOut: false, exitCode: 0 });
    // Under 90% of the limit, so the line is not held to the limit. The limit is long, so a busy machine, or macOS
    // scanning a new script on its first run, cannot use it up; the background program sleeps for 300 s.
    expect(Date.now() - t0).toBeLessThan(limit * 0.9);
  }, 120_000);

  it('a leftover background program still starting its own children when the line ends is always stopped', async () => {
    // A program forked at the moment the group is signalled is missed by that signal on macOS, so it must be sent
    // again until the group is empty. This one is still starting background programs when head ends the line.
    fs.writeFileSync(path.join(bin, 'fakeforking'), `#!/bin/sh\necho $$ > '${logDir}/forking.pgid'\n(for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do sleep 300 & done) &\necho early\n`);
    fs.chmodSync(path.join(bin, 'fakeforking'), 0o755);
    const groupLeft = () => {
      try {
        process.kill(-Number(fs.readFileSync(path.join(logDir, 'forking.pgid'), 'utf8')), 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      for (let n = 0; n < 10; n++) {
        const r = await runPipeline([stage('fakeforking'), stage('head', '-1')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 15_000 });
        expect(r).toMatchObject({ stdout: 'early\n', timedOut: false, exitCode: 0 });
        expect(groupLeft()).toBe(false);
      }
    } finally {
      try {
        process.kill(-Number(fs.readFileSync(path.join(logDir, 'forking.pgid'), 'utf8')), 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }, 300_000);

  it('a spawn that throws part way leaves nothing running (minor 7)', async () => {
    const r = await runPipeline([stage('fakesleep'), stage('grep', 'a\0b')], { cwd: session.workDir, env: session.env(), signal: never(), timeoutMs: 8000 });
    expect(r.exitCode).toBeNull();
    expect(r.stderr).toMatch(/could not start/);
    await new Promise((res) => setTimeout(res, 500));
    const pidFile = path.join(logDir, 'grandchild.pid');
    if (fs.existsSync(pidFile)) expect(await gone(Number(fs.readFileSync(pidFile, 'utf8')))).toBe(true);
  });

  it("the user's IAM token is an exact value for a curl run (minor 9)", async () => {
    const c = sorted("curl -s 'https://eu-de.iaas.cloud.ibm.com/v1/vpcs?version=2024-01-01&generation=2&echo=1'");
    expect(c.curlAuth).toBe(true);
    const r = await runClassified(c, session, { signal: never(), iamToken: async () => 'opaque-token-value-1234567', approved: false });
    expect(r.stdout).not.toContain('opaque-token-value');
  });

  it('PATH drops empty and relative entries (minor 11)', () => {
    const before = process.env.PATH;
    process.env.PATH = `${bin}::.:bin:/usr/bin:`;
    try {
      expect(session.env().PATH).toBe(`${bin}:/usr/bin`);
    } finally {
      process.env.PATH = before;
    }
  });
});

describe('runClassified', () => {
  it('runs a card only when approved and never a refused line', async () => {
    await expect(run(sorted('ibmcloud is vpc-create v1'))).rejects.toThrow(/approv/);
    await expect(run(sorted('printenv'), true)).rejects.toThrow(/refused/);
    expect(logOf('ibmcloud')).toEqual([]);
  });

  it('ssh runs from the sorted ssh stage with -- and one quoted remote command', async () => {
    const c = sorted('ssh host1 df -h');
    expect(c.verdict.kind).toBe('read');
    await run(c);
    expect(logOf('ssh')[0]).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '--', 'host1', c.ssh[0].remote]);
  });

  it('python3 runs isolated', async () => {
    fs.writeFileSync(path.join(session.workDir, 'x.json'), '{}');
    await run(sorted('python3 -m json.tool x.json'));
    expect(logOf('python3')[0]).toEqual(['-I', '-m', 'json.tool', 'x.json']);
  });

  it('output goes through the output check', async () => {
    const c = sorted('fakebytes');
    const r = await run(c, true);
    expect(r.stdout).not.toContain('\x1b');
    expect(r.stdout).toContain('\uFFFD');
    expect(r.stdout).toContain('red');
  });

  it('a read through a symlink out of the work folder does not run', async () => {
    fs.symlinkSync(path.join(outside, 'notes.txt'), path.join(session.workDir, 'link.txt'));
    const c = sorted('cat link.txt');
    expect(c.verdict.kind).toBe('read');
    const r = await run(c);
    expect(r.exitCode).toBeNull();
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/symbolic link|outside/i);
  });

  it('a symlink to a secret never runs, even approved', async () => {
    fs.symlinkSync(path.join(userHome, '.ssh', 'id_rsa'), path.join(session.workDir, 'k.txt'));
    const r = await run(sorted('cat k.txt'), true);
    expect(r.exitCode).toBeNull();
    expect(r.stdout).not.toContain('not a real key');
  });

  it('a named file under ~/ is read from the user home; other ~ words stay as written', async () => {
    const named = path.join(userHome, 'inv.csv');
    fs.writeFileSync(named, 'row1\n');
    const c = sorted('cat ~/inv.csv', session, [named]);
    expect(c.verdict.kind).toBe('read');
    const r = await run(c);
    expect(r.stdout).toBe('row1\n');
    await run(sorted("fakeargs '~/inv.csv-pattern'"), true);
    expect(logOf('fakeargs')).toEqual([['~/inv.csv-pattern']]);
  });
});

describe('classify records its path checks for the run-time re-check', () => {
  it('a line sorted for another work folder does not run', async () => {
    const other = new CliSession({ home: appHome, conversationId: 'other', ibmKey: FAKE_KEY, userBluemixHome: userHome });
    const r = await runClassified(sorted('fakeargs x', other), writeOf(session), { signal: never(), iamToken: async () => 'T', approved: true, boundary: NO_BOUNDARY });
    expect(r.stderr).toMatch(/another work folder/);
    expect(logOf('fakeargs')).toEqual([]);
  });

  it('lists each checked word with its mode and outcome', () => {
    const c = sorted('cat a.txt > out.txt');
    expect(c.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 0, raw: 'a.txt', mode: 'read', outcome: 'ok' }),
        expect.objectContaining({ stage: 0, raw: 'out.txt', mode: 'write', outcome: 'ok' }),
      ]),
    );
  });
});
