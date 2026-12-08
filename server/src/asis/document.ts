// The as-is document (plan 8, Task 21): Overview, Diagram, Inventory, Commands run and Not checked. Every figure is
// counted from the inventory in code; nothing is added that the commands did not return.

import type { Block, DocModel } from '../docs/model.js';
import type { AsIsInventory, AsIsUnchecked } from './collect.js';
import { asIsScene } from './scene.js';

const dash = (v: string | number | boolean | undefined): string => (v === undefined ? '-' : String(v));
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** One count per list. A list that was not read (failed, skipped or the wrong shape) says "not checked", never a number. */
function counts(inv: AsIsInventory, unchecked: AsIsUnchecked[]): string[] {
  const bad = (label: string): boolean => unchecked.some((u) => u.scope === label);
  const one = (label: string, n: number, singular: string, many = `${singular}s`): string => (bad(label) ? `${label}: not checked` : plural(n, singular, many));
  switch (inv.scope.kind) {
    case 'vpc':
      return [
        one('subnets', inv.subnets.length, 'subnet'), one('servers', inv.instances.length, 'server'), one('public gateways', inv.publicGateways.length, 'public gateway'),
        one('security groups', inv.securityGroups.length, 'security group'), one('load balancers', inv.loadBalancers.length, 'load balancer'), one('VPN gateways', inv.vpnGateways.length, 'VPN gateway'),
        one('endpoint gateways', inv.endpointGateways.length, 'endpoint gateway'),
      ];
    case 'resource_group':
      return [
        bad('regions') || bad('VPCs') ? 'VPCs: not checked' : `${plural(inv.vpcs.length, 'VPC')} in the regions that were read`,
        one('service instances', inv.services.length, 'service instance'),
      ];
    case 'cluster':
      return [one('workers', inv.workers.length, 'worker'), one('worker pools', inv.pools.length, 'worker pool'), one('nodes', inv.nodes.length, 'node'), one('virtual machines', inv.vms.length, 'virtual machine')];
  }
}

function regionsNote(inv: AsIsInventory, unchecked: AsIsUnchecked[]): string {
  if (inv.scope.kind !== 'resource_group') return '';
  const listed = inv.regionNames ?? [];
  const failed = unchecked.filter((u) => u.scope.startsWith('VPCs in ')).map((u) => u.scope.slice('VPCs in '.length));
  const read = inv.regionsRead.length ? inv.regionsRead.join(', ') : 'none';
  return ` VPCs were read in these regions: ${read}.${failed.length ? ` Not read: ${failed.join(', ')}.` : ''}${listed.length === 0 ? ' The list of regions was not read.' : ''}`;
}

function table(head: string[], rows: (string | number | boolean | undefined)[][], mono: number[] = []): Block {
  return { t: 'table', head, rows: rows.map((r) => r.map(dash)), mono };
}

