import { BOB_KEY_REJECTED } from '../model/keyMessages.js';
import type { SSEEvent } from '../model/sse-types.js';

/** The name Bob gives our tools: `mcp__<server>__<tool>`, with the server named `aa` in the run's mcp.json. */
export const BOB_TOOL_PREFIX = 'mcp__aa__';
export const BOB_STOPPED = 'Bob stopped before it finished.';
const FOREIGN_TOOL = 'Bob tried to use a tool this app does not offer.';

export type StreamState = {
  /** The assistant's visible text so far; kept as the history for the next turn. */
  text: string;
  /** True once a `result` event has arrived. */
  finished: boolean;
  /** True once Bob has called a tool that is not one of ours. */
  foreign: boolean;
  /** The name of that tool, for the log. Never its parameters. */
  foreignTool?: string;
  /** The Bobcoins Bob reported in its result, when it gave any. */
  coins?: number;
  /** The names of the tools this run's tool server offers. Bob sometimes drops the prefix from these. */
  offered: ReadonlySet<string>;
};

export function newStreamState(offered: Iterable<string> = []): StreamState {
  return { text: '', finished: false, foreign: false, offered: new Set(offered) };
}

type BobLine = {
  type?: string;
  role?: string;
  content?: string;
  isReasoning?: boolean;
  tool_name?: string;
  status?: string;
  message?: unknown;
  error?: unknown;
  stats?: { input_tokens?: number; output_tokens?: number; session_costs?: number };
};

/**
 * Whether a Bob failure message says the key was refused. The wording is Bob's and is not documented where the app can
 * read it, so it is matched loosely; a live run with a refused key must confirm it. Only the verdict is used, never the text.
 */
export function bobKeyRefusedIn(text: string | undefined): boolean {
  return !!text && /\b40[13]\b|unauthori[sz]ed|invalid api key|api key.*(invalid|expired|rejected|revoked)|authentication (failed|error)/i.test(text);
}

const messageOf = (e: BobLine): string | undefined => (typeof e.message === 'string' ? e.message : typeof e.error === 'string' ? e.error : undefined);

const fixedError = (message: string): SSEEvent => ({ event: 'error', data: { message, recoverable: false } });

/**
 * One line of `bob run --format stream-json` as SSE events. Our own tool calls give no event here:
 * the tool server reports them, with counts and API calls, through the event channel. Upstream error
 * text is never passed on.
 */
export function translateLine(line: string, state: StreamState): SSEEvent[] {
  let e: BobLine;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null) return [];
    e = parsed as BobLine;
  } catch {
    return [];
  }
  switch (e.type) {
    case 'message':
      if (e.role !== 'assistant' || e.isReasoning || !e.content) return [];
      state.text += e.content;
      return [{ event: 'text_delta', data: { delta: e.content } }];
    case 'tool_use':
      if (e.tool_name?.startsWith(BOB_TOOL_PREFIX)) return [];
      // Bob 2.0.5 and 2.1.0 sometimes give the bare name of one of our tools; the tool server resolves it by that name.
      if (e.tool_name !== undefined && state.offered.has(e.tool_name)) return [];
      state.foreign = true;
      state.foreignTool = e.tool_name;
      return [fixedError(FOREIGN_TOOL)];
    case 'error':
      return [fixedError(bobKeyRefusedIn(messageOf(e)) ? BOB_KEY_REJECTED : BOB_STOPPED)];
    case 'result':
      state.finished = true;
      state.coins = e.stats?.session_costs;
      if (e.status !== 'success') return [fixedError(bobKeyRefusedIn(messageOf(e)) ? BOB_KEY_REJECTED : BOB_STOPPED)];
      return [
        {
          event: 'usage',
          data: {
            input_tokens: e.stats?.input_tokens ?? 0,
            output_tokens: e.stats?.output_tokens ?? 0,
            cost_usd: 0,
            bobcoins: e.stats?.session_costs ?? 0,
          },
        },
      ];
    default:
      return [];
  }
}

/** The status and message of a Bob line that reports a failure, for the log; null for any other line. */
export function bobFailureOf(line: string): { type?: string; message?: string } | null {
  try {
    const e = JSON.parse(line) as { type?: string; status?: string; message?: unknown; error?: unknown };
    if (e?.type === 'error' || (e?.type === 'result' && e.status !== 'success')) {
      const m = typeof e.message === 'string' ? e.message : typeof e.error === 'string' ? e.error : undefined;
      return { type: e.type === 'result' ? `result:${String(e.status)}` : 'error', message: m };
    }
  } catch {
    // not JSON: nothing to log
  }
  return null;
}

/**
 * Whether a Bob failure message says the run hit its cost cap or its turn limit. The wording is Bob's and is matched
 * loosely; a live run must confirm it. The reason is fixed text, never Bob's message.
 */
export function bobLimitOf(message: string | undefined): { kind: 'cost_cap' | 'step_limit'; reason: string } | undefined {
  if (!message) return undefined;
  if (/cost|budget|coin/i.test(message)) return { kind: 'cost_cap', reason: 'Bob stopped at its cost cap (3 Bobcoins).' };
  if (/turn/i.test(message)) return { kind: 'step_limit', reason: 'Bob stopped at its turn limit (50 turns).' };
  return undefined;
}
