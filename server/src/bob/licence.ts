// Bob's licence (issue 207). The app never accepts it on its own: Bob is started without --accept-license, and the
// accept command below runs only from the licence route, after the signed-in user clicks Accept on a licence card.
//
// Bob keeps the user's consent in $HOME/.bob/settings/settings.json. Each question runs Bob in a new, empty home, so the
// consent lives in a home of its own under the app's folder. Only Bob writes it there; each run's home is given the
// consent, and nothing else from that file, when, and only when, it says the licence was accepted.

import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REFUSAL = /A license agreement is required/;
const SETTINGS = ['.bob', 'settings', 'settings.json'];
const MAX_FILES = 10;
const MAX_PATH = 500;
const MAX_OUTPUT = 16 * 1024;

/**
 * The accept command, fixed. `bob --accept-license` alone needs a terminal: without one it reads the prompt from stdin,
 * and given any text it accepts and then runs that text as a question with every Bob tool. `bob acp --accept-license`
 * saves the consent and starts Bob's ACP server, which ends when stdin is closed, so nothing is asked and no tool runs.
 */
export const ACCEPT_ARGV = ['acp', '--accept-license'] as const;
/**
 * `bob --show-license` with no terminal needs a prompt before it prints the paths and exits; without one it stops on
 * "Invalid --prompt". The prompt is fixed and given as an argument, never on stdin. Bob runs with no key, in an empty
 * home of its own, so it could not run the prompt as a question even if it tried.
 */
const SHOW_ARGV = ['--show-license', '--prompt', 'show-license'] as const;

/** Shown when Bob refuses to start for its licence and the app cannot show a licence card. */
export const LICENCE_NOT_ACCEPTED = "Bob's licence has not been accepted on this laptop, so Bob cannot answer. Ask the question again in the app's page, which shows the licence and an Accept button.";

/** Whether Bob's start-up error says its licence has not been accepted. */
export function isLicenceRefusal(stderr: string): boolean {
  return REFUSAL.test(stderr);
}

/** The home Bob's consent is kept in, under the app's folder; made, owner-only, if it is missing. */
export function licenceHome(appHome: string): string {
  const home = path.join(appHome, 'bob');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

/** Whether Bob's own settings in `home` say the licence was accepted. */
export function licenceAccepted(home: string): boolean {
  try {
    const s = JSON.parse(readFileSync(path.join(home, ...SETTINGS), 'utf8')) as { licenseConsent?: unknown } | null;
    return s?.licenseConsent === true;
  } catch {
    return false;
  }
}

/**
 * Gives one Bob run's home the consent from the licence home, only when Bob's settings there say the licence was
 * accepted. Only that one value is carried over, never the rest of the file.
 */
export function seedRunHome(licence: string, runHome: string): void {
  if (!licenceAccepted(licence)) return;
  const to = path.join(runHome, ...SETTINGS);
  mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  writeFileSync(to, JSON.stringify({ licenseConsent: true }), { mode: 0o600 });
}

type Spawn = typeof nodeSpawn;

/**
 * Runs bob in a process group of its own, keeps up to 16 KB of its stdout, and resolves when it ends, fails to start or
 * is stopped at the time limit. At the limit the whole group is killed, so nothing Bob started outlives it.
 */
function runBob(spawnFn: Spawn, args: readonly string[], opts: { env: Record<string, string>; cwd: string; timeoutMs: number }): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      resolve(out);
    };
    const c = spawnFn('bob', [...args], { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const timer = setTimeout(() => {
      try {
        if (c.pid === undefined) throw new Error('no pid');
        process.kill(-c.pid, 'SIGKILL');
      } catch {
        c.kill('SIGKILL');
      }
      end();
    }, opts.timeoutMs);
    c.on('error', end);
    c.on('close', end);
    c.stdout?.on('data', (d: Buffer) => {
      if (out.length < MAX_OUTPUT) out += d.toString();
    });
    c.stderr?.resume();
  });
}

const PATH_ENV = (): string => process.env.PATH ?? '';

/**
 * The licence file paths `bob --show-license` prints. Bob gets no key and an empty home of its own, removed after,
 * never the licence home. Never throws; no paths when they cannot be read.
 */
export async function showLicence(spawnFn: Spawn = nodeSpawn, timeoutMs = 15_000): Promise<string[]> {
  const home = mkdtempSync(path.join(tmpdir(), 'aa-bob-show-'));
  let out: string;
  try {
    out = await runBob(spawnFn, SHOW_ARGV, { env: { HOME: home, PATH: PATH_ENV() }, cwd: home, timeoutMs });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('* '))
    .map((l) => l.slice(2).trim())
    .filter((p) => path.isAbsolute(p) && p.length <= MAX_PATH && !/[\u0000-\u001f\u007f]/.test(p))
    .slice(0, MAX_FILES);
}

/**
 * Accepts Bob's licence in the licence home. Called only by the licence route, after the user clicked Accept. Bob gets
 * the same environment as a question (its key, the home, PATH) and no stdin; the key is never in the arguments.
 * True when Bob's settings say the licence is now accepted.
 */
export async function acceptLicence(opts: { home: string; key: string; spawnFn?: Spawn; timeoutMs?: number }): Promise<boolean> {
  await runBob(opts.spawnFn ?? nodeSpawn, ACCEPT_ARGV, { env: { BOB_API_KEY: opts.key, HOME: opts.home, PATH: PATH_ENV() }, cwd: opts.home, timeoutMs: opts.timeoutMs ?? 30_000 });
  return licenceAccepted(opts.home);
}
