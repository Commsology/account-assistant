import Anthropic from '@anthropic-ai/sdk';
import type { IbmClient } from '../ibm/client.js';
import { AbortedError } from '../ibm/errors.js';
import { toAnthropicTools } from '../tools/registry.js';
import type { ChangeContext, ReadTool, ToolContext } from '../tools/types.js';
import { modelEventSink } from '../changes/modelEvent.js';
import { lazyRecorder } from '../changes/recorder.js';
import { logModelFailure, type ModelFailure } from './failureLog.js';
import type { InferenceSettings } from './ibmSettings.js';
import { allowedClaudeModel, DEFAULT_CLAUDE_MODEL } from './claudeModels.js';
import { Sources } from './sources.js';
import { ANTHROPIC_KEY_REJECTED } from './keyMessages.js';
import { EventChannel, guarded, redactor, toolRunner, type ToolCall } from './toolResult.js';
import type { SSEEvent } from './sse-types.js';
import { captureModelInput } from './capture.js';
import { promptFor } from './systemPrompt.js';
import type { SkillSummary } from '../skills/load.js';

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;
type ToolUseBlock = Anthropic.Beta.BetaToolUseBlock;
type ToolResultBlock = Anthropic.Beta.BetaToolResultBlockParam;

const MAX_TURNS = 50;
const IBM_MAX_TOKENS = 8192;

/**
 * The model for one question. `chosen` is what the request asked for: it counts only when it is exactly on the
 * allow-list. Otherwise the startup default applies (AA_CLAUDE_MODEL, and Sonnet when that is unset or not on the list).
 */
export function claudeModel(chosen?: unknown): string {
  return allowedClaudeModel(chosen) ?? allowedClaudeModel(process.env.AA_CLAUDE_MODEL) ?? DEFAULT_CLAUDE_MODEL;
}

export type RequestTokens = { input: number; cacheRead: number; cacheWrite: number; output: number };

/**
 * List price in US dollars per million tokens for one request. `input` is the uncached part
 * only; cache reads cost 0.1x the input rate and cache writes (5 minute) 1.25x. Haiku 5.5 has
 * a higher rate card when that request's whole prompt (uncached + read + write) is over 100K.
 */
export function requestCostUsd(model: string, t: RequestTokens): number {
  let inRate = 4;
  let outRate = 20;
  let readRate = 0.2;
  let writeRate = 5;
  if (model === 'claude-sonnet-5-5') {
    inRate = 2;
    outRate = 10;
    writeRate = 2.5;
  } else if (model === 'claude-haiku-5-5') {
    const long = t.input + t.cacheRead + t.cacheWrite > 100_000;
    inRate = long ? 0.5 : 0.1;
    outRate = long ? 2.5 : 0.5;
    readRate = inRate * 0.1;
    writeRate = inRate * 1.25;
  }
  return (t.input * inRate + t.cacheRead * readRate + t.cacheWrite * writeRate + t.output * outRate) / 1_000_000;
}

const KEY_REJECTED = ANTHROPIC_KEY_REJECTED;
const OUT_OF_CREDIT = 'Your Anthropic account has run out of credit. Add credit, then try again.';
const RATE_LIMITED = 'Anthropic is busy right now. Wait a minute and try again.';
const OVERLOADED = 'Claude is overloaded; try again in a minute.';
const IBM_KEY_REJECTED = 'IBM Cloud inference did not accept the key. Check AA_IBM_INFERENCE_KEY and AA_IBM_INFERENCE_PROJECT.';
const IBM_RATE_LIMITED = 'IBM Cloud inference is busy right now. Wait a minute and try again.';
const MODEL_FAILED = 'The model could not answer. Try again.';
const REFUSED = 'The model declined to answer this request.';
const TRUNCATED = 'The answer was cut off before a tool call was complete. Ask a narrower question.';
const TOO_MANY_TURNS = `Stopped after ${MAX_TURNS} steps without a final answer. Ask a narrower question.`;

export type ClaudeChatArgs = {
  /** The caller's Anthropic key. Used only to build the SDK client. */
  modelKey: string;
  /** The caller's IBM Cloud key. Passed only to tools, for the audit child process. */
  ibmKey: string;
  /** Other values never to show or log: the user's write key on the laptop (issue 218). */
  secrets?: string[];
  ibm: IbmClient;
  tools: ReadTool[];
  history: MessageParam[];
  userMessage: string;
  signal: AbortSignal;
  makeClient?: (key: string) => Anthropic;
  /** The conversation this question belongs to (the local app); empty or absent on the local service. */
  conversationId?: string;
  /** Present when this question may propose changes. */
  changes?: ChangeContext;
  /** The skills listed in the system prompt; the laptop app passes them. */
  skills?: SkillSummary[];
  /** The model the request asked for. Used only when it is on the allow-list (see claudeModel). */
  claudeModel?: string;
  /** Set by the `ibm` model: the request goes to IBM Cloud inference, with only the fields IBM supports, and its cost is unknown. */
  inference?: InferenceSettings;
};

