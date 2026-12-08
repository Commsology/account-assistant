import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it } from 'vitest';
import { update } from '../cli/update.js';
import type { Io } from '../cli/aa.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: {},
    stdout: { write: (s: string) => (out.push(s), true) } as never,
    stderr: { write: (s: string) => (err.push(s), true) } as never,
    stdin: new PassThrough(),
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-upd-'));
  dirs.push(tmp);
  return { io, out, err, tmp };
}

const REPO = 'commsology/account-assistant';

it('update: same version says up to date and installs nothing', async () => {
  const { io, out, tmp } = setup();
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    return { code: 0, stdout: JSON.stringify({ tagName: 'v1.2.3' }) };
  };
  const code = await update(io, { run, version: '1.2.3', tmpDir: tmp });
  expect(code).toBe(0);
  expect(out.join('')).toContain('aa is up to date (v1.2.3).');
  expect(calls).toEqual([['gh', 'release', 'view', '--repo', REPO, '--json', 'tagName']]);
});

it('update: newer tag downloads then runs npm install -g with that file', async () => {
  const { io, out, tmp } = setup();
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    if (argv[2] === 'view') return { code: 0, stdout: JSON.stringify({ tagName: 'v1.3.0' }) };
    if (argv[2] === 'download') fs.writeFileSync(path.join(tmp, 'account-assistant-1.3.0.tgz'), 'x');
    return { code: 0, stdout: '' };
  };
  const code = await update(io, { run, version: '1.2.3', tmpDir: tmp });
  expect(code).toBe(0);
  expect(calls).toEqual([
    ['gh', 'release', 'view', '--repo', REPO, '--json', 'tagName'],
    ['gh', 'release', 'download', 'v1.3.0', '--repo', REPO, '--pattern', 'account-assistant-*.tgz', '--dir', tmp],
    ['npm', 'install', '-g', path.join(tmp, 'account-assistant-1.3.0.tgz')],
  ]);
  expect(out.join('')).toContain('v1.3.0');
});

it('update: gh missing or not signed in says how to fix it', async () => {
  const MSG = 'Install gh and run gh auth login, then try again. Releases are listed at https://github.com/commsology/account-assistant/releases.';
  for (const run of [
    async () => ({ code: 1, stdout: '' }),
    async (): Promise<{ code: number; stdout: string }> => {
      throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    },
  ]) {
    const { io, err, tmp } = setup();
    const code = await update(io, { run, version: '1.2.3', tmpDir: tmp });
    expect(code).toBe(1);
    expect(err.join('')).toContain(MSG);
  }
});

it('update: a tag that is not a plain version is not downloaded', async () => {
  const { io, err, tmp } = setup();
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    return { code: 0, stdout: JSON.stringify({ tagName: '--evil' }) };
  };
  expect(await update(io, { run, version: '1.2.3', tmpDir: tmp })).toBe(1);
  expect(calls).toHaveLength(1);
  expect(err.join('')).toContain('unexpected');
});

it('update: a failed install says so and exits 1', async () => {
  const { io, err, tmp } = setup();
  const run = async (argv: string[]) => {
    if (argv[2] === 'view') return { code: 0, stdout: JSON.stringify({ tagName: 'v1.3.0' }) };
    if (argv[2] === 'download') {
      fs.writeFileSync(path.join(tmp, 'account-assistant-1.3.0.tgz'), 'x');
      return { code: 0, stdout: '' };
    }
    return { code: 1, stdout: '' };
  };
  expect(await update(io, { run, version: '1.2.3', tmpDir: tmp })).toBe(1);
  expect(err.join('')).toContain('npm install -g failed');
});

function newer(installed: string, tag: string) {
  const { io, out, err, tmp } = setup();
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    if (argv[2] === 'view') return { code: 0, stdout: JSON.stringify({ tagName: tag }) };
    if (argv[2] === 'download') fs.writeFileSync(path.join(tmp, `account-assistant-${tag.slice(1)}.tgz`), 'x');
    return { code: 0, stdout: '' };
  };
  return update(io, { run, version: installed, tmpDir: tmp }).then((code) => ({ code, out: out.join(''), err: err.join(''), calls }));
}

it('update: an older release is never installed', async () => {
  const r = await newer('2.0.0', 'v1.0.0');
  expect(r.code).toBe(0);
  expect(r.out).toContain('installed v2.0.0 is newer than the latest release v1.0.0; nothing to do');
  expect(r.calls).toHaveLength(1);
});

it('update: versions compare as numbers, not text', async () => {
  expect((await newer('1.9.0', 'v1.10.0')).calls).toHaveLength(3);
  const older = await newer('1.10.0', 'v1.9.0');
  expect(older.calls).toHaveLength(1);
  expect(older.out).toContain('nothing to do');
});

it('update: a downloaded file whose name does not match the tag is not installed', async () => {
  const { io, err, tmp } = setup();
  const calls: string[][] = [];
  const run = async (argv: string[]) => {
    calls.push(argv);
    if (argv[2] === 'view') return { code: 0, stdout: JSON.stringify({ tagName: 'v1.3.0' }) };
    if (argv[2] === 'download') fs.writeFileSync(path.join(tmp, 'account-assistant-0.0.1.tgz'), 'x');
    return { code: 0, stdout: '' };
  };
  const code = await update(io, { run, version: '1.2.3', tmpDir: tmp });
  expect(code).toBe(1);
  expect(calls.some((c) => c[0] === 'npm')).toBe(false);
  expect(err.join('')).toContain('does not match v1.3.0');
});
