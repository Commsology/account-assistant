import type { Edge, Group, Item, Scene } from '../docs/diagram/scene.js';
import { groupsWords } from './fence.js';
import { layout } from '../docs/diagram/layout.js';
import type { AsBuilt, Deployment } from './types.js';
import { sceneToSvg } from '../docs/diagram/svg.js';
import { defaultIcons } from '../docs/icons.js';
import type { Block } from '../docs/model.js';

/**
 * A diagram block that never fails the document: any error while building, laying out or drawing the scene
 * gives a plain paragraph instead. The drawing is tried here so that a later render cannot fail either.
 */
export function diagramBlock(make: () => Extract<Block, { t: 'diagram' }>): Block {
  try {
    const b = make();
    sceneToSvg(b.scene, defaultIcons());
    return b;
  } catch {
    return { t: 'p', text: 'The diagram could not be drawn for this document.' };
  }
}

/** Terraform resource type to `ibm2.json` icon key. Anything not listed is drawn without an icon. */
export const ICON_BY_TF: Record<string, string> = {
  ibm_is_vpc: 'vpc',
  ibm_is_subnet: 'subnet',
  ibm_is_instance: 'virtual_server',
  ibm_is_public_gateway: 'public_gateway',
  ibm_is_floating_ip: 'floating_ip',
  ibm_is_security_group: 'security_group',
  ibm_is_network_acl: 'network_acl',
  ibm_is_lb: 'load_balancer',
  ibm_cos_bucket: 'object_storage',
  ibm_kms_key: 'key_protect',
};

/** CRN resource type (for `is` resources) or CRN service name (for the rest) to `ibm2.json` icon key. */
export const ICON_BY_CRN_TYPE: Record<string, string> = {
  vpc: 'vpc',
  subnet: 'subnet',
  instance: 'virtual_server',
  'public-gateway': 'public_gateway',
  'floating-ip': 'floating_ip',
  'security-group': 'security_group',
  'network-acl': 'network_acl',
  'load-balancer': 'load_balancer',
  'cloud-object-storage': 'object_storage',
  kms: 'key_protect',
  'hs-crypto': 'key_protect',
};

const iconOf = (table: Record<string, string>, key: string): string | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

const countBoxes = (n: Group | Item): number => 1 + ('children' in n ? n.children.reduce((s, c) => s + countBoxes(c), 0) : 0);
const altOf = (what: string, name: string, root: Group): string => `${what} architecture of ${name}: ${countBoxes(root)} boxes. A text description follows.`;

// ---------- Planned ----------

export const SUB_RESOURCE = /(_rule|_address_prefix|_attachment)$/;

type Planned = { address: string; type: string; name: string; module: string; n: number };

/** The address without index suffixes: `a.b[0]` and `a.b["k"]` are repeats of `a.b`. */
export const unindexed = (address: string): string => address.replace(/\[[^\]]*\]/g, '');
/** A data source (`data.ibm_is_image.x`, `module.m.data.ibm_...`) reads something that exists; it is not created. */
export const isData = (address: string): boolean => {
  const parts = unindexed(address).split('.');
  return parts.some((p, i) => p === 'data' && i < parts.length - 2 && parts[i - 1] !== 'module');
};

/** `module.net.ibm_is_subnet.subnet[0]` has type `ibm_is_subnet`, name `subnet`, module path `module.net`. */
function parseAddress(address: string): { type: string; name: string; module: string } {
  const parts = unindexed(address).split('.');
  return { type: parts[parts.length - 2] ?? '', name: parts[parts.length - 1] ?? address, module: parts.slice(0, -2).join('.') };
}

const sharesModule = (item: Planned, vpc: Planned): boolean => vpc.module !== '' && (item.module === vpc.module || item.module.startsWith(`${vpc.module}.`));

/** The plan version `v` was written for, or the current plan when that version kept none (older records). */
export function planOf(d: Deployment, v: number): Pick<Deployment, 'preview' | 'cluster' | 'cluster_preview'> {
  const plan = d.sdd?.find((s) => s.version === v)?.plan;
  return plan ?? { preview: d.preview, cluster: d.cluster, cluster_preview: d.cluster_preview };
}

