// Runs the read-back of one approved line (spec 4.3, issue 221). The read runs in the conversation's read session with
// the read identity, never in the write session. A state IBM has not finished changing is read again after a wait.

import { classify } from './classify.js';
import type { CliSession } from './cliSession.js';
import type { GateEntry, ReadBackStatus } from './doneGate.js';
import { checkOutput } from './output.js';
import type { PathContext } from './paths.js';
import { judge, readBackFor } from './readBack.js';
import { runClassified } from './runner.js';

/** Waits before each new read: IBM lists a deleted resource, or an old status, for a while. */
export const READ_BACK_WAITS_MS = [3_000, 5_000, 10_000, 15_000];

export type LineReadBack = { status: ReadBackStatus; command?: string; output: string };

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const NO_TOKEN = async (): Promise<string> => {
  throw new Error('A read-back never uses a token of its own.');
};

export async function readBack(line: string, o: { session: CliSession; ctx: PathContext; exact: string[]; waitsMs: number[]; signal: AbortSignal }): Promise<{ back: LineReadBack; entry: GateEntry }> {
  const rb = readBackFor(line);
  if (!rb) return { back: { status: 'none', output: '' }, entry: { line, status: 'none' } };
  const done = (status: ReadBackStatus, output: string): { back: LineReadBack; entry: GateEntry } => ({ back: { status, command: rb.read, output }, entry: { line, status, command: rb.read, rb } });
  const c = classify(rb.read, o.ctx);
  if (c.verdict.kind !== 'read') return done('unreadable', '');
  let output = '';
  for (let i = 0; i <= o.waitsMs.length; i++) {
    if (i > 0) await wait(o.waitsMs[i - 1]);
    try {
      const r = await runClassified(c, o.session, { signal: o.signal, iamToken: NO_TOKEN, approved: false, exact: o.exact });
      output = checkOutput([r.stdout, r.stderr].filter((s) => s !== '').join('\n'), o.exact).text;
      const j = r.timedOut ? 'unchanged' : judge(rb, { exitCode: r.exitCode, text: output });
      if (j !== 'unchanged') return done(j, output);
    } catch {
      return done('unreadable', output);
    }
  }
  return done('unchanged', output);
}
