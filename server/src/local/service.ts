import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response as ExpressResponse } from 'express';
import { exchangeTokenWithExpiry } from '../ibm/token.js';
import type { ToolResult } from '../tools/types.js';
import type { ModelName, RecordEvent } from '../store/types.js';
import { RecordRefused, StoreUnavailable } from '../store/types.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { Deployment } from '../deploy/types.js';

export type ServiceStatus = 'ok' | 'unreachable' | 'not_listed';

export interface ServiceClient {
  /** The laptop user's IAM token (for IBM Cloud calls, not for the local service). Exchanged from the key and kept in this process only. */
  token(): Promise<string>;
  /** Rejects with StoreUnavailable when the service did not store the record. */
  appendRecord(r: Omit<RecordEvent, 'time' | 'iam_id'>): Promise<void>;
  /** Rejects with StoreUnavailable when the service did not answer. */
  listRecords(q: { day?: string; limit?: number }): Promise<RecordEvent[]>;
  callTool(name: string, input: unknown, model: ModelName, meta?: { conversation_id?: string; model_version?: string }): Promise<{ result: ToolResult; events: SSEEvent[] }>;
  /** The service's answer body. A card the service made is approved or declined there. */
  approve(token: string, decision: 'approve' | 'decline'): Promise<unknown>;
  /** One of the user's own deployments, as the service's GET /api/deployments/:id gives it; undefined when there is none. */
  deployment(id: string): Promise<Deployment | undefined>;
  /** Passes a browser request to the same path on the service with the service bearer, and streams the answer back. */
  forward(req: Request, res: ExpressResponse): Promise<void>;
  status(): Promise<ServiceStatus>;
}

/** The local service could not be reached. */
export class ServiceUnavailable extends Error {
  constructor() {
    super('The local service on this computer could not be reached. Close aa and start it again.');
    this.name = 'ServiceUnavailable';
  }
}

const REFRESH_BEFORE_MS = 5 * 60_000;
const SHORT_MS = 15_000;
const FORWARD_MS = 60_000;
const TOOL_MS = 180_000;
const PASS_BACK = ['content-type', 'content-disposition', 'cache-control'];

/**
 * An IAM token for one key, exchanged in this process and kept until five minutes before it expires. Calls at the
 * same time share one exchange; a hung exchange is cut off, so the next call tries again.
 */
