import { AbortedError } from '../ibm/errors.js';
import { toOpenAITools } from '../tools/registry.js';
import type { ToolContext } from '../tools/types.js';
import type { ClaudeChatArgs } from './claude.js';
import type { SSEEvent } from './sse-types.js';
import { captureModelInput } from './capture.js';
import { promptFor } from './systemPrompt.js';
import { modelEventSink } from '../changes/modelEvent.js';
import { lazyRecorder } from '../changes/recorder.js';
import { logModelFailure } from './failureLog.js';
import { Sources } from './sources.js';
import { OPENROUTER_KEY_REJECTED } from './keyMessages.js';
import { EventChannel, guarded, redactor, toolRunner } from './toolResult.js';

/** The only place the OpenRouter key is sent. */
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash';

/** The model slug every OpenRouter question uses. */
export function openrouterModel(): string {
  return process.env.AA_OPENROUTER_MODEL || DEFAULT_MODEL;
}
const MAX_TURNS = 50;

const KEY_REJECTED = OPENROUTER_KEY_REJECTED;
const NO_CREDIT = 'Your OpenRouter account has no credit for this model.';
const RATE_LIMITED = 'OpenRouter is rate-limiting this key. Try again in a minute.';
const MODEL_FAILED = 'The model could not answer.';
const REFUSED = 'The model declined to answer this request.';
const CUT_OFF = 'The answer was cut off.';
const TRUNCATED = 'The answer was cut off before a tool call was complete. Ask a narrower question.';
const TOO_MANY_TURNS = `Stopped after ${MAX_TURNS} steps without a final answer. Ask a narrower question.`;

export type OpenAIToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };

/** One message in OpenAI chat completions format: the history the browser keeps for OpenRouter. */
export type OpenAIMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
};

export type OpenRouterChatArgs = Omit<ClaudeChatArgs, 'history' | 'makeClient'> & {
  /** The caller's OpenRouter key is `modelKey`. */
  history: OpenAIMessage[];
  fetchFn?: typeof fetch;
  /** Waits before the one retry; a test passes a stub. */
  sleep?: (ms: number) => Promise<void>;
};

const RETRY_DEFAULT_MS = 2000;
const RETRY_MAX_MS = 10_000;

/** Rate limits and server errors are worth one more try; a refused key, no credit or a bad request are not. */
const isTemporary = (status: number): boolean => status === 429 || (status >= 500 && status <= 599);

/** The wait before the retry: `Retry-After` in seconds, at most 10 s, else 2 s. */
function retryDelayMs(res: Response): number {
  const seconds = Number(res.headers.get('Retry-After'));
  return res.headers.get('Retry-After') && Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, RETRY_MAX_MS) : RETRY_DEFAULT_MS;
}

/** OpenRouter refused or failed the request. The SSE event uses the status only; the type and message are for the log. */
class OpenRouterError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: { type?: string; message?: string } = {},
  ) {
    super(`OpenRouter request failed with status ${status}.`);
  }
}

function errorEvent(err: unknown): SSEEvent {
  const status = err instanceof OpenRouterError ? err.status : 0;
  if (status === 401) return { event: 'error', data: { message: KEY_REJECTED, recoverable: false } };
  if (status === 402) return { event: 'error', data: { message: NO_CREDIT, recoverable: false } };
  if (status === 429) return { event: 'error', data: { message: RATE_LIMITED, recoverable: true } };
  return { event: 'error', data: { message: MODEL_FAILED, recoverable: false } };
}

function detailOf(e: { type?: unknown; message?: unknown } | undefined): { type?: string; message?: string } {
  return {
    type: typeof e?.type === 'string' ? e.type : undefined,
    message: typeof e?.message === 'string' ? e.message : undefined,
  };
}

