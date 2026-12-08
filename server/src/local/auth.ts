import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';

export const SESSION_COOKIE = 'aa_session';
export const SESSION_HEADER = 'x-aa-session';
const CODE_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 12 * 3600_000;

export type LocalAuth = RequestHandler & {
  /** Call when the app makes a new one-time code, so its 10 minutes start now. */
  issued(): void;
  size(): { sessions: number; codes: number };
};

type Session = { exp: number; token: string; claimed: boolean };

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.header('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * The gate for the app on this laptop. Every path is guarded except the exact `/auth`:
 * - Host must be 127.0.0.1 or localhost with our port (stops DNS rebinding); a write from another Origin is refused.
 * - The browser logs in with a one-time code at `/auth`, which sets a session cookie. A cookie on 127.0.0.1 is sent to
 *   every port, so the cookie alone opens only the page files. `/api` also needs the session token in the
 *   X-AA-Session header; the page fetches it once from `POST /auth/token` and keeps it in sessionStorage.
 * - The CLI uses the run token as a bearer.
 */
export function localAuth(opts: { port: () => number; code: () => string; runToken: string }): LocalAuth {
  const sessions = new Map<string, Session>();
  const seen = new Map<string, number>(); // code -> time first seen
  const used = new Map<string, number>(); // code -> time used

  const prune = (): void => {
    const now = Date.now();
    for (const [k, s] of sessions) if (s.exp <= now) sessions.delete(k);
    for (const [k, t] of seen) if (now - t > CODE_TTL_MS && k !== opts.code()) seen.delete(k);
    for (const [k, t] of used) if (now - t > CODE_TTL_MS && k !== opts.code()) used.delete(k);
  };
  const track = (): void => {
    const c = opts.code();
    if (c && !seen.has(c)) seen.set(c, Date.now());
    prune();
  };
  track();

  const handler: RequestHandler = (req, res, next) => {
    prune();
    const port = opts.port();
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes((req.header('host') ?? '').toLowerCase())) {
      res.status(403).json({ error: 'Wrong host.' });
      return;
    }
    const origin = req.header('origin');
    if (origin !== undefined && !['GET', 'HEAD'].includes(req.method) && !hosts.some((h) => origin === `http://${h}`)) {
      res.status(403).json({ error: 'Wrong origin.' });
      return;
    }
    if (req.path === '/auth') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.status(405).set('Allow', 'GET, HEAD').end();
        return;
      }
      track();
      const given = typeof req.query.code === 'string' ? req.query.code : '';
      const current = opts.code();
      const fresh = current !== '' && !used.has(current) && Date.now() - (seen.get(current) ?? 0) <= CODE_TTL_MS;
      if (!given || !fresh || !same(given, current)) {
        res.status(401).type('text').send('That address was used or has expired. Run aa again, or press Enter in its terminal.');
        return;
      }
      used.set(current, Date.now());
      const id = randomBytes(32).toString('hex');
      sessions.set(id, { exp: Date.now() + SESSION_TTL_MS, token: randomBytes(32).toString('hex'), claimed: false });
      res.cookie(SESSION_COOKIE, id, { httpOnly: true, sameSite: 'strict', path: '/', maxAge: SESSION_TTL_MS });
      res.redirect(302, '/');
      return;
    }
    const bearer = /^Bearer (.+)$/.exec(req.header('authorization') ?? '')?.[1];
    if (bearer !== undefined && same(bearer, opts.runToken)) {
      next();
      return;
    }
    const cookie = cookieValue(req, SESSION_COOKIE);
    const session = cookie !== undefined && cookie !== '' ? sessions.get(cookie) : undefined;
    if (session) {
      if (req.path === '/auth/token' && req.method === 'POST') {
        // Once per login: the page keeps the token in memory of its tab.
        if (session.claimed) {
          res.status(401).json({ error: 'Open a new address from aa.' });
          return;
        }
        session.claimed = true;
        res.json({ token: session.token });
        return;
      }
      if (!(req.path === '/api' || req.path.startsWith('/api/'))) {
        // Page files only: no account data.
        if (req.method === 'GET' || req.method === 'HEAD') {
          next();
          return;
        }
      } else if (same(req.header(SESSION_HEADER) ?? '', session.token)) {
        next();
        return;
      }
    }
    res.status(401).json({ error: 'Open the address that aa printed.' });
  };
  return Object.assign(handler, { issued: track, size: () => ({ sessions: sessions.size, codes: seen.size }) });
}
