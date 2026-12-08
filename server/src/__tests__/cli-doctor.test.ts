import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../cli/aa.js';
import { doctor } from '../cli/doctor.js';
import type { Io } from '../cli/aa.js';

const SECRET = 'distinctive-fake-value-98765';

function setup() {
  const out: string[] = [];
  const io: Io = {
    env: {},
    stdout: { write: (s: string) => (out.push(s), true) } as never,
    stderr: { write: (s: string) => (out.push(s), true) } as never,
    stdin: new PassThrough(),
  };
  return { io, text: () => out.join('') };
}

const ALL = ['gh', 'ibmcloud', 'oc', 'kubectl', 'virtctl', 'terraform', 'ssh', 'ansible', 'jq', 'yq', 'curl', 'python3', 'bob'];
const PLUGINS = ['vpc-infrastructure', 'container-service', 'schematics', 'container-registry', 'tg', 'cloud-object-storage'];
const pluginList = (names: string[]) => names.map((n) => `${n}   1.0.0`).join('\n');

/** An app home whose service folder exists, is mode 0700 and is writable. */
function goodHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-doctor-'));
  fs.mkdirSync(path.join(home, 'service'), { mode: 0o700 });
  fs.chmodSync(path.join(home, 'service'), 0o700);
  return home;
}

function deps(over: { missing?: string[]; plugins?: string[]; env?: Record<string, string>; home?: string; node?: string } = {}) {
  const missing = over.missing ?? [];
  return {
    which: (c: string) => (ALL.includes(c) && !missing.includes(c) ? `/usr/bin/${c}` : null),
    run: async (argv: string[]) => ({ code: 0, stdout: argv.join(' ') === 'ibmcloud plugin list' ? pluginList(over.plugins ?? PLUGINS) : '' }),
    env: over.env ?? { IC_API_KEY: SECRET, IC_API_KEY_READ: 'fake-read-key-0001' },
    nodeVersion: over.node ?? '22.4.0',
    home: over.home ?? goodHome(),
  };
}

it('doctor: lists a missing tool with its install line', async () => {
  const { io, text } = setup();
  const code = await doctor(io, { ...deps({ missing: ['jq'] }), platform: 'darwin' });
  expect(code).toBe(0);
  expect(text()).toMatch(/jq\s+missing/);
  expect(text()).toContain('brew install jq');
  // Issue 206: only the line for this computer's operating system.
  expect(text()).not.toContain('Linux:');
});

it('doctor on Linux shows the Linux install, not the macOS one (issue 206)', async () => {
  const { io, text } = setup();
  await doctor(io, { ...deps({ missing: ['jq'] }), platform: 'linux' });
  expect(text()).toContain('sudo apt-get install jq');
  expect(text()).not.toContain('brew install jq');
});

it('doctor never offers to run the IBM Cloud CLI installer, which pipes a download into a shell (issue 206)', async () => {
  const { io, text } = setup();
  const asked: string[] = [];
  const installs: string[][] = [];
  await doctor(io, {
    ...deps({ missing: ['ibmcloud', 'brew'] }),
    platform: 'darwin',
    ask: async (q) => (asked.push(q), 'yes'),
    install: async (argv) => (installs.push(argv), 0),
  });
  expect(text()).toContain('https://cloud.ibm.com/docs/cli?topic=cli-install-ibmcloud-cli');
  expect(asked.join('')).not.toContain('ibmcloud');
  expect(installs).toEqual([]);
});

it('doctor offers a one-command install, and runs it only after the user types yes (issue 206)', async () => {
  const { io, text } = setup();
  const asked: string[] = [];
  const installs: string[][] = [];
  const answers = ['yes', 'no'];
  await doctor(io, {
    ...deps({ missing: ['jq', 'yq'] }),
    which: (c: string) => (['jq', 'yq'].includes(c) ? null : `/usr/bin/${c}`),
    platform: 'darwin',
    ask: async (q) => (asked.push(q), answers.shift()),
    install: async (argv) => (installs.push(argv), 0),
  });
  expect(asked).toHaveLength(2);
  expect(asked[0]).toContain('brew install jq');
  expect(installs).toEqual([['brew', 'install', 'jq']]);
  expect(text()).toMatch(/Skipped yq/);
});

