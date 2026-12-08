import { IBM_KEY_REJECTED } from '../../server/src/model/keyMessages';
import type { ModelId } from '../../server/src/model/sse-types';
import type { AuditResult } from '../../server/src/audit/types';
import type { ApprovalRow, CostSummary } from '../../server/src/changes/recordsView';

export type { ModelId };
export type Identity = { iamId: string; accountId: string; keyName: string };

export const TOO_LONG_MESSAGE = 'This conversation is too long to continue. Start a new task.';
export const UNREACHABLE_MESSAGE = "The app can't be reached. Check that aa is still running in your terminal, then try again.";
export const IBM_KEY_ACTION_MESSAGE = `${IBM_KEY_REJECTED} Make a new key in IBM Cloud under Manage > Access (IAM) > API keys.`;
const REVOKE_DELAY_MS = 1000;
export const SESSION_HEADER = 'X-AA-Session';
const TOKEN_STORAGE = 'aa.session';
const TOKEN_CLAIMED_MESSAGE = 'Open the address that aa printed, or run aa again.';
const GENERIC_ERROR = 'Something went wrong. Please try again.';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

async function errorFrom(res: Response): Promise<ApiError> {
  if (res.status === 413) return new ApiError(TOO_LONG_MESSAGE, 413);
  let message = GENERIC_ERROR;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) message = body.error;
  } catch {
    // not JSON: keep the generic message
  }
  return new ApiError(message, res.status);
}

/*
 * The page holds no keys. It holds one thing: the session token the app gives it once per login. The token goes in
 * sessionStorage (this tab only) and is sent on every /api call.
 */
let memoryToken: string | null = null;
let claiming: Promise<string> | null = null;

function storedToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE) ?? memoryToken;
  } catch {
    return memoryToken;
  }
}

function keepToken(token: string): void {
  memoryToken = token;
  try {
    sessionStorage.setItem(TOKEN_STORAGE, token);
  } catch {
    // the token stays in memory for this load
  }
}

async function sessionToken(): Promise<string> {
  const have = storedToken();
  if (have) return have;
  claiming ??= (async () => {
    let res: Response;
    try {
      res = await fetch('/auth/token', { method: 'POST' });
    } catch {
      throw new ApiError(UNREACHABLE_MESSAGE, 0);
    }
    if (!res.ok) throw new ApiError(TOKEN_CLAIMED_MESSAGE, res.status);
    const { token } = (await res.json()) as { token?: unknown };
    if (typeof token !== 'string' || !token) throw new ApiError(TOKEN_CLAIMED_MESSAGE, res.status);
    keepToken(token);
    return token;
  })().finally(() => {
    claiming = null;
  });
  return claiming;
}

/** Claims the session token on load. Every API call below waits for it. */
export async function claimSession(): Promise<void> {
  await sessionToken();
}

/** The one place the session header is added: every call to /api goes through here. */
async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  // A token already in hand means fetch starts at once, in this tick.
  const token = storedToken() ?? (await sessionToken());
  return fetch(input, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), [SESSION_HEADER]: token } });
}

/** The Claude models a person may pick, and the one a new task starts on. The server decides both. */
export type ClaudeChoices = { default: string; choices: { id: string; label: string }[] };

/** The read-only identity the agent's commands run as (issue 218): names only, never a key. */
export type ReadIdentity = { key: string; iam_id: string | null; name: string | null; service_id: boolean };
export type Session = { identity: Identity; accountName: string; read_identity?: ReadIdentity; models: ModelId[]; claude: ClaudeChoices };

export async function getSession(): Promise<Session> {
  let res: Response;
  try {
    res = await apiFetch('/api/session');
  } catch (err) {
    throw err instanceof ApiError ? err : new ApiError(UNREACHABLE_MESSAGE, 0);
  }
  if (!res.ok) {
    const err = await errorFrom(res);
    throw err.status === 401 && err.message === IBM_KEY_REJECTED ? new ApiError(IBM_KEY_ACTION_MESSAGE, 401) : err;
  }
  return (await res.json()) as Session;
}

export async function postChat(
  body: { history: unknown[]; message: string; model: ModelId; conversation_id: string; claude_model?: string; spend_limit_usd?: number; spent_usd?: number },
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const res = await apiFetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await errorFrom(res);
  if (!res.body) throw new ApiError(GENERIC_ERROR, res.status);
  return res.body;
}

