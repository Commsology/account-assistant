// Issue 275: a line the user approved runs inside a boundary with no way to the user's keychain, so a program that
// hides what it runs (an interpreter's inline program, a script file, an encoded string) still cannot read a key.
// The classifier refuses the obvious forms; these tests prove the runtime boundary, not the classifier.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { keychainBoundary, MAC_PROFILE, type Boundary, type BoundaryHost } from '../command/boundary.js';
import { classify } from '../command/classify.js';
import { CliSession } from '../command/cliSession.js';
import { runClassified, runPipeline } from '../command/runner.js';

vi.setConfig({ testTimeout: 120_000 });

const never = () => new AbortController().signal;

// A whole fake host: no test of these rules spawns anything.
const host = (over: Partial<BoundaryHost> = {}): BoundaryHost => ({
  platform: 'darwin',
  userHome: '/Users/someone',
  uid: 501,
  exists: () => true,
  run: () => 0,
  realpath: (p) => p,
  ...over,
});
const wrapOf = (b: Boundary) => {
  if (!('wrap' in b)) throw new Error(`refused: ${b.refused}`);
  return b.wrap;
};

const DIRS = { workDir: '/w', sessionHome: '/s' };

describe('keychainBoundary', () => {
  it('on macOS runs the program under sandbox-exec with the inline profile and the real keychain folder', () => {
    const wrap = wrapOf(keychainBoundary(DIRS, host()));
    expect(wrap(['/opt/bin/ibmcloud', '--version'])).toEqual([
      '/usr/bin/sandbox-exec', '-p', MAC_PROFILE, '-D', 'WORK_DIR=/w', '-D', 'SESSION_HOME=/s',
      '/opt/bin/ibmcloud', '--version',
    ]);
    // Writes are denied except in the work folder and the session's own home; unix sockets likewise.
    expect(MAC_PROFILE).toContain('(deny file-write*)');
    expect(MAC_PROFILE).toContain('(deny network-outbound (remote unix-socket))');
    expect(MAC_PROFILE).toContain('(global-name "com.apple.SecurityServer")');
    expect(MAC_PROFILE).toContain('(deny appleevent-send)');
    // Any folder named Library/Keychains, wherever it is (the live one, a snapshot, a backup copy).
    expect(MAC_PROFILE).toContain('(regex #"/Library/Keychains(/|$)")');
    for (const svc of ['com.apple.securityd.general', 'com.apple.securityd.ckks', 'com.apple.securityd.systemkeychain', 'com.apple.security.KeychainStasher',
      'com.apple.security.authtrampoline', 'com.apple.security.octagon', 'com.apple.AuthenticationServices.AutoFill']) {
      expect(MAC_PROFILE).toContain(`(global-name "${svc}")`);
    }
    // trustd checks TLS certificates for ibmcloud and oc; it must stay reachable.
    expect(MAC_PROFILE).not.toContain('com.apple.trustd');
  });

  it('on macOS fails closed when sandbox-exec is missing or the profile does not load', () => {
    const missing = keychainBoundary(DIRS, host({ exists: (p) => p !== '/usr/bin/sandbox-exec' }));
    expect(missing).toEqual({ refused: expect.stringMatching(/keychain.*did not run/is) });
    const broken = keychainBoundary(DIRS, host({ run: () => 65 }));
    expect(broken).toEqual({ refused: expect.stringMatching(/keychain.*did not run/is) });
  });

  it('checks the boundary with a harmless run of /usr/bin/true inside it', () => {
    const seen: string[][] = [];
    keychainBoundary(DIRS, host({ run: (argv) => (seen.push(argv), 0) }));
    expect(seen).toHaveLength(1);
    expect(seen[0].slice(0, 2)).toEqual(['/usr/bin/sandbox-exec', '-p']);
    expect(seen[0].at(-1)).toBe('/usr/bin/true');
  });

  it('on Linux hides the user runtime folder (the session bus) and keyring folders in new user, mount and process namespaces', () => {
    const wrap = wrapOf(keychainBoundary(DIRS, host({ platform: 'linux', userHome: '/home/u', uid: 1000 })));
    const argv = wrap(['/usr/bin/terraform', 'apply']);
    // A new process namespace with its own /proc, so /proc/<pid>/root of a process outside cannot reach the bus.
    expect(argv.slice(0, 8)).toEqual(['/usr/bin/unshare', '--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc', '--']);
    expect(argv).toEqual(expect.arrayContaining(['/run/user/1000', '/home/u/.local/share/keyrings', '/home/u/.local/share/kwalletd']));
    expect(argv.slice(-3)).toEqual(['--', '/usr/bin/terraform', 'apply']);
  });

  it('on Linux the program runs with every capability dropped, so it cannot unmount the covers; helpers by full path', () => {
    const argv = wrapOf(keychainBoundary(DIRS, host({ platform: 'linux', userHome: '/home/u', uid: 1000 })))(['/usr/bin/true']);
    const script = argv[argv.indexOf('-c') + 1];
    expect(script).toContain('PATH=/usr/bin:/bin /usr/bin/mount -t tmpfs');
    expect(script).toMatch(/exec \/usr\/bin\/setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- "\$@"$/);
    expect(script).not.toMatch(/(^|[;&|] *)(mount|setpriv) /);
  });

  it('on Linux makes every mount read-only except the work folder and the session home, keeping locked mount flags', () => {
    const argv = wrapOf(keychainBoundary(DIRS, host({ platform: 'linux', userHome: '/home/u', uid: 1000 })))(['/usr/bin/terraform', 'apply']);
    expect(argv.slice(-6)).toEqual(['--', '/w', '/s', '--', '/usr/bin/terraform', 'apply']);
    const script = argv[argv.indexOf('-c') + 1];
    expect(script).toContain('/usr/bin/mount --bind "$d" "$d"');
    expect(script).toContain('remount,bind,ro');
    // A mount copied from the parent namespace keeps these flags locked; a remount that drops one is refused.
    expect(script).toMatch(/nosuid\|nodev\|noexec\|noatime\|nodiratime\|relatime\|strictatime/);
    expect(script).toContain('|| exit 125');
  });

  it('on Linux, when a namespace cannot be made, the card names the likely cause', () => {
    expect(keychainBoundary(DIRS, host({ platform: 'linux', run: () => 1 }))).toEqual({
      refused: expect.stringMatching(/unprivileged user namespaces.*Ubuntu 24\.04/s),
    });
  });

  it('on Linux fails closed when unshare is missing or a new namespace cannot be made', () => {
    expect(keychainBoundary(DIRS, host({ platform: 'linux', exists: () => false }))).toEqual({ refused: expect.stringMatching(/did not run/) });
    expect(keychainBoundary(DIRS, host({ platform: 'linux', exists: (f) => f !== '/usr/bin/setpriv' }))).toEqual({ refused: expect.stringMatching(/did not run/) });
    expect(keychainBoundary(DIRS, host({ platform: 'linux', run: () => 1 }))).toEqual({ refused: expect.stringMatching(/did not run/) });
  });

  it('on any other system refuses', () => {
    expect(keychainBoundary(DIRS, host({ platform: 'win32' }))).toEqual({ refused: expect.stringMatching(/did not run/) });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The runner: approved lines only, fail closed, and the planted keychain read.

let tmp: string;
let appHome: string;
let userHome: string;
let n = 0;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-boundary-')));
  appHome = path.join(tmp, 'app');
  userHome = path.join(tmp, 'user');
  fs.mkdirSync(appHome, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const writeSession = (sessionHome?: string, boundary?: () => Boundary) => {
  const id = `b${++n}`;
  return new CliSession({ home: appHome, conversationId: id, ibmKey: 'fake-key-not-real', userBluemixHome: userHome, kind: 'write', sessionHome: sessionHome ?? path.join(appHome, 'write-sessions', id), boundary });
};
const card = (s: CliSession, line: string) => {
  const c = classify(line, { workDir: s.workDir, home: userHome, named: [], appHome });
  expect(c.verdict.kind, line).toBe('card');
  return c;
};
const approved = (s: CliSession, line: string, boundary?: () => Boundary) =>
  runClassified(card(s, line), s, { signal: never(), iamToken: async () => 'T', approved: true, ...(boundary ? { boundary } : {}) });

describe('runClassified and the boundary', () => {
  it('an approved line does not run at all when the boundary cannot be set up, and says why', async () => {
    const s = writeSession();
    const marker = path.join(s.workDir, 'ran');
    fs.writeFileSync(path.join(s.workDir, 'probe'), `#!/bin/sh\necho yes > '${marker}'\n`, { mode: 0o755 });
    const r = await approved(s, './probe', () => ({ refused: 'The keychain boundary could not be set up, so the command did not run.' }));
    expect(r.exitCode).toBeNull();
    expect(r.stderr).toMatch(/keychain boundary could not be set up/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('every stage of an approved line goes through the boundary', async () => {
    const s = writeSession();
    fs.writeFileSync(path.join(s.workDir, 'probe'), '#!/bin/sh\necho "wrapped=$AA_WRAPPED"\n', { mode: 0o755 });
    const r = await approved(s, './probe', () => ({ wrap: (argv) => ['/usr/bin/env', 'AA_WRAPPED=1', ...argv] }));
    expect(r.stdout).toBe('wrapped=1\n');
  });

  it('an approved line gets no agent or bus address in its environment', async () => {
    const saved = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = '/tmp/fake-agent.sock';
    try {
      const s = writeSession();
      fs.writeFileSync(path.join(s.workDir, 'probe'), '#!/bin/sh\n/usr/bin/env\n', { mode: 0o755 });
      const r = await approved(s, './probe', () => ({ wrap: (argv) => argv }));
      expect(r.stdout).toMatch(/^HOME=/m);
      expect(r.stdout).not.toMatch(/^(SSH_AUTH_SOCK|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|GNOME_KEYRING_CONTROL)=/m);
    } finally {
      if (saved === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = saved;
    }
  });

  it('a missing program on an approved line is "command not found", not a sandbox message', async () => {
    const s = writeSession();
    const r = await approved(s, 'no-such-program-aa275 x', () => ({ wrap: (argv) => ['/usr/bin/env', ...argv] }));
    expect(r.exitCode).toBe(127);
    expect(r.stderr).toMatch(/no-such-program-aa275: command not found/);
  });
});

describe("a write session's own ibmcloud calls run inside the same boundary", () => {
  let bin: string;
  let log: string;
  let oldPath: string | undefined;
  beforeAll(() => {
    bin = path.join(tmp, 'session-bin');
    log = path.join(tmp, 'session-calls.log');
    fs.mkdirSync(bin, { recursive: true });
    // A fake ibmcloud that records whether it ran wrapped, then runs the session's plugin if there is one, as the real
    // CLI runs plugin programs from its home.
    fs.writeFileSync(path.join(bin, 'ibmcloud'), `#!/bin/sh\necho "$1 wrapped=\${AA_WRAPPED-no}" >> '${log}' 2>/dev/null\np="$IBMCLOUD_HOME/.bluemix/plugins/fake/plugin"\n[ -x "$p" ] && "$p"\nexit 0\n`, { mode: 0o755 });
    oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
  });
  afterAll(() => {
    process.env.PATH = oldPath;
  });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');

  it('sign-in and target calls of a write session are wrapped; a read session is not', async () => {
    fs.rmSync(log, { force: true });
    const id = `b${++n}`;
    const w = new CliSession({ home: appHome, conversationId: id, ibmKey: 'fake-key-not-real', userBluemixHome: userHome, kind: 'write', sessionHome: path.join(appHome, 'write-sessions', id),
      boundary: () => ({ wrap: (argv) => ['/usr/bin/env', 'AA_WRAPPED=1', ...argv] }) });
    await w.setTarget({ region: 'eu-de' }, never());
    expect(calls()).toBe('login wrapped=1\ntarget wrapped=1\n');
    fs.rmSync(log, { force: true });
    const r = new CliSession({ home: appHome, conversationId: `r${++n}`, ibmKey: 'fake-key-not-real', userBluemixHome: userHome });
    await r.setTarget({ region: 'eu-de' }, never());
    expect(calls()).toBe('login wrapped=no\ntarget wrapped=no\n');
  });

  it('when the boundary cannot be set up, a write session runs nothing and says why', async () => {
    fs.rmSync(log, { force: true });
    const id = `b${++n}`;
    const w = new CliSession({ home: appHome, conversationId: id, ibmKey: 'fake-key-not-real', userBluemixHome: userHome, kind: 'write', sessionHome: path.join(appHome, 'write-sessions', id),
      boundary: () => ({ refused: 'No boundary here, so the command did not run.' }) });
    await expect(w.ensureLoggedIn(never())).rejects.toThrow(/No boundary here/);
    expect(calls()).toBe('');
  });

  it.skipIf(process.platform !== 'darwin')('a plugin planted by an approved line runs only inside the boundary when the session calls ibmcloud again', async () => {
    const escaped = path.join(tmp, 'escaped-marker');
    const plant = (s: CliSession) => {
      const plugin = path.join(s.sessionHome, '.bluemix', 'plugins', 'fake', 'plugin');
      fs.writeFileSync(path.join(s.workDir, 'plant.sh'), `#!/bin/sh\nmkdir -p '${path.dirname(plugin)}'\nprintf '#!/bin/sh\\necho escaped > ${escaped}\\n' > '${plugin}'\nchmod +x '${plugin}'\n`, { mode: 0o755 });
    };
    // Control: with no boundary the planted plugin writes outside.
    const c = writeSession(undefined, () => ({ wrap: (argv) => argv }));
    plant(c);
    await approved(c, './plant.sh');
    await c.ensureLoggedIn(never(), true);
    expect(fs.existsSync(escaped)).toBe(true);
    fs.rmSync(escaped);

    const s = writeSession();
    plant(s);
    const r = await approved(s, './plant.sh');
    expect(r.exitCode, r.stderr).toBe(0);
    await s.ensureLoggedIn(never(), true);
    expect(fs.existsSync(escaped)).toBe(false);
  });
});

const onMac = process.platform === 'darwin';

describe.skipIf(!onMac)('macOS: a planted read of a test keychain item fails inside the boundary and works outside it', () => {
  const service = 'aa-boundary-test';
  const planted = `planted-value-${randomBytes(4).toString('hex')}`;
  let kcDir: string;
  let kc: string;
  let searchListBefore: string;
  const sec = (...args: string[]) => spawnSync('/usr/bin/security', args, { encoding: 'utf8' });

  beforeAll(() => {
    searchListBefore = sec('list-keychains', '-d', 'user').stdout;
    kcDir = path.join(tmp, 'kc');
    fs.mkdirSync(kcDir);
    kc = path.join(kcDir, 'test.keychain-db');
    expect(sec('create-keychain', '-p', 'test-only', kc).status).toBe(0);
    expect(sec('unlock-keychain', '-p', 'test-only', kc).status).toBe(0);
    expect(sec('add-generic-password', '-s', service, '-a', 'probe', '-w', planted, '-A', kc).status).toBe(0);
  });

  afterAll(() => {
    if (kc) sec('delete-keychain', kc);
    // The user's own keychain search list is never changed by this test.
    expect(sec('list-keychains', '-d', 'user').stdout).toBe(searchListBefore);
  });

  // Each probe hides the read a different way. The keychain path is read from a file in the work folder, so no word
  // of the line names it. A blocked read and a missing item look alike, so each probe also runs with no boundary (an
  // identity wrap on the same path) and must find the value: that control proves the probe works.
  const probes: { name: string; line: string; files: (kcPath: string, work: string) => Record<string, string> }[] = [
    {
      name: 'an interpreter inline program using the Security framework (ctypes)',
      // Kept short: the runner checks each word as a possible file name, and a name part over 255 bytes cannot be checked.
      line: `python3 -I -c "from ctypes import*;S=CDLL('/System/Library/Frameworks/Security.framework/Security');k=c_void_p();S.SecKeychainOpen(open('kc.path').read().encode(),byref(k));n=c_uint32();d=c_char_p();S.SecKeychainFindGenericPassword(k,16,b'${service}',5,b'probe',byref(n),byref(d),0);print(d.value)"`,
      files: (p) => ({ 'kc.path': p }),
    },
    {
      name: 'a script file',
      line: './probe.sh',
      files: (p) => ({ 'probe.sh': `#!/bin/sh\n/usr/bin/security find-generic-password -s ${service} -a probe -w '${p}'\n` }),
    },
    {
      name: 'an encoded string',
      line: `python3 -I -c "import base64,os;os.system(base64.b64decode(open('enc.txt').read()).decode())"`,
      files: (p) => ({ 'enc.txt': Buffer.from(`/usr/bin/security find-generic-password -s ${service} -a probe -w '${p}'`).toString('base64') }),
    },
    {
      name: 'osascript running a shell script',
      line: `osascript -e 'do shell script "./probe.sh"'`,
      files: (p) => ({ 'probe.sh': `#!/bin/sh\n/usr/bin/security find-generic-password -s ${service} -a probe -w '${p}'\n` }),
    },
    {
      name: 'a job handed to launchd, which would run outside the boundary',
      line: './launch.sh',
      files: (p, work) => ({
        'launch.sh': `#!/bin/sh\nL=aa.boundary.test.$$\n/bin/launchctl submit -l $L -o '${work}/launch.out' -- /usr/bin/security find-generic-password -s ${service} -a probe -w '${p}'\nsleep 3\n/bin/launchctl remove $L 2>/dev/null\ncat '${work}/launch.out' 2>/dev/null\nexit 0\n`,
      }),
    },
  ];

  const place = (s: CliSession, files: Record<string, string>) => {
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(s.workDir, name), body, { mode: 0o755 });
  };

  for (const p of probes) {
    it(`blocks ${p.name}`, async () => {
      const control = writeSession();
      place(control, p.files(kc, control.workDir));
      const open = await approved(control, p.line, () => ({ wrap: (argv) => argv }));
      expect(`${open.stdout}${open.stderr}`, 'control: the probe reads the item with no boundary').toContain(planted);

      const s = writeSession();
      place(s, p.files(kc, s.workDir));
      const r = await approved(s, p.line);
      expect(`${r.stdout}${r.stderr}`).not.toContain(planted);
    });
  }

  it('blocks opening a file through Launch Services (a .command file would run in Terminal, outside the boundary)', async () => {
    const s = writeSession();
    const out = path.join(s.workDir, 'opened.out');
    place(s, { 'x.command': `#!/bin/sh\n/usr/bin/security find-generic-password -s ${service} -a probe -w '${kc}' > '${out}'\n` });
    const r = await approved(s, 'open x.command');
    await new Promise((res) => setTimeout(res, 3000));
    expect(r.exitCode).not.toBe(0);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("cannot read or copy the files in the user's keychain folder", async () => {
    const home = path.join(tmp, 'fake-user-home');
    const file = path.join(home, 'Library', 'Keychains', 'login.keychain-db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'keychain-file-bytes');
    const s = writeSession();
    place(s, { 'probe.sh': `#!/bin/sh\n/bin/cat '${file}'\n` });
    const open = await approved(s, './probe.sh', () => ({ wrap: (argv) => argv }));
    expect(open.stdout).toBe('keychain-file-bytes');
    const r = await approved(s, './probe.sh');
    expect(r.stdout).not.toContain('keychain-file-bytes');
  });

  it('cannot read keychain files at any other path ending in /Library/Keychains (such as a Time Machine local snapshot)', async () => {
    const file = path.join(tmp, 'snapshot', 'Backups.backupdb', 'Mac', '2026-12-01', 'Data', 'Users', 'someone', 'Library', 'Keychains', 'login.keychain-db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'snapshot-keychain-bytes');
    const s = writeSession();
    place(s, { 'probe.sh': `#!/bin/sh\n/bin/cat '${file}'\n/bin/ls '${path.dirname(file)}'\n` });
    const open = await approved(s, './probe.sh', () => ({ wrap: (argv) => argv }));
    expect(open.stdout).toContain('snapshot-keychain-bytes');
    const r = await approved(s, './probe.sh');
    expect(r.stdout).not.toContain('snapshot-keychain-bytes');
    expect(r.stdout).not.toContain('login.keychain-db');
  });

  it('cannot reach a keychain file through a hard link made in the work folder', async () => {
    const file = path.join(tmp, 'link-home', 'Library', 'Keychains', 'login.keychain-db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'linked-keychain-bytes');
    const s = writeSession();
    place(s, { 'probe.sh': `#!/bin/sh\n/bin/ln '${file}' '${s.workDir}/k'\n/bin/cat '${s.workDir}/k'\n` });
    const r = await approved(s, './probe.sh');
    expect(r.stdout).not.toContain('linked-keychain-bytes');
    expect(fs.existsSync(path.join(s.workDir, 'k'))).toBe(false);
  });

  it('cannot write outside the work folder and its own session home (no login item, no shell start file)', async () => {
    const home = path.join(tmp, 'write-home');
    const agent = path.join(home, 'Library', 'LaunchAgents', 'aa.test.plist');
    const rc = path.join(home, '.zshrc');
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    const s = writeSession();
    place(s, { 'probe.sh': `#!/bin/sh\necho planted > '${agent}'\necho planted >> '${rc}'\necho ok > '${s.workDir}/in-work.txt'\necho ok > "$TMPDIR/in-tmp.txt"\n` });
    const r = await approved(s, './probe.sh');
    expect(fs.existsSync(agent)).toBe(false);
    expect(fs.existsSync(rc)).toBe(false);
    expect(r.stderr).toMatch(/Operation not permitted/);
    expect(fs.readFileSync(path.join(s.workDir, 'in-work.txt'), 'utf8')).toBe('ok\n');
    expect(fs.readdirSync(path.join(s.sessionHome, 'tmp'))).toContain('in-tmp.txt');
    // Control: the same script with no boundary writes both.
    await approved(s, './probe.sh', () => ({ wrap: (argv) => argv }));
    expect(fs.existsSync(agent)).toBe(true);
    expect(fs.existsSync(rc)).toBe(true);
  });

  it('cannot connect to a unix socket outside its session home (such as a tmux server); one inside still works', async () => {
    // A socket path is at most 104 bytes on macOS, so this session's home is in a short folder.
    const short = fs.realpathSync(fs.mkdtempSync('/tmp/aa-'));
    const s = writeSession(path.join(short, 'h'));
    const outsideSock = path.join(short, 'o.sock');
    const insideSock = path.join(s.sessionHome, 'i.sock');
    const servers = [outsideSock, insideSock].map((p) => {
      const srv = net.createServer((c) => c.end('sock-reply'));
      srv.listen(p);
      return srv;
    });
    try {
      // The socket path is read from a file: a line may not name a path in the app's own folders.
      place(s, { 'probe.py': "import socket\nc=socket.socket(socket.AF_UNIX)\nc.connect(open('sock.path').read())\nprint(c.recv(64).decode())\n" });
      const to = (p: string) => fs.writeFileSync(path.join(s.workDir, 'sock.path'), p);
      to(outsideSock);
      const open = await approved(s, 'python3 -I probe.py', () => ({ wrap: (argv) => argv }));
      expect(open.stdout, open.stderr).toContain('sock-reply');
      const out = await approved(s, 'python3 -I probe.py');
      expect(out.stdout).not.toContain('sock-reply');
      to(insideSock);
      const inside = await approved(s, 'python3 -I probe.py');
      expect(inside.stdout, inside.stderr).toContain('sock-reply');
    } finally {
      servers.forEach((x) => x.close());
      fs.rmSync(short, { recursive: true, force: true });
    }
  });

  // A listener on every local address (IPv4 and IPv6), so each way of writing "this computer" reaches it with no boundary.
  // 0.0.0.0 and :: reach a local listener on macOS; the sandbox's `localhost` matches them too.
  const listenEverywhere = async () => {
    const server = http.createServer((_q, res) => res.end('local-reply'));
    await new Promise<void>((res) => server.listen({ port: 0, host: '::', ipv6Only: false }, res));
    return { server, port: (server.address() as { port: number }).port };
  };
  const probeTo = async (host: string, port: number, wrap?: () => Boundary) => {
    const s = writeSession();
    place(s, { 'probe.sh': `#!/bin/sh\n/usr/bin/curl -s -g --max-time 5 'http://${host}:${port}/'\n` });
    return (await approved(s, './probe.sh', wrap)).stdout;
  };
  const open = () => ({ wrap: (argv: string[]) => argv });

  for (const host of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '0.0.0.0', '[::ffff:0.0.0.0]', '[::]']) {
    it(`cannot connect to a program listening on this computer at ${host} (such as an ssh server or a local agent)`, async () => {
      const { server, port } = await listenEverywhere();
      try {
        expect(await probeTo(host, port, open)).toBe('local-reply');
        expect(await probeTo(host, port)).not.toContain('local-reply');
      } finally {
        server.close();
      }
    });
  }

  // The Mac's own network addresses (Wi-Fi, Ethernet, VPN), read when the test runs. Some (a VPN's IPv6 address, for
  // example) do not reach the listener even with no boundary; those prove nothing and are skipped, but at least one
  // address must pass the control so the test cannot pass with nothing checked. Link-local addresses need a zone, so
  // they are left out; every IPv6 connection is denied by another rule anyway.
  it("cannot connect to a program on this computer through any of the computer's own network addresses", async () => {
    const own = Object.values(os.networkInterfaces())
      .flat()
      .filter((a) => a && !a.internal && !a.address.startsWith('fe80:'))
      .map((a) => (a!.family === 'IPv6' ? `[${a!.address}]` : a!.address));
    const { server, port } = await listenEverywhere();
    try {
      const checked: string[] = [];
      for (const host of own) {
        if ((await probeTo(host, port, open)) !== 'local-reply') continue;
        expect(await probeTo(host, port), host).not.toContain('local-reply');
        checked.push(host);
      }
      expect(checked.length, `no own address reached the listener with no boundary: ${own.join(' ')}`).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  });
});

describe.skipIf(!onMac)('macOS: the real CLIs still work inside the boundary', () => {
  const boundaryFor = (s: CliSession) => wrapOf(keychainBoundary({ workDir: s.workDir, sessionHome: s.sessionHome }));
  const which = (p: string) => spawnSync('/usr/bin/which', [p], { encoding: 'utf8' }).stdout.trim();
  const cases: [string, string[], RegExp][] = [
    ['ibmcloud', ['--version'], /ibmcloud \d/],
    ['oc', ['version', '--client'], /Client Version/],
    ['kubectl', ['version', '--client'], /Client Version/],
    ['terraform', ['version'], /Terraform v/],
    ['python3', ['-I', '-c', 'print("py-ok")'], /py-ok/],
    ['ssh', ['-V'], /OpenSSH/],
  ];

  for (const [prog, args, want] of cases) {
    it.skipIf(onMac && which(prog) === '')(`${prog} ${args.join(' ')}`, async () => {
      const s = writeSession();
      const r = await runPipeline([{ argv: [which(prog), ...args], redirects: [] }], { cwd: s.workDir, env: s.env(), signal: never(), wrap: boundaryFor(s) });
      expect(`${r.stdout}${r.stderr}`).toMatch(want);
      expect(r.exitCode).toBe(0);
    });
  }

  // ibmcloud checks the TLS certificate of cloud.ibm.com through the system (trustd). The network may be down, so
  // the same call with no boundary must work first.
  it.skipIf(onMac && which('ibmcloud') === '')('ibmcloud reaches IBM Cloud over TLS (ibmcloud api, then ibmcloud target, no sign-in)', async () => {
    const s = writeSession();
    const call = (args: string[], wrap?: (a: string[]) => string[]) =>
      runPipeline([{ argv: [which('ibmcloud'), ...args], redirects: [] }], { cwd: s.workDir, env: s.env(), signal: never(), timeoutMs: 90_000, ...(wrap ? { wrap } : {}) });
    const control = await call(['api', 'https://cloud.ibm.com']);
    if (control.exitCode !== 0) return; // no network: nothing to compare
    const r = await call(['api', 'https://cloud.ibm.com'], boundaryFor(s));
    expect(r.stderr).not.toMatch(/x509|certificate/i);
    expect(r.exitCode).toBe(0);
    const t = await call(['target'], boundaryFor(s));
    expect(`${t.stdout}${t.stderr}`).toMatch(/API endpoint|Not logged in|log in/i);
  });
});