it('doctor offers nothing when its runner (brew) is not installed, and nothing without a terminal (issue 206)', async () => {
  const asked: string[] = [];
  const noBrew = setup();
  await doctor(noBrew.io, {
    ...deps({ missing: ['jq'] }),
    which: (c: string) => (c === 'jq' || c === 'brew' ? null : `/usr/bin/${c}`),
    platform: 'darwin',
    ask: async (q) => (asked.push(q), 'yes'),
    install: async () => 0,
  });
  expect(asked).toEqual([]);
  expect(noBrew.text()).toContain('https://brew.sh');
  const installs: string[][] = [];
  await doctor(setup().io, { ...deps({ missing: ['jq'] }), platform: 'darwin', install: async (argv) => (installs.push(argv), 0) });
  expect(installs).toEqual([]);
});

it('doctor offers to install a missing ibmcloud plugin by its install name (issue 206)', async () => {
  const { io } = setup();
  const installs: string[][] = [];
  await doctor(io, {
    ...deps({ plugins: PLUGINS.filter((p) => p !== 'tg') }),
    platform: 'darwin',
    ask: async () => 'yes',
    install: async (argv) => (installs.push(argv), 0),
  });
  expect(installs).toEqual([['ibmcloud', 'plugin', 'install', 'tg-cli']]);
});

it('doctor: finds plugins that the list shows with aliases in brackets', async () => {
  const { io, text } = setup();
  const aliased = ['vpc-infrastructure[infrastructure-service/is]', 'container-service[kubernetes-service/ks]', 'schematics[sch]', 'container-registry[cr]', 'tg-cli[tg]', 'cloud-object-storage'];
  await doctor(io, deps({ plugins: aliased }));
  expect(text()).not.toMatch(/plugin \S+\s+missing/);
});

it('doctor: does not check for the retired hosted-service plugins', async () => {
  const { io, text } = setup();
  await doctor(io, deps({ plugins: PLUGINS }));
  expect(text()).not.toMatch(/code-engine|secrets-manager/);
});

it('doctor: lists a missing plugin with its install line', async () => {
  const { io, text } = setup();
  await doctor(io, deps({ plugins: PLUGINS.filter((p) => p !== 'tg') }));
  expect(text()).toContain('ibmcloud plugin install tg');
});

it('doctor: prints key names, never values', async () => {
  const { io, text } = setup();
  await doctor(io, deps({ env: { IC_API_KEY: SECRET, IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: SECRET + '2', BOB_API_KEY: SECRET + '3' } }));
  expect(text()).toContain('IC_API_KEY');
  expect(text()).toContain('ANTHROPIC_API_KEY');
  expect(text()).not.toContain(SECRET);
});

it('doctor: the local service folder is ok when it exists, is writable and is private to the user', async () => {
  const { io, text } = setup();
  await doctor(io, deps());
  expect(text()).toMatch(/local service folder\s+ok: .*service.* is there, private to you and writable/);
  expect(text()).not.toMatch(/shared service|VPN|list of users/);
});

it('doctor: a missing local service folder says it is made the first time aa starts, with no network call', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-doctor-'));
  const { io, text } = setup();
  await doctor(io, deps({ home }));
  expect(text()).toMatch(/local service folder\s+missing/);
  expect(text()).toContain(path.join(home, 'service'));
  expect(text()).toContain('Run aa once to make it');
});

it('doctor: a local service folder others can read is reported, with the command that fixes it', async () => {
  const home = goodHome();
  fs.chmodSync(path.join(home, 'service'), 0o755);
  const { io, text } = setup();
  await doctor(io, deps({ home }));
  expect(text()).toMatch(/local service folder\s+not private/);
  expect(text()).toContain(`chmod 700 ${path.join(home, 'service')}`);
});

it('doctor: a local service folder you cannot write to is reported', async () => {
  const home = goodHome();
  fs.chmodSync(path.join(home, 'service'), 0o500);
  const { io, text } = setup();
  await doctor(io, deps({ home }));
  fs.chmodSync(path.join(home, 'service'), 0o700);
  expect(text()).toMatch(/local service folder\s+not writable/);
  expect(text()).toContain(`chmod 700 ${path.join(home, 'service')}`);
});

it('doctor: a service that is a file, not a folder, is reported with how to fix it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-doctor-'));
  fs.writeFileSync(path.join(home, 'service'), 'not a folder');
  const { io, text } = setup();
  await doctor(io, deps({ home }));
  expect(text()).toMatch(/local service folder\s+not a folder/);
  expect(text()).toContain(`${path.join(home, 'service')} must be a folder`);
  expect(text()).toContain('Move the file away, then run aa once');
});

