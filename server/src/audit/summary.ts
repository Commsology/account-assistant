import type { AuditResult, AuditSummary, InventoryRow, Tile, Unchecked } from './types.js';

/** Unused-item counts (null when the lookup did not fully answer) and the scopes it could not read. */
export type Unused = { floatingIps: number | null; volumes: number | null; unchecked?: Unchecked[] };

type TileLabel = 'Resources' | 'VPCs' | 'Clusters' | 'Unused items' | 'Untagged share';

/**
 * Which unchecked scopes stand behind which tile. One rule for every tile: if ANY scope
 * behind a tile is unchecked, the tile's value is "not checked" (never a partial figure),
 * and it says how many scopes are missing. Scopes not listed here (account users,
 * resource groups, per-resource creator reads, relationships, Activity Tracker) feed no tile.
 * Inventory sources feed Untagged share too, because its denominator is every inventory row.
 */
const INVENTORY: TileLabel[] = ['Resources', 'VPCs', 'Clusters', 'Untagged share'];
const SCOPE_TILES: { exact?: string; prefix?: string; tiles: TileLabel[] }[] = [
  { exact: 'global search', tiles: INVENTORY },
  { exact: 'resource controller', tiles: INVENTORY },
  { prefix: 'classic: ', tiles: ['Resources', 'Untagged share'] },
  { prefix: 'tags: ', tiles: ['Untagged share'] },
  { prefix: 'floating IPs: ', tiles: ['Unused items'] },
  { prefix: 'volumes: ', tiles: ['Unused items'] },
];

function tilesFor(scope: string): TileLabel[] {
  const hit = SCOPE_TILES.find((m) => (m.exact !== undefined ? scope === m.exact : scope.startsWith(m.prefix!)));
  return hit ? hit.tiles : [];
}

/** The audit types a cluster as "k8-cluster" (Global Search); the service is containers-kubernetes. */
function isCluster(r: InventoryRow): boolean {
  return r.type === 'k8-cluster' || (r.service === 'containers-kubernetes' && r.type === 'cluster');
}

/** The CRN when there is one, otherwise type, region and name, so a row without a CRN still counts once. */
function clusterKey(r: InventoryRow): string {
  return r.crn || `${r.type}|${r.region ?? ''}|${r.name ?? ''}`;
}

export function summarise(a: AuditResult, unused: Unused): AuditSummary {
  const n = a.inventory.length;
  const regions = new Set<string>();
  const dataCentres = new Set<string>();
  for (const { region } of a.inventory) {
    if (!region || region === 'global') continue;
    // A Classic data centre is a three-letter city plus two digits (dal10, lon06, tor01).
    // VPC regions never look like that; their zones end in -<digit> (eu-de-1) and map to the region.
    // Every IBM Cloud region name has a hyphen (us-south, eu-de, jp-tok). Values without one that
    // are not data centres are geographies (us, eu, ap) or junk, so they count as neither.
    if (/^[a-z]{3}\d{2}$/.test(region)) dataCentres.add(region);
    else if (region.includes('-')) regions.add(region.replace(/-\d$/, ''));
  }
  const deleted = a.dangling.filter((d) => d.verdict === 'DELETED').length;
  const untagged = a.inventory.filter((r) => r.tags.length === 0).length;
  const share = n === 0 ? 0 : Math.round((untagged / n) * 100);
  const unchecked = [...a.unchecked, ...(unused.unchecked ?? [])];
  const missing = new Map<TileLabel, number>();
  for (const u of unchecked) for (const t of tilesFor(u.scope)) missing.set(t, (missing.get(t) ?? 0) + 1);
  const unusedValue =
    unused.floatingIps === null || unused.volumes === null ? null : unused.floatingIps + unused.volumes;

  const raw: Omit<Tile, 'status' | 'notChecked'>[] = [
    { label: 'Resources', value: n, source: 'Count of inventory rows from the account audit.' },
    {
      label: 'VPCs',
      value: a.inventory.filter((r) => r.type === 'vpc').length,
      source: 'Inventory rows with type "vpc" from the account audit.',
    },
    {
      label: 'Clusters',
      value: new Set(a.inventory.filter(isCluster).map(clusterKey)).size,
      source:
        'Inventory rows with type "k8-cluster" (Kubernetes and OpenShift clusters; also service containers-kubernetes with type "cluster") from the account audit, counted once each (by CRN, or by type, region and name when a row has no CRN).',
    },
    {
      label: 'Unused items',
      value: unusedValue ?? 'not checked',
      source:
        'Unattached floating IPs (VPC API, GET /v1/floating_ips, target empty) plus unattached volumes (VPC API, GET /v1/volumes, volume_attachments empty).',
    },
    {
      label: 'Untagged share',
      value: `${share}%`,
      source: 'Inventory rows with an empty tags field, divided by all inventory rows.',
    },
  ];
  const tiles: Tile[] = raw.map((t) => {
    const n = missing.get(t.label as TileLabel) ?? 0;
    const failed = n > 0 || (t.label === 'Unused items' && unusedValue === null);
    return failed
      ? { ...t, value: 'not checked', status: 'not checked', notChecked: n }
      : { ...t, status: 'checked', notChecked: 0 };
  });

  const plural = (k: number, one: string, many: string): string => `${k} ${k === 1 ? one : many}`;
  const partial = (missing.get('Resources') ?? 0) > 0;
  let headline = `${partial ? 'At least ' : ''}${n} resources in ${a.account_id}, across ${plural(regions.size, 'region', 'regions')}`;
  if (dataCentres.size > 0) {
    headline += ` and ${plural(dataCentres.size, 'Classic data centre', 'Classic data centres')}`;
  }
  headline += '.';
  if (deleted > 0) headline += ` ${deleted} references point at deleted resources.`;
  return { headline, tiles, unchecked };
}
