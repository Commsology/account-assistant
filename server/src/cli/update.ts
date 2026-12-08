import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Io } from './aa.js';

export const RELEASE_REPO = 'commsology/account-assistant';

export type RunResult = { code: number; stdout: string };
export type Run = (argv: string[]) => Promise<RunResult>;

const GH_FIX = `Install gh and run gh auth login, then try again. Releases are listed at https://github.com/${RELEASE_REPO}/releases.`;
const TAG = /^v\d+\.\d+\.\d+$/;

/** Runs one program with an argument list. No shell is involved. Rejects when the program cannot start. */
export const runArgv: Run = (argv) =>
  new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    const child = spawn(cmd!, args, { stdio: ['ignore', 'pipe', 'inherit'], shell: false });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
  });

/** Compares N.N.N versions as numbers. A version that is not N.N.N counts as 0.0.0. */
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : [0, 0, 0]);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}

export function installedVersion(): string {
  const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../package.json');
  return (JSON.parse(fs.readFileSync(pkg, 'utf-8')) as { version: string }).version;
}

export async function update(
  io: Io,
  deps: { run?: Run; version?: string; tmpDir?: string } = {},
): Promise<number> {
  const run = deps.run ?? runArgv;
  const version = deps.version ?? installedVersion();

  let tag: string;
  try {
    const view = await run(['gh', 'release', 'view', '--repo', RELEASE_REPO, '--json', 'tagName']);
    if (view.code !== 0) throw new Error('gh failed');
    tag = (JSON.parse(view.stdout) as { tagName?: unknown }).tagName as string;
  } catch {
    io.stderr.write(`${GH_FIX}\n`);
    return 1;
  }
  if (typeof tag !== 'string' || !TAG.test(tag)) {
    io.stderr.write('The latest release has an unexpected tag; nothing was installed.\n');
    return 1;
  }
  const order = compareVersions(tag.slice(1), version);
  if (order === 0) {
    io.stdout.write(`aa is up to date (v${version}).\n`);
    return 0;
  }
  if (order < 0) {
    io.stdout.write(`installed v${version} is newer than the latest release ${tag}; nothing to do\n`);
    return 0;
  }

  const dir = deps.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'aa-update-'));
  try {
    const dl = await run([
      'gh', 'release', 'download', tag, '--repo', RELEASE_REPO, '--pattern', 'account-assistant-*.tgz', '--dir', dir,
    ]);
    const files = dl.code === 0 ? fs.readdirSync(dir).filter((f) => /^account-assistant-.*\.tgz$/.test(f)) : [];
    if (files.length === 0) {
      io.stderr.write(`Could not download ${tag}. ${GH_FIX}\n`);
      return 1;
    }
    // The file is installed with npm, so its name must be the one this tag publishes.
    const file = `account-assistant-${tag.slice(1)}.tgz`;
    if (files.length !== 1 || files[0] !== file) {
      io.stderr.write(`The downloaded file ${files.join(', ')} does not match ${tag}; nothing was installed.\n`);
      return 1;
    }
    io.stdout.write(`Installing ${tag} (you have v${version}).\n`);
    const install = await run(['npm', 'install', '-g', path.join(dir, file)]);
    if (install.code !== 0) {
      io.stderr.write('npm install -g failed. Fix the npm error above and run aa update again.\n');
      return 1;
    }
    io.stdout.write(`aa is now ${tag}.\n`);
    return 0;
  } finally {
    if (!deps.tmpDir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
