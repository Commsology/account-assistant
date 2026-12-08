import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AbortedError } from '../ibm/errors.js';
import type { RunTidy, TidyResult } from './types.js';

/** audit/run_tidy.py at the repo root: three levels up from src/audit or dist/audit. */
export const DEFAULT_TIDY_SCRIPT = fileURLToPath(new URL('../../../audit/run_tidy.py', import.meta.url));
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const STDERR_TAIL_LINES = 20;

const KEY_UNUSABLE: TidyResult = {
  account_id: '',
  findings: [],
  unchecked: [{ scope: 'account', reason: 'The API key could not be used, so nothing was checked.' }],
};

/**
 * Run the Python tidy-up finder as a child process and return its JSON.
 * Same rules as runAudit: the key reaches the child only as IC_API_KEY_AA, the child is killed on
 * abort or timeout, and its temporary HOME is removed. Exit 2 (the key cannot be turned into a
 * token) is an answer, not a crash: it comes back as one unchecked entry.
 */
export const runTidy: RunTidy = (apiKey, opts) =>
  inTempHome(opts.signal, (home) =>
    runChild<TidyResult>(apiKey, home, { ...opts, args: [], unusable: KEY_UNUSABLE, onProgress: opts.onProgress }),
  );

async function inTempHome<T>(signal: AbortSignal, fn: (home: string) => Promise<T>): Promise<T> {
  if (signal.aborted) throw new AbortedError();
  const home = await mkdtemp(join(tmpdir(), 'aa-home-'));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

type ChildOpts<T> = {
  signal: AbortSignal;
  script?: string;
  timeoutMs?: number;
  args: string[];
  /** What exit code 2 (the key cannot be turned into a token) comes back as. */
  unusable: T;
  onProgress(text: string): void;
};

function runChild<T>(apiKey: string, home: string, opts: ChildOpts<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.AA_PYTHON || 'python3', ['-I', opts.script ?? DEFAULT_TIDY_SCRIPT, ...opts.args], {
      env: { IC_API_KEY_AA: apiKey, PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin', HOME: home, PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const tail: string[] = [];
    let partial = '';
    let stopped: Error | null = null;

    const stop = (why: Error) => {
      if (stopped) return;
      stopped = why;
      child.kill('SIGKILL');
    };
    const onAbort = () => stop(new AbortedError());
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => stop(new Error('The tidy-up check timed out and was stopped.')),
      opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );

    const line = (text: string) => {
      if (text.startsWith('PROGRESS ')) opts.onProgress(text.slice('PROGRESS '.length));
      else if (text.trim()) {
        tail.push(text);
        if (tail.length > STDERR_TAIL_LINES) tail.shift();
      }
    };
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s: string) => {
      const parts = (partial + s).split('\n');
      partial = parts.pop() ?? '';
      parts.forEach(line);
    });

    child.on('error', (e) => stop(new Error(`The tidy-up check could not start: ${e.message}`)));
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      if (partial) line(partial);
      if (stopped) return reject(stopped);
      if (code === 2) return resolve(opts.unusable);
      if (code !== 0) {
        const detail = tail.join('\n').split(apiKey).join('[key]');
        return reject(new Error(`The tidy-up check failed with exit code ${code}:\n${detail}`));
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString('utf8')) as T);
      } catch {
        reject(new Error('The tidy-up check output was not valid JSON.'));
      }
    });
  });
}