/** Fetches the workbook then saves it through a temporary link. */
export async function downloadReport(result: AuditResult): Promise<void> {
  const res = await apiFetch('/api/report.xlsx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result),
  });
  if (!res.ok) throw await errorFrom(res);
  saveBlob(await res.blob(), filenameFrom(res, 'account-report.xlsx'));
}

/** Fetches the account diagram as Word or draw.io, then saves it. */
export async function downloadDiagram(result: AuditResult, kind: 'docx' | 'drawio'): Promise<void> {
  const res = await apiFetch(`/api/report-diagram.${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result),
  });
  if (!res.ok) throw await errorFrom(res);
  saveBlob(await res.blob(), filenameFrom(res, `account-diagram.${kind}`));
}

/** The name the server gave the file, or a safe default when the header is missing or odd. */
function filenameFrom(res: Response, fallback: string): string {
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1];
  return name && !/[\\/]/.test(name) ? name : fallback;
}

/** Saves a blob through a temporary link. */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Some browsers read the URL after click() returns; revoke once they have started the save.
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  }
}

export type RecordRow = {
  time: string;
  iam_id: string;
  type: string;
  model: string;
  detail: Record<string, unknown>;
};
export type ApproveOutcome =
  | { ok: true; declined?: true; started?: true; unrecorded?: true; note?: string; deployment_id?: string; summary: string }
  | { ok: false; reason: string; summary: string; unknown?: boolean };

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw await errorFrom(res);
  return (await res.json()) as T;
}

/** The user's click on an approval card. The IBM key identifies who is approving. */
export async function approve(token: string, decision: 'approve' | 'decline'): Promise<ApproveOutcome> {
  const res = await apiFetch('/api/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, decision }),
  });
  return json<ApproveOutcome>(res);
}

/** What the app read back from the account after a line worked (issue 221). */
export type LineReadBack = { status: 'shown' | 'not_found' | 'unchanged' | 'unreadable' | 'none'; command?: string; output: string };
export type CommandLineResult = { line: string; ok: boolean; exit_code: number | null; output: string; timed_out?: true; readback?: LineReadBack };
export type CommandOutcome =
  | { ok: true; declined: true }
  | { ok: true; results: CommandLineResult[]; unrecorded?: true; ran_as?: string }
  | { ok: false; reason: string };

/**
 * The user's click on a command card. An approved run can last up to 60 minutes and this request waits for it, so it
 * has no time limit of its own; the app does not abort an approved run if this request goes away.
 */
/** `confirm` is the names the user typed on a delete card; the app checks them against the card. */
export async function approveCommand(token: string, decision: 'approve' | 'decline', confirm?: string): Promise<CommandOutcome> {
  const res = await apiFetch('/api/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, decision, ...(confirm === undefined ? {} : { confirm }) }),
  });
  return json<CommandOutcome>(res);
}

export type LicenceOutcome = { ok: true; accepted: true } | { ok: true; declined: true; message: string } | { ok: false; reason: string };

/** The user's click on a licence card (issue 207). Only this accepts Bob's licence. */
export async function decideLicence(token: string, decision: 'accept' | 'decline'): Promise<LicenceOutcome> {
  const res = await apiFetch('/api/bob/licence', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, decision }),
  });
  return json<LicenceOutcome>(res);
}

export async function getRecords(): Promise<RecordRow[]> {
  const res = await apiFetch('/api/records');
  return (await json<{ records: RecordRow[] }>(res)).records;
}

export async function getApprovals(): Promise<ApprovalRow[]> {
  const res = await apiFetch('/api/records/approvals');
  return (await json<{ approvals: ApprovalRow[] }>(res)).approvals;
}

export async function getCosts(): Promise<CostSummary> {
  return json<CostSummary>(await apiFetch('/api/records/costs'));
}

/**
 * A document to open. A deployment document (an as-built record or a design in the shared service) has versions counted
 * from 1. A local document is one the app wrote into this conversation's work folder: three links, no versions.
 */
export type DocumentRef =
  | { deploymentId: string; kind: 'sdd' | 'as-built'; version?: number }
  | { kind: 'local'; docKind: 'as-is' | 'design'; files: LocalDocumentFiles };

export type LocalDocumentFiles = { html: string; docx: string; drawio: string };

function documentPath(doc: Extract<DocumentRef, { deploymentId: string }>): string {
  const base = `/api/deployments/${encodeURIComponent(doc.deploymentId)}`;
  if (doc.kind === 'sdd') return `${base}/sdd/${doc.version}`;
  return doc.version === undefined ? `${base}/as-built` : `${base}/as-built/${doc.version}`;
}

/** A document as HTML. The IBM key identifies the owner; another user's document is a 404. */
export async function getDocument(doc: DocumentRef): Promise<string> {
  const res = await apiFetch(doc.kind === 'local' ? doc.files.html : documentPath(doc));
  if (!res.ok) throw await errorFrom(res);
  return res.text();
}

/** Saves a document as a Word file or as a draw.io diagram. */
export async function downloadDocument(doc: DocumentRef, format: 'word' | 'diagram'): Promise<void> {
  const url = doc.kind === 'local' ? (format === 'word' ? doc.files.docx : doc.files.drawio) : `${documentPath(doc)}/${format}`;
  const res = await apiFetch(url);
  if (!res.ok) throw await errorFrom(res);
  const fallback = format === 'word' ? 'document.docx' : doc.kind === 'local' ? 'diagram.drawio' : 'diagram.drawio.svg';
  saveBlob(await res.blob(), filenameFrom(res, fallback));
}

export type DeploymentComment = {
  id: string;
  sdd_version: number;
  section: string;
  text: string;
  time: string;
  status: 'open' | 'answered' | 'closed';
  answered?: { version: number; reply: string; time: string };
  closed?: { time: string; reason: string };
};

export async function getComments(id: string, version: number): Promise<{ sections: string[]; comments: DeploymentComment[]; state?: string }> {
  const res = await apiFetch(`/api/deployments/${encodeURIComponent(id)}/sdd/${version}/comments`);
  return json<{ sections: string[]; comments: DeploymentComment[]; state?: string }>(res);
}

export async function addComment(id: string, version: number, body: { section: string; text: string }): Promise<DeploymentComment> {
  const res = await apiFetch(`/api/deployments/${encodeURIComponent(id)}/sdd/${version}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return json<DeploymentComment>(res);
}

/** Reads the account again and adds an as-built version. Only a deployed deployment. */
export async function regenerateAsBuilt(id: string): Promise<{ version: number; changes: number; reused?: boolean }> {
  const res = await apiFetch(`/api/deployments/${encodeURIComponent(id)}/as-built/regenerate`, { method: 'POST' });
  return json<{ version: number; changes: number; reused?: boolean }>(res);
}

export type DeploymentRow = { id: string; name: string; state: string; created: string; entry_id: string; region: string };
export type ClusterDetail = {
  engine?: 'projects' | 'cluster';
  cluster?: { flavor: string; workers_per_zone: number; zones: { zone: string }[] };
  cluster_preview?: { price?: { per_hour: number; per_month: number }; price_note?: string };
};
export type DeploymentDetail = DeploymentRow & ClusterDetail & { error?: string; note?: string; sdd?: { version: number }[]; as_built?: unknown[]; comments?: DeploymentComment[] };

export async function listDeployments(): Promise<DeploymentRow[]> {
  const res = await apiFetch('/api/deployments');
  if (!res.ok) throw await errorFrom(res);
  return (await json<{ deployments?: DeploymentRow[] }>(res)).deployments ?? [];
}

/** The expected-bill sentence for a deployment's list price, from the laptop app; undefined when it has none or cannot say. */
export async function getDiscountNote(id: string): Promise<string | undefined> {
  try {
    const res = await apiFetch(`/api/discount/${encodeURIComponent(id)}`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as { text?: unknown };
    return typeof body.text === 'string' && body.text ? body.text : undefined;
  } catch {
    return undefined;
  }
}

export async function getDeployment(id: string): Promise<DeploymentDetail> {
  const res = await apiFetch(`/api/deployments/${encodeURIComponent(id)}`);
  if (!res.ok) throw await errorFrom(res);
  return json<DeploymentDetail>(res);
}
