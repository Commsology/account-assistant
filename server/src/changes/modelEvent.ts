import type { ChangeContext } from '../tools/types.js';
import { lazyRecorder } from './recorder.js';

/** What the app saw the model do: a tool name that is not ours, a stop the app made, or a limit it hit. */
export type ModelEventKind = 'foreign_tool' | 'loop_stop' | 'not_verified' | 'step_limit' | 'cost_cap';

/** Writes one model_event record. Never rejects: an event that cannot be recorded does not change the answer. */
export type ModelEventSink = (kind: ModelEventKind, reason: string) => Promise<void>;

const REASON_MAX = 200;

/**
 * The reason is a short fixed sentence, or a tool name. Question text and tool input are never passed in. The recorder's
 * redactor still sees the reason, and it is cut to REASON_MAX characters.
 */
export function modelEventSink(cc: ChangeContext | undefined, conversationId: string, redact: (s: string) => string = (s) => s): ModelEventSink {
  if (!cc) return async () => undefined;
  const record = lazyRecorder(cc, redact, conversationId);
  return async (kind, reason) => {
    try {
      await record('model_event', { kind, reason: redact(reason).slice(0, REASON_MAX) });
    } catch (err) {
      // Class only: the message might hold the user's data.
      console.error('record failed:', err instanceof Error ? err.constructor.name : typeof err);
    }
  };
}
