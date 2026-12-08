import type { Group, Item, Scene } from '../docs/diagram/scene.js';
import { layout } from '../docs/diagram/layout.js';
import type { DocModel, Block } from '../docs/model.js';
import { diagramBlock } from '../deploy/scenes.js';
import type { AuditResult, InventoryRow } from './types.js';

type Kind = { key: string; one: string; plural: string; icon?: string; summary?: [string, string] };

/** The kinds drawn inside a VPC page, in drawing order. `key` is the CRN resource type. */
const KINDS: Kind[] = [
  { key: 'subnet', one: 'subnet', plural: 'subnets', icon: 'subnet', summary: ['subnet', 'subnets'] },
  { key: 'instance', one: 'virtual server', plural: 'virtual servers', icon: 'virtual_server', summary: ['server', 'servers'] },
  { key: 'bare-metal-server', one: 'bare metal server', plural: 'bare metal servers', icon: 'bare_metal_server', summary: ['bare metal', 'bare metal'] },
  { key: 'load-balancer', one: 'load balancer', plural: 'load balancers', icon: 'load_balancer', summary: ['load balancer', 'load balancers'] },
  { key: 'vpn-gateway', one: 'VPN gateway', plural: 'VPN gateways', icon: 'vpn_gateway' },
  { key: 'share', one: 'file share', plural: 'file shares', icon: 'file_storage' },
  { key: 'volume', one: 'block volume', plural: 'block volumes', icon: 'block_storage' },
  { key: 'cluster', one: 'cluster', plural: 'clusters', icon: 'cluster' },
];
const KIND_ALIASES: Record<string, string> = { vpn: 'vpn-gateway', 'vpn-server': 'vpn-gateway', 'bare-metal': 'bare-metal-server' };
const MAX_PER_TYPE = 12;
const MAX_SERVICES = 12;
const ZONE = /^[a-z]+(?:-[a-z]+)*-\d+$/;

const crnPart = (crn: string, i: number): string => crn.split(':')[i] ?? '';

/** The resource kind: the CRN type segment of an `is` resource, else the stored type. */
function kindOf(r: InventoryRow): string {
  const p = r.crn.split(':');
  const raw = p.length >= 9 && p[4] === 'is' ? p[8] : r.type;
  return KIND_ALIASES[raw] ?? raw;
}
const isCluster = (r: InventoryRow): boolean => r.type === 'cluster' || /kubernetes|openshift/.test(r.service);
const zoneOf = (crn: string): string | undefined => {
  const loc = crnPart(crn, 5);
  return ZONE.test(loc) ? loc : undefined;
};
const regionOfRow = (r: InventoryRow): string => r.region || zoneOf(r.crn)?.replace(/-\d+$/, '') || crnPart(r.crn, 5) || 'unknown region';
const labelOf = (r: InventoryRow): string => (r.owner ? `${r.name}\nowner: ${r.owner}` : r.name);
const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const MAX_VPCS = 24;

/** Readable names for VPC-family items the diagram does not draw; the service is `is`, which means nothing to a reader. */
const UNDRAWN: Record<string, string> = {
  'security-group': 'security groups', 'floating-ip': 'floating IPs', 'network-acl': 'network ACLs',
  'public-gateway': 'public gateways', key: 'SSH keys', image: 'images', snapshot: 'snapshots',
  'endpoint-gateway': 'endpoint gateways', 'virtual-network-interface': 'virtual network interfaces',
};
const serviceName = (r: InventoryRow): string =>
  r.service === 'is' || crnPart(r.crn, 4) === 'is' ? (UNDRAWN[kindOf(r)] ?? `${kindOf(r).replace(/-/g, ' ')}s`) : r.service || r.type || 'other';

type Vpc = { crn: string; name: string; region: string };

