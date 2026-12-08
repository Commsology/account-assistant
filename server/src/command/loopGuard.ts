// Loop and stop control in code (spec 4.3, issue 222). Two things the model cannot decide for itself: a command that
// keeps failing is stopped, and a change the user declined is never proposed again in another form. Both are kept by
// conversation, in memory only; a restart empties them.

import { classify } from './classify.js';
import type { PathContext } from './paths.js';
import { IBMCLOUD_ALIASES } from './table.js';

/** The same line failing this many times in a conversation is the last attempt that runs. */
export const MAX_FAILURES = 3;
const MAX_CONVERSATIONS = 200;

export const STOP_NOTE = `This command has now failed ${MAX_FAILURES} times in this conversation. Stop. Do not run it again: the app will refuse it. Tell the user what failed and why, and ask what to do next.`;
export const STOPPED_BY_APP = 'Stopped by the app: a command failed three times in a row, so the app refused to run it again. The answer above may be incomplete.';
export const REFUSED_FAILING = `The app did not run this: the line has already failed ${MAX_FAILURES} times in this conversation. Stop, report what failed, and ask the user what to do next.`;
export const REFUSED_DECLINED = 'The user declined this change earlier in this conversation, and this card makes the same change. No card was shown. Do not propose it again in any form; ask the user what they want instead.';

export interface LoopGuard {
  /** Records how a line ended and returns how many times in a row it has now failed (0 after a success). */
  noteResult(conversationId: string, line: string, ok: boolean): number;
  /** True when the line has already failed the most times it may. */
  blocked(conversationId: string, line: string): boolean;
  /** Remembers the changes of a declined card, as `effectOf` keys. */
  noteDecline(conversationId: string, effects: string[]): void;
  declined(conversationId: string, effect: string): boolean;
  /** The app refused something to stop a loop; the answer of this question is marked. */
  markStopped(conversationId: string): void;
  /** True once after a stop, then false. */
  takeStopped(conversationId: string): boolean;
}

const norm = (line: string): string => line.replace(/\s+/g, ' ').trim();

// Options that do not change what a line does: how it prints, and that it skips the confirmation question.
const OUTPUT_FLAGS = ['output', 'o'];
const QUIET_FLAGS = ['force', 'y', 'yes'];
const dashName = (w: string): string => w.replace(/^--?/, '');

/** One command stage reduced to what it changes: the program and its words in sorted order, so flag order does not matter. */
function stageEffect(argv: string[]): string {
  const [prog, ...rest] = argv;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (!w.startsWith('-')) {
      words.push(w);
      continue;
    }
    const eq = w.indexOf('=');
    const name = dashName(eq === -1 ? w : w.slice(0, eq));
    if (OUTPUT_FLAGS.includes(name)) {
      if (eq === -1) i++;
      continue;
    }
    // `-f` is a force flag on ibmcloud but a file on oc and kubectl, where it names the target.
    if (QUIET_FLAGS.includes(name) || (prog === 'ibmcloud' && name === 'f')) continue;
    words.push(`-${name}`);
    if (eq !== -1) words.push(w.slice(eq + 1));
  }
  const first = words.findIndex((w) => !w.startsWith('-'));
  if (prog === 'ibmcloud' && first !== -1) words[first] = IBMCLOUD_ALIASES[words[first]] ?? words[first];
  return [prog, ...words.sort()].join(' ');
}

/** What a line changes, for comparing a new card with a declined one. Lines the classifier refuses compare as written. */
export function effectOf(line: string, ctx: PathContext): string {
  const c = classify(line, ctx);
  return c.stages.length === 0 ? norm(line) : c.stages.map((s) => stageEffect(s.argv)).join(' | ');
}

type State = { failures: Map<string, number>; declined: Set<string>; stopped: boolean };

export function createLoopGuard(): LoopGuard {
  const byConversation = new Map<string, State>();
  const stateOf = (id: string): State => {
    let s = byConversation.get(id);
    if (!s) {
      if (byConversation.size >= MAX_CONVERSATIONS) byConversation.delete(byConversation.keys().next().value as string);
      s = { failures: new Map(), declined: new Set(), stopped: false };
      byConversation.set(id, s);
    }
    return s;
  };
  return {
    noteResult(id, line, ok) {
      const s = stateOf(id);
      const key = norm(line);
      if (ok) {
        s.failures.delete(key);
        return 0;
      }
      const n = (s.failures.get(key) ?? 0) + 1;
      s.failures.set(key, n);
      return n;
    },
    blocked: (id, line) => (byConversation.get(id)?.failures.get(norm(line)) ?? 0) >= MAX_FAILURES,
    noteDecline(id, effects) {
      for (const e of effects) stateOf(id).declined.add(e);
    },
    declined: (id, effect) => byConversation.get(id)?.declined.has(effect) ?? false,
    markStopped(id) {
      stateOf(id).stopped = true;
    },
    takeStopped(id) {
      const s = byConversation.get(id);
      if (!s?.stopped) return false;
      s.stopped = false;
      return true;
    },
  };
}
