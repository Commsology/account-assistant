// Drives a real second app process (fixtures/lock-holder.mjs) that holds the shared conversation lock (issue 244).
import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(here, 'fixtures', 'lock-holder.mjs');
const MODULE = path.join(here, '..', 'command', 'conversationLock.ts');
/** How long to wait for the second process to answer; tests that use it set their own longer time-out. */
export const WAIT_MS = 10_000;
export const TEST_MS = 30_000;

export type SecondProcess = { child: ChildProcess; ask: (op: 'startRead' | 'endRead' | 'startApprove' | 'endApprove', id: string) => Promise<unknown> };

const started: ChildProcess[] = [];

/** Kills every second process started so far; call it after each test. */
export function stopSecondProcesses(): void {
  for (const c of started.splice(0)) c.kill('SIGKILL');
}

function next(child: ChildProcess): Promise<{ op?: string; result?: unknown; ready?: boolean }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('the second process did not answer')), WAIT_MS);
    child.once('message', (m) => {
      clearTimeout(t);
      resolve(m as never);
    });
  });
}

export async function secondProcess(home: string, env: Record<string, string> = {}): Promise<SecondProcess> {
  const child = fork(HELPER, [MODULE, home], { execArgv: [], env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  started.push(child);
  const hello = await next(child);
  if (hello.ready !== true) throw new Error('the second process did not start');
  return {
    child,
    async ask(op, id) {
      const answer = next(child);
      child.send({ op, id });
      return (await answer).result;
    },
  };
}

export function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const t = setTimeout(() => reject(new Error('the second process did not stop')), WAIT_MS);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}