/**
 * After a mid-output fallback, model-internal blocks before the last `fallback` block
 * must not be echoed back (model-migration guide, "Echoing fallback turns back").
 * With no fallback block the content is returned unchanged.
 */
function echoable(content: ContentBlock[]): ContentBlock[] {
  const lastFallback = content.map((b) => b.type).lastIndexOf('fallback');
  if (lastFallback < 0) return content;
  const internal = new Set(['thinking', 'redacted_thinking', 'tool_use', 'server_tool_use']);
  return content.filter((b, i) => i > lastFallback || !internal.has(b.type));
}

function isAbort(err: unknown, signal: AbortSignal): boolean {
  return err instanceof AbortedError || err instanceof Anthropic.APIUserAbortError || signal.aborted;
}

/** A 400 invalid_request_error whose message says the credit balance is too low. */
function isOutOfCredit(err: unknown): boolean {
  if (!(err instanceof Anthropic.BadRequestError)) return false;
  const body = err.error as { error?: { type?: unknown; message?: unknown } } | undefined;
  const inner = body?.error;
  return (
    err.status === 400 &&
    inner?.type === 'invalid_request_error' &&
    typeof inner.message === 'string' &&
    inner.message.toLowerCase().includes('credit balance')
  );
}

function failureOf(err: unknown, provider: ModelFailure['provider']): ModelFailure {
  if (err instanceof Anthropic.APIError) {
    const inner = (err.error as { error?: { type?: unknown; message?: unknown } } | undefined)?.error;
    return {
      provider,
      status: err.status,
      type: typeof inner?.type === 'string' ? inner.type : undefined,
      message: typeof inner?.message === 'string' ? inner.message : err.message,
    };
  }
  return { provider, message: err instanceof Error ? err.message : String(err) };
}

function apiErrorEvent(err: unknown, ibmInference: boolean): SSEEvent {
  if (err instanceof Anthropic.AuthenticationError) {
    return { event: 'error', data: { message: ibmInference ? IBM_KEY_REJECTED : KEY_REJECTED, recoverable: false } };
  }
  if (err instanceof Anthropic.RateLimitError) {
    return { event: 'error', data: { message: ibmInference ? IBM_RATE_LIMITED : RATE_LIMITED, recoverable: true } };
  }
  if (err instanceof Anthropic.APIError && err.status === 529) {
    return { event: 'error', data: { message: OVERLOADED, recoverable: true } };
  }
  if (isOutOfCredit(err)) {
    return { event: 'error', data: { message: OUT_OF_CREDIT, recoverable: false } };
  }
  return { event: 'error', data: { message: MODEL_FAILED, recoverable: false } };
}

/**
 * One question, answered by Claude using only the read tools. Streams events for the
 * browser and ends with exactly what the browser must append to its history.
 */
