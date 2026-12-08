import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isAllowed, NOT_LISTED, type AccessLists } from '../access.js';

/** A new random token for one run of the laptop app. It is held in memory only. */
export function newRunToken(): string {
  return randomBytes(32).toString('hex');
}

const REFUSAL = { error: 'This service answers only to the app that started it. Start aa again.' };

/** Whether the request carries exactly this token as `Authorization: Bearer`. Never throws; the comparison takes the same time whatever the token. */
function carries(req: Request, expected: Buffer): boolean {
  try {
    const m = /^Bearer ([^\s]+)$/i.exec((req.header('Authorization') ?? '').trim());
    if (!m) return false;
    const given = Buffer.from(m[1]!);
    return given.length === expected.length && timingSafeEqual(given, expected);
  } catch {
    return false;
  }
}

/**
 * The only way in to the local service's /api: a request must carry this run's token as `Authorization: Bearer`. It
 * fails closed: anything missing, malformed, wrong or thrown is a 401, and `next` is called only after an exact match.
 */
export function runTokenGate(token: string): RequestHandler {
  const expected = Buffer.from(token);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!carries(req, expected)) {
      res.status(401).json(REFUSAL);
      return;
    }
    next();
  };
}

/** The routes that act on IBM Cloud as the user, and so need the user's IAM token. The others (records, deployments) need none. */
const NEEDS_IAM_TOKEN = /^\/(tools\/|approve$)/;
/** Express matches paths without regard to case and ignores trailing slashes, so the check does the same. */
const needsIamToken = (path: string): boolean => NEEDS_IAM_TOKEN.test(path.toLowerCase().replace(/\/+$/, ''));

/**
 * Who the caller is once the gate has passed it (the token is checked here too): the owner of the user's key, whose IAM ID and account were read once at
 * start. The allow-list is still checked. The tools and approvals act on IBM Cloud as the user, so for those two routes
 * only, the user's IAM token (exchanged from the key and cached) is put where the routes read it; every other route
 * works with no network call. The run token is marked as text to remove from anything recorded.
 */
export function localCaller(deps: { owner: { iamId: string; accountId: string }; access: AccessLists; runToken: string; iamToken: () => Promise<string> }): RequestHandler {
  const expected = Buffer.from(deps.runToken);
  // Every IBM Cloud token this service has used, so a record that holds one has it removed, as the hosted service does.
  const used = new Set<string>();
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // The gate has already checked this. It is checked again so a service built without the gate is never open.
    if (!carries(req, expected)) {
      res.status(401).json(REFUSAL);
      return;
    }
    if (!isAllowed(deps.owner, deps.access)) {
      res.status(403).json({ error: NOT_LISTED, code: 'not_listed' });
      return;
    }
    if (needsIamToken(req.path)) {
      try {
        const t = await deps.iamToken();
        used.add(t);
        res.locals.token = t;
      } catch {
        res.status(502).json({ error: 'The app could not get an IBM Cloud token for your key. Check the network and try again.' });
        return;
      }
    }
    res.locals.identity = deps.owner;
    res.locals.redact = [deps.runToken, ...used];
    next();
  };
}
