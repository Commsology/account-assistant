import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { spawn as realSpawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classify } from '../command/classify.js';
import { ACCEPT_ARGV, acceptLicence, isLicenceRefusal, licenceAccepted, licenceHome, seedRunHome, showLicence } from '../bob/licence.js';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  input = '';
  killed = false;
  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => (this.input += d.toString()));
  }
  kill(): boolean {
    this.killed = true;
    this.emit('close', null);
    return true;
  }
}

type Seen = { cmd: string; args: string[]; opts: { env: Record<string, string>; cwd?: string; stdio?: unknown }; child: FakeChild };

function fakeSpawn(script: (c: FakeChild, s: Seen) => void) {
  const seen: Seen[] = [];
  const spawnFn = ((cmd: string, args: string[], opts: Seen['opts']) => {
    const child = new FakeChild();
    const s = { cmd, args, opts, child };
    seen.push(s);
    setImmediate(() => script(child, s));
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
  return { spawnFn, seen };
}

const settingsOf = (home: string): string => join(home, '.bob', 'settings', 'settings.json');
function writeSettings(home: string, value: unknown): void {
  mkdirSync(join(home, '.bob', 'settings'), { recursive: true });
  writeFileSync(settingsOf(home), JSON.stringify(value));
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-licence-test-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('isLicenceRefusal', () => {
  it("matches Bob's start-up refusal", () => {
    expect(isLicenceRefusal('Error: A license agreement is required. Please accept the license terms before proceeding.\n')).toBe(true);
  });
  it('does not match other failures', () => {
    expect(isLicenceRefusal('Error: Bob API key is required.')).toBe(false);
    expect(isLicenceRefusal('')).toBe(false);
  });
});

describe('licenceHome', () => {
  it('is a folder under the app home that only the user can open', () => {
    const home = licenceHome(root);
    expect(home.startsWith(root)).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });
});

describe('licenceAccepted', () => {
  it("is true only when Bob's own settings in that home say the licence was accepted", () => {
    expect(licenceAccepted(root)).toBe(false);
    writeSettings(root, { licenseConsent: false });
    expect(licenceAccepted(root)).toBe(false);
    writeSettings(root, { licenseConsent: 'yes' });
    expect(licenceAccepted(root)).toBe(false);
    writeSettings(root, { licenseConsent: true });
    expect(licenceAccepted(root)).toBe(true);
  });
  it('is false for a settings file that is not JSON', () => {
    mkdirSync(join(root, '.bob', 'settings'), { recursive: true });
    writeFileSync(settingsOf(root), 'not json');
    expect(licenceAccepted(root)).toBe(false);
  });
});

describe('seedRunHome', () => {
  it("copies Bob's settings into a run's home only when the licence was accepted", () => {
    const lic = join(root, 'lic');
    const run = join(root, 'run');
    mkdirSync(run);
    seedRunHome(lic, run);
    expect(existsSync(settingsOf(run))).toBe(false);
    writeSettings(lic, { licenseConsent: false });
    seedRunHome(lic, run);
    expect(existsSync(settingsOf(run))).toBe(false);
    writeSettings(lic, { licenseConsent: true, other: 'kept out', token: 'not-copied' });
    seedRunHome(lic, run);
    expect(JSON.parse(readFileSync(settingsOf(run), 'utf8'))).toEqual({ licenseConsent: true });
  });
});

describe('showLicence', () => {
  it('runs bob --show-license with no key in the environment and returns the file paths', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => {
      c.stdout.end('License Files: \n* /opt/bob/ibm-licence/license.txt\n* /opt/bob/ibm-licence/notices.txt\n');
      c.emit('close', 0);
    });
    const files = await showLicence(spawnFn);
    expect(files).toEqual(['/opt/bob/ibm-licence/license.txt', '/opt/bob/ibm-licence/notices.txt']);
    expect(seen[0].cmd).toBe('bob');
    expect(seen[0].args).toEqual(['--show-license', '--prompt', 'show-license']);
    expect(Object.keys(seen[0].opts.env).sort()).toEqual(['HOME', 'PATH']);
  });
  it('runs in a fresh empty home, not the licence home, with no stdin, and removes that home after', async () => {
    let homeSeen = '';
    let wasEmpty = false;
    const { spawnFn, seen } = fakeSpawn((c, s) => {
      homeSeen = s.opts.env.HOME;
      wasEmpty = readdirSync(homeSeen).length === 0;
      c.emit('close', 0);
    });
    await showLicence(spawnFn);
    expect(homeSeen).not.toBe(root);
    expect(homeSeen.startsWith(root)).toBe(false);
    expect(wasEmpty).toBe(true);
    expect(seen[0].opts.cwd).toBe(homeSeen);
    expect((seen[0].opts.stdio as string[])[0]).toBe('ignore');
    expect(seen[0].child.input).toBe('');
    expect(existsSync(homeSeen)).toBe(false);
  });
  it('drops lines that are not absolute paths, and anything with control characters', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.stdout.end('* relative/x.txt\n* /ok.txt\n* /bad\u001b[31m.txt\nsomething else\n');
      c.emit('close', 0);
    });
    expect(await showLicence(spawnFn)).toEqual(['/ok.txt']);
  });
  it('returns no paths when bob cannot be started', async () => {
    const { spawnFn } = fakeSpawn((c) => c.emit('error', new Error('ENOENT')));
    expect(await showLicence(spawnFn)).toEqual([]);
  });
  it('stops bob after the time limit', async () => {
    const { spawnFn, seen } = fakeSpawn(() => undefined);
    expect(await showLicence(spawnFn, 20)).toEqual([]);
    expect(seen[0].child.killed).toBe(true);
  });
});

