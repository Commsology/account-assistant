import { USER_AGENT } from '../../ibm/userAgent.js';
import type { TfFiles } from '../types.js';
import { SCHEMATICS_ENDPOINT, parseJobLog } from './schematics-log.js';
import { TF_VERSION } from './tfcheck.js';

const TIMEOUT_MS = 60_000;
const LOCK_FIRST_WAIT_MS = 2_000;
const LOCK_MAX_WAIT_MS = 10_000;
const LOCK_CAP_MS = 90_000;
const LOCKED = /temporarily locked/i;
/** The sensitive Terraform variable the provider block reads its token from. */
const TOKEN_VARIABLE = 'iam_token';

/** A Schematics call failed. The message holds the status and IBM's description, never a header or token. */
export class SchematicsError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SchematicsError';
  }
}

export type SchematicsResource = { type: string; id: string; crn?: string; name: string };

export type SchematicsClient = {
  createWorkspace(name: string, group: string, location: string): Promise<{ id: string; template_id: string }>;
  /** Replaces the workspace's template with these files. The archive is built from the parsed JSON, never from raw text. */
  upload(wsId: string, templateId: string, files: TfFiles): Promise<void>;
  /** Sets the variables. The files are the ones uploaded: their declared types go with each value, because Schematics reads a value as a string unless told. */
  setVariables(wsId: string, templateId: string, vars: Record<string, string>, files: TfFiles): Promise<void>;
  plan(wsId: string): Promise<{ job_id: string }>;
  apply(wsId: string): Promise<{ job_id: string }>;
  destroy(wsId: string): Promise<{ job_id: string }>;
  job(jobId: string): Promise<{ status: 'running' | 'done' | 'failed'; finished?: string }>;
  log(jobId: string): Promise<string>;
  /** The resources Terraform manages in the workspace (data sources left out). */
  resources(wsId: string): Promise<SchematicsResource[]>;
  /** The jobs run on the workspace, newest or oldest first: id, kind (lower case, e.g. plan, apply) and start time. */
  jobs(wsId: string): Promise<{ id: string; kind: string; at: string }[]>;
  /** The id of the job running on the workspace, if any. */
  busy(wsId: string): Promise<string | undefined>;
  /** Deletes the workspace only; the resources it made stay. A 404 counts as done. */
  deleteWorkspace(wsId: string): Promise<void>;
};

export type SchematicsAuth = { token(): Promise<string>; refreshToken(): Promise<string> };

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

// ---- a minimal ustar writer (regular files only, root directory) ----

const BLOCK = 512;

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

