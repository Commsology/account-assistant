import { AbortedError, ApiError } from '../ibm/errors.js';
import type { Recorder } from '../changes/recorder.js';
import { RemoteFailed, RemoteUnavailable } from '../tools/remoteErrors.js';
import type { ReadTool, ToolContext } from '../tools/types.js';
import type { SSEEvent } from './sse-types.js';
import type { Sources } from './sources.js';
import { maskInput } from '../deploy/secretInput.js';

/**
 * The parts of a chat loop that do not depend on the model provider: the event channel,
 * the key guard, running a tool call and turning its result into text for the model.
 */

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Merges events pushed from callbacks (stream text, tool emits) into the generator,
 * so they reach the browser while the work that produces them is still running.
 */
export class EventChannel {
  private buf: SSEEvent[] = [];
  private wake: (() => void) | null = null;

  push = (e: SSEEvent): void => {
    this.buf.push(e);
    this.notify();
  };

  private notify(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  /**
   * Yields pushed events until `work` settles, then returns its value or throws its error.
   * An abort ends the wait with AbortedError even if `work` never settles.
   */
  async *until<T>(work: Promise<T>, signal: AbortSignal): AsyncGenerator<SSEEvent, T> {
    // Held in an object: the callbacks set it, which control-flow narrowing cannot see.
    const state: { outcome: Outcome<T> | null } = { outcome: null };
    const settle = (o: Outcome<T>) => {
      if (state.outcome) return;
      state.outcome = o;
      this.notify();
    };
    const onAbort = () => settle({ ok: false, error: new AbortedError() });
    work.then(
      (value) => settle({ ok: true, value }),
      (error: unknown) => settle({ ok: false, error }),
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        while (this.buf.length) yield this.buf.shift()!;
        if (state.outcome) break;
        await new Promise<void>((resolve) => (this.wake = resolve));
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    const o = state.outcome;
    if (!o.ok) throw o.error;
    return o.value;
  }
}

/** Replaces every occurrence of either key. A last guard on output, not the main control. */
export function redactor(keys: string[]): (s: string) => string {
  const live = keys.filter((k) => k.length > 0);
  return (s) => live.reduce((acc, k) => acc.split(k).join('[redacted]'), s);
}

/** Re-yields events through the key guard and returns the inner generator's result. */
export async function* guarded<T>(
  inner: AsyncGenerator<SSEEvent, T>,
  safe: (e: SSEEvent) => SSEEvent,
): AsyncGenerator<SSEEvent, T> {
  for (;;) {
    const step = await inner.next();
    if (step.done) return step.value;
    yield safe(step.value);
  }
}

/** A short, fixed-shape description of a tool failure: never a message, stack or key. */
function failure(toolName: string, err: unknown): string {
  // The local service's own failure text is fixed or written by the service: the user and the model need it ("close aa and start it again").
  if (err instanceof RemoteUnavailable || err instanceof RemoteFailed) return err.message.startsWith(`${toolName} failed`) ? err.message : `${toolName} failed: ${err.message}`;
  const cls = err instanceof Error ? err.constructor.name : 'Error';
  const status = err instanceof ApiError ? ` ${err.status}` : '';
  return `${toolName} failed: ${cls}${status}`;
}

const UNCHECKED_SHOWN = 20;
const REASONS_SHOWN = 10;
const REASON_CHARS = 120;

/**
 * What the model sees of an unchecked list. A short list goes as it is. A long one (a failed audit
 * can have a thousand) goes as the total, the counts per reason, the first scopes and how many were
 * left out, so the model still knows the size of the gap. The browser and CLI get the full list.
 */
export function boundUnchecked<T extends { scope: string; reason: string }>(list: T[]): unknown {
  if (list.length <= UNCHECKED_SHOWN) return list;
  const counts = new Map<string, number>();
  for (const u of list) {
    const k = u.reason.slice(0, REASON_CHARS);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const by_reason = [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, REASONS_SHOWN)
    .map(([reason, count]) => ({ reason, count }));
  return {
    total: list.length,
    by_reason,
    first: list.slice(0, UNCHECKED_SHOWN).map((u) => ({ scope: u.scope.slice(0, REASON_CHARS), reason: u.reason.slice(0, REASON_CHARS) })),
    omitted: list.length - UNCHECKED_SHOWN,
  };
}

/** Tool data (the audit summary) can carry its own copy of the unchecked list; bound that too. */
function boundDataUnchecked(data: unknown): unknown {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const d = data as { unchecked?: unknown };
    if (Array.isArray(d.unchecked)) return { ...d, unchecked: boundUnchecked(d.unchecked) };
  }
  return data;
}

/** A tool call as the model made it, whatever the provider's wire format. */
export type ToolCall = { id: string; name: string; input: unknown };
/** What goes back to the model for one call: redacted text, and whether it is an error. */
export type ToolOutcome = { content: string; isError: boolean };

export type ToolRunnerDeps = {
  tools: ReadTool[];
  ctx: ToolContext;
  push: (e: SSEEvent) => void;
  redact: (s: string) => string;
  /** True when `err` means the user stopped the request; such errors are rethrown. */
  isAbort: (err: unknown) => boolean;
  /** When set, every call is appended to the user's record. A failure to record never stops a read. */
  record?: Recorder;
  /** When set, sees every outcome, so the app can list the sources a question used. */
  sources?: Sources;
};

/**
 * Runs one tool call: emits tool_start and tool_result, validates the input against the tool's
 * schema, and never throws for a bad call or a failed tool, only for an abort. An unknown tool,
 * invalid input or a failure becomes an error outcome the model can read and recover from.
 */
export function toolRunner(deps: ToolRunnerDeps): (call: ToolCall) => Promise<ToolOutcome> {
  const { ctx, push, redact, isAbort } = deps;
  const byName = new Map(deps.tools.map((t) => [t.name, t]));
  /** What one call did, for its record. One per call: calls can run at the same time. */
  type Meta = { count?: number; calls: unknown[]; commands?: unknown[]; foreign?: true };
  const run = async (call: ToolCall, meta: Meta): Promise<ToolOutcome> => {
    const errorResult = (content: string, calls: ApiError['call'][] = []): ToolOutcome => {
      meta.calls = calls;
      push({
        event: 'tool_result',
        data: { call_id: call.id, tool_name: call.name, unchecked: [], calls, is_error: true },
      });
      return { content: redact(content), isError: true };
    };
    push({ event: 'tool_start', data: { call_id: call.id, tool_name: call.name, tool_input: maskInput(call.input) } });
    const tool = byName.get(call.name);
    if (!tool) {
      meta.foreign = true;
      return errorResult(`Unknown tool: ${call.name}. Use only the tools you were given.`);
    }
    // The model's input is not trusted to match the schema, so validate here.
    const parsed = tool.input.safeParse(call.input);
    if (!parsed.success) {
      return errorResult(JSON.stringify({ error: `Invalid input for ${call.name}`, input: maskInput(call.input) }));
    }
    try {
      const r = await tool.run(ctx, parsed.data);
      meta.count = r.count;
      meta.calls = r.calls;
      meta.commands = r.commands;
      push({
        event: 'tool_result',
        data: {
          call_id: call.id,
          tool_name: call.name,
          count: r.count,
          unchecked: r.unchecked,
          calls: r.calls,
          is_error: false,
        },
      });
      const content = JSON.stringify({
        data: boundDataUnchecked(r.data),
        count: r.count,
        unchecked: boundUnchecked(r.unchecked),
        calls: r.calls,
      });
      return { content: redact(content), isError: false };
    } catch (err) {
      if (isAbort(err)) throw err;
      return errorResult(failure(call.name, err), err instanceof ApiError ? [err.call] : []);
    }
  };
  const record = deps.record;
  return async (call) => {
    const meta: Meta = { calls: [] };
    const outcome = await run(call, meta);
    deps.sources?.observe(call.name, outcome);
    if (!record) return outcome;
    try {
      await record('tool_call', { tool: call.name, input: maskInput(call.input), is_error: outcome.isError, count: meta.count, calls: meta.calls, ...(meta.commands ? { commands: meta.commands } : {}) });
      if (meta.foreign) await record('model_event', { kind: 'foreign_tool', reason: `tool name: ${call.name}`.slice(0, 200) });
    } catch (err) {
      // Class only. A read still answers when the record cannot be written.
      console.error('record failed:', err instanceof Error ? err.constructor.name : typeof err);
    }
    return outcome;
  };
}