function inventory(inv: AsIsInventory): Block[] {
  const out: Block[] = [];
  const add = (title: string, b: Block | undefined): void => {
    if (b) out.push({ t: 'h', level: 3, text: title }, b);
  };
  const some = <T>(xs: T[], make: (xs: T[]) => Block): Block | undefined => (xs.length ? make(xs) : undefined);
  if (inv.vpc) add('VPC', table(['Name', 'ID', 'Status', 'Resource group'], [[inv.vpc.name, inv.vpc.id, inv.vpc.status, inv.vpc.resourceGroup]], [1]));
  add('Subnets', some(inv.subnets, (xs) => table(['Name', 'Zone', 'CIDR', 'ID'], xs.map((s) => [s.name, s.zone, s.cidr, s.id]), [2, 3])));
  add('Servers', some(inv.instances, (xs) => table(['Name', 'Zone', 'Profile', 'Status', 'Address', 'ID'], xs.map((s) => [s.name, s.zone, s.profile, s.status, s.ip, s.id]), [4, 5])));
  add('Public gateways', some(inv.publicGateways, (xs) => table(['Name', 'Zone', 'ID'], xs.map((s) => [s.name, s.zone, s.id]), [2])));
  add('Security groups', some(inv.securityGroups, (xs) => table(['Name', 'Rules', 'ID'], xs.map((s) => [s.name, s.rules, s.id]), [2])));
  add('Load balancers', some(inv.loadBalancers, (xs) => table(['Name', 'Public', 'ID'], xs.map((s) => [s.name, s.isPublic, s.id]), [2])));
  add('VPN gateways', some(inv.vpnGateways, (xs) => table(['Name', 'Mode', 'ID'], xs.map((s) => [s.name, s.mode, s.id]), [2])));
  add('Endpoint gateways', some(inv.endpointGateways, (xs) => table(['Name', 'ID'], xs.map((s) => [s.name, s.id]), [1])));
  add('VPCs', some(inv.vpcs, (xs) => table(['Name', 'Region', 'Status', 'ID'], xs.map((s) => [s.name, s.region, s.status, s.id]), [3])));
  add('Service instances', some(inv.services, (xs) => table(['Name', 'Service', 'Region', 'State'], xs.map((s) => [s.name, s.service, s.region, s.state]))));
  if (inv.cluster) add('Cluster', table(['Name', 'ID', 'State', 'Version', 'Provider'], [[inv.cluster.name, inv.cluster.id, inv.cluster.state, inv.cluster.version, inv.cluster.provider]], [1]));
  add('Worker pools', some(inv.pools, (xs) => table(['Name', 'Flavor', 'Workers', 'Zones'], xs.map((s) => [s.name, s.flavor, s.size, s.zones.join(', ')]))));
  add('Workers', some(inv.workers, (xs) => table(['ID', 'Pool', 'State', 'Flavor', 'Zone', 'Address'], xs.map((s) => [s.id, s.pool, s.state, s.flavor, s.zone, s.ip]), [0, 5])));
  add('Nodes', some(inv.nodes, (xs) => table(['Name', 'Roles', 'Ready'], xs.map((s) => [s.name, s.roles.join(', '), s.ready]))));
  add('Virtual machines', some(inv.vms, (xs) => table(['Namespace', 'Name', 'Status'], xs.map((s) => [s.namespace, s.name, s.status]))));
  if (out.length === 0) out.push({ t: 'p', text: 'No resources were read.' });
  return out;
}

const KIND_NAME = { vpc: 'VPC', resource_group: 'resource group', cluster: 'cluster' } as const;

export function asIsDocModel(inv: AsIsInventory, ran: string[], unchecked: AsIsUnchecked[]): DocModel {
  const what = KIND_NAME[inv.scope.kind];
  return {
    title: `As-is record of ${what} ${inv.name}`,
    blocks: [
      { t: 'h', level: 1, text: `As-is record of ${what} ${inv.name}` },
      { t: 'h', level: 2, text: 'Overview' },
      { t: 'p', text: `This record shows the ${what} ${inv.name} as the commands under Commands run returned it. It holds ${counts(inv, unchecked).join(', ')}.${regionsNote(inv, unchecked)} Nothing is shown that a command did not return; anything that could not be read is listed under Not checked.` },
      { t: 'h', level: 2, text: 'Diagram' },
      { t: 'diagram', scene: asIsScene(inv), caption: `As-is diagram of ${what} ${inv.name}` },
      { t: 'h', level: 2, text: 'Inventory' },
      ...inventory(inv),
      { t: 'h', level: 2, text: 'Commands run' },
      { t: 'ul', items: ran },
      { t: 'h', level: 2, text: 'Not checked' },
      unchecked.length ? { t: 'ul', items: unchecked.map((u) => `${u.scope}: ${u.reason}`) } : { t: 'p', text: 'Nothing: every command returned the answer that was expected.' },
    ],
  };
}
