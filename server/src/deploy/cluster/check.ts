import type { ClusterSpec, ClusterPreview, ClusterZone, Deployment, ClusterStorage, ClusterPrice } from '../types.js';
import type { VpcClient, Subnet } from '../vpc.js';
import type { KsClient } from './ks.js';
import type { readClusterPrice } from './pricing.js';
import { ROVS } from './rovs-values.js';

export type ClusterRequest = {
  vpc_deployment: Deployment | undefined;
  zones: string[];
  worker_flavor: string;
  workers_per_zone: number;
  openshift_version: string;
  storage: string;
  subnets: string[];
  region: string;
  cluster_name: string;
  allowed_regions: string[];
  rg_id: string;
};
export type CheckResult = { ok: true; spec: ClusterSpec; preview: ClusterPreview } | { ok: false; reason: string; kind?: 'profile' };

export const NO_VPC = 'Build a VPC first from the catalog, then ask again with that deployment.';

/**
 * Whether a deployment can be the VPC a cluster is built on: only a catalog (Projects) build makes a VPC. A gateway build's
 * record lists the VPCs it joined, and a cluster's the VPC it was built on, so neither is a VPC source.
 */
export const isVpcBuild = (d: Deployment): boolean => d.engine === undefined || d.engine === 'projects';
export const PRICE_UNREAD = "The price could not be read from IBM's price list.";
/** Every price the app shows comes from IBM's public price list, so it is a list price (issue 290). */
export const MAY_HAVE_DISCOUNT = 'your account may have a discount';
const STORAGE_NAME: Record<ClusterStorage, string> = { odf: 'OpenShift Data Foundation', 'vpc-file': 'File Storage for VPC' };

function toRange(cidr: string): [number, number] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!m) return undefined;
  const o = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (o.some((n) => n > 255) || bits > 32) return undefined;
  const addr = ((o[0] * 256 + o[1]) * 256 + o[2]) * 256 + o[3];
  const size = 2 ** (32 - bits);
  const start = Math.floor(addr / size) * size;
  return [start, start + size - 1];
}

/** True when two IPv4 CIDR ranges share an address. A range that cannot be read counts as overlapping. */
export function overlaps(a: string, b: string): boolean {
  const ra = toRange(a);
  const rb = toRange(b);
  if (!ra || !rb) return true;
  return ra[0] <= rb[1] && rb[0] <= ra[1];
}

const minor = (v: string): [number, number] => {
  const [a, b] = v.split('.').map(Number);
  return [a || 0, b || 0];
};
const cmp = (a: string, b: string): number => {
  const [a1, a2] = minor(a);
  const [b1, b2] = minor(b);
  return a1 - b1 || a2 - b2;
};

export function clusterNameFor(name: string): string {
  let n = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 32);
  if (!/^[a-z]/.test(n)) n = `aa-${n}`.slice(0, 32);
  return n;
}

/**
 * The VPC of a deployment: the `is` / `vpc` resource of its latest as-built. The as-built record holds a resource's CRN
 * as its id, so the VPC API id (the one subnets point to) is the last part of the CRN.
 */
function vpcOf(d: Deployment): { id: string; crn: string } | undefined {
  const latest = d.as_built?.[d.as_built.length - 1];
  const r = latest?.resources.find((x) => {
    const p = x.crn.split(':');
    return p[4] === 'is' && p[8] === 'vpc';
  });
  return r ? { id: r.crn.split(':').slice(9).join(':'), crn: r.crn } : undefined;
}

