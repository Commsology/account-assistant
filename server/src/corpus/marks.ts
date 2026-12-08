import type { EntryMark } from '../store/types.js';
import type { Entry } from './types.js';

/** What to tell a reader about how far an entry has been proved: a real build beats the written level. */
export function verificationLabel(e: Entry, marks: EntryMark[]): string {
  const mark = marks.find((m) => m.entry_id === e.id);
  if (mark) return `built for real on ${mark.date}`;
  return e.verification === 'documented' ? 'not yet built for real' : e.verification;
}
