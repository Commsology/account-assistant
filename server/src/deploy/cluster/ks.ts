import { USER_AGENT } from '../../ibm/userAgent.js';
import type { ClusterSpec } from '../types.js';
import { ROVS } from './rovs-values.js';

const TIMEOUT_MS = 60_000;

export type KsFlavor = { name: string; tags: string[] };
/** `resource_group_id` is the id of the group the cluster is in. */
export type KsCluster = { id: string; name: string; crn: string; state: string; masterState: string; version: string; offering: string; resource_group_id: string };
export type KsWorker = { id: string; flavor: string; zone: string; subnet_id?: string; state: string; health: string; message: string };
export type KsAddon = { name: string; version: string; health: string };

export type CreateClusterBody = {
  name: string;
  provider: string;
  offering: string;
  kubeVersion: string;
  cosInstanceCRN: string;
  disableOutboundTrafficProtection: boolean;
  workerPool: {
    name: string;
    flavor: string;
    operatingSystem: string;
    workerCount: number;
    vpcID: string;
    zones: { id: string; subnetID: string }[];
  };
};

/** A Kubernetes Service call failed. The message holds the status and IBM's description, never a header or token. */
export class KsError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'KsError';
  }
}

export type KsClient = {
  flavors(zone: string): Promise<KsFlavor[]>;
  /** "major.minor" strings, de-duplicated, oldest first. */
  versions(): Promise<string[]>;
  /** The "major.minor" IBM marks as default. */
  defaultVersion(): Promise<string>;
  findClusterByName(name: string, rgId: string): Promise<KsCluster | undefined>;
  createCluster(body: CreateClusterBody, rgId: string): Promise<{ id: string }>;
  /** undefined on 404. */
  getCluster(id: string, rgId: string): Promise<KsCluster | undefined>;
  workers(id: string, rgId: string): Promise<KsWorker[]>;
  addons(id: string, rgId: string): Promise<KsAddon[]>;
  enableAddon(id: string, name: string, version: string, rgId: string): Promise<void>;
  /** A 404 counts as done. */
  deleteCluster(id: string, rgId: string): Promise<void>;
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** "4.21.35_1537_openshift" -> "4.21". */
function majorMinor(v: string): string {
  const m = /^(\d+)\.(\d+)/.exec(v);
  return m ? `${m[1]}.${m[2]}` : '';
}

function toCluster(raw: unknown): KsCluster {
  const r = rec(raw);
  return {
    id: text(r.id),
    name: text(r.name),
    crn: text(r.crn),
    state: text(r.state),
    masterState: text(rec(r.lifecycle).masterState),
    version: majorMinor(text(r.masterKubeVersion)),
    offering: text(r.offering),
    resource_group_id: text(r.resourceGroup),
  };
}

function toWorker(raw: unknown): KsWorker {
  const r = rec(raw);
  const life = rec(r.lifecycle);
  const health = rec(r.health);
  const nics = list(r.networkInterfaces).map(rec);
  const primary = nics.find((n) => n.primary === true) ?? nics[0];
  const subnet = primary ? text(primary.subnetID) : '';
  return {
    id: text(r.id),
    flavor: text(r.flavor),
    zone: text(r.location),
    ...(subnet ? { subnet_id: subnet } : {}),
    state: text(life.actualState),
    health: text(health.state),
    message: text(life.message) || text(health.message),
  };
}

export function createKsClient(auth: { token(): Promise<string> }, deps: { fetch?: typeof fetch } = {}): KsClient {
  const fetchFn = deps.fetch ?? fetch;

  /** One call. Returns the response when it is ok or when its status is in `allow`; otherwise throws KsError. */
  async function send(method: string, pathAndQuery: string, opts: { rgId?: string; body?: unknown; allow?: number[] } = {}): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
    if (opts.rgId) headers['X-Auth-Resource-Group'] = opts.rgId;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      headers.Authorization = `Bearer ${await auth.token()}`;
      res = await fetchFn(`${ROVS.base}${pathAndQuery}`, {
        method,
        redirect: 'error',
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new KsError(0, 'IBM Cloud Kubernetes Service did not answer in time.');
      throw new KsError(0, 'IBM Cloud Kubernetes Service could not be reached.');
    }
    if (res.ok || opts.allow?.includes(res.status)) return res;
    let detail = '';
    try {
      const b = rec(await res.json());
      detail = text(b.description) || text(b.message);
    } catch {
      detail = '';
    }
    throw new KsError(res.status, `IBM Cloud Kubernetes Service failed with status ${res.status}${detail ? `: ${detail}` : '.'}`);
  }

  async function readJson(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      throw new KsError(res.status, 'IBM Cloud Kubernetes Service returned an unreadable answer.');
    }
  }

  async function versionEntries(): Promise<{ v: string; major: number; minor: number; isDefault: boolean }[]> {
    const body = rec(await readJson(await send('GET', '/v2/getVersions')));
    return list(body.openshift)
      .map(rec)
      .filter((e) => typeof e.major === 'number' && typeof e.minor === 'number')
      .map((e) => ({ v: `${e.major}.${e.minor}`, major: e.major as number, minor: e.minor as number, isDefault: e.default === true }));
  }

  return {
    async flavors(zone) {
      const res = await send('GET', `/v2/getFlavors?zone=${encodeURIComponent(zone)}&provider=${ROVS.provider}`);
      return list(await readJson(res))
        .map(rec)
        .map((f) => ({ name: text(f.name), tags: list(f.tags).filter((t): t is string => typeof t === 'string') }));
    },

    async versions() {
      const sorted = (await versionEntries()).sort((a, b) => a.major - b.major || a.minor - b.minor);
      return [...new Set(sorted.map((e) => e.v))];
    },

    async defaultVersion() {
      const d = (await versionEntries()).find((e) => e.isDefault);
      if (!d) throw new KsError(200, 'IBM Cloud Kubernetes Service lists no default OpenShift version.');
      return d.v;
    },

    async findClusterByName(name, rgId) {
      const res = await send('GET', `/v2/vpc/getClusters?provider=${ROVS.provider}`, { rgId });
      return list(await readJson(res))
        .map(toCluster)
        .find((c) => c.name === name);
    },

    async createCluster(body, rgId) {
      const res = await send('POST', '/v2/vpc/createCluster', { rgId, body });
      const id = text(rec(await readJson(res)).clusterID);
      if (!id) throw new KsError(res.status, 'IBM Cloud Kubernetes Service did not return a cluster ID.');
      return { id };
    },

    async getCluster(id, rgId) {
      const res = await send('GET', `/v2/vpc/getCluster?cluster=${encodeURIComponent(id)}`, { rgId, allow: [404] });
      if (res.status === 404) return undefined;
      return toCluster(await readJson(res));
    },

    async workers(id, rgId) {
      const res = await send('GET', `/v2/vpc/getWorkers?cluster=${encodeURIComponent(id)}`, { rgId });
      return list(await readJson(res)).map(toWorker);
    },

    async addons(id, rgId) {
      const res = await send('GET', `/v1/clusters/${encodeURIComponent(id)}/addons`, { rgId });
      return list(await readJson(res))
        .map(rec)
        .map((a) => ({ name: text(a.name), version: text(a.version), health: text(a.healthState) }));
    },

    async enableAddon(id, name, version, rgId) {
      await send('PATCH', `/v1/clusters/${encodeURIComponent(id)}/addons`, { rgId, body: { enable: true, addons: [{ name, version }] } });
    },

    async deleteCluster(id, rgId) {
      await send('DELETE', `/v1/clusters/${encodeURIComponent(id)}?deleteResources=true&deleteOpenShiftRegistryCOSBucket=true`, { rgId, allow: [404] });
    },
  };
}

export function createClusterBody(spec: ClusterSpec, cosCrn: string): CreateClusterBody {
  return {
    name: spec.cluster_name,
    provider: ROVS.provider,
    offering: ROVS.offering,
    kubeVersion: ROVS.kubeVersion(spec.version),
    cosInstanceCRN: cosCrn,
    disableOutboundTrafficProtection: ROVS.disableOutboundTrafficProtection,
    workerPool: {
      name: 'default',
      flavor: spec.flavor,
      operatingSystem: ROVS.operatingSystem,
      workerCount: spec.workers_per_zone,
      vpcID: spec.vpc_id,
      zones: spec.zones.map((z) => ({ id: z.zone, subnetID: z.subnet_id })),
    },
  };
}
