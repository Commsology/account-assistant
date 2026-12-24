import type { AuditResult, AuditSummary, Unchecked } from '../audit/types.js';
import { keyRejectedFix } from '../model/keyMessages.js';
import type { SSEEvent } from '../model/sse-types.js';

export interface Out {
  write(s: string): unknown;
}

type ToolResult = Extract<SSEEvent, { event: 'tool_result' }>['data'];

export interface TurnResult {
  /** Text written after the last tool result; all the text if no tool was called or nothing followed the last one. */
  answer: string;
  /** All the text, in order, including notes written before tool calls. */
  transcript: string;
  tools: { name: string; count: number | undefined; unchecked: Unchecked[]; calls: ToolResult['calls']; is_error: boolean }[];
  unchecked: Unchecked[];
  /** US dollars; null after a Bob answer, whose cost is in Bobcoins and not known in dollars. */
  cost_usd: number | null;
  /** Bobcoins; null unless Bob answered. */
  bobcoins: number | null;
  error: string | null;
  audit_summary: AuditSummary | null;
  audit: AuditResult | null;
  /** A licence card: Bob would not start until its licence is accepted (issue 207). */
  licence: { token: string; files: string[] } | null;
  /** Messages to append to the history, in order, exactly as the server sent them. */
  history: unknown[];
  done: boolean;
}

/** Folds one turn's events into a result. In human mode it also prints as they arrive. */
export function createTurn(opts: { json: boolean; stdout: Out; stderr: Out }) {
  const r: TurnResult = {
    answer: '', transcript: '', tools: [], unchecked: [], cost_usd: 0, bobcoins: null, error: null,
    audit_summary: null, audit: null, licence: null, history: [], done: false,
  };
  const seen = new Set<string>();
  const human = !opts.json;

  const addUnchecked = (list: Unchecked[]): void => {
    for (const u of list) {
      const key = `${u.scope}\u0000${u.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      r.unchecked.push(u);
      if (human) opts.stderr.write(`not checked: ${u.scope} (${u.reason})\n`);
    }
  };

  return {
    result: r,
    onEvent(e: SSEEvent): void {
      switch (e.event) {
        case 'progress':
          if (human) opts.stderr.write(`${e.data.text}\n`);
          break;
        case 'text_delta':
          if (e.data.trim) {
            r.answer = r.answer.slice(0, Math.max(0, r.answer.length - e.data.trim));
            r.transcript = r.transcript.slice(0, Math.max(0, r.transcript.length - e.data.trim));
          }
          r.answer += e.data.delta;
          r.transcript += e.data.delta;
          if (human) opts.stdout.write(e.data.delta);
          break;
        case 'tool_result':
          r.answer = '';
          r.tools.push({
            name: e.data.tool_name, count: e.data.count, unchecked: e.data.unchecked,
            calls: e.data.calls, is_error: e.data.is_error,
          });
          if (human) {
            const tail = e.data.is_error ? ' (error)' : '';
            opts.stderr.write(`→ ${e.data.tool_name}: ${e.data.count ?? '-'}${tail}\n`);
          }
          addUnchecked(e.data.unchecked);
          break;
        case 'audit':
          r.audit_summary = e.data.summary;
          r.audit = e.data.result;
          addUnchecked(e.data.result.unchecked);
          break;
        case 'usage':
          if (e.data.bobcoins !== undefined) {
            r.bobcoins = (r.bobcoins ?? 0) + e.data.bobcoins;
            r.cost_usd = null;
          } else if (e.data.cost_usd === null) r.cost_usd = null;
          else if (r.cost_usd !== null) r.cost_usd += e.data.cost_usd;
          break;
        case 'history_append':
          r.history.push(...e.data.messages);
          break;
        case 'error':
          r.error = e.data.message;
          break;
        case 'licence_card':
          r.licence = { token: e.data.token, files: e.data.card.files };
          break;
        case 'done':
          r.done = true;
          break;
        default:
          break;
      }
    },
    /** Ends the turn. Returns the exit code for it. */
    finish(): 0 | 1 {
      if (r.answer === '') r.answer = r.transcript;
      if (!r.error && !r.done) r.error = 'The stream ended before the answer was complete (cut off).';
      if (human) {
        if (r.transcript && !r.transcript.endsWith('\n')) opts.stdout.write('\n');
        if (r.error) opts.stderr.write(`error: ${r.error}\n`);
        const fix = r.error ? keyRejectedFix(r.error) : undefined;
        if (fix) opts.stderr.write(`${fix}\n`);
        opts.stderr.write(r.bobcoins !== null ? `estimated cost: ${r.bobcoins.toFixed(3)} Bobcoins\n` : r.cost_usd === null ? 'estimated cost: unknown\n' : `estimated cost: $${r.cost_usd.toFixed(4)}\n`);
      }
      return r.error ? 1 : 0;
    },
  };
}

export function jsonOutput(r: TurnResult, auditSaved: boolean, model?: string): string {
  const { answer, transcript, tools, unchecked, cost_usd, bobcoins, error, audit_summary } = r;
  return `${JSON.stringify({ model, answer, transcript, tools, unchecked, cost_usd, bobcoins, error, audit_summary, audit_saved: auditSaved }, null, 2)}\n`;
}
