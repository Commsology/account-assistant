import { USER_AGENT } from '../ibm/userAgent.js';

/**
 * The VPC API version date. IBM's versioning policy accepts any release date that is not in the future
 * (checked against the VPC docs on 2026-11-02: releases such as 2025-06-30 and 2025-08-26 are documented).
 */
export const VPC_API_VERSION = '2025-10-28';

const TIMEOUT_MS = 60_000;
/** One deadline for a whole inventory call: every collection, every page, the token included. */
const DEADLINE_MS = 90_000;
const MAX_PAGES = 20;
const REGION = /^[a-z]{2}-[a-z]{2,10}$/;

type Base = { id: string; crn: string; name: string };
export type Vpc = Base;
export type Subnet = Base & { vpc: string; zone: string; cidr: string; public_gateway?: string };
export type Instance = Base & { vpc: string; zone: string; subnets: string[]; nics: string[] };
export type Gw = Base & { vpc: string; zone: string };
export type Fip = Base & { zone: string; target?: string };
export type Sg = Base & { vpc: string };
export type Acl = Base & { vpc: string };
export type Lb = Base & { subnets: string[] };

export type VpcInventory = {
  vpcs: Vpc[];
  subnets: Subnet[];
  instances: Instance[];
  publicGateways: Gw[];
  floatingIps: Fip[];
  securityGroups: Sg[];
  networkAcls: Acl[];
  loadBalancers: Lb[];
  /** The collections (by API name) that could not be read. */
  failed: string[];
};

/** A VPC read failed. The message never holds a response body or a token. */
export class VpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VpcError';
  }
}

/** One VPC as the deployer sees it, for the before-and-after record of a custom build. */
export type VpcDetail = { name: string; status: string; addressPrefixes: string[]; routingTables: number };

export type VpcClient = {
  /** One VPC read by id: name, status, address prefixes (sorted) and the number of routing tables. Throws VpcError when any part cannot be read. */
  describe(region: string, vpcId: string): Promise<VpcDetail>;
  /** Every VPC resource kind in the region the deployer can see. A collection that cannot be read is named in `failed`. */
  inventory(region: string): Promise<VpcInventory>;
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const idOf = (v: unknown): string => text(rec(v).id);
const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(idOf).filter(Boolean) : []);
const base = (r: Record<string, unknown>): Base => ({ id: text(r.id), crn: text(r.crn), name: text(r.name) });
const zoneOf = (r: Record<string, unknown>): string => text(rec(r.zone).name);
const vpcOf = (r: Record<string, unknown>): string => idOf(r.vpc);

/** Collection (API name) -> inventory key and how to read one item. */
const COLLECTIONS = {
  vpcs: (r: Record<string, unknown>): Vpc => base(r),
  subnets: (r: Record<string, unknown>): Subnet => {
    const gw = idOf(r.public_gateway);
    return { ...base(r), vpc: vpcOf(r), zone: zoneOf(r), cidr: text(r.ipv4_cidr_block), ...(gw ? { public_gateway: gw } : {}) };
  },
  instances: (r: Record<string, unknown>): Instance => {
    const nics = Array.isArray(r.network_interfaces) ? r.network_interfaces : [];
    return { ...base(r), vpc: vpcOf(r), zone: zoneOf(r), subnets: nics.map((n) => idOf(rec(n).subnet)).filter(Boolean), nics: idsOf(nics) };
  },
  public_gateways: (r: Record<string, unknown>): Gw => ({ ...base(r), vpc: vpcOf(r), zone: zoneOf(r) }),
  floating_ips: (r: Record<string, unknown>): Fip => {
    const target = idOf(r.target);
    return { ...base(r), zone: zoneOf(r), ...(target ? { target } : {}) };
  },
  security_groups: (r: Record<string, unknown>): Sg => ({ ...base(r), vpc: vpcOf(r) }),
  network_acls: (r: Record<string, unknown>): Acl => ({ ...base(r), vpc: vpcOf(r) }),
  load_balancers: (r: Record<string, unknown>): Lb => ({ ...base(r), subnets: idsOf(r.subnets) }),
};
type CollectionName = keyof typeof COLLECTIONS;

