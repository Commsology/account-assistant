import { USER_AGENT } from '../ibm/userAgent.js';
import { readSchematicsJobError } from './custom/schematics-log.js';
import type { DeployerAuth } from './credential.js';
import { redactAndCut, redactSecrets } from './redact.js';

const TIMEOUT_MS = 60_000;
/** Where each build's project is made. Projects runs its validation and deploy jobs in Schematics there too. */
export const PROJECT_LOCATION = 'eu-de';
const BASE = 'https://projects.api.cloud.ibm.com/v1/projects';

export type Preview = {
  add: number;
  update: number;
  destroy: number;
  resources: string[];
  monthly_cost?: string;
  currency?: string;
  compliance?: { passed: number; failed: number; skipped: number };
  validated_at: string;
  validated_version: number;
};
/** `undeployed`: the result of the last undeploy job, from last_undeployed.result ("succeeded" in the proving run). */
export type ConfigView = { state: string; version: number; error?: string; preview?: Preview; undeployed?: { result: string } };

/** A Projects call failed. The message is IBM's own message (or the status), never a token or a raw body. */
export class ProjectsError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectsError';
  }
}

export type ProjectsClient = {
  /** Makes a build's own project in the build's resource group (by name). Deleting it never destroys resources: the app undeploys first. */
  createProject(a: { name: string; description?: string; resourceGroup: string }): Promise<{ id: string }>;
  /** Deletes a project. Its configs must be gone first. */
  deleteProject(pid: string): Promise<void>;
  /** `apiKey` is the user's own key, sent as the literal api_key: Projects keeps it inside the configuration and uses it to deploy. It is never logged or put in an error. */
  createConfig(
    pid: string,
    a: { name: string; description?: string; locator: string; inputs: Record<string, unknown>; apiKey: string },
  ): Promise<{ id: string; version: number }>;
  updateInputs(pid: string, cid: string, inputs: Record<string, unknown>): Promise<{ version: number }>;
  validate(pid: string, cid: string): Promise<void>;
  approve(pid: string, cid: string, comment: string): Promise<void>;
  deploy(pid: string, cid: string): Promise<void>;
  undeploy(pid: string, cid: string): Promise<void>;
  getConfig(pid: string, cid: string): Promise<ConfigView>;
  resources(pid: string, cid: string): Promise<{ id: string; crn: string; type: string }[]>;
  deleteConfig(pid: string, cid: string): Promise<void>;
};

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** A count that IBM sends as a number or as a numeric string ("13"). */
const count = (v: unknown): number => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};

/**
 * Maps a config's last_validated object to a Preview. The field names are those of the real object
 * captured in the proving run (docs/plan-4a-proving-run.md).
 */
export function toPreview(config: Obj): Preview | undefined {
  const lv: Obj | undefined = config.last_validated;
  if (!lv || typeof lv !== 'object') return undefined;
  const plan: Obj = lv.job?.summary?.plan_summary ?? {};
  const cra: Obj | undefined = lv.cra_logs?.summary;
  const addResources: unknown[] = Array.isArray(plan.add_resources) ? plan.add_resources : [];
  const preview: Preview = {
    add: num(plan.add),
    update: num(plan.update),
    destroy: num(plan.destroy),
    resources: addResources.filter((r): r is string => typeof r === 'string'),
    validated_at: str(lv.validated_at) ?? str(lv.job?.summary?.log_generated_on) ?? str(lv.cost_estimate?.timeGenerated) ?? '',
    validated_version: typeof lv.version === 'number' ? lv.version : num(config.version),
  };
  const cost = str(lv.cost_estimate?.totalMonthlyCost);
  if (cost) preview.monthly_cost = cost;
  const currency = str(lv.cost_estimate?.currency);
  if (currency) preview.currency = currency;
  // The Code Risk Analyzer sends its counts as strings. A total of 0 means it checked nothing, which is not a pass.
  if (cra && count(cra.total) + count(cra.passed) + count(cra.failed) + count(cra.skipped) > 0) {
    preview.compliance = { passed: count(cra.passed), failed: count(cra.failed), skipped: count(cra.skipped) };
  }
  return preview;
}

