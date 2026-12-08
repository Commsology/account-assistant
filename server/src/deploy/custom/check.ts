import { VPC_REGIONS, vpcUrl } from '../../ibm/regions.js';
import type { ToolContext } from '../../tools/types.js';
import { overlaps } from '../cluster/check.js';
import type { CustomSpec, OutsideResource } from '../types.js';
import type { TgwClient } from './tgw.js';

/** How many Transit Gateways one VPC may be connected to (IBM's documented limit for a VPC connection). */
export const MAX_GATEWAYS_PER_VPC = 5;
export const MIN_VPCS = 2;
export const MAX_VPCS = 10;
export const OUTSIDE_ACTION = 'joined to the gateway by a new connection; the VPC itself is not changed';

export type TgwRequest = { vpc_crns: string[]; routing: 'auto' | 'local' | 'global' };
export type TgwCheck =
  | { ok: true; vpcs: CustomSpec['vpcs']; routing: 'local' | 'global'; outside: OutsideResource[] }
  | { ok: false; reason: string };

const VPC_CRN = /^crn:v1:bluemix:public:is:([a-z]{2}-[a-z]{2,10}):a\/[A-Za-z0-9]+::vpc:([A-Za-z0-9_-]+)$/;

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The read-only checks before a Transit Gateway is planned. Every VPC is read with the person's own client, so a VPC they
 * cannot see, or one that is not found, is refused. Any such VPC may be joined, but its real resource group is read here,
 * never taken from the request: a joined VPC in none of the approved groups (`groups`) is listed as an outside change, which
 * the approval card must name with that group. `location` is where the gateway is created; local routing only joins VPCs in that region.
 */
export async function checkTransitGateway(
  req: TgwRequest,
  ctx: ToolContext,
  deps: {
    tgw: Pick<TgwClient, 'gatewaysFor'>;
    /** The build's approved resource groups. */
    groups: readonly string[];
    location?: string;
    /** Whether the person could change resources in this resource group themselves (the gateway joins their VPC with the deployer's rights). */
    canChange: (resourceGroup: string) => Promise<{ ok: boolean; reason: string }>;
  },
): Promise<TgwCheck> {
  const no = (reason: string): TgwCheck => ({ ok: false, reason });
  const crns = req.vpc_crns;
  if (!['auto', 'local', 'global'].includes(req.routing)) return no(`Routing ${String(req.routing)} is not known. Use auto, local or global.`);
  if (crns.length < MIN_VPCS || crns.length > MAX_VPCS) return no(`A Transit Gateway build joins ${MIN_VPCS} to ${MAX_VPCS} VPCs; ${crns.length} were given.`);
  if (new Set(crns).size !== crns.length) return no('A VPC is named more than once.');
  const parsed: { crn: string; region: string; id: string }[] = [];
  for (const crn of crns) {
    const m = VPC_CRN.exec(crn);
    if (!m || !VPC_REGIONS.includes(m[1])) return no(`${crn} is not the CRN of a VPC.`);
    parsed.push({ crn, region: m[1], id: m[2] });
  }

  const vpcs: CustomSpec['vpcs'] = [];
  const allowed = new Map<string, boolean>();
  const prefixes: { name: string; cidr: string }[][] = [];
  for (const p of parsed) {
    try {
      const { data } = await ctx.client.get<Record<string, unknown>>(vpcUrl(p.region, `vpcs/${encodeURIComponent(p.id)}`));
      const name = text(data.name);
      const group = text(rec(data.resource_group).name);
      if (!name || !group) throw new Error('unreadable');
      const { items } = await ctx.client.getAll<Record<string, unknown>>(vpcUrl(p.region, `vpcs/${encodeURIComponent(p.id)}/address_prefixes`), 'address_prefixes');
      const cidrs = items.map((i) => text(i.cidr)).filter((c) => c !== '');
      if (cidrs.length === 0) throw new Error('unreadable');
      if (!allowed.has(group)) allowed.set(group, (await deps.canChange(group)).ok);
      if (!allowed.get(group)) return no(`You need change rights on VPC ${name} to join it to a gateway.`);
      vpcs.push({ crn: p.crn, name, region: p.region, resource_group: group });
      prefixes.push(cidrs.map((cidr) => ({ name, cidr })));
    } catch {
      return no(`The VPC ${p.crn} could not be read with your access. Check the CRN and that you can view that VPC.`);
    }
  }

  for (let i = 0; i < prefixes.length; i++) {
    for (let j = i + 1; j < prefixes.length; j++) {
      for (const a of prefixes[i]) {
        for (const b of prefixes[j]) {
          if (overlaps(a.cidr, b.cidr)) return no(`The address ranges of ${a.name} (${a.cidr}) and ${b.name} (${b.cidr}) overlap, so they cannot be joined.`);
        }
      }
    }
  }

  const regions = new Set(vpcs.map((v) => v.region));
  if (req.routing === 'local' && regions.size > 1) return no(`Local routing joins VPCs in one region only; these are in ${[...regions].join(', ')}. Use global routing.`);
  const routing: 'local' | 'global' = req.routing === 'auto' ? (regions.size > 1 ? 'global' : 'local') : req.routing;
  if (routing === 'local' && deps.location && [...regions].some((r) => r !== deps.location)) {
    return no(`The gateway is created in ${deps.location}, and local routing joins VPCs in that region only. Use global routing for VPCs in ${[...regions].join(', ')}.`);
  }

  for (const v of vpcs) {
    let count: number;
    try {
      count = (await deps.tgw.gatewaysFor(v.crn)).length;
    } catch {
      return no(`The Transit Gateways of ${v.name} could not be read, so the limit of ${MAX_GATEWAYS_PER_VPC} per VPC could not be checked.`);
    }
    if (count >= MAX_GATEWAYS_PER_VPC) return no(`${v.name} is already connected to ${count} Transit Gateways, and the limit is ${MAX_GATEWAYS_PER_VPC} per VPC.`);
  }

  const outside: OutsideResource[] = vpcs
    .filter((v) => !deps.groups.includes(v.resource_group))
    .map((v) => ({ crn: v.crn, name: v.name, kind: 'vpc' as const, resource_group: v.resource_group, action: OUTSIDE_ACTION }));
  return { ok: true, vpcs, routing, outside };
}
