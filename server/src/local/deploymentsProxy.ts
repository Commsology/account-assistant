import type { Request, RequestHandler, Response } from 'express';
import type { ServiceClient } from './service.js';

const ID = '[A-Za-z0-9_-]{1,100}';
const V = '[1-9][0-9]{0,5}';
const B = '/api/deployments';

// Exactly the service paths the deployments pages use, and the methods each needs.
const READ: RegExp[] = [
  `^${B}$`,
  `^${B}/${ID}$`,
  `^${B}/${ID}/sdd/${V}$`,
  `^${B}/${ID}/sdd/${V}/comments$`,
  `^${B}/${ID}/sdd/${V}/diagram$`,
  `^${B}/${ID}/sdd/${V}/word$`,
  `^${B}/${ID}/as-built$`,
  `^${B}/${ID}/as-built/${V}$`,
  `^${B}/${ID}/as-built/${V}/diagram$`,
  `^${B}/${ID}/as-built/${V}/word$`,
].map((r) => new RegExp(r));
const WRITE: RegExp[] = [`^${B}/${ID}/sdd/${V}/comments$`, `^${B}/${ID}/as-built/regenerate$`].map((r) => new RegExp(r));

/** Whether this request may be sent to the service. The path is decoded once; any difference from the written path stops it. */
export function deploymentsPathAllowed(method: string, originalUrl: string): boolean {
  const raw = originalUrl.split('?')[0]!;
  if (/[\\\0]|%00|\.\.|\/\/|%2e|%2f|%5c/i.test(raw)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return false;
  }
  if (decoded !== raw) return false;
  if (method === 'GET' || method === 'HEAD') return READ.some((r) => r.test(decoded));
  if (method === 'POST') return WRITE.some((r) => r.test(decoded));
  return false;
}

/** Sends only the allowed deployments requests to the service; the laptop's sign-in guard runs before this. */
export function deploymentsProxy(svc: ServiceClient): RequestHandler {
  return (req: Request, res: Response) => {
    if (!deploymentsPathAllowed(req.method, req.originalUrl)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    return svc.forward(req, res);
  };
}