export function plannedScene(full: Deployment, v?: number): Scene {
  const d: Deployment = v === undefined ? full : { ...full, ...planOf(full, v) };
  if (d.engine === 'cluster' && d.cluster) return clusterScene(d, 'Planned', plannedWorkers(d), `aa-${d.id}-registry`);
  const finish = (rgKids: (Group | Item)[], extra: (Group | Item)[] = []): Scene => {
    const rg: Group = { id: 'planned:rg', label: groupsWords(d).replace(/^r/, 'R'), children: rgKids };
    const root: Group = { id: 'planned:region', label: `Region ${d.region}`, children: [rg, ...extra] };
    return layout({ title: d.name, status: 'Planned', root, alt: altOf('Planned', d.name, root) });
  };
  if (!d.preview) return finish([{ id: 'planned:none', label: 'Plan not reported by IBM Cloud' }]);

  const byAddress = new Map<string, Planned>();
  for (const raw of d.preview.resources) {
    if (isData(raw)) continue;
    const address = unindexed(raw);
    const { type, name, module } = parseAddress(address);
    if (!type.startsWith('ibm_') || SUB_RESOURCE.test(type)) continue;
    const have = byAddress.get(address);
    if (have) have.n += 1;
    else byAddress.set(address, { address, type, name, module, n: 1 });
  }
  const items = [...byAddress.values()];
  const node = (p: Planned): Item => ({ id: `planned:${p.address}`, label: p.n > 1 ? `${p.name} ×${p.n}` : p.name, icon: iconOf(ICON_BY_TF, p.type) });

  const vpcs = items.filter((p) => p.type === 'ibm_is_vpc');
  const inVpc = items.filter((p) => p.type.startsWith('ibm_is_') && p.type !== 'ibm_is_vpc');
  const services = items.filter((p) => !p.type.startsWith('ibm_is_'));

  const groups: Group[] = [];
  if (vpcs.length) {
    for (const v of vpcs) {
      const mine = vpcs.length === 1 ? inVpc : inVpc.filter((p) => (vpcs.find((x) => sharesModule(p, x)) ?? vpcs[0]) === v);
      groups.push({ id: `planned:${v.address}`, label: vpcs.length > 1 ? `VPC ${[...v.module.split('.').filter((x) => x && x !== 'module'), v.name].join('/')}` : `VPC ${v.name}`, icon: iconOf(ICON_BY_TF, 'ibm_is_vpc'), children: mine.map(node) });
    }
  } else if (inVpc.length) {
    groups.push({ id: 'planned:vpc', label: 'VPC', icon: iconOf(ICON_BY_TF, 'ibm_is_vpc'), children: inVpc.map(node) });
  }
  const extra: Group[] = services.length ? [{ id: 'planned:services', label: 'Services', children: services.map(node) }] : [];
  return finish(groups.length || extra.length ? groups : [{ id: 'planned:none', label: 'Nothing to draw in the plan' }], extra);
}

// ---------- As built ----------

type Res = AsBuilt['resources'][number];
const KINDS = new Set(['vpc', 'subnet', 'instance', 'public-gateway', 'floating-ip', 'security-group', 'network-acl', 'load-balancer']);

/** Resource kind from the CRN (`is` family, type segment); a short, non-CRN id falls back to the stored type. */
function classify(r: Res): { family: string; kind: string; service: string } {
  const p = r.crn.split(':');
  if (p.length >= 9) return { family: p[4], kind: p[8], service: p[4] };
  return { family: KINDS.has(r.type) ? 'is' : '', kind: r.type, service: r.type };
}
const tail = (crn: string) => crn.split(':').pop() ?? crn;

