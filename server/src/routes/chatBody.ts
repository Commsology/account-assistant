import { z } from 'zod';
import { PASTED_REFUSAL, pastedSecret } from '../model/pasted.js';
import { allowedClaudeModel } from '../model/claudeModels.js';
import type { ModelId } from '../model/sse-types.js';

export const MALFORMED = 'Malformed request.';
const OTHER_MODEL = 'This conversation was started with another model. Start a new task.';
const BAD_SHAPE = 'The request is not in the expected shape.';
const HOLDS_SECRET = 'That message holds a secret. Remove it and try again.';

// Block shapes are not deep-checked: the model SDK or provider validates them and the server stores nothing.
// `role` and `model` are checked by hand below, so each failure gets its own message.
const messageParam = z
  .object({
    role: z.string(),
    content: z.union([z.string(), z.array(z.object({}).passthrough()), z.null()]),
  })
  .passthrough();
const bodySchema = z.object({
  history: z.array(messageParam),
  message: z.string().min(1).max(20_000),
  model: z.unknown().optional(),
  conversation_id: z.unknown().optional(),
  claude_model: z.unknown().optional(),
  spend_limit_usd: z.unknown().optional(),
  spent_usd: z.unknown().optional(),
});

export type HistoryMessage = z.infer<typeof messageParam>;
export const MODELS: readonly ModelId[] = ['claude', 'openrouter', 'bob', 'ibm'];
const ROLES: Record<ModelId, readonly string[]> = {
  claude: ['user', 'assistant'],
  openrouter: ['user', 'assistant', 'tool'],
  bob: ['user', 'assistant'],
  ibm: ['user', 'assistant'],
};
const CONVERSATION_ID = /^[A-Za-z0-9-]{8,64}$/;

// Shorter values are not plausible keys; a malformed header must not make ordinary text look like a secret.
const MIN_KEY = 8;

const APP_NOTE = 'Approval result from the app:';
const APP_NOTE_MAX = 1000;

/** Null when the history is acceptable for the model, else the message for the 400. */
function historyProblem(model: ModelId, history: HistoryMessage[]): string | null {
  // `system` is never accepted: a caller could use it to rewrite the model's instructions.
  if (history.some((m) => !['user', 'assistant', 'tool', 'system'].includes(m.role) || m.role === 'system')) {
    return MALFORMED;
  }
  // The app's note about a decision is one short line.
  if (history.some((m) => typeof m.content === 'string' && m.content.startsWith(APP_NOTE) && m.content.length > APP_NOTE_MAX)) {
    return MALFORMED;
  }
  const otherModel = history.some((m) => {
    if (model === 'openrouter') return Array.isArray(m.content);
    // Claude, IBM and Bob keep no tool turns or OpenAI-style fields; Bob also keeps text only.
    const foreign = m.role === 'tool' || m.content === null || 'tool_calls' in m || 'tool_call_id' in m;
    return foreign || (model === 'bob' && typeof m.content !== 'string');
  });
  if (otherModel) return OTHER_MODEL;
  return history.every((m) => ROLES[model].includes(m.role)) ? null : MALFORMED;
}

export type ChatBody =
  | { ok: true; model: ModelId; history: HistoryMessage[]; message: string; conversationId: string; claudeModel?: string; spendLimitUsd?: number; spentUsd?: number }
  | { ok: false; status: 400; error: string };

/**
 * Checks a chat request body. `exact` lists values (such as the user's own keys) that must not appear in the message or
 * the history. `conversation_id` is required.
 */
export function parseChatBody(body: unknown, exact: readonly string[] = []): ChatBody {
  const bad = (error: string): ChatBody => ({ ok: false, status: 400, error });
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return bad(BAD_SHAPE);
  const model = parsed.data.model === undefined ? 'claude' : parsed.data.model;
  if (typeof model !== 'string' || !MODELS.includes(model as ModelId)) return bad(MALFORMED);
  const cid = parsed.data.conversation_id;
  if (cid === undefined) return bad(BAD_SHAPE);
  if (cid !== undefined && (typeof cid !== 'string' || !CONVERSATION_ID.test(cid))) return bad(BAD_SHAPE);
  const problem = historyProblem(model as ModelId, parsed.data.history);
  if (problem) return bad(problem);
  if (pastedSecret(parsed.data.message, exact) !== null) return bad(PASTED_REFUSAL);
  const held = exact.filter((v) => v.length >= MIN_KEY);
  if (held.length > 0) {
    const text = JSON.stringify([parsed.data.message, parsed.data.history]);
    if (held.some((v) => text.includes(v) || text.includes(JSON.stringify(v).slice(1, -1)))) return bad(HOLDS_SECRET);
  }
  // Only an exact allow-list id survives; anything else is dropped here and the server's default applies.
  const claudeModel = model === 'claude' ? allowedClaudeModel(parsed.data.claude_model) : undefined;
  // The web app's own spending limit and what the conversation has spent so far, only to mark a run that reached the limit.
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const limit = num(parsed.data.spend_limit_usd);
  const spent = num(parsed.data.spent_usd);
  return {
    ok: true,
    model: model as ModelId,
    history: parsed.data.history,
    message: parsed.data.message,
    conversationId: cid ?? '',
    ...(claudeModel && { claudeModel }),
    ...(limit !== undefined && { spendLimitUsd: limit, spentUsd: spent ?? 0 }),
  };
}
