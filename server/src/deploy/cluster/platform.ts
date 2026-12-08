import { USER_AGENT } from '../../ibm/userAgent.js';

const TIMEOUT_MS = 60_000;
const MAX_PAGES = 50;
const RC = 'https://resource-controller.cloud.ibm.com';
const TAGS = 'https://tags.global-search-tagging.cloud.ibm.com';

/** The Object Storage "standard" plan. */
export const COS_STANDARD_PLAN = '744bfc56-d12c-4866-88d5-dac9139e0e5d';

export type Platform = {
  groupId(name: string): Promise<string | undefined>;
  /** Creates a resource group in the account. */
  createGroup(name: string, accountId: string): Promise<void>;
  /** The name of the group with this ID, or undefined when there is none. */
  groupName(rgId: string): Promise<string | undefined>;
  /** What a resource group holds, as the resource controller lists it, across every page. Instances in the state `removed` are left out. */
  listInstances(rgId: string): Promise<{ name: string; type: string; state: string }[]>;
  /** Deletes an empty resource group. A 404 counts as done. */
  deleteGroup(rgId: string): Promise<void>;
  createCos(name: string, rgId: string): Promise<{ crn: string; guid: string }>;
  /** Instances in the state `removed` are ignored. */
  findInstanceByName(name: string, rgId: string): Promise<{ crn: string; guid: string } | undefined>;
  /** A 404 and a 410 count as done. */
  deleteCos(guid: string): Promise<void>;
  /** undefined on 404. A state of `removed` means the instance is gone. `resource_group_id` is the group it is in. */
  getCos(guid: string): Promise<{ state: string; resource_group_id: string } | undefined>;
  attachTag(crn: string, tag: string): Promise<void>;
};

/** A platform call failed. The message holds the status and IBM's description, never a header or token. */
export class PlatformError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'PlatformError';
  }
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function createPlatform(auth: { token(): Promise<string> }, deps: { fetch?: typeof fetch } = {}): Platform {
  const fetchFn = deps.fetch ?? fetch;

  /** One call. Returns the response when it is ok or when its status is in `allow`; otherwise throws PlatformError. */
  async function send(method: string, url: string, opts: { body?: unknown; allow?: number[] } = {}): Promise<Response> {
    const token = await auth.token();
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT, Authorization: `Bearer ${token}` };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetchFn(url, {
        method,
        redirect: 'error',
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new PlatformError(0, 'IBM Cloud did not answer in time.');
      throw new PlatformError(0, 'IBM Cloud could not be reached.');
    }
    if (res.ok || opts.allow?.includes(res.status)) return res;
    let detail = '';
    try {
      const b = rec(await res.json());
      detail = text(b.message) || text(b.description) || text(b.errorMessage);
    } catch {
      detail = '';
    }
    throw new PlatformError(res.status, `IBM Cloud failed with status ${res.status}${detail ? `: ${detail}` : '.'}`);
  }

  async function readJson(res: Response): Promise<Record<string, unknown>> {
    try {
      return rec(await res.json());
    } catch {
      throw new PlatformError(res.status, 'IBM Cloud returned an unreadable answer.');
    }
  }

  return {
    async groupId(name) {
      const body = await readJson(await send('GET', `${RC}/v2/resource_groups?name=${encodeURIComponent(name)}`));
      const g = list(body.resources).map(rec).find((r) => text(r.name) === name);
      return g ? text(g.id) || undefined : undefined;
    },

    async createGroup(name, accountId) {
      await send('POST', `${RC}/v2/resource_groups`, { body: { name, account_id: accountId } });
    },

    async groupName(rgId) {
      const res = await send('GET', `${RC}/v2/resource_groups/${encodeURIComponent(rgId)}`, { allow: [404] });
      if (res.status === 404) return undefined;
      return text((await readJson(res)).name) || undefined;
    },

    async listInstances(rgId) {
      const found: { name: string; type: string; state: string }[] = [];
      let url: string | undefined = `${RC}/v2/resource_instances?resource_group_id=${encodeURIComponent(rgId)}&limit=100`;
      // A group that cannot be read to the end is not known to be empty, so a page limit is an error, not an answer.
      for (let page = 0; url; page++) {
        if (page >= MAX_PAGES) throw new PlatformError(0, 'The resource group holds too many resources to list.');
        const body: Record<string, unknown> = await readJson(await send('GET', url));
        for (const r of list(body.resources).map(rec)) {
          if (text(r.state) === 'removed') continue;
          found.push({ name: text(r.name) || text(r.guid) || 'unnamed', type: text(r.resource_id) || text(r.id).split(':')[4] || 'resource', state: text(r.state) });
        }
        const next = text(body.next_url);
        if (!next) url = undefined;
        else if (next.startsWith('/')) url = `${RC}${next}`;
        else if (next.startsWith(`${RC}/`)) url = next;
        else throw new PlatformError(0, 'IBM Cloud gave a next page on another host.');
      }
      return found;
    },

    async deleteGroup(rgId) {
      await send('DELETE', `${RC}/v2/resource_groups/${encodeURIComponent(rgId)}`, { allow: [404] });
    },

    async createCos(name, rgId) {
      const body = await readJson(
        await send('POST', `${RC}/v2/resource_instances`, {
          body: { name, target: 'global', resource_group: rgId, resource_plan_id: COS_STANDARD_PLAN },
        }),
      );
      const crn = text(body.crn);
      const guid = text(body.guid);
      if (!crn || !guid) throw new PlatformError(200, 'IBM Cloud created the storage instance but returned no CRN.');
      return { crn, guid };
    },

    async findInstanceByName(name, rgId) {
      const body = await readJson(await send('GET', `${RC}/v2/resource_instances?name=${encodeURIComponent(name)}&resource_group_id=${encodeURIComponent(rgId)}`));
      const hit = list(body.resources)
        .map(rec)
        .find((r) => !['removed', 'pending_reclamation'].includes(text(r.state)) && text(r.crn) && text(r.guid));
      return hit ? { crn: text(hit.crn), guid: text(hit.guid) } : undefined;
    },

    async deleteCos(guid) {
      await send('DELETE', `${RC}/v2/resource_instances/${encodeURIComponent(guid)}?recursive=true`, { allow: [404, 410] });
    },

    async getCos(guid) {
      const res = await send('GET', `${RC}/v2/resource_instances/${encodeURIComponent(guid)}`, { allow: [404] });
      if (res.status === 404) return undefined;
      const b = await readJson(res);
      return { state: text(b.state), resource_group_id: text(b.resource_group_id) };
    },

    async attachTag(crn, tag) {
      await send('POST', `${TAGS}/v3/tags/attach?tag_type=user`, { body: { resources: [{ resource_id: crn }], tag_names: [tag] } });
    },
  };
}