/** The first bytes of a response body, at most `max`; the rest is not read. */
async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const parts: Uint8Array[] = [];
  let got = 0;
  try {
    while (got < max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(parts).subarray(0, max).toString('utf8');
}

/** The error type and message from a failed response's JSON body, or nothing when it is not that. Reads at most 4 KB. */
async function errorDetail(res: Response): Promise<{ type?: string; message?: string }> {
  try {
    return detailOf((JSON.parse(await readCapped(res, 4096)) as { error?: { type?: unknown; message?: unknown } }).error);
  } catch {
    return {};
  }
}

type StreamChunk = {
  error?: { code?: unknown; type?: unknown; message?: unknown };
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  choices?: {
    delta?: {
      content?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
    finish_reason?: string | null;
  }[];
};

/** One assistant turn as it arrived: its text, its tool calls in index order, and why it stopped. */
type Turn = { text: string; calls: OpenAIToolCall[]; finish: string | null };

/** Yields the JSON payload of each `data:` line; comment lines (keepalives) are skipped; `[DONE]` ends it. */
async function* dataLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      finished = done;
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = done ? '' : lines.pop()!;
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '');
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        if (data) yield data;
      }
      if (done) return;
    }
  } finally {
    // Stopped before the end (an error chunk, [DONE] with more after it, an abort): free the connection.
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Arguments arrive as a JSON string; empty means none. Unparseable text is passed on, to fail validation. */
function parseArguments(args: string): unknown {
  if (args.trim() === '') return {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

/** History keeps only arguments that are a JSON object: some providers reject anything else on the next turn. */
function historyArguments(args: string): string {
  try {
    const parsed: unknown = JSON.parse(args);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? args : '{}';
  } catch {
    return '{}';
  }
}

/**
 * One question, answered by a model on OpenRouter using only the read tools. Same events and
 * order rules as claudeChat; the history is in OpenAI chat completions format.
 */
export async function* openrouterChat(args: OpenRouterChatArgs): AsyncGenerator<SSEEvent> {
  const { modelKey, ibmKey, ibm, tools, history, userMessage, signal } = args;
  const sysPrompt = promptFor({ skills: args.skills, tools });
  const fetchFn = args.fetchFn ?? fetch;
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const model = openrouterModel();
  // Server setting only, never from a request. Exactly 'allow' lets providers that keep or train on data answer.
  const dataCollection = process.env.AA_OPENROUTER_DATA_COLLECTION === 'allow' ? 'allow' : 'deny';
  const redact = redactor([modelKey, ibmKey, ...(args.secrets ?? [])]);
  const safe = (e: SSEEvent): SSEEvent => JSON.parse(redact(JSON.stringify(e))) as SSEEvent;
  const isAbort = (err: unknown): boolean =>
    err instanceof AbortedError || (err as { name?: unknown } | null)?.name === 'AbortError' || signal.aborted;

  const apiTools = toOpenAITools(tools);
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
  const runCall = toolRunner({ tools, ctx, push: channel.push, redact, isAbort, record: ctx.changes && lazyRecorder(ctx.changes, redact, ctx.conversationId), sources });

  const appended: OpenAIMessage[] = [{ role: 'user', content: userMessage }];
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let turns = 0;

  /**
   * `keep: false` appends nothing, so the browser keeps only its prior history. With no assistant
   * turn yet there is nothing worth keeping either: a retry sends the question again.
   */
  function* finish(error?: SSEEvent, keep = true): Generator<SSEEvent> {
    if (error) yield error;
    yield { event: 'usage', data: { input_tokens: inputTokens, output_tokens: outputTokens, cost_usd: costUsd } };
    const answered = appended.some((m) => m.role === 'assistant');
    yield safe({ event: 'history_append', data: { messages: keep && answered ? appended : [] } });
    yield { event: 'done', data: { turn_count: turns } };
  }

  function send(): Promise<Response> {
    const body = {
      model,
      messages: [{ role: 'system', content: sysPrompt }, ...history, ...appended],
      tools: apiTools,
      stream: true,
      usage: { include: true },
      provider: { data_collection: dataCollection },
    };
    captureModelInput(body);
    return fetchFn(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${modelKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      // The key must never follow a redirect to another host: a 3xx is an error below.
      redirect: 'manual',
      signal,
    });
  }

  /**
   * Sends the turn's request. A temporary failure (429, 5xx, a network error) is tried once more
   * after a short wait. Nothing has been streamed yet, so the retry is safe; an abort is never retried.
   */
  async function sendWithRetry(): Promise<Response> {
    let wait = RETRY_DEFAULT_MS;
    try {
      const res = await send();
      if (res.ok || !isTemporary(res.status)) return res;
      wait = retryDelayMs(res);
      await res.body?.cancel().catch(() => undefined);
    } catch (err) {
      if (isAbort(err)) throw err;
    }
    await sleep(wait);
    if (signal.aborted) throw new AbortedError();
    return send();
  }

  async function streamTurn(): Promise<Turn> {
    const res = await sendWithRetry();
    if (!res.ok || !res.body) {
      throw new OpenRouterError(res.status, await errorDetail(res));
    }

    let text = '';
    let finishReason: string | null = null;
    const calls = new Map<number, OpenAIToolCall>();
    for await (const data of dataLines(res.body)) {
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(data) as StreamChunk;
      } catch {
        throw new OpenRouterError(0);
      }
      if (chunk.error) throw new OpenRouterError(typeof chunk.error.code === 'number' ? chunk.error.code : 0, detailOf(chunk.error));
      if (chunk.usage) {
        inputTokens += chunk.usage.prompt_tokens ?? 0;
        outputTokens += chunk.usage.completion_tokens ?? 0;
        costUsd += chunk.usage.cost ?? 0;
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta;
      if (d?.content) {
        text += d.content;
        channel.push({ event: 'text_delta', data: { delta: d.content } });
      }
      for (const [n, piece] of (d?.tool_calls ?? []).entries()) {
        const index = piece.index ?? n;
        const call = calls.get(index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
        if (piece.id && !call.id) call.id = piece.id;
        if (piece.function?.name && !call.function.name) call.function.name = piece.function.name;
        call.function.arguments += piece.function?.arguments ?? '';
        calls.set(index, call);
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
    const ordered = [...calls]
      .sort((a, b) => a[0] - b[0])
      .map(([index, c]) => ({ ...c, id: c.id || `call_${turns}_${index}` }));
    return { text, calls: ordered, finish: finishReason };
  }

  try {
    while (turns < MAX_TURNS) {
      if (signal.aborted) return;
      turns++;
      let turn: Turn;
      try {
        turn = yield* guarded(channel.until(streamTurn(), signal), safe);
      } catch (err) {
        if (isAbort(err)) return;
        const failure = err instanceof OpenRouterError ? err : undefined;
        logModelFailure(
          { provider: 'openrouter', status: failure?.status, type: failure?.detail.type, message: failure?.detail.message ?? (err instanceof Error ? err.message : String(err)) },
          redact,
        );
        // Tokens spent so far are still reported; history keeps the completed turns.
        yield* finish(errorEvent(err));
        return;
      }

      if (turn.finish === 'content_filter') {
        yield* finish({ event: 'error', data: { message: REFUSED, recoverable: false } }, false);
        return;
      }
      // Tools run only when the model stopped to call them (or, defensively, said stop). Any other
      // ending, including a stream cut off with no finish reason, may have cut the arguments short.
      if (turn.calls.length > 0 && turn.finish !== 'tool_calls' && turn.finish !== 'stop') {
        yield* finish({ event: 'error', data: { message: TRUNCATED, recoverable: false } });
        return;
      }
      // Without tool calls, only a complete, non-empty answer is kept. Partial text was already streamed.
      if (turn.calls.length === 0 && turn.finish === 'length' && turn.text !== '') {
        yield* finish({ event: 'error', data: { message: CUT_OFF, recoverable: false } });
        return;
      }
      if (turn.calls.length === 0 && (turn.finish === null || turn.finish === 'error' || turn.text === '')) {
        yield* finish(errorEvent(undefined));
        return;
      }
      if (turn.calls.length === 0) {
        appended.push({ role: 'assistant', content: turn.text });
        // The app, not the model, lists the sources. It goes out as the end of the answer text.
        const list = sources.event(turn.text);
        if (list) yield safe(list);
        yield* finish();
        return;
      }

      const historyCalls = turn.calls.map((c) => ({
        ...c,
        function: { ...c.function, arguments: historyArguments(c.function.arguments) },
      }));
      appended.push({ role: 'assistant', content: turn.text || null, tool_calls: historyCalls });
      const work = Promise.all(
        turn.calls.map((c) => runCall({ id: c.id, name: c.function.name, input: parseArguments(c.function.arguments) })),
      );
      const results = yield* guarded(channel.until(work, signal), safe);
      turn.calls.forEach((c, i) => appended.push({ role: 'tool', tool_call_id: c.id, content: results[i].content }));
    }
    await modelEvent('step_limit', `stopped after ${MAX_TURNS} steps`);
    yield* finish({ event: 'error', data: { message: TOO_MANY_TURNS, recoverable: true } });
  } catch (err) {
    if (isAbort(err)) return;
    throw err;
  }
}