export async function checkCluster(
  req: ClusterRequest,
  deps: { ks: KsClient; vpc: VpcClient; price: typeof readClusterPrice; now: () => Date },
): Promise<CheckResult> {
  const no = (reason: string): CheckResult => ({ ok: false, reason });
  const { ks } = deps;

  const regions = (ROVS.regions as readonly string[]).filter((r) => req.allowed_regions.includes(r));
  if (!regions.includes(req.region)) return no(`ROVS clusters can be built in ${regions.join(', ')} only.`);

  const d = req.vpc_deployment;
  const vpc = d && d.state === 'deployed' && isVpcBuild(d) && d.region === req.region ? vpcOf(d) : undefined;
  if (!d || !vpc) return no(NO_VPC);

  if (req.storage !== 'odf' && req.storage !== 'vpc-file') return no(`Storage ${req.storage} is not supported. Use odf or vpc-file.`);
  const storage: ClusterStorage = req.storage;

  if (req.zones.length === 0 || new Set(req.zones).size !== req.zones.length) return no('Choose one or more different zones.');
  const foreign = req.zones.find((z) => !z.startsWith(`${req.region}-`));
  if (foreign) return no(`${foreign} is not a zone of ${req.region}.`);

  const total = req.workers_per_zone * req.zones.length;
  if (!Number.isInteger(req.workers_per_zone) || req.workers_per_zone < 2) return no(`Workers per zone is ${req.workers_per_zone}; at least 2 are needed.`);
  if (storage === 'odf' && total < 3) return no(`ODF needs at least 3 workers in total; ${total} were asked for.`);

  if (storage === 'odf' && !/^[a-z]+\d*d\./.test(req.worker_flavor)) return no(`${req.worker_flavor} has no local disks, and ODF needs them. Use a type such as mx3d.`);

  for (const zone of req.zones) {
    const flavors = await ks.flavors(zone);
    if (!flavors.some((f) => f.name === req.worker_flavor && f.tags.includes(ROVS.flavorTag))) return { ok: false, kind: 'profile', reason: `${req.worker_flavor} is not offered for ROVS in ${zone}.` };
  }

  const offered = await ks.versions();
  let version = req.openshift_version;
  if (version) {
    if (!offered.includes(version)) return no(`OpenShift ${version} is not offered. Offered: ${offered.join(', ')}.`);
    if (cmp(version, ROVS.minVersion) < 0) return no(`OpenShift ${version} is refused for ROVS, which needs ${ROVS.minVersion} or later.`);
  } else {
    version = await ks.defaultVersion();
    if (cmp(version, ROVS.minVersion) < 0) {
      const newest = offered.filter((v) => cmp(v, ROVS.minVersion) >= 0).sort(cmp).pop();
      if (!newest) return no(`No OpenShift version ${ROVS.minVersion} or later is offered.`);
      version = newest;
    }
  }

  const inv = await deps.vpc.inventory(req.region);
  const inVpc = inv.subnets.filter((s: Subnet) => s.vpc === vpc.id);
  const chosen = inVpc.filter((s) => req.zones.includes(s.zone));
  const stray = req.subnets.find((n) => !chosen.some((s) => s.name === n || s.id === n));
  if (stray) return no(`No subnet named ${stray} in the chosen zones.`);
  const zones: ClusterZone[] = [];
  for (const zone of req.zones) {
    const here = inVpc.filter((s) => s.zone === zone);
    if (here.length === 0) return no(`Zone ${zone} has no subnet in the VPC.`);
    const named = here.length === 1 || req.subnets.length === 0 ? here : here.filter((s) => req.subnets.includes(s.name) || req.subnets.includes(s.id));
    if (named.length === 0) return no(`None of the named subnets is in zone ${zone}.`);
    if (named.length > 1) return no(`Zone ${zone} has more than one subnet; name the one to use.`);
    const s = named[0];
    if (!s.public_gateway) return no(`Subnet ${s.name} in ${zone} has no public gateway.`);
    const clash = ROVS.reservedRanges.find((r) => overlaps(s.cidr, r));
    if (clash) return no(`Subnet ${s.name} in ${zone} uses ${s.cidr}, which overlaps the reserved range ${clash}.`);
    zones.push({ zone, subnet_id: s.id, subnet_name: s.name, cidr: s.cidr });
  }

  const cluster_name = clusterNameFor(req.cluster_name || d.name);
  if (await ks.findClusterByName(cluster_name, req.rg_id)) return no(`A cluster named ${cluster_name} already exists.`);

  const price: ClusterPrice | undefined = await deps.price(req.worker_flavor, req.region, total);
  const preview: ClusterPreview = {
    creates: [
      `ROVS cluster ${cluster_name}, OpenShift ${version}`,
      `${total} bare metal workers ${req.worker_flavor} in ${req.zones.join(', ')}`,
      'Cloud Object Storage instance (standard) for the image registry',
      'Registry bucket, created by IBM in that instance',
      `Storage add-on: ${STORAGE_NAME[storage]}`,
    ],
    ...(price ? { price } : { price_note: PRICE_UNREAD }),
    checked_at: deps.now().toISOString(),
  };
  return {
    ok: true,
    spec: { vpc_deployment_id: d.id, vpc_id: vpc.id, vpc_crn: vpc.crn, zones, flavor: req.worker_flavor, workers_per_zone: req.workers_per_zone, version, storage, cluster_name },
    preview,
  };
}