export function asBuiltScene(d: Deployment, a: AsBuilt): Scene {
  if (d.engine === 'cluster' && d.cluster) return clusterScene(d, 'As built', builtWorkers(a), a.resources.find((r) => r.type === 'cloud-object-storage')?.name);
  type VpcG = { id: string; name: string; nodes: Item[]; zones: Map<string, ZoneG> };
  type ZoneG = { name: string; left: Item[]; subnets: Map<string, SubG>; loose: (Item | Group)[] };
  type SubG = { name: string; kids: Item[] };
  const vpcs = new Map<string, VpcG>();
  const regionNodes: Item[] = [];
  const services: Item[] = [];
  const edges: Edge[] = [];
  const seen = new Set<string>();

  const vpc = (id: string, name: string): VpcG => {
    let v = vpcs.get(id);
    if (!v) vpcs.set(id, (v = { id, name, nodes: [], zones: new Map() }));
    else if (name && v.name !== name && v.name === id) v.name = name;
    return v;
  };
  const zone = (v: VpcG, name: string): ZoneG => {
    let z = v.zones.get(name);
    if (!z) v.zones.set(name, (z = { name, left: [], subnets: new Map(), loose: [] }));
    return z;
  };
  const subnet = (z: ZoneG, id: string, name: string): SubG => {
    let s = z.subnets.get(id);
    if (!s) z.subnets.set(id, (s = { name, kids: [] }));
    else if (name && s.name === id) s.name = name;
    return s;
  };
  const nodeOf = (r: Res, family: string, kind: string, service: string): Item => ({
    id: `r:${r.crn}`,
    label: r.name,
    icon: iconOf(ICON_BY_CRN_TYPE, family === 'is' ? kind : service),
  });

  const all = a.resources.filter((r) => (seen.has(r.crn) ? false : (seen.add(r.crn), true)));
  const info = all.map((r) => ({ r, ...classify(r) }));

  // Groups named only in a placement come first, so every reference finds its group.
  for (const { r } of info) if (r.placement?.vpc) vpc(r.placement.vpc.id, r.placement.vpc.name);
  for (const { r, family, kind } of info) if (family === 'is' && kind === 'vpc') vpc(r.placement?.vpc?.id ?? tail(r.crn), r.placement?.vpc?.name ?? r.name);

  // Instances first, so a floating IP can find the server it is attached to.
  const servers = new Map<string, { item: Item; zone?: string; add: (left: Item[]) => void }[]>();
  const addServer = (name: string, e: { item: Item; zone?: string; add: (left: Item[]) => void }): void => void servers.set(name, [...(servers.get(name) ?? []), e]);
  for (const { r, family, kind, service } of info) {
    if (family !== 'is' || kind !== 'instance') continue;
    const p = r.placement ?? {};
    const item = nodeOf(r, family, kind, service);
    const v = p.vpc ? vpc(p.vpc.id, p.vpc.name) : undefined;
    if (!v) { regionNodes.push(item); addServer(r.name, { item, add: (l) => regionNodes.splice(regionNodes.indexOf(item), 0, ...l) }); continue; }
    if (!p.zone) { v.nodes.push(item); addServer(r.name, { item, add: (l) => v.nodes.splice(v.nodes.indexOf(item), 0, ...l) }); continue; }
    const z = zone(v, p.zone);
    const into = p.subnet ? subnet(z, p.subnet.id, p.subnet.name).kids : z.loose;
    into.push(item);
    addServer(r.name, { item, zone: p.zone, add: (l) => (into as Item[]).splice((into as Item[]).indexOf(item), 0, ...l) });
  }

  const fips: { item: Item; p: NonNullable<Res['placement']> }[] = [];
  for (const { r, family, kind, service } of info) {
    if (family === 'is' && (kind === 'instance' || kind === 'vpc')) continue;
    const p = r.placement ?? {};
    const item = nodeOf(r, family, kind, service);
    if (family !== 'is') { services.push(item); continue; }
    const v = p.vpc ? vpc(p.vpc.id, p.vpc.name) : undefined;
    if (kind === 'subnet') {
      if (v && p.zone) subnet(zone(v, p.zone), tail(r.crn), r.name);
      else (v ? v.nodes : regionNodes).push(item);
    } else if (kind === 'floating-ip') {
      fips.push({ item, p });
    } else if (kind === 'public-gateway' || kind === 'load-balancer') {
      if (v && p.zone) zone(v, p.zone).left.push(item);
      else (v ? v.nodes : regionNodes).push(item);
    } else (v ? v.nodes : regionNodes).push(item);
  }

  // A floating IP names no VPC: its own zone decides, and only when that gives one VPC.
  for (const { item, p } of fips) {
    const named = p.attached_to ? (servers.get(p.attached_to) ?? []) : [];
    const s = named.length === 1 && p.zone !== undefined && named[0].zone === p.zone ? named[0] : undefined;
    if (s) {
      s.add([item]);
      edges.push({ from: item.id, to: s.item.id });
      continue;
    }
    const all = [...vpcs.values()];
    const here = p.zone === undefined ? [] : all.filter((v) => v.zones.has(p.zone as string));
    const v = here.length === 1 ? here[0] : here.length === 0 && all.length === 1 ? all[0] : undefined;
    if (v && p.zone) zone(v, p.zone).left.push(item);
    else regionNodes.push(item);
  }

  const vpcGroups: Group[] = [...vpcs.values()].map((v) => ({
    id: `vpc:${v.id}`,
    label: `VPC ${v.name}`,
    icon: ICON_BY_CRN_TYPE.vpc,
    children: [
      ...[...v.zones.values()].sort((x, y) => x.name.localeCompare(y.name)).map((z): Group => ({
        id: `zone:${v.id}:${z.name}`,
        label: z.name,
        children: [
          ...z.left,
          ...[...z.subnets.entries()].map(([sid, s]): Group => ({ id: `subnet:${v.id}:${z.name}:${sid}`, label: `Subnet ${s.name}`, icon: ICON_BY_CRN_TYPE.subnet, children: s.kids })),
          ...z.loose,
        ],
      })),
      ...v.nodes,
    ],
  }));
  const root: Group = {
    id: 'asbuilt:region',
    label: `Region ${d.region}`,
    children: [
      ...vpcGroups,
      ...regionNodes,
      ...(services.length ? [{ id: 'asbuilt:services', label: 'Services', children: services } as Group] : []),
    ],
  };
  if (!root.children.length) root.children.push({ id: 'asbuilt:none', label: 'Nothing found in IBM Cloud' });
  return layout({ title: d.name, status: 'As built', root, edges, alt: altOf('As built', d.name, root) });
}

