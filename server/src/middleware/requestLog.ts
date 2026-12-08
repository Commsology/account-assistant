import type { RequestHandler } from 'express';
import { logger } from '../logger.js';

const ID_SEGMENT = /^[dm]-[0-9a-f]{6,}$|^[0-9a-f-]{20,}$/;
const SKIPPED = new Set(['/health', '/health/ready']);

/** The path without its query string, with every id-like segment replaced by `:id`. */
function templatePath(path: string): string {
  return path
    .split('/')
    .map((s) => (ID_SEGMENT.test(s) ? ':id' : s))
    .join('/');
}

/** True for an SSE comment (the keepalive), which is not part of the answer. */
function isSseComment(chunk: unknown): boolean {
  if (typeof chunk === 'string') return chunk.startsWith(':');
  if (chunk instanceof Uint8Array) return chunk[0] === 0x3a;
  return false;
}

/**
 * One log line per request. `/api/chat` also logs `first_byte_ms`, the wait for the first streamed byte of the body
 * (SSE comments do not count). `outcome` is "ok", "error" (a 5xx status, or the handler set `res.locals.outcome`,
 * since a streamed answer can fail after status 200) or "aborted" (the connection closed before the response finished).
 */
export function requestLog(): RequestHandler {
  return (req, res, next) => {
    if (SKIPPED.has(req.path)) return next();
    const start = process.hrtime.bigint();
    const since = () => Number((process.hrtime.bigint() - start) / 1_000_000n);
    let firstByte: number | undefined;
    const path = templatePath(req.path);
    if (path === '/api/chat') {
      const mark = (chunk: unknown) => {
        if (!isSseComment(chunk)) firstByte ??= since();
      };
      const write = res.write.bind(res) as (...a: unknown[]) => boolean;
      const end = res.end.bind(res) as (...a: unknown[]) => typeof res;
      res.write = ((...a: unknown[]) => (mark(a[0]), write(...a))) as typeof res.write;
      res.end = ((...a: unknown[]) => {
        if (a[0] !== undefined && typeof a[0] !== 'function') mark(a[0]);
        return end(...a);
      }) as typeof res.end;
    }
    let logged = false;
    const log = (outcome: string) => {
      if (logged) return;
      logged = true;
      logger.info('request', {
        method: req.method,
        path,
        status: res.statusCode,
        ms: since(),
        outcome,
        ...(firstByte !== undefined ? { first_byte_ms: firstByte } : {}),
      });
    };
    res.on('finish', () => {
      const set = res.locals.outcome;
      log(typeof set === 'string' ? set : res.statusCode >= 500 ? 'error' : 'ok');
    });
    res.on('close', () => log('aborted'));
    next();
  };
}