export async function* claudeChat(args: ClaudeChatArgs): AsyncGenerator<SSEEvent> {
  const { modelKey, ibmKey, ibm, tools, history, userMessage, signal } = args;
  const sysPrompt = promptFor({ skills: args.skills, tools });
  const redact = redactor([modelKey, ibmKey, ...(args.secrets ?? [])]);
  const safe = (e: SSEEvent): SSEEvent => JSON.parse(redact(JSON.stringify(e))) as SSEEvent;

  const inference = args.inference;
  const client = (args.makeClient ?? ((key) => new Anthropic({ apiKey: key, maxRetries: 1 })))(modelKey);
  const apiTools = toAnthropicTools(tools);
  const channel = new EventChannel();
  const ctx: ToolContext = {
    client: ibm,
    apiKey: ibmKey,
    signal,
    emit: channel.push,
    conversationId: args.conversationId ?? '',
    changes: args.changes && { ...args.changes, redact },
  };
  const modelEvent = modelEventSink(ctx.changes, ctx.conversationId, redact);
  const sources = new Sources();
  const runCall = toolRunner({ tools, ctx, push: channel.push, redact, isAbort: (err) => isAbort(err, signal), record: ctx.changes && lazyRecorder(ctx.changes, redact, ctx.conversationId), sources });

  const appended: MessageParam[] = [{ role: 'user', content: userMessage }];
  // inputTokens is the whole prompt: uncached, cache read and cache write tokens.
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  // Null for IBM Cloud inference: Claude's prices do not apply and IBM's prices are not known.
  let costUsd: number | null = inference ? null : 0;
  let turns = 0;
  const model = inference ? inference.model : claudeModel(args.claudeModel);
  // Haiku 5.5 has no server-side fallback: sending `fallbacks` to it would do nothing.
  const fallback = model === 'claude-haiku-5-5' ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const };

  /** `keep: false` appends nothing, so the browser keeps only its prior history. */
  function* finish(error?: SSEEvent, keep = true): Generator<SSEEvent> {
    if (error) yield error;
    yield {
      event: 'usage',
      data: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cost_usd: costUsd,
        model,
        cache_read_tokens: cacheReadTokens,
        cache_write_tokens: cacheWriteTokens,
      },
    };
    yield safe({ event: 'history_append', data: { messages: keep ? appended : [] } });
    yield { event: 'done', data: { turn_count: turns } };
  }

  async function runTool(block: ToolUseBlock): Promise<ToolResultBlock> {
    const call: ToolCall = { id: block.id, name: block.name, input: block.input };
    const { content, isError } = await runCall(call);
    const result: ToolResultBlock = { type: 'tool_result', tool_use_id: block.id, content };
    return isError ? { ...result, is_error: true } : result;
  }

  try {
    while (turns < MAX_TURNS) {
      if (signal.aborted) return;
      turns++;
      const params: Parameters<typeof client.beta.messages.stream>[0] = inference
        ? // IBM Cloud inference takes the Messages API with client tools only: none of the Claude-only fields.
          { model, max_tokens: IBM_MAX_TOKENS, system: sysPrompt, tools: apiTools, messages: [...history, ...appended] }
        : {
          model,
          max_tokens: 64000,
          thinking: { type: 'adaptive' },
          output_config: { effort: 'high' },
          ...fallback,
          // Render order is tools, system, messages. The marker on the system block caches the
          // static prefix (tools + system); the top-level marker follows the growing history.
          // Keep both free of anything that changes per request, or the prefix never matches.
          system: [{ type: 'text', text: sysPrompt, cache_control: { type: 'ephemeral' } }],
          cache_control: { type: 'ephemeral' },
          tools: apiTools,
          messages: [...history, ...appended],
        };
      captureModelInput(params);
      const stream = client.beta.messages.stream(params, { signal });
      stream.on('text', (delta) => channel.push({ event: 'text_delta', data: { delta } }));
      let message: Anthropic.Beta.BetaMessage;
      try {
        message = yield* guarded(channel.until(stream.finalMessage(), signal), safe);
      } catch (err) {
        if (isAbort(err, signal)) return;
        // Still report the tokens already spent and end with done. History keeps what this
        // request has appended so far: the user message, plus any completed tool turns (each
        // tool_use already has its tool_result). Only a refusal appends nothing.
        logModelFailure(failureOf(err, inference ? 'ibm' : 'anthropic'), redact);
        yield* finish(apiErrorEvent(err, inference !== undefined));
        return;
      }

      const u = message.usage;
      const cacheRead = u.cache_read_input_tokens ?? 0;
      const cacheWrite = u.cache_creation_input_tokens ?? 0;
      inputTokens += u.input_tokens + cacheRead + cacheWrite;
      cacheReadTokens += cacheRead;
      cacheWriteTokens += cacheWrite;
      outputTokens += u.output_tokens;
      if (costUsd !== null) costUsd += requestCostUsd(model, { input: u.input_tokens, cacheRead, cacheWrite, output: u.output_tokens });

      // A refusal can cut a tool_use off mid-input: never run that turn's tools. Append
      // nothing: resending the refused question would get every later question refused.
      if (message.stop_reason === 'refusal') {
        yield* finish({ event: 'error', data: { message: REFUSED, recoverable: false } }, false);
        return;
      }
      const content = echoable(message.content);
      const toolUses = content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
      // Tools run only when the model stopped to call them (or, defensively, ended its turn).
      // Any other stop with a tool_use (max_tokens, model_context_window_exceeded, ...) may have
      // cut the tool input short, and a truncated input can still pass validation: never run it.
      if (toolUses.length > 0 && message.stop_reason !== 'tool_use' && message.stop_reason !== 'end_turn') {
        yield* finish({ event: 'error', data: { message: TRUNCATED, recoverable: false } });
        return;
      }
      appended.push({ role: 'assistant', content });
      if (toolUses.length === 0) {
        // The app, not the model, lists the sources. It goes out as the end of the answer text.
        // Only after an answer that finished: a cut-off or empty turn gets no list.
        const answer = content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
        const list = message.stop_reason === 'end_turn' && answer !== '' ? sources.event(answer) : null;
        if (list) yield safe(list);
        yield* finish();
        return;
      }

      const results = yield* guarded(channel.until(Promise.all(toolUses.map(runTool)), signal), safe);
      appended.push({ role: 'user', content: results });
    }
    await modelEvent('step_limit', `stopped after ${MAX_TURNS} steps`);
    yield* finish({ event: 'error', data: { message: TOO_MANY_TURNS, recoverable: true } });
  } catch (err) {
    if (isAbort(err, signal)) return;
    throw err;
  }
}