it('doctor: a service folder owned by another user says who owns it and to change the owner, not only chmod', async () => {
  // Root can write to any folder, so the not-writable case cannot be made when the tests run as root.
  if (process.getuid?.() === 0) return;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa doctor space-'));
  fs.mkdirSync(path.join(home, 'service'), { mode: 0o700 });
  const dir = path.join(home, 'service');
  fs.chmodSync(dir, 0o500);
  const real = fs.statSync(dir);
  const other = (process.getuid?.() ?? 0) + 1;
  const spy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike) => (String(p) === dir ? Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: other }) : real)) as typeof fs.statSync);
  const { io, text } = setup();
  try {
    await doctor(io, deps({ home }));
  } finally {
    spy.mockRestore();
    fs.chmodSync(dir, 0o700);
  }
  expect(text()).toMatch(/local service folder\s+not writable/);
  expect(text()).toContain(`owned by another user (user ID ${other})`);
  expect(text()).toContain(`sudo chown -R "$USER" '${dir}'`);
  expect(text()).not.toContain(`chmod 700 ${dir}`);
});

it('doctor: exits 1 without ibmcloud, without the IBM key, or with old node', async () => {
  expect(await doctor(setup().io, deps({ missing: ['ibmcloud'] }))).toBe(1);
  expect(await doctor(setup().io, deps({ env: {} }))).toBe(1);
  expect(await doctor(setup().io, deps({ node: '20.11.0' }))).toBe(1);
});

it('doctor: checks bob only when BOB_API_KEY is set', async () => {
  const a = setup();
  await doctor(a.io, deps({ missing: ['bob'] }));
  expect(a.text()).not.toMatch(/\bbob\s+missing/);
  const b = setup();
  await doctor(b.io, deps({ missing: ['bob'], env: { IC_API_KEY: SECRET, IC_API_KEY_READ: 'fake-read-key-0001', BOB_API_KEY: SECRET } }));
  expect(b.text()).toMatch(/\bbob\s+missing/);
});

it('aa: help lists doctor, update and --env-file; a missing env file is a usage error', async () => {
  const a = setup();
  expect(await main(['--help'], a.io)).toBe(0);
  for (const w of ['aa doctor', 'aa update', '--env-file']) expect(a.text()).toContain(w);
  const b = setup();
  expect(await main(['doctor', '--env-file', '/nonexistent/aa.env'], b.io)).toBe(2);
  expect(b.text()).toContain('Cannot read the env file /nonexistent/aa.env.');
});

it('doctor: rows keep their name and status apart; the folder row needs no key', async () => {
  const { io, text } = setup();
  await doctor(io, deps({ plugins: [], env: {} }));
  expect(text()).toMatch(/plugin vpc-infrastructure\s+missing/);
  expect(text()).toMatch(/local service folder\s+ok/);
  expect(text()).not.toContain('VPN');
});

it('aa: an unreadable env file does not print the usage text', async () => {
  const { io, text } = setup();
  expect(await main(['doctor', '--env-file', '/nonexistent/aa.env'], io)).toBe(2);
  expect(text()).not.toContain('Usage:');
});

it('doctor: runs gh auth status and says when gh is not signed in', async () => {
  const calls: string[] = [];
  const base = deps();
  const run = async (argv: string[]) => {
    calls.push(argv.join(' '));
    if (argv.join(' ') === 'gh auth status --hostname github.com') return { code: 1, stdout: '' };
    return base.run(argv);
  };
  const { io, text } = setup();
  const code = await doctor(io, { ...base, run });
  expect(calls).toContain('gh auth status --hostname github.com');
  expect(text()).toMatch(/gh\s+not signed in/);
  expect(text()).toContain('gh auth login');
  expect(code).toBe(0);
});

it('doctor: gh signed in shows ok', async () => {
  const { io, text } = setup();
  await doctor(io, deps());
  expect(text()).toMatch(/gh\s+ok/);
});

// Issue 218: which identity each session uses, and whether the read key is read-only, by names only.
const READER = { name: 'aa-reader', iamId: 'iam-ServiceId-r1', serviceId: true };
const WRITER = { name: 'Pat Example', iamId: 'IBMid-w1', serviceId: false };
const readOnly = { policies: 3, roles: ['Viewer', 'Reader'], writeRoles: [], groups: ['Public Access'], unchecked: [] };

