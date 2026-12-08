import type { ChangeContext } from '../tools/types.js';
import type { DeleteTimings, ModelName, RecordEvent, Store } from '../store/types.js';

/** Recorded where a conversation or a model version cannot be known. */
export const UNKNOWN = 'unknown';

export type Recorder = (type: RecordEvent['type'], detail: Record<string, unknown>) => Promise<void>;

/** Appends one record for this user. Every detail passes the key redactor first. */
export function createRecorder(deps: {
  store: Store;
  iamId: string;
  model: ModelName;
  redact?: (s: string) => string;
  /** The conversation and the model's version, when known. A value that is not known is recorded as "unknown". */
  conversationId?: string;
  modelVersion?: string;
}): Recorder {
  const redact = deps.redact ?? ((s: string) => s);
  const known = (v: string | undefined): string => (v ? redact(v) : UNKNOWN);
  return (type, detail) => {
    // Timings are numbers kept beside the detail, not inside it.
    const { timings, ...rest } = detail;
    return deps.store.appendRecord({
      time: new Date().toISOString(),
      iam_id: deps.iamId,
      type,
      model: deps.model,
      conversation_id: known(deps.conversationId),
      model_version: known(deps.modelVersion),
      detail: JSON.parse(redact(JSON.stringify(rest))) as Record<string, unknown>,
      ...(timings ? { timings: timings as DeleteTimings } : {}),
    });
  };
}

/** A recorder for a change context: the user is looked up when the first record is written. */
export function lazyRecorder(cc: ChangeContext, redact: (s: string) => string, conversationId?: string): Recorder {
  return async (type, detail) => {
    const { iamId } = await cc.identity();
    const modelVersion = await cc.modelVersion?.().catch(() => undefined);
    await createRecorder({ store: cc.store, iamId, model: cc.model, redact, conversationId, modelVersion })(type, detail);
  };
}
