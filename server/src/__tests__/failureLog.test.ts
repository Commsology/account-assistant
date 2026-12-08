import { describe, expect, it, vi } from 'vitest';
import { logger } from '../logger.js';
import { logModelFailure } from '../model/failureLog.js';

describe('logModelFailure', () => {
  it('removes a JWT-shaped string from the message', () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    logModelFailure({ provider: 'bob', message: 'bad token eyJhbGciOi.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4 end' }, (s) => s);
    const meta = spy.mock.calls[0][1] as Record<string, unknown>;
    expect(String(meta.error_message)).toBe('bad token [redacted] end');
    spy.mockRestore();
  });
});