function tarHeader(name: string, size: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, 'ascii');
  h.write(octal(0o644, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii');
  h.write(octal(0, 8), 116, 'ascii');
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(0, 12), 136, 'ascii');
  h.fill(0x20, 148, 156);
  h.write('0', 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return h;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** A plain tar of the files (Schematics cannot read a gzipped one: it fails with "unexpected EOF"). Each file's content is the JSON of its parsed value, so what Terraform reads is what the checker read. */
function buildArchive(files: TfFiles): Buffer {
  const parts: Buffer[] = [];
  for (const name of Object.keys(files).sort()) {
    if (!SAFE_NAME.test(name)) throw new SchematicsError(0, 'A Terraform file name is not allowed in the upload.');
    const body = Buffer.from(JSON.stringify(files[name], null, 2), 'utf-8');
    parts.push(tarHeader(name, body.length), body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

function toStatus(code: string): 'running' | 'done' | 'failed' {
  const c = code.toLowerCase();
  if (c === 'job_finished' || c === 'completed') return 'done';
  if (c === 'job_failed' || c === 'job_cancelled' || c === 'job_stopped' || c === 'failed' || c === 'stopped') return 'failed';
  return 'running';
}

function jobStatusCode(job: Record<string, unknown>): string {
  for (const v of Object.values(rec(job.status))) {
    const code = text(rec(v).status_code);
    if (code) return code;
  }
  return '';
}

export function createSchematicsClient(
  auth: SchematicsAuth,
  deps: { fetch?: typeof fetch; location?: 'eu-de' | 'us'; sleep?: (ms: number) => Promise<void> } = {},
): SchematicsClient {
  const fetchFn = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = SCHEMATICS_ENDPOINT[deps.location ?? 'eu-de'];

  /**
   * One call. Returns the response when it is ok or when its status is in `allow`; otherwise throws SchematicsError.
   * A 409 saying the workspace is temporarily locked means IBM did not accept the request, so it is retried
   * (2 s, doubling to 10 s, about 90 s in all). No other 409 is retried.
   */
  async function send(
    method: string,
    path: string,
    opts: { body?: unknown; form?: FormData; refresh?: boolean; allow?: number[] } = {},
  ): Promise<Response> {
    let waited = 0;
    let delay = LOCK_FIRST_WAIT_MS;
    for (;;) {
      try {
        return await sendOnce(method, path, opts);
      } catch (e) {
        if (!(e instanceof SchematicsError) || e.status !== 409 || !LOCKED.test(e.message) || waited >= LOCK_CAP_MS) throw e;
        const wait = Math.min(delay, LOCK_CAP_MS - waited);
        await sleep(wait);
        waited += wait;
        delay = Math.min(delay * 2, LOCK_MAX_WAIT_MS);
      }
    }
  }

  async function sendOnce(
    method: string,
    path: string,
    opts: { body?: unknown; form?: FormData; refresh?: boolean; allow?: number[] } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    let bearer = '';
    try {
      bearer = await auth.token();
      headers.Authorization = `Bearer ${bearer}`;
      if (opts.refresh) {
        // An API key exchange gives the text "not_supported" as its refresh token; Schematics refuses that, and works without the header.
        const refresh = await auth.refreshToken();
        if (refresh !== 'not_supported') headers.refresh_token = refresh;
      }
      res = await fetchFn(`${base}${path}`, {
        method,
        redirect: 'error',
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        ...(opts.form ? { body: opts.form } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new SchematicsError(0, 'IBM Cloud Schematics did not answer in time.');
      throw new SchematicsError(0, 'IBM Cloud Schematics could not be reached.');
    }
    if (res.ok || opts.allow?.includes(res.status)) return res;
    let detail = '';
    try {
      const b = rec(await res.json());
      detail = text(b.description) || text(b.message) || text(rec(list(b.messages)[0]).message) || text(rec(list(b.errors)[0]).message);
    } catch {
      detail = '';
    }
    // IBM may echo part of the request; the token never goes into an error.
    if (bearer) detail = detail.split(bearer).join('[token]');
    throw new SchematicsError(res.status, `IBM Cloud Schematics failed with status ${res.status}${detail ? `: ${detail}` : '.'}`);
  }

  async function readJson(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      throw new SchematicsError(res.status, 'IBM Cloud Schematics returned an unreadable answer.');
    }
  }

  /**
   * Gives the next job a credential. The generated Terraform passes the variable iam_token to the IBM provider, which otherwise
   * fails with "The BearerToken property is required". The value is a fresh access token (about 60 minutes, enough for one job),
   * stored as a secure variable. No API key is ever stored in Schematics. A separate call, made before the job request.
   * The variables already stored are sent again with it, because the call replaces the whole variable list.
   * Any failure stops the job from starting; the message never holds IBM's text, a header or a token.
   */
  async function giveCredential(wsId: string): Promise<void> {
    const stop = (status: number): SchematicsError =>
      new SchematicsError(status, 'IBM Cloud Schematics could not be given a credential for the job, so the job was not started.');
    let token: string;
    try {
      token = await auth.token();
    } catch {
      throw stop(0);
    }
    if (!token) throw stop(0);
    try {
      const ws = rec(await readJson(await send('GET', `/v1/workspaces/${encodeURIComponent(wsId)}`)));
      const tpl = rec(list(ws.template_data)[0]);
      const templateId = text(tpl.id);
      if (!templateId) throw stop(0);
      const kept: Record<string, unknown>[] = [];
      for (const v of list(tpl.variablestore).map(rec)) {
        const name = text(v.name);
        if (!name || name === TOKEN_VARIABLE) continue;
        // A secure value is read back masked, so it could not be sent again unchanged. The app stores none besides the token.
        if (v.secure === true) throw stop(0);
        const type = text(v.type);
        kept.push({ name, value: text(v.value), ...(type ? { type } : {}) });
      }
      kept.push({ name: TOKEN_VARIABLE, value: token, type: 'string', secure: true });
      await send('PUT', `/v1/workspaces/${encodeURIComponent(wsId)}/template_data/${encodeURIComponent(templateId)}/values`, { body: { variablestore: kept } });
    } catch (e) {
      throw e instanceof SchematicsError && e.message.includes('could not be given a credential') ? e : stop(e instanceof SchematicsError ? e.status : 0);
    }
  }

  async function startJob(method: string, wsId: string, action: string): Promise<{ job_id: string }> {
    await giveCredential(wsId);
    const res = await send(method, `/v1/workspaces/${encodeURIComponent(wsId)}/${action}`, { refresh: true });
    const id = text(rec(await readJson(res)).activityid);
    if (!id) throw new SchematicsError(res.status, 'IBM Cloud Schematics did not return a job id.');
    return { job_id: id };
  }

  return {
    async createWorkspace(name, group, location) {
      const res = await send('POST', '/v1/workspaces', {
        body: { name, type: [TF_VERSION], location, resource_group: group, template_data: [{ folder: '.', type: TF_VERSION }] },
      });
      const b = rec(await readJson(res));
      const id = text(b.id);
      const templateId = text(rec(list(b.template_data)[0]).id);
      if (!id || !templateId) throw new SchematicsError(res.status, 'IBM Cloud Schematics returned a workspace without an id.');
      return { id, template_id: templateId };
    },

    async upload(wsId, templateId, files) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(buildArchive(files))], { type: 'application/x-tar' }), 'template.tar');
      await send('PUT', `/v1/workspaces/${encodeURIComponent(wsId)}/template_data/${encodeURIComponent(templateId)}/template_repo_upload`, { form });
    },

    async setVariables(wsId, templateId, vars, files) {
      const types: Record<string, string> = {};
      for (const file of Object.values(files)) {
        for (const [name, decl] of Object.entries(rec(rec(file).variable))) {
          const type = text(rec(decl).type);
          if (type) types[name] = type;
        }
      }
      await send('PUT', `/v1/workspaces/${encodeURIComponent(wsId)}/template_data/${encodeURIComponent(templateId)}/values`, {
        body: {
          variablestore: Object.entries(vars).map(([name, value]) => {
            const type = types[name];
            return type ? { name, value, type } : { name, value };
          }),
        },
      });
    },

    plan: (wsId) => startJob('POST', wsId, 'plan'),
    apply: (wsId) => startJob('PUT', wsId, 'apply'),
    destroy: (wsId) => startJob('PUT', wsId, 'destroy'),

    async job(jobId) {
      const b = rec(await readJson(await send('GET', `/v2/jobs/${encodeURIComponent(jobId)}`)));
      const status = toStatus(jobStatusCode(b));
      const finished = text(b.updated_at);
      return status !== 'running' && finished ? { status, finished } : { status };
    },

    async log(jobId) {
      const res = await send('GET', `/v2/jobs/${encodeURIComponent(jobId)}/logs`);
      return parseJobLog(await res.text());
    },

    async resources(wsId) {
      const out: SchematicsResource[] = [];
      for (const tpl of list(await readJson(await send('GET', `/v1/workspaces/${encodeURIComponent(wsId)}/resources`)))) {
        for (const r of list(rec(tpl).resources).map(rec)) {
          if (r.mode === 'data') continue;
          const type = text(r.type);
          const name = text(r.name);
          for (const inst of list(r.instances).map(rec)) {
            const attrs = rec(inst.attributes);
            const id = text(attrs.id);
            if (!type || !id) continue;
            const crn = text(attrs.crn);
            out.push({ type, id, ...(crn ? { crn } : {}), name });
          }
        }
      }
      return out;
    },

    async busy(wsId) {
      const b = rec(await readJson(await send('GET', `/v1/workspaces/${encodeURIComponent(wsId)}/actions`)));
      const running = list(b.actions)
        .map(rec)
        .find((a) => /^(inprogress|in_progress|pending)$/i.test(text(a.status)));
      return running ? text(running.action_id) || undefined : undefined;
    },

    async jobs(wsId) {
      const b = rec(await readJson(await send('GET', `/v1/workspaces/${encodeURIComponent(wsId)}/actions`)));
      return list(b.actions)
        .map(rec)
        .filter((a) => text(a.action_id))
        .map((a) => ({ id: text(a.action_id), kind: text(a.name).toLowerCase(), at: text(a.performed_at) }));
    },

    async deleteWorkspace(wsId) {
      await send('DELETE', `/v1/workspaces/${encodeURIComponent(wsId)}?destroy_resources=false`, { refresh: true, allow: [404] });
    },
  };
}