const MAX_ERROR_CHARS = 1500;

/** One Terraform log analyzer message: text, or an object whose text field name IBM does not fix. */
function messageText(m: unknown): string | undefined {
  if (typeof m === 'string') return str(m);
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Obj;
  for (const k of ['error', 'message', 'summary', 'detail', 'details']) {
    const t = str(o[k]);
    if (t) return t;
  }
  return Object.values(o).map(str).find(Boolean);
}

/** The error messages of the job behind a failed action (last_validated, last_deployed or last_undeployed). */
function jobErrors(action: Obj | undefined): string[] {
  const failed = typeof action?.result === 'string' && /fail/i.test(action.result);
  const summary: Obj | undefined = action?.job?.summary;
  if (!failed || !summary) return [];
  const out: string[] = [];
  const add = (list: unknown) => {
    if (Array.isArray(list)) for (const m of list) { const t = messageText(m); if (t && !out.includes(t)) out.push(t); }
  };
  for (const group of ['plan_messages', 'apply_messages', 'destroy_messages']) add(summary[group]?.error_messages);
  // IBM also puts the reason in the summary's own error_messages or messages when the job has no per-phase groups.
  add(summary.error_messages);
  add(summary.messages);
  return out;
}

/**
 * The reason a config action failed, in the order IBM gives it: the config's own error, then the error messages of the
 * failed validate, deploy or undeploy job, then the error lines of that job's Schematics log (eu-de, where Projects makes its workspaces), then a failed validation result.
 */
async function errorText(config: Obj, actions: (Obj | undefined)[], jobLog: (jobId: string) => Promise<string | undefined>): Promise<string | undefined> {
  const direct = str(config.config_error?.message);
  if (direct) return direct;
  const fromJobs = actions.flatMap(jobErrors);
  if (fromJobs.length > 0) return fromJobs.join(' ');
  // The job summary can be empty while the Schematics job log holds the real reason ("Error: ...").
  for (const action of actions) {
    const jobId = typeof action?.result === 'string' && /fail/i.test(action.result) ? str(action.job?.id) : undefined;
    const fromLog = jobId ? await jobLog(jobId) : undefined;
    if (fromLog) return fromLog;
  }
  const result: unknown = config.last_validated?.result;
  // The bare status word is not a reason.
  if (typeof result === 'string' && /fail/i.test(result) && !/^\s*failed\s*$/i.test(result)) return result;
  return undefined;
}

