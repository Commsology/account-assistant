import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AbortedError } from '../ibm/errors.js';
import type { AuditResult, RunAudit } from './types.js';

/** audit/run_audit.py at the repo root: three levels up from src/audit or dist/audit. */
export const DEFAULT_SCRIPT = fileURLToPath(new URL('../../../audit/run_audit.py', import.meta.url));
const DEFAULT_TIMEOUT_MS = 9 * 60 * 1000;
const STDERR_TAIL_LINES = 20;

/**
 * Run the Python audit adapter as a child process and return its JSON.
 * AA_PYTHON names the interpreter (default python3). The child PATH lists Homebrew before the system
 * directories, so a Mac run finds Homebrew Python; the system one fails TLS to Global Search.
 * The key reaches the child only as IC_API_KEY_AA; the child sees no other variable of ours.
 * The child is killed on abort or timeout, and its temporary HOME is removed afterwards.
 */
export const runAudit: RunAudit = async (apiKey, opts) => {
  if (opts.signal.aborted) throw new AbortedError();
  const home = await mkdtemp(join(tmpdir(), 'aa-home-'));
  try {
    return await runChild(apiKey, home, opts);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
};

function runChild(
  apiKey: string,
  home: string,
  opts: Parameters<RunAudit>[1],
): Promise<AuditResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.AA_PYTHON || 'python3', ['-I', opts.script ?? DEFAULT_SCRIPT], {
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
      () => stop(new Error('The audit timed out and was stopped.')),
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

    child.on('error', (e) => stop(new Error(`The audit could not start: ${e.message}`)));
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      if (partial) line(partial);
      if (stopped) return reject(stopped);
      if (code !== 0) {
        const detail = tail.join('\n').split(apiKey).join('[key]');
        return reject(new Error(`The audit failed with exit code ${code}:\n${detail}`));
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString('utf8')) as AuditResult);
      } catch {
        reject(new Error('The audit output was not valid JSON.'));
      }
    });
  });
}
