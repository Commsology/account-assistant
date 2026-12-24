import { logger } from '../logger.js';

const MAX_MESSAGE = 500;
/** Anything shaped like a provider key, in case the upstream text echoes one that is not the caller's. */
const KEY_SHAPED = /\b(?:sk|bob|key)-[A-Za-z0-9_-]{8,}/gi;
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

export type ModelFailure = { provider: 'anthropic' | 'openrouter' | 'bob' | 'ibm'; status?: number; type?: string; message?: string };

/**
 * Logs why a model request failed: the upstream status, error type and message. The text goes through
 * the caller's redactor and a key-shape filter, and is cut short. Never pass a request body.
 */
export function logModelFailure(f: ModelFailure, redact: (s: string) => string): void {
  const clean = (s: string) => redact(s).replace(KEY_SHAPED, '[redacted]').replace(BEARER, '[redacted]').replace(JWT, '[redacted]');
  logger.error('model request failed', {
    provider: f.provider,
    status: f.status,
    error_type: f.type === undefined ? undefined : clean(f.type).slice(0, 100),
    error_message: f.message === undefined ? undefined : clean(f.message).slice(0, MAX_MESSAGE),
  });
}