// ---------- ROVS cluster ----------

type ClusterWorker = { id: string; label: string; zone: string; subnet: string };

/** The planned workers: the same number in every zone. */
function plannedWorkers(d: Deployment): ClusterWorker[] {
  const spec = d.cluster!;
  return spec.zones.flatMap((z) => Array.from({ length: spec.workers_per_zone }, (_, i) => ({ id: `${z.zone}:${i + 1}`, label: `worker ${i + 1}`, zone: z.zone, subnet: z.subnet_name })));
}

/** The workers an as-built record lists as `worker <id>: <type>, <zone>, subnet <name>, <health>`. */
function builtWorkers(a: AsBuilt): ClusterWorker[] {
  const out: ClusterWorker[] = [];
  for (const line of a.parts ?? []) {
    const m = /^worker (\S+): ([^,]*), ([^,]*), subnet ([^,]*), ([^,]*)$/.exec(line);
    if (m) out.push({ id: m[1], label: `worker ${m[1]}`, zone: m[3], subnet: m[4] });
  }
  return out;
}

/**
 * region, VPC, then one group for the ROVS cluster holding a group per zone with its subnet and the workers.
 * The storage instance goes in Services.
 */
function clusterScene(d: Deployment, status: Scene['status'], workers: ClusterWorker[], storage: string | undefined): Scene {
  const spec = d.cluster!;
  const key = status === 'Planned' ? 'planned' : 'asbuilt';
  const zones = new Map<string, Map<string, ClusterWorker[]>>();
  for (const z of spec.zones) zones.set(z.zone, new Map([[z.subnet_name, []]]));
  for (const w of workers) {
    const subs = zones.get(w.zone) ?? zones.set(w.zone, new Map()).get(w.zone)!;
    subs.set(w.subnet, [...(subs.get(w.subnet) ?? []), w]);
  }
  const zoneGroups: Group[] = [...zones.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([zone, subs]) => ({
    id: `${key}:zone:${zone}`,
    label: zone,
    children: [...subs.entries()].map(([name, ws]): Group => ({
      id: `${key}:subnet:${zone}:${name}`,
      label: `Subnet ${name}`,
      icon: ICON_BY_CRN_TYPE.subnet,
      children: ws.length ? ws.map((w): Item => ({ id: `${key}:worker:${w.id}`, label: w.label, icon: 'bare_metal_server' })) : [{ id: `${key}:none:${zone}:${name}`, label: 'No workers found' }],
    })),
  }));
  const cluster: Group = { id: `${key}:cluster`, label: `ROVS cluster ${spec.cluster_name}`, icon: 'openshift_cluster', children: zoneGroups };
  const vpc: Group = { id: `${key}:vpc`, label: `VPC ${spec.vpc_id}`, icon: ICON_BY_CRN_TYPE.vpc, children: [cluster] };
  const services: Group[] = storage ? [{ id: `${key}:services`, label: 'Services', children: [{ id: `${key}:storage`, label: storage, icon: ICON_BY_CRN_TYPE['cloud-object-storage'] }] }] : [];
  const root: Group = { id: `${key}:region`, label: `Region ${d.region}`, children: [vpc, ...services] };
  return layout({ title: d.name, status, root, alt: altOf(status, d.name, root) });
}
