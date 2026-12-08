import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isAllowed, NOT_LISTED, type AccessLists } from '../access.js';
import { IbmClient } from '../ibm/client.js';
import { UpstreamError } from '../ibm/errors.js';
import { TokenRejectedError, verifyIamToken } from '../ibm/verifyToken.js';
import { redactor } from '../model/toolResult.js';

/**
 * Who is calling: the holder of the user's own IAM token (`Authorization: Bearer`). The token is verified with IBM's
 * published keys, and the IAM ID and account come from it. A request without one is 401: the service takes no API key.
 * The token is never logged, stored or echoed.
 */
export function requireCaller(deps: {
  fetch: typeof fetch;
  access: AccessLists;
  verify?: typeof verifyIamToken;
}): RequestHandler {
  const verify = deps.verify ?? verifyIamToken;
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.header('Authorization');
    const m = header === undefined ? null : /^Bearer ([^\s]+)$/i.exec(header.trim());
    if (!m) {
      res.status(401).json({ error: 'Sign in again: the token is missing or not valid.' });
      return;
    }
    try {
      const id = await verify(m[1], { fetch: deps.fetch });
      if (!isAllowed(id, deps.access)) {
        res.status(403).json({ error: NOT_LISTED, code: 'not_listed' });
        return;
      }
      res.locals.identity = id;
      res.locals.token = m[1];
      next();
    } catch (err) {
      if (err instanceof TokenRejectedError) res.status(401).json({ error: err.message, code: 'token_rejected' });
      else if (err instanceof UpstreamError) res.status(502).json({ error: err.message });
      else next(err);
    }
  };
}

/** The IBM client for this caller: made with their token. */
export function callerClient(res: Response, fetchFn: typeof fetch): IbmClient {
  return IbmClient.withToken(res.locals.token as string, fetchFn);
}

/** Removes this caller's token (and any other secret the caller check marked) from text before it is recorded or shown. */
export function callerRedact(res: Response): (s: string) => string {
  const token = res.locals.token as string | undefined;
  const more = (res.locals.redact as string[] | undefined) ?? [];
  if (!token && more.length === 0) throw new Error('No token to redact: the caller was not checked.');
  return redactor([...(token ? [token] : []), ...more]);
}
