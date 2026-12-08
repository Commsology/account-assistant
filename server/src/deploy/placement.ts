import type { Found } from './search.js';
import type { VpcInventory } from './vpc.js';

export type Placement = { vpc?: { id: string; name: string }; zone?: string; subnet?: { id: string; name: string }; attached_to?: string };

/** The inventory collection that holds each kind of VPC resource (the CRN's resource-type segment). */
const COLLECTION: Record<string, string> = {
  vpc: 'vpcs', subnet: 'subnets', instance: 'instances', 'public-gateway': 'public_gateways', 'floating-ip': 'floating_ips',
  'security-group': 'security_groups', 'network-acl': 'network_acls', 'load-balancer': 'load_balancers',
};

/**
 * Where each VPC resource sits, matched to the inventory by CRN. Key = CRN.
 * Anything that cannot be matched, or whose collection could not be read, gets an empty placement: never a guess.
 */
export function placeResources(found: Found[], inv: VpcInventory): Map<string, Placement> {
  const out = new Map<string, Placement>();
  const vpcRef = (id: string) => {
    const v = inv.vpcs.find((x) => x.id === id);
    return v ? { id: v.id, name: v.name } : undefined;
  };
  const subnetById = (id: string) => inv.subnets.find((s) => s.id === id);
  const compact = (p: Placement): Placement => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as Placement;

  for (const f of found) {
    const parts = f.crn.split(':');
    if (parts[4] !== 'is') continue;
    const kind = parts[8] ?? '';
    const collection = COLLECTION[kind];
    if (!collection || inv.failed.includes(collection)) {
      out.set(f.crn, {});
      continue;
    }
    let p: Placement = {};
    switch (kind) {
      case 'vpc': {
        const v = inv.vpcs.find((x) => x.crn === f.crn);
        if (v) p = { vpc: { id: v.id, name: v.name } };
        break;
      }
      case 'subnet': {
        const s = inv.subnets.find((x) => x.crn === f.crn);
        if (s) p = { vpc: vpcRef(s.vpc), zone: s.zone || undefined };
        break;
      }
      case 'instance': {
        const i = inv.instances.find((x) => x.crn === f.crn);
        if (i) {
          const sub = subnetById(i.subnets[0] ?? '');
          p = { vpc: vpcRef(i.vpc), zone: i.zone || undefined, subnet: sub ? { id: sub.id, name: sub.name } : undefined };
        }
        break;
      }
      case 'public-gateway': {
        const g = inv.publicGateways.find((x) => x.crn === f.crn);
        if (g) p = { vpc: vpcRef(g.vpc), zone: g.zone || undefined };
        break;
      }
      case 'floating-ip': {
        const fip = inv.floatingIps.find((x) => x.crn === f.crn);
        if (fip) {
          const owner = fip.target ? inv.instances.find((i) => i.nics.includes(fip.target as string)) : undefined;
          p = { zone: fip.zone || undefined, attached_to: owner?.name };
        }
        break;
      }
      case 'load-balancer': {
        const lb = inv.loadBalancers.find((x) => x.crn === f.crn);
        if (lb) {
          const subs = lb.subnets.map(subnetById).filter((s): s is NonNullable<typeof s> => !!s);
          const zones = new Set(subs.map((s) => s.zone));
          p = { vpc: subs[0] ? vpcRef(subs[0].vpc) : undefined, zone: zones.size === 1 && subs.length === lb.subnets.length ? subs[0].zone : undefined };
        }
        break;
      }
      case 'security-group':
      case 'network-acl': {
        const r = (kind === 'security-group' ? inv.securityGroups : inv.networkAcls).find((x) => x.crn === f.crn);
        if (r) p = { vpc: vpcRef(r.vpc) };
        break;
      }
    }
    out.set(f.crn, compact(p));
  }
  return out;
}
