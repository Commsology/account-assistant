// The as-is diagram (plan 8, Task 21). It draws only what is in the inventory, and the inventory holds only what the
// commands returned. A box is never added for something that was not read.

import { ICON_BY_CRN_TYPE } from '../deploy/scenes.js';
import { layout } from '../docs/diagram/layout.js';
import type { Group, Item } from '../docs/diagram/scene.js';
import type { Scene } from '../docs/diagram/scene.js';
import type { AsIsInventory } from './collect.js';

const icon = (key: string): string | undefined => (Object.hasOwn(ICON_BY_CRN_TYPE, key) ? ICON_BY_CRN_TYPE[key] : undefined);

const countBoxes = (n: Group | Item): number => 1 + ('children' in n ? n.children.reduce((s, c) => s + countBoxes(c), 0) : 0);

function vpcRoot(inv: AsIsInventory): Group {
  let n = 0;
  const id = (p: string): string => `${p}:${n++}`;
  const zones: string[] = [];
  const note = (z: string | undefined): void => {
    if (z !== undefined && !zones.includes(z)) zones.push(z);
  };
  inv.subnets.forEach((s) => note(s.zone));
  inv.instances.forEach((s) => note(s.zone));
  inv.publicGateways.forEach((s) => note(s.zone));

  const subnetIds = new Set(inv.subnets.map((s) => s.id));
  const server = (i: AsIsInventory['instances'][number]): Item => ({ id: id('i'), label: i.name, icon: icon('instance') });
  const children: (Group | Item)[] = zones.map((z) => {
    const kids: (Group | Item)[] = inv.subnets
      .filter((s) => s.zone === z)
      .map((s) => ({
        id: id('s'),
        label: s.cidr ? `Subnet ${s.name} ${s.cidr}` : `Subnet ${s.name}`,
        icon: icon('subnet'),
        children: inv.instances.filter((i) => i.zone === z && i.subnetId === s.id).map(server),
      }));
    for (const i of inv.instances) if (i.zone === z && !(i.subnetId !== undefined && subnetIds.has(i.subnetId) && inv.subnets.some((s) => s.id === i.subnetId && s.zone === z))) kids.push(server(i));
    for (const g of inv.publicGateways) if (g.zone === z) kids.push({ id: id('g'), label: g.name, icon: icon('public-gateway') });
    return { id: id('z'), label: `Zone ${z}`, children: kids };
  });
  for (const i of inv.instances) if (i.zone === undefined) children.push(server(i));
  for (const g of inv.publicGateways) if (g.zone === undefined) children.push({ id: id('g'), label: g.name, icon: icon('public-gateway') });
  for (const g of inv.securityGroups) children.push({ id: id('sg'), label: g.name, icon: icon('security-group') });
  for (const l of inv.loadBalancers) children.push({ id: id('lb'), label: l.name, icon: icon('load-balancer') });
  for (const v of inv.vpnGateways) children.push({ id: id('vpn'), label: v.name, icon: 'vpn_gateway' });
  for (const e of inv.endpointGateways) children.push({ id: id('ep'), label: e.name, icon: 'endpoint_gateway' });
  return { id: 'vpc', label: `VPC ${inv.name}`, icon: icon('vpc'), children };
}

function resourceGroupRoot(inv: AsIsInventory): Group {
  const children: Group[] = [];
  if (inv.vpcs.length) children.push({ id: 'vpcs', label: 'VPCs', children: inv.vpcs.map((v, i) => ({ id: `v:${i}`, label: v.name, icon: icon('vpc') })) });
  if (inv.services.length) children.push({ id: 'services', label: 'Service instances', children: inv.services.map((s, i) => ({ id: `si:${i}`, label: s.name, icon: s.service ? icon(s.service) : undefined })) });
  return { id: 'rg', label: `Resource group ${inv.name}`, children };
}

function clusterRoot(inv: AsIsInventory): Group {
  const children: Group[] = [];
  const poolNames = inv.pools.map((p) => p.name);
  for (const w of inv.workers) if (w.pool !== undefined && !poolNames.includes(w.pool)) poolNames.push(w.pool);
  poolNames.forEach((p, i) => {
    children.push({ id: `p:${i}`, label: `Worker pool ${p}`, children: inv.workers.filter((w) => w.pool === p).map((w, j) => ({ id: `w:${i}:${j}`, label: w.ip ?? w.id, icon: 'worker' })) });
  });
  const loose = inv.workers.filter((w) => w.pool === undefined);
  if (loose.length) children.push({ id: 'workers', label: 'Workers', children: loose.map((w, j) => ({ id: `w:x:${j}`, label: w.ip ?? w.id, icon: 'worker' })) });
  if (inv.vms.length) children.push({ id: 'vms', label: 'Virtual machines', children: inv.vms.map((v, i) => ({ id: `vm:${i}`, label: v.namespace ? `${v.namespace}/${v.name}` : v.name, icon: 'vm' })) });
  const openshift = /openshift/i.test(inv.cluster?.version ?? '');
  return { id: 'cluster', label: `Cluster ${inv.name}`, icon: openshift ? 'openshift_cluster' : 'kubernetes_cluster', children };
}

/** The diagram of an inventory. It draws only what is in `inv`. */
export function asIsScene(inv: AsIsInventory): Scene {
  const root = inv.scope.kind === 'vpc' ? vpcRoot(inv) : inv.scope.kind === 'resource_group' ? resourceGroupRoot(inv) : clusterRoot(inv);
  return layout({
    title: `As-is: ${inv.name}`,
    status: 'As built',
    root,
    alt: `As-is diagram of ${inv.name}: ${countBoxes(root)} boxes, drawn from the commands that were run. A text description follows.`,
  });
}