it('doctor: names the identity of the read and the write key, and says the read key is read-only', async () => {
  const { io, text } = setup();
  const code = await doctor(io, { ...deps(), identities: async () => ({ read: READER, write: WRITER, rights: readOnly }) });
  expect(code).toBe(0);
  expect(text()).toMatch(/read key \(IC_API_KEY_READ\)\s+aa-reader \(service ID iam-ServiceId-r1\)/);
  expect(text()).toMatch(/write key \(IC_API_KEY\)\s+Pat Example \(user IBMid-w1\)/);
  expect(text()).toMatch(/read key rights\s+read-only: Viewer, Reader/);
  expect(text()).not.toContain(SECRET);
  expect(text()).not.toContain('fake-read-key-0001');
});

it('doctor: a read key with a role that can write fails, names the role and says how to fix it', async () => {
  const { io, text } = setup();
  const rights = { ...readOnly, roles: ['Viewer', 'Editor'], writeRoles: ['Editor (is)'] };
  const code = await doctor(io, { ...deps(), identities: async () => ({ read: READER, write: WRITER, rights }) });
  expect(code).toBe(1);
  expect(text()).toMatch(/read key rights\s+NOT read-only: Editor \(is\)/);
  expect(text()).toContain('ibmcloud iam service-policy-create aa-reader --roles Viewer');
});

it('doctor: the same identity behind both keys fails', async () => {
  const { io, text } = setup();
  const code = await doctor(io, { ...deps(), identities: async () => ({ read: WRITER, write: WRITER, rights: readOnly }) });
  expect(code).toBe(1);
  expect(text()).toContain('the read key and the write key are the same identity');
});

it('doctor: no read key fails and prints how to make the read-only service ID', async () => {
  const { io, text } = setup();
  const code = await doctor(io, { ...deps({ env: { IC_API_KEY: SECRET } }), identities: async () => ({ write: WRITER }) });
  expect(code).toBe(1);
  expect(text()).toMatch(/IBM Cloud read\s+not set \(IC_API_KEY_READ\)/);
  for (const step of [
    'ibmcloud iam service-id-create aa-reader',
    'ibmcloud iam service-policy-create aa-reader --roles Viewer',
    'ibmcloud iam service-policy-create aa-reader --roles Reader --service-name containers-kubernetes',
    'ibmcloud iam service-policy-create aa-reader --roles Reader --service-name cloud-object-storage',
    'ibmcloud iam service-policy-create aa-reader --roles Viewer --resource-type resource-group\n',
    'ibmcloud iam service-api-key-create aa-reader-key aa-reader --file',
  ]) expect(text()).toContain(step);
  // One policy covers every resource group; there is no per-group step.
  expect(text()).not.toContain('<group ID>');
});

it('doctor: rights it could not read fail it (review M1): a read key it cannot check is not shown as read-only', async () => {
  const { io, text } = setup();
  const code = await doctor(io, { ...deps(), identities: async () => ({ read: READER, write: WRITER, rights: 'unreadable' as const }) });
  expect(code).toBe(1);
  expect(text()).toMatch(/read key rights\s+NOT checked/);
});

it('doctor: a policy through an access group it could not read is named as not checked', async () => {
  const { io, text } = setup();
  const code = await doctor(io, { ...deps(), identities: async () => ({ read: READER, write: WRITER, rights: { ...readOnly, unchecked: ['ops-team'] } }) });
  expect(text()).toContain('access group ops-team: not checked');
  expect(code).toBe(1);
});

const fact = (id: string, plugin: string, version: string) =>
  ({ id, checked_with: { cli: 'ibmcloud', plugin, version, service: 'VPC' }, retest: { on_version_change: true } }) as never;