export function iamTokenSource(key: string, fetchFn: typeof fetch, opts: { now?: () => number; timeoutMs?: number } = {}): () => Promise<string> {
  const now = opts.now ?? Date.now;
  const shortMs = opts.timeoutMs ?? SHORT_MS;
  let cached: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  return () => {
    if (cached && now() < cached.expiresAt - REFRESH_BEFORE_MS) return Promise.resolve(cached.token);
    const timed = ((input, init) => fetchFn(input, { ...init, signal: AbortSignal.timeout(shortMs) })) as typeof fetch;
    pending ??= exchangeTokenWithExpiry(key, timed)
      .then((t) => {
        cached = { token: t.token, expiresAt: t.expiresAt };
        return t.token;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

export function createServiceClient(opts: { baseUrl: string; ibmKey: string; /** The local service's per-run token. Without it (a service at another address) the user's IAM token is the bearer. */ serviceToken?: string; fetch: typeof fetch; now?: () => number; timeoutMs?: number }): ServiceClient {
  const shortMs = opts.timeoutMs ?? SHORT_MS;
  const forwardMs = opts.timeoutMs ?? FORWARD_MS;
  const base = opts.baseUrl.replace(/\/+$/, '');
  const token = iamTokenSource(opts.ibmKey, opts.fetch, { now: opts.now, timeoutMs: opts.timeoutMs });

  /** One call to the service, with the per-run token or the user's IAM token. Rejects on a network error; never on a status. */
  async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
    const bearer = opts.serviceToken ?? (await token());
    const { timeoutMs, ...rest } = init;
    return opts.fetch(`${base}${path}`, {
      ...rest,
      headers: { ...(rest.headers as Record<string, string> | undefined), Authorization: `Bearer ${bearer}` },
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs ?? shortMs),
    });
  }
  const jsonInit = (body: unknown, timeoutMs?: number): RequestInit & { timeoutMs?: number } => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs,
  });

  return {
    token,

    async appendRecord(r) {
      let res: Response;
      try {
        res = await call('/api/records', jsonInit({ type: r.type, model: r.model, detail: r.detail, ...(r.timings ? { timings: r.timings } : {}), ...(r.conversation_id ? { conversation_id: r.conversation_id } : {}), ...(r.model_version ? { model_version: r.model_version } : {}) }));
      } catch {
        throw new StoreUnavailable();
      }
      // Only 204 is a stored record. Anything else stops the change that waits for it.
      if (res.status === 400 || res.status === 413) throw new RecordRefused();
      if (res.status !== 204) throw new StoreUnavailable();
    },

    async listRecords(q) {
      const params = new URLSearchParams();
      if (q.day !== undefined) params.set('day', q.day);
      if (q.limit !== undefined) params.set('limit', String(q.limit));
      const qs = params.toString();
      try {
        const res = await call(`/api/records${qs ? `?${qs}` : ''}`);
        if (!res.ok) throw new StoreUnavailable();
        return ((await res.json()) as { records: RecordEvent[] }).records;
      } catch {
        throw new StoreUnavailable();
      }
    },

    async callTool(name, input, model, meta) {
      let res: Response;
      try {
        res = await call(`/api/tools/${encodeURIComponent(name)}`, jsonInit({ input, model, ...(meta?.conversation_id ? { conversation_id: meta.conversation_id } : {}), ...(meta?.model_version ? { model_version: meta.model_version } : {}) }, TOOL_MS));
      } catch {
        throw new ServiceUnavailable();
      }
      let body: { result?: ToolResult; events?: SSEEvent[]; error?: string };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        if (!res.ok) throw new Error(`${name} failed: ${res.status}`);
        throw new ServiceUnavailable();
      }
      if (!res.ok || !body.result) throw new Error(typeof body.error === 'string' ? body.error : `${name} failed: ${res.status}`);
      return { result: body.result, events: body.events ?? [] };
    },

    async approve(approvalToken, decision) {
      let res: Response;
      try {
        res = await call('/api/approve', jsonInit({ token: approvalToken, decision }, TOOL_MS));
      } catch {
        throw new ServiceUnavailable();
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        if (!res.ok) throw new Error(`The approval failed: ${res.status}`);
        throw new ServiceUnavailable();
      }
      // A card the service refused or could not process is an error here, not an answer.
      if (!res.ok) {
        const e = (body as { error?: unknown } | null)?.error;
        throw new Error(typeof e === 'string' ? e : `The approval failed: ${res.status}`);
      }
      return body;
    },

    async deployment(id) {
      let res: Response;
      try {
        res = await call(`/api/deployments/${encodeURIComponent(id)}`);
      } catch {
        throw new ServiceUnavailable();
      }
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`The deployment could not be read: ${res.status}`);
      return (await res.json()) as Deployment;
    },

    async forward(req, res) {
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) ac.abort();
      });
      const headers: Record<string, string> = {};
      for (const h of ['content-type', 'accept']) {
        const v = req.header(h);
        if (v) headers[h] = v;
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      // The app has often read and parsed the body already; then it is sent again as JSON, else the stream is passed on.
      const parsed = hasBody && req.readableEnded;
      if (parsed) headers['content-type'] = 'application/json';
      let up: Response;
      // The wait for the service to start answering is limited; an answer that is streaming is not.
      const giveUp = setTimeout(() => ac.abort(), forwardMs);
      try {
        up = await call(req.originalUrl, {
          method: req.method,
          headers,
          signal: ac.signal,
          ...(hasBody ? (parsed ? { body: JSON.stringify(req.body ?? {}) } : { body: Readable.toWeb(req) as unknown as BodyInit, duplex: 'half' }) : {}),
        } as RequestInit);
      } catch {
        clearTimeout(giveUp);
        if (!res.headersSent) res.status(502).json({ error: new ServiceUnavailable().message });
        return;
      }
      clearTimeout(giveUp);
      res.status(up.status);
      for (const h of PASS_BACK) {
        const v = up.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      res.flushHeaders();
      if (!up.body) {
        res.end();
        return;
      }
      try {
        await pipeline(Readable.fromWeb(up.body as never), res);
      } catch {
        // The browser went away or the service dropped the stream; there is nothing more to send.
      }
    },

    async status() {
      try {
        const res = await call('/api/records?limit=1');
        if (res.ok) return 'ok';
        if (res.status === 403 && ((await res.json().catch(() => ({}))) as { code?: string }).code === 'not_listed') return 'not_listed';
        return 'unreachable';
      } catch {
        return 'unreachable';
      }
    },
  };
}
