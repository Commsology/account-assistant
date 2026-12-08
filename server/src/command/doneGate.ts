// The done gate (spec 4.3, issue 221). What each approved change's read-back showed is kept here, by conversation, by
// the app, so the model's words cannot change it. The next answer in the conversation is checked against it: it must
// name a read-back command that ran after the change and showed the change. Memory only; a restart empties it.

import { judge, type ReadBack } from './readBack.js';

export type ReadBackStatus = 'shown' | 'not_found' | 'unchanged' | 'unreadable' | 'none';

export type GateEntry = {
  line: string;
  status: ReadBackStatus;
  /** The read line the app ran. Absent when the kind has no read-back. */
  command?: string;
  rb?: ReadBack;
};

export const NOT_VERIFIED = 'Not verified: the app could not confirm this change from the account.';

export interface DoneGate {
  /** The lines of an approved card that ran, with what their read-backs showed. Replaces nothing: it adds to the open list. */
  record(conversationId: string, entries: GateEntry[]): void;
  /** A read the model ran. After a change, a read that shows it makes that change verified. */
  noteRead(conversationId: string, line: string, exitCode: number | null, text: string): void;
  /** Whether a change is waiting for the next answer to be checked. */
  isOpen(conversationId: string): boolean;
  /** The read commands of the open changes that can be read again. */
  readCommands(conversationId: string): string[];
  /**
   * Checks an answer against the open changes and settles them unless a retry is asked for. `final` is the second try:
   * a retry then becomes unverified.
   */
  check(conversationId: string, answer: string, final: boolean): 'ok' | 'retry' | 'unverified';
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
const verified = (e: GateEntry): boolean => e.status === 'shown' || e.status === 'not_found';

export function createDoneGate(): DoneGate {
  const open = new Map<string, GateEntry[]>();
  return {
    record(id, entries) {
      if (entries.length > 0) open.set(id, [...(open.get(id) ?? []), ...entries]);
    },
    noteRead(id, line, exitCode, text) {
      for (const e of open.get(id) ?? []) {
        // Only the app's own derived read counts: a variant with another flag, a pipe or a second command does not.
        if (!e.rb || !e.command || squash(line) !== squash(e.command)) continue;
        const j = judge(e.rb, { exitCode, text });
        if (j !== 'unchanged') e.status = j;
      }
    },
    isOpen: (id) => open.has(id),
    readCommands: (id) => (open.get(id) ?? []).flatMap((e) => (e.command ? [e.command] : [])),
    check(id, answer, final) {
      const entries = open.get(id);
      if (!entries) return 'ok';
      const text = squash(answer);
      const cited = (e: GateEntry): boolean => e.command !== undefined && text.includes(squash(e.command));
      // A change the account does not show, or that has no read-back, cannot be fixed by another answer.
      const outcome = entries.some((e) => e.status === 'none' || e.status === 'unchanged') ? 'unverified' : entries.every((e) => verified(e) && cited(e)) ? 'ok' : final ? 'unverified' : 'retry';
      if (outcome !== 'retry') open.delete(id);
      return outcome;
    },
  };
}
