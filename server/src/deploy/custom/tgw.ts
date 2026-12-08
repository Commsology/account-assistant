import { USER_AGENT } from '../../ibm/userAgent.js';
import type { SearchClient } from '../search.js';

const TIMEOUT_MS = 60_000;
const BASE = 'https://transit.cloud.ibm.com/v1';
const API_VERSION = '2024-12-04';
const PAGE = 50;
const MAX_PAGES = 50;
const TAG_PREFIX = 'aa-deployment:';

/** A Transit Gateway call failed. The message holds the status and IBM's description, never a header or token. */
export class TgwError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TgwError';
  }
}

export type TgwGateway = { id: string; name: string; crn: string; status: string; location: string; global: boolean; resource_group_id: string; created_at: string };
export type TgwConnection = { id: string; name: string; network_type: string; network_id: string; status: string };

export type TgwClient = {
  /** undefined on 404. */
  get(id: string): Promise<TgwGateway | undefined>;
  connections(id: string): Promise<TgwConnection[]>;
  /** A 404 counts as done. */
  deleteConnection(gwId: string, connId: string): Promise<void>;
  /** A 404 counts as done. */
  deleteGateway(id: string): Promise<void>;
  /** The ids of the gateways that have a connection to this VPC (account-wide). */
  gatewaysFor(vpcCrn: string): Promise<string[]>;
  /** The ids of the transit gateways in the account carrying the deployment's tag (`aa-deployment:<id>` or just the id). */
  findByTag(accountId: string, tag: string): Promise<string[]>;
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function createTgwClient(
  auth: { token(): Promise<string> },
  deps: { fetch?: typeof fetch; search?: SearchClient } = {},
): TgwClient {
  const fetchFn = deps.fetch ?? fetch;

  async function send(method: string, path: string, query = '', allow: number[] = []): Promise<Response> {
    let res: Response;
    try {
      res = await fetchFn(`${BASE}${path}?version=${API_VERSION}${query}`, {
        method,
        redirect: 'error',
        headers: { Authorization: `Bearer ${await auth.token()}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new TgwError(0, 'IBM Cloud Transit Gateway did not answer in time.');
      throw new TgwError(0, 'IBM Cloud Transit Gateway could not be reached.');
    }
    if (res.ok || allow.includes(res.status)) return res;
    let detail = '';
    try {
      const b = rec(await res.json());
      detail = text(rec(list(b.errors)[0]).message) || text(b.message);
    } catch {
      detail = '';
    }
    throw new TgwError(res.status, `IBM Cloud Transit Gateway failed with status ${res.status}${detail ? `: ${detail}` : '.'}`);
  }

  async function readJson(res: Response): Promise<Record<string, unknown>> {
    try {
      return rec(await res.json());
    } catch {
      throw new TgwError(res.status, 'IBM Cloud Transit Gateway returned an unreadable answer.');
    }
  }

  /** Every item of a paged list (`key` holds the items, `next.start` the next page). */
  async function paged(path: string, key: string, extra = ''): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let start = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const b = await readJson(await send('GET', path, `&limit=${PAGE}${start ? `&start=${encodeURIComponent(start)}` : ''}${extra}`));
      items.push(...list(b[key]).map(rec));
      start = text(rec(b.next).start);
      if (!start) return items;
    }
    throw new TgwError(200, 'IBM Cloud Transit Gateway returned too many pages to read.');
  }

  const enc = encodeURIComponent;

  return {
    async get(id) {
      const res = await send('GET', `/transit_gateways/${enc(id)}`, '', [404]);
      if (res.status === 404) return undefined;
      const b = await readJson(res);
      return { id: text(b.id), name: text(b.name), crn: text(b.crn), status: text(b.status), location: text(b.location), global: b.global === true, resource_group_id: text(rec(b.resource_group).id), created_at: text(b.created_at) };
    },

    async connections(id) {
      return (await paged(`/transit_gateways/${enc(id)}/connections`, 'connections')).map((c) => ({
        id: text(c.id),
        name: text(c.name),
        network_type: text(c.network_type),
        network_id: text(c.network_id),
        status: text(c.status),
      }));
    },

    async deleteConnection(gwId, connId) {
      await send('DELETE', `/transit_gateways/${enc(gwId)}/connections/${enc(connId)}`, '', [404]);
    },

    async deleteGateway(id) {
      await send('DELETE', `/transit_gateways/${enc(id)}`, '', [404]);
    },

    async gatewaysFor(vpcCrn) {
      const conns = await paged('/connections', 'connections', `&network_id=${enc(vpcCrn)}`);
      return [...new Set(conns.map((c) => text(rec(c.transit_gateway).id)).filter((id) => id !== ''))];
    },

    async findByTag(accountId, tag) {
      if (!deps.search) throw new TgwError(0, 'The search client is not set up, so Transit Gateways cannot be found by tag.');
      const found = await deps.search.byTag(accountId, tag.startsWith(TAG_PREFIX) ? tag.slice(TAG_PREFIX.length) : tag);
      const ids = found.map((f) => /^crn:[^:]*:[^:]*:[^:]*:transit:[^:]*:[^:]*:[^:]*:gateway:([^:]+)$/.exec(f.crn)?.[1]).filter((id): id is string => !!id);
      return [...new Set(ids)];
    },
  };
}