export function createVpcClient(auth: { token(): Promise<string> }, deps: { fetch?: typeof fetch } = {}): VpcClient {
  const fetchFn = deps.fetch ?? fetch;

  async function readAll(region: string, name: string, deadline: AbortSignal, path: string = name): Promise<Record<string, unknown>[]> {
    const host = `https://${region}.iaas.cloud.ibm.com/`;
    let url = `${host}v1/${path}?version=${VPC_API_VERSION}&generation=2&limit=100`;
    const items: Record<string, unknown>[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      let body: unknown;
      try {
        const token = await Promise.race([
          auth.token(),
          new Promise<never>((_, reject) => {
            const stop = () => reject(Object.assign(new Error('deadline'), { name: 'TimeoutError' }));
            if (deadline.aborted) stop();
            else deadline.addEventListener('abort', stop, { once: true });
          }),
        ]);
        const res = await fetchFn(url, {
          method: 'GET',
          redirect: 'error',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
          signal: AbortSignal.any([deadline, AbortSignal.timeout(TIMEOUT_MS)]),
        });
        if (!res.ok) throw new VpcError(`IBM Cloud VPC ${name} failed with status ${res.status}.`);
        body = await res.json();
      } catch (e) {
        if (e instanceof VpcError) throw e;
        if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new VpcError(`IBM Cloud VPC ${name} did not answer in time.`);
        throw new VpcError(`IBM Cloud VPC ${name} could not be read.`);
      }
      const b = rec(body);
      if (!Array.isArray(b[name])) throw new VpcError(`IBM Cloud VPC ${name} returned an unreadable answer.`);
      for (const raw of b[name] as unknown[]) items.push(rec(raw));
      const next = text(rec(b.next).href);
      if (!next) return items;
      let sameOrigin = false;
      try {
        const u = new URL(next);
        sameOrigin = u.protocol === 'https:' && u.origin === new URL(host).origin;
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) throw new VpcError(`IBM Cloud VPC ${name} pointed to another host.`);
      url = next;
    }
    throw new VpcError(`IBM Cloud VPC ${name} returned too many pages to read.`);
  }

  /** One object by path (for example `vpcs/<id>`). */
  async function getOne(region: string, path: string, deadline: AbortSignal): Promise<Record<string, unknown>> {
    try {
      const token = await auth.token();
      const res = await fetchFn(`https://${region}.iaas.cloud.ibm.com/v1/${path}?version=${VPC_API_VERSION}&generation=2`, {
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: AbortSignal.any([deadline, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      if (!res.ok) throw new VpcError(`IBM Cloud VPC vpc failed with status ${res.status}.`);
      return rec(await res.json());
    } catch (e) {
      if (e instanceof VpcError) throw e;
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new VpcError('IBM Cloud VPC vpc did not answer in time.');
      throw new VpcError('IBM Cloud VPC vpc could not be read.');
    }
  }

  return {
    async describe(region, vpcId) {
      if (!REGION.test(region)) throw new VpcError('The region is not a valid IBM Cloud region name.');
      if (!/^[A-Za-z0-9_-]+$/.test(vpcId)) throw new VpcError('The VPC id is not valid.');
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), DEADLINE_MS);
      try {
        const [vpc, prefixes, tables] = await Promise.all([
          getOne(region, `vpcs/${vpcId}`, stop.signal),
          readAll(region, 'address_prefixes', stop.signal, `vpcs/${vpcId}/address_prefixes`),
          readAll(region, 'routing_tables', stop.signal, `vpcs/${vpcId}/routing_tables`),
        ]);
        return { name: text(vpc.name), status: text(vpc.status), addressPrefixes: prefixes.map((p) => text(p.cidr)).sort(), routingTables: tables.length };
      } finally {
        clearTimeout(timer);
      }
    },

    async inventory(region) {
      if (!REGION.test(region)) throw new VpcError('The region is not a valid IBM Cloud region name.');
      const names = Object.keys(COLLECTIONS) as CollectionName[];
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), DEADLINE_MS);
      const settled = await Promise.allSettled(names.map((n) => readAll(region, n, stop.signal))).finally(() => clearTimeout(timer));
      const failed: string[] = [];
      const got: Record<string, unknown[]> = {};
      settled.forEach((s, i) => {
        if (s.status === 'rejected') failed.push(names[i]);
        else got[names[i]] = s.value.map(COLLECTIONS[names[i]]);
      });
      const take = <T>(n: CollectionName): T[] => (got[n] ?? []) as T[];
      return {
        vpcs: take('vpcs'),
        subnets: take('subnets'),
        instances: take('instances'),
        publicGateways: take('public_gateways'),
        floatingIps: take('floating_ips'),
        securityGroups: take('security_groups'),
        networkAcls: take('network_acls'),
        loadBalancers: take('load_balancers'),
        failed,
      };
    },
  };
}