it('doctor: lists the facts checked against another plugin version as to re-test', async () => {
  const { io, text } = setup();
  const aliased = ['vpc-infrastructure[infrastructure-service/is]   1.2.3', 'container-service[kubernetes-service/ks]   1.0.0', 'schematics[sch]   1.0.0', 'container-registry[cr]   1.0.0', 'tg-cli[tg]   0.8.29', 'cloud-object-storage   1.0.0'].join('\n');
  const facts = [fact('kb:old', 'vpc-infrastructure', '1.1.0'), fact('kb:same', 'vpc-infrastructure', '1.2.3'), fact('kb:by-alias', 'tg', '0.8.1')];
  const d = { ...deps(), run: async (argv: string[]) => ({ code: 0, stdout: argv.join(' ') === 'ibmcloud plugin list' ? aliased : '' }), corpusFacts: () => facts };
  expect(await doctor(io, d)).toBe(0);
  const out = text();
  expect(out).toContain('to re-test');
  expect(out).toMatch(/kb:old\s+vpc-infrastructure: checked 1\.1\.0, installed 1\.2\.3/);
  expect(out).toMatch(/kb:by-alias\s+tg: checked 0\.8\.1, installed 0\.8\.29/);
  expect(out).not.toContain('kb:same');
});

it('doctor: says nothing about re-tests when every recorded version matches or none is recorded', async () => {
  const { io, text } = setup();
  await doctor(io, { ...deps(), corpusFacts: () => [fact('kb:same', 'vpc-infrastructure', '1.0.0'), { id: 'kb:none' } as never] });
  expect(text()).not.toContain('to re-test');
});

it('doctor: a service ID write key no longer brings an allowed-users warning', async () => {
  const { io, text } = setup();
  const code = await doctor(io, { ...deps(), identities: async () => ({ read: READER, write: { name: 'a-service', iamId: 'iam-ServiceId-w2', serviceId: true }, rights: readOnly }) });
  expect(code).toBe(0);
  expect(text()).not.toContain('allowed-users');
});

it('doctor: no service ID warning for a user key', async () => {
  const { io, text } = setup();
  await doctor(io, { ...deps(), identities: async () => ({ read: READER, write: WRITER, rights: readOnly }) });
  expect(text()).not.toContain('allowed-users');
});

describe('doctor tests the model keys that are set (issue 208)', () => {
  const withKeys = (env: Record<string, string>) => deps({ env: { IC_API_KEY: SECRET, IC_API_KEY_READ: 'fake-read-key-0001', ...env } });

  it('an accepted key is ok and the check is made once per key that is set', async () => {
    const { io, text } = setup();
    const seen: string[] = [];
    const code = await doctor(io, { ...withKeys({ ANTHROPIC_API_KEY: 'a-key' }), checkModelKey: async (id) => (seen.push(id), 'ok') });
    expect(seen).toEqual(['claude']);
    expect(text()).toMatch(/Anthropic key check\s+ok/);
    expect(code).toBe(0);
  });

  it('a rejected key prints that key\'s own steps and fails; the other keys\' steps are not printed', async () => {
    const { io, text } = setup();
    const code = await doctor(io, { ...withKeys({ OPENROUTER_API_KEY: 'o-key' }), checkModelKey: async () => 'rejected' });
    expect(code).toBe(1);
    expect(text()).toMatch(/OpenRouter key check\s+rejected/);
    expect(text()).toContain('https://openrouter.ai/keys');
    expect(text()).not.toContain('platform.claude.com');
  });

  it('a network failure says could not reach, not rejected, and does not fail doctor', async () => {
    const { io, text } = setup();
    const code = await doctor(io, { ...withKeys({ ANTHROPIC_API_KEY: 'a-key' }), checkModelKey: async () => 'unreachable' });
    expect(text()).toContain('could not reach api.anthropic.com');
    expect(text()).not.toMatch(/key check\s+rejected/);
    expect(code).toBe(0);
  });

  it('a key that is not set is not tested', async () => {
    const { io } = setup();
    const seen: string[] = [];
    await doctor(io, { ...withKeys({}), checkModelKey: async (id) => (seen.push(id), 'ok') });
    expect(seen).toEqual([]);
  });

  it('Bob has no free check: the row says so and points to the steps', async () => {
    const { io, text } = setup();
    const seen: string[] = [];
    await doctor(io, { ...withKeys({ BOB_API_KEY: 'b-key' }), checkModelKey: async (id) => (seen.push(id), 'ok') });
    expect(seen).toEqual([]);
    expect(text()).toMatch(/Bob key check\s+not tested/);
  });

  it('never prints a key', async () => {
    const { io, text } = setup();
    await doctor(io, { ...withKeys({ ANTHROPIC_API_KEY: 'zz-model-key-777' }), checkModelKey: async () => 'rejected' });
    expect(text()).not.toContain('zz-model-key-777');
  });
});