describe('the time limit', () => {
  it('stops the whole process group, so a process Bob started does not outlive it', async () => {
    const pidFile = join(root, 'grandchild.pid');
    let detached: unknown;
    const spawnFn = ((_cmd: string, _args: string[], opts: { env: Record<string, string>; cwd: string; stdio: import('node:child_process').StdioOptions; detached?: boolean }) => {
      detached = opts.detached;
      return realSpawn('/bin/sh', ['-c', `sleep 30 & echo $! > ${pidFile}; wait`], { ...opts, env: { PATH: process.env.PATH ?? '' } });
    }) as unknown as typeof import('node:child_process').spawn;
    const waitForPid = async (): Promise<number> => {
      for (let i = 0; i < 100; i++) {
        if (existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim()) return Number(readFileSync(pidFile, 'utf8'));
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('no grandchild');
    };
    const done = acceptLicence({ home: root, key: 'k', spawnFn, timeoutMs: 500 });
    const pid = await waitForPid();
    await done;
    expect(detached).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe('acceptLicence', () => {
  it('runs exactly the fixed accept argv, with only the Bob key, the licence home and PATH, and no stdin', async () => {
    const { spawnFn, seen } = fakeSpawn((c, s) => {
      writeSettings(s.opts.env.HOME, { licenseConsent: true });
      c.emit('close', 0);
    });
    const ok = await acceptLicence({ home: root, key: 'bob-key-SECRET', spawnFn });
    expect(ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].cmd).toBe('bob');
    expect(seen[0].args).toEqual([...ACCEPT_ARGV]);
    expect(seen[0].args.join(' ')).not.toContain('bob-key-SECRET');
    expect(Object.keys(seen[0].opts.env).sort()).toEqual(['BOB_API_KEY', 'HOME', 'PATH']);
    expect(seen[0].opts.env.BOB_API_KEY).toBe('bob-key-SECRET');
    expect(seen[0].opts.env.HOME).toBe(root);
    expect(seen[0].opts.cwd).toBe(root);
    expect(seen[0].opts.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });
  it('the fixed argv accepts and nothing else: no prompt, no run', () => {
    expect(ACCEPT_ARGV).toEqual(['acp', '--accept-license']);
  });
  it("reports false when Bob's settings do not show the licence as accepted afterwards", async () => {
    const { spawnFn } = fakeSpawn((c) => c.emit('close', 1));
    expect(await acceptLicence({ home: root, key: 'k', spawnFn })).toBe(false);
  });
  it('stops bob after the time limit and then reads what it saved', async () => {
    const { spawnFn, seen } = fakeSpawn((_c, s) => writeSettings(s.opts.env.HOME, { licenseConsent: true }));
    expect(await acceptLicence({ home: root, key: 'k', spawnFn, timeoutMs: 20 })).toBe(true);
    expect(seen[0].child.killed).toBe(true);
  });
});

describe("the model cannot write Bob's consent file", () => {
  // Bob's consent lives in <AA_HOME>/bob; a model command or an approved card that wrote it would accept the licence.
  const ctx = { workDir: '/h/.aa/work/c1', home: '/h', named: [] };
  it.each([
    'cp /h/.aa/work/c1/s.json /h/.aa/bob/.bob/settings/settings.json',
    'tee /h/.aa/bob/.bob/settings/settings.json',
    'cat /h/.aa/bob/.bob/settings/settings.json',
    'bob acp --accept-license',
    'bob --accept-license',
    '/opt/homebrew/bin/bob acp --accept-license',
    'sudo bob --accept-license',
    'xargs bob',
    'BOB acp --accept-license',
    'Bob --accept-license',
    '/usr/local/bin/BOB acp --accept-license',
    '/opt/homebrew/bin/Bob',
    'env BOB acp --accept-license',
    'ENV bob',
    'sudo Bob --accept-license',
    'SUDO bob --accept-license',
    'xargs BoB',
    'nohup BOB',
    'time bob',
    'command Bob',
    'exec bob',
    'Exec /x/BOB',
    'find . -exec bob acp --accept-license \\;',
    'find . -execdir Bob acp --accept-license \\;',
    'find . -ok BOB \\;',
    'find . -okdir /x/bob \\;',
    'FIND . -EXEC bob \\;',
    'find . -exec env bob acp --accept-license \\;',
    'find . -exec sudo bob acp --accept-license \\;',
    'find . -exec nohup Bob \\;',
    'find . -exec sh -c "bob acp --accept-license" \\;',
    "find . -execdir bash -c 'cd /tmp && BOB acp --accept-license' \\;",
    'find . -ok zsh -c "x; /usr/local/bin/bob" +',
    'find . -exec xargs -n1 bob \\;',
    'nice -n 5 Bob',
    'timeout 5 BOB',
    'caffeinate bob',
    'stdbuf -o0 bob',
  ])('refuses %s', (line) => {
    expect(classify(line, ctx).verdict.kind).toBe('refused');
  });
  it('still lets find look for a file named bob', () => {
    expect(classify('find /h/.aa/work/c1 -name bob', ctx).verdict.kind).not.toBe('refused');
  });
});