export function createProjectsClient(auth: DeployerAuth, deps: { fetch?: typeof fetch } = {}): ProjectsClient {
  const fetchFn = deps.fetch ?? fetch;

  /** IBM's text with the held key removed, wherever Projects echoes it, and anything else that looks like a key. */
  const dropKey = (text: string): string => {
    const key = auth.configured() ? auth.apiKey() : '';
    return key ? text.split(key).join('[redacted]') : text;
  };
  const withoutKey = (text: string): string => redactSecrets(dropKey(text));

  async function call(method: string, path: string, body?: unknown, needBody = false, okStatuses: number[] = []): Promise<Obj> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await auth.token()}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    let text: string;
    try {
      res = await fetchFn(`${BASE}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      text = await res.text();
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new ProjectsError(0, 'IBM Cloud Projects did not answer in time.');
      }
      throw e;
    }
    let parsed: Obj | undefined;
    try {
      const p: unknown = JSON.parse(text);
      parsed = p && typeof p === 'object' ? (p as Obj) : undefined;
    } catch {
      parsed = undefined;
    }
    if (okStatuses.includes(res.status)) return {};
    if (!res.ok) {
      const msg = str(parsed?.errors?.[0]?.message) ?? str(parsed?.message);
      throw new ProjectsError(res.status, msg ? `${withoutKey(msg)} (status ${res.status})` : `IBM Cloud Projects call failed with status ${res.status}.`);
    }
    if (needBody && !parsed) throw new ProjectsError(res.status, `IBM Cloud Projects returned an unreadable answer (status ${res.status}).`);
    return parsed ?? {};
  }

  const bad = (what: string): never => {
    throw new ProjectsError(200, `IBM Cloud Projects answer had no ${what}.`);
  };

  const cfg = (pid: string, cid: string) => `/${encodeURIComponent(pid)}/configs/${encodeURIComponent(cid)}`;

  return {
    async createProject({ name, description, resourceGroup }) {
      const r = await call('POST', '', {
        definition: { name, ...(description ? { description } : {}), destroy_on_delete: false },
        location: PROJECT_LOCATION,
        resource_group: resourceGroup,
      }, true);
      return { id: str(r.id) ?? bad('id') };
    },
    async deleteProject(pid) {
      await call('DELETE', `/${encodeURIComponent(pid)}`);
    },
    async createConfig(pid, { name, description, locator, inputs, apiKey }) {
      if (Object.keys(inputs).some((k) => k.toLowerCase() === 'ibmcloud_api_key')) throw new Error('The ibmcloud_api_key input is set by the server and cannot be supplied.');
      const r = await call('POST', `/${encodeURIComponent(pid)}/configs`, {
        definition: { name, ...(description ? { description } : {}), locator_id: locator, inputs, authorizations: { method: 'api_key', api_key: apiKey } },
      }, true);
      return { id: str(r.id) ?? bad('id'), version: typeof r.version === 'number' ? r.version : bad('version') };
    },
    async updateInputs(pid, cid, inputs) {
      const r = await call('PATCH', cfg(pid, cid), { definition: { inputs } }, true);
      return { version: typeof r.version === 'number' ? r.version : bad('version') };
    },
    async validate(pid, cid) {
      await call('POST', `${cfg(pid, cid)}/validate`);
    },
    async approve(pid, cid, comment) {
      // 304 with an empty body means it is already approved.
      await call('POST', `${cfg(pid, cid)}/approve`, { comment }, false, [304]);
    },
    async deploy(pid, cid) {
      await call('POST', `${cfg(pid, cid)}/deploy`);
    },
    async undeploy(pid, cid) {
      await call('POST', `${cfg(pid, cid)}/undeploy`);
    },
    async getConfig(pid, cid) {
      const r = await call('GET', cfg(pid, cid), undefined, true);
      const view: ConfigView = { state: str(r.state) ?? bad('state'), version: num(r.version) };
      // The action that failed is the one the state names; with any other state, look at all three.
      const failedAction = { validating_failed: r.last_validated, deploying_failed: r.last_deployed, undeploying_failed: r.last_undeployed }[view.state as 'validating_failed'];
      const actions = failedAction ? [failedAction] : [r.last_deployed, r.last_undeployed, r.last_validated];
      const found = await errorText(r, actions, async (id) => readSchematicsJobError(fetchFn, await auth.token(), id, 'eu-de'));
      let error = found;
      if (!error && view.state.endsWith('_failed')) {
        // Say where to look, so the person can find the job in IBM Cloud Projects.
        const jobId = actions.map((a) => str(a?.job?.id)).find(Boolean);
        error = `IBM gave no reason. Projects configuration ${cid}, job ${jobId ?? 'unknown'}.`;
      }
      // Keys are removed from a bounded part of the text before it is cut, so a cut never leaves part of a key behind and a huge text stays cheap.
      if (error) view.error = redactAndCut(dropKey(error), MAX_ERROR_CHARS);
      const preview = toPreview(r);
      if (preview) view.preview = preview;
      const undeployed = str(r.last_undeployed?.result);
      if (undeployed) view.undeployed = { result: undeployed };
      return view;
    },
    async resources(pid, cid) {
      const r = await call('GET', `${cfg(pid, cid)}/resources`, undefined, true);
      // An answer with no list is unknown, never an empty list.
      if (!Array.isArray(r.resources)) return bad('resources');
      const items: Obj[] = r.resources;
      return items.map((i) => {
        const crn = str(i.resource_crn) ?? '';
        return { id: crn || str(i.id) || '', crn, type: str(i.resource_type) ?? 'unknown' };
      });
    },
    async deleteConfig(pid, cid) {
      await call('DELETE', cfg(pid, cid));
    },
  };
}
