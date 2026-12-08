import { randomUUID } from 'node:crypto';
import { parseSse } from '../model/sse-parse.js';
import type { ModelId, SSEEvent } from '../model/sse-types.js';

/** An error the CLI reports and turns into an exit code. */
export class CliError extends Error {
  constructor(
    message: string,
    public readonly code: 1 | 2 | 3,
    public readonly showUsage = true,
  ) {
    super(message);
  }
}

export interface Client {
  health(): Promise<{ status: string; version: string }>;
  session(): Promise<{
    identity: { iamId: string; accountId: string; keyName: string };
    accountName: string;
    read_identity?: { key: string; iam_id: string | null; name: string | null; service_id: boolean };
  }>;
  chat(body: { history: unknown[]; message: string; model: ModelId }): AsyncGenerator<SSEEvent>;
  report(audit: unknown): Promise<Buffer>;
  /** The user's typed decision on a licence card (issue 207). */
  licence(token: string, decision: 'accept' | 'decline'): Promise<LicenceReply>;
  autonomy(): Promise<AutonomyList>;
  promote(action: string, toLevel: number): Promise<AutonomyMove>;
  demote(action: string): Promise<AutonomyMove>;
}

export type LicenceReply = { ok: boolean; accepted?: boolean; declined?: boolean; message?: string; reason?: string };
export type AutonomyRow = { action: string; level: number; eligible_for_next: boolean; next_level: number | null; uses: number; days: number; missing: string[]; proposal: string | null };
export type AutonomyList = { actions: AutonomyRow[]; levels: Record<string, string>; note: string };
export type AutonomyMove = { action: string; level: number; previous_level: number; note: string };

async function send(fetchFn: typeof fetch, input: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(input, init);
  } catch {
    // The cause can name the URL, which holds no secret.
    throw new CliError('Could not reach the server. The app on this laptop did not answer.', 1);
  }
  if (res.ok) return res;
  let message = `The server answered ${res.status}.`;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) message = body.error;
  } catch {
    // not JSON: keep the status message
  }
  throw new CliError(message, res.status === 401 ? 3 : 1);
}

/** Talks to the app on this laptop. The only credential is the run token, which is not an IBM Cloud key. */
export function createClient(baseUrl: string, fetchFn: typeof fetch, runToken: string): Client {
  const base = baseUrl.replace(/\/+$/, '');
  const auth = { Authorization: `Bearer ${runToken}` };
  const post = { ...auth, 'Content-Type': 'application/json' };
  // One client is one conversation.
  const conversationId = randomUUID();
  return {
    async health() {
      return (await (await send(fetchFn, `${base}/api/health`, { headers: auth })).json()) as { status: string; version: string };
    },
    async session() {
      const res = await send(fetchFn, `${base}/api/session`, { headers: auth });
      return (await res.json()) as Awaited<ReturnType<Client['session']>>;
    },
    async *chat(body) {
      const res = await send(fetchFn, `${base}/api/chat`, { method: 'POST', headers: post, body: JSON.stringify({ ...body, conversation_id: conversationId }) });
      if (!res.body) throw new CliError('The server sent no stream.', 1);
      yield* parseSse(res.body);
    },
    async report(audit) {
      const res = await send(fetchFn, `${base}/api/report.xlsx`, { method: 'POST', headers: post, body: JSON.stringify(audit) });
      return Buffer.from(await res.arrayBuffer());
    },
    async licence(token, decision) {
      const res = await send(fetchFn, `${base}/api/bob/licence`, { method: 'POST', headers: post, body: JSON.stringify({ token, decision }) });
      return (await res.json()) as LicenceReply;
    },
    async autonomy() {
      return (await (await send(fetchFn, `${base}/api/autonomy`, { headers: auth })).json()) as AutonomyList;
    },
    async promote(action, toLevel) {
      const res = await send(fetchFn, `${base}/api/autonomy/promote`, { method: 'POST', headers: post, body: JSON.stringify({ action, to_level: toLevel, confirm: true }) });
      return (await res.json()) as AutonomyMove;
    },
    async demote(action) {
      const res = await send(fetchFn, `${base}/api/autonomy/demote`, { method: 'POST', headers: post, body: JSON.stringify({ action }) });
      return (await res.json()) as AutonomyMove;
    },
  };
}