export function accountScenes(a: AuditResult): { name: string; scene: Scene }[] {
  const byCrn = new Map(a.inventory.map((r) => [r.crn, r]));
  const vpcOf = new Map<string, string>();
  for (const e of a.relationships) if (e.rel === 'in-vpc') vpcOf.set(e.src, e.dst);

  const vpcs = new Map<string, Vpc>();
  for (const r of a.inventory) {
    if (kindOf(r) === 'vpc') vpcs.set(r.crn, { crn: r.crn, name: r.name, region: regionOfRow(r) });
  }
  for (const dst of vpcOf.values()) {
    if (!vpcs.has(dst)) vpcs.set(dst, { crn: dst, name: byCrn.get(dst)?.name ?? (dst.split(':').pop() || dst), region: crnPart(dst, 5) || 'unknown region' });
  }
  const sorted = [...vpcs.values()].sort((x, y) => x.region.localeCompare(y.region) || x.name.localeCompare(y.name) || x.crn.localeCompare(y.crn));

  // The audit links a cluster's rows to it (src is the member, dst is the cluster) but never links the cluster to a VPC.
  // A cluster with no in-vpc link goes in the VPC most of its linked resources, such as its load balancers, are in.
  const vpcRank = new Map(sorted.map((v, i) => [v.crn, i]));
  const clusterVotes = new Map<string, Map<string, number>>();
  for (const e of a.relationships) {
    const vpc = e.rel === 'belongs-to-cluster' ? vpcOf.get(e.src) : undefined;
    if (!vpc) continue;
    const votes = clusterVotes.get(e.dst) ?? new Map<string, number>();
    votes.set(vpc, (votes.get(vpc) ?? 0) + 1);
    clusterVotes.set(e.dst, votes);
  }
  for (const r of a.inventory) {
    if (!isCluster(r) || vpcOf.has(r.crn)) continue;
    const votes = clusterVotes.get(r.crn) ?? clusterVotes.get(`cluster:${crnPart(r.crn, 7)}`);
    const best = [...(votes ?? [])].sort((x, y) => y[1] - x[1] || (vpcRank.get(x[0]) ?? 0) - (vpcRank.get(y[0]) ?? 0))[0];
    if (best) vpcOf.set(r.crn, best[0]);
  }

  const members = new Map<string, InventoryRow[]>();
  const unlinked: InventoryRow[] = [];
  const drawn = new Set(KINDS.map((k) => k.key));
  const services = new Map<string, number>();
  for (const r of a.inventory) {
    const k = kindOf(r);
    if (k === 'vpc') continue;
    const dst = vpcOf.get(r.crn);
    if (drawn.has(k) && r.crn.split(':')[4] === 'is') {
      if (dst) members.set(dst, [...(members.get(dst) ?? []), r]);
      else unlinked.push(r);
    } else if (isCluster(r) && dst) {
      members.set(dst, [...(members.get(dst) ?? []), r]);
    } else {
      const name = serviceName(r);
      services.set(name, (services.get(name) ?? 0) + 1);
    }
  }

  const alt = (what: string, root: Group): string => `${what}: ${countBoxes(root)} boxes.`;
  const countBoxes = (n: Group | Item): number => 1 + ('children' in n ? n.children.reduce((s, c) => s + countBoxes(c), 0) : 0);

  // ---- summary ----
  const regions = new Set<string>([...sorted.map((v) => v.region), ...unlinked.map(regionOfRow)]);
  const serviceNodes = [...services.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  const regionGroups: Group[] = [...regions].sort().map((region) => {
    const inRegion = sorted.filter((v) => v.region === region);
    const kids: (Group | Item)[] = inRegion
      .slice(0, MAX_VPCS)
      .map((v, i) => {
        const rows = members.get(v.crn) ?? [];
        const parts = KINDS.filter((k) => k.summary).flatMap((k) => {
          const n = rows.filter((r) => kindOf(r) === k.key).length;
          return n ? [count(n, k.summary![0], k.summary![1])] : [];
        });
        const nClusters = rows.filter(isCluster).length;
        if (nClusters) parts.push(count(nClusters, 'cluster', 'clusters'));
        return { id: `sum:${region}:vpc:${i}`, label: parts.length ? `${v.name}\n${parts.join(', ')}` : v.name, icon: 'vpc' };
      });
    if (inRegion.length > MAX_VPCS) kids.push({ id: `sum:${region}:morevpcs`, label: `and ${inRegion.length - MAX_VPCS} more VPCs` });
    const loose = unlinked.filter((r) => regionOfRow(r) === region);
    if (loose.length) {
      const nodes: Item[] = KINDS.flatMap((k, i) => {
        const n = loose.filter((r) => kindOf(r) === k.key).length;
        return n ? [{ id: `sum:${region}:loose:${i}`, label: count(n, k.one, k.plural), icon: k.icon }] : [];
      });
      kids.push({ id: `sum:${region}:loose`, label: 'Not linked to a VPC', dashed: true, children: nodes });
    }
    return { id: `sum:${region}`, label: `Region ${region}`, children: kids.length ? kids : [{ id: `sum:${region}:none`, label: 'No VPCs' }] };
  });
  const svcKids: Item[] = serviceNodes.slice(0, MAX_SERVICES).map(([s, n], i) => ({ id: `sum:svc:${i}`, label: `${s} (${n})` }));
  if (serviceNodes.length > MAX_SERVICES) svcKids.push({ id: 'sum:svc:more', label: `and ${serviceNodes.length - MAX_SERVICES} more services` });
  if (svcKids.length) regionGroups.push({ id: 'sum:services', label: 'Other services', children: svcKids });
  const sumRoot: Group = { id: 'sum', label: `Account ${a.account_id}`, children: regionGroups.length ? regionGroups : [{ id: 'sum:none', label: 'Nothing found in the audit' }] };
  const pages: { name: string; scene: Scene }[] = [
    { name: 'Summary', scene: layout({ title: `Account ${a.account_id}`, status: 'As built', root: sumRoot, alt: alt('Account summary', sumRoot) }) },
  ];

  // ---- one page per VPC ----
  sorted.forEach((v, vi) => {
    const rows = members.get(v.crn) ?? [];
    const zones = [...new Set(rows.map((r) => zoneOf(r.crn)).filter((z): z is string => !!z))].sort();
    const groupFor = (id: string, label: string, list: InventoryRow[]): Group => {
      const kids: Item[] = [];
      for (const k of KINDS) {
        const of = list.filter((r) => kindOf(r) === k.key);
        of.slice(0, MAX_PER_TYPE).forEach((r, i) => kids.push({ id: `${id}:${k.key}:${i}`, label: labelOf(r), icon: k.icon }));
        if (of.length > MAX_PER_TYPE) kids.push({ id: `${id}:${k.key}:more`, label: `and ${of.length - MAX_PER_TYPE} more ${of.length - MAX_PER_TYPE === 1 ? k.one : k.plural}` });
      }
      return { id, label, children: kids };
    };
    const kids: Group[] = zones.map((z) => groupFor(`v${vi}:zone:${z}`, z, rows.filter((r) => zoneOf(r.crn) === z)));
    const regional = rows.filter((r) => !zoneOf(r.crn));
    if (regional.length) kids.push(groupFor(`v${vi}:regional`, 'Regional', regional));
    const root: Group = {
      id: `v${vi}`, label: `VPC ${v.name}`, icon: 'vpc',
      children: kids.length ? kids : [{ id: `v${vi}:none`, label: 'No resources linked to this VPC' }],
    };
    pages.push({ name: `${v.region} / ${v.name}`, scene: layout({ title: `VPC ${v.name}`, status: 'As built', root, alt: alt(`Architecture of VPC ${v.name}`, root) }) });
  });
  return pages;
}

export function accountDocModel(a: AuditResult): DocModel {
  const blocks: Block[] = [];
  for (const p of accountScenes(a)) {
    blocks.push({ t: 'h', level: 2, text: p.name });
    blocks.push(diagramBlock(() => ({ t: 'diagram', scene: p.scene, caption: p.scene.alt })));
  }
  return { title: `Account ${a.account_id}: architecture`, blocks };
}
