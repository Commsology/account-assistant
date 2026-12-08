import type { SearchClient, Found } from '../search.js';
import type { VpcClient } from '../vpc.js';
import type { AsBuilt, Deployment } from '../types.js';
import type { KsClient, KsCluster } from './ks.js';
import type { Platform } from './platform.js';

export type ReadBackDeps = {
  ks: Pick<KsClient, 'getCluster' | 'workers'>;
  platform: Pick<Platform, 'groupId' | 'getCos'>;
  search?: SearchClient;
  vpc?: VpcClient;
  now: () => Date;
};

/** The day-2 notes for a ROVS cluster, from the deployer runbook. */
const day2 = (d: Deployment): string[] => [
  'Worker updates: IBM does not patch bare metal workers for you. Update or replace workers from the cluster page in the IBM Cloud console or with ibmcloud oc worker commands, one worker at a time.',
  d.cluster?.storage === 'odf'
    ? 'OpenShift Data Foundation: ODF stores data on the local disks of the workers. Keep at least 3 workers, and replace or reload one worker at a time so the data copies stay available.'
    : 'Storage: the File Storage for VPC driver is installed. Check the storage classes it adds before relying on them.',
  `Cluster API key: IBM Cloud Kubernetes Service orders the bare metal with one stored API key for this region and resource group ${d.resource_group}. The app built the cluster with the user's own API key, so that key is the one stored; deleting it breaks worker changes and deletes for this cluster.`,
  `Ask the assistant to remove ${d.name}; one approval removes the cluster and its storage instance.`,
];

const trimDot = (s: string): string => s.replace(/\.+$/, '');

/** Runs a read that may fail; a failure gives `undefined` (unknown), never an exception. */
async function tryRead<T>(read: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await read() };
  } catch {
    return { ok: false };
  }
}

/**
 * The record of a ROVS cluster that exists, read back from IBM Cloud: the cluster, its storage instance and its workers.
 * A read that fails is treated as unknown: the item stays on the record from what the build stored. Only what IBM
 * reports as gone is left out. Never throws.
 */
export async function readBackCluster(d: Deployment, deps: ReadBackDeps): Promise<AsBuilt> {
  return (await readBackClusterChecked(d, deps)).record;
}

/** The same read-back, with whether the live cluster read succeeded (a cluster IBM reports as gone still counts as read). */
export async function readBackClusterChecked(d: Deployment, deps: ReadBackDeps): Promise<{ record: AsBuilt; live: boolean }> {
  const spec = d.cluster;
  const p = d.progress ?? {};
  const name = spec?.cluster_name ?? d.name;

  const rg = await tryRead(() => deps.platform.groupId(d.resource_group));
  const rgId = rg.ok ? rg.value : undefined;

  const cluster = p.cluster_id && rgId ? await tryRead<KsCluster | undefined>(() => deps.ks.getCluster(p.cluster_id!, rgId)) : ({ ok: false } as const);
  const workers = p.cluster_id && rgId ? await tryRead(() => deps.ks.workers(p.cluster_id!, rgId)) : ({ ok: false } as const);
  const cos = p.cos_guid ? await tryRead(() => deps.platform.getCos(p.cos_guid!)) : ({ ok: false } as const);
  const tagged = deps.search && d.account_id ? await tryRead(() => deps.search!.byTag(d.account_id!, d.id)) : ({ ok: false } as const);
  const found: Found[] = tagged.ok ? tagged.value : [];
  const inv = deps.vpc ? await tryRead(() => deps.vpc!.inventory(d.region)) : ({ ok: false } as const);

  const subnetName = new Map<string, string>((spec?.zones ?? []).map((z) => [z.subnet_id, z.subnet_name]));
  if (inv.ok) for (const s of inv.value.subnets) if (s.name) subnetName.set(s.id, s.name);

  const tagsOf = (crn: string): string[] => found.find((f) => f.crn === crn)?.tags ?? [];
  const res = (type: string, nm: string, id: string, crn: string) => ({ type, name: nm, id, crn, region: d.region, resource_group: d.resource_group, tags: tagsOf(crn) });

  const resources: AsBuilt['resources'] = [];
  const clusterGone = cluster.ok && cluster.value === undefined;
  if (!clusterGone && p.cluster_id) {
    const live = cluster.ok ? cluster.value : undefined;
    resources.push(res('containers-kubernetes', live?.name || name, p.cluster_id, live?.crn || p.cluster_crn || ''));
  }
  const cosGone = cos.ok && (cos.value === undefined || cos.value.state === 'removed');
  if (!cosGone && p.cos_guid) resources.push(res('cloud-object-storage', `aa-${d.id}-registry`, p.cos_guid, p.cos_crn ?? ''));

  const parts = workers.ok
    ? workers.value.map((w) => `worker ${w.id}: ${w.flavor}, ${w.zone}, subnet ${(w.subnet_id && subnetName.get(w.subnet_id)) || w.subnet_id || 'unknown'}, ${w.health || 'unknown'}`)
    : [];

  const access = [
    'Open the OpenShift web console from the cluster page in the IBM Cloud console.',
    `From a terminal, run ibmcloud oc cluster config --cluster ${name} to get access with oc.`,
  ];
  if (!p.tagged) access.push(`The cluster has no aa-deployment tag: ${trimDot(p.tag_error ?? 'the tag was not attached')}.`);

  const record: AsBuilt = { written: deps.now().toISOString(), state_when_written: d.state, resources, missing_from_plan: [], not_in_plan: [], parts, access, day2: day2(d) };
  return { record, live: cluster.ok };
}
