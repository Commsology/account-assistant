import { redactEntry, type KeyRule } from './keyGuard.js';

type Level = 'info' | 'warn' | 'error';

let sink: ((entry: Record<string, unknown>) => void) | undefined;

/** Hands every line the logger writes to `fn` as well (the Cloud Logs sender). `undefined` removes it. */
export function setLogSink(fn: ((entry: Record<string, unknown>) => void) | undefined): void {
  sink = fn;
}

let output: ((line: string) => void) | undefined;

/** Where each line is written. The hosted service never sets it, so it keeps writing to stdout; `aa` sends it to stderr. `undefined` restores stdout. */
export function setLogOutput(fn: ((line: string) => void) | undefined): void {
  output = fn;
}

function emit(entry: Record<string, unknown>, json: string): void {
  if (output) output(`${json}\n`);
  else process.stdout.write(`${json}\n`);
  try {
    sink?.(entry);
  } catch {
    // A failing sender must never break logging to stdout.
  }
}

/**
 * Looks for key-like text before the line goes anywhere. A match is replaced by `[redacted]` in the line that
 * goes to stdout and to the sender, and one `key_like_text` line per rule follows (the Cloud Logs alert fires on it).
 * The marker lines carry no matched text, so they skip the check: that is what stops a loop.
 */
function write(level: Level, msg: string, meta?: Record<string, unknown>, isMarker = false): void {
  const entry = { ts: new Date().toISOString(), level, msg, ...meta };
  if (isMarker) return emit(entry, JSON.stringify(entry));
  let shown: Record<string, unknown> = entry;
  let rules: KeyRule[] = [];
  try {
    ({ entry: shown, rules } = redactEntry(entry));
    emit(shown, JSON.stringify(shown));
  } catch {
    // The check failed, so nothing from the line is trusted: write a notice and flag it.
    rules = ['unknown'];
    shown = { ts: entry.ts, level, msg: 'unloggable_line' };
    emit(shown, JSON.stringify(shown));
  }
  for (const rule of rules) write('error', 'key_like_text', { rule, of_msg: shown.msg }, true);
}

export const logger = {
  info: (msg: string, meta?: Record<string, unknown>) => write('info', msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => write('warn', msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => write('error', msg, meta),
};
