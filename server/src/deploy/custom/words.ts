import { MAY_HAVE_DISCOUNT, PRICE_UNREAD } from '../cluster/check.js';
import type { CustomPrice, CustomSpec, Deployment, OutsideResource } from '../types.js';
import { gatewayName } from './plan.js';

/** An outside resource in plain words: its kind in capitals, its name and its resource group. */
export const outsideName = (o: OutsideResource): string => `VPC ${o.name} (${o.resource_group})`;

/** The price of a custom build as the card and the design say it: per connection a month, and data transfer per GB, as list prices. */
export function priceWords(p: CustomPrice | undefined): string {
  if (p?.connection_per_month === undefined) return PRICE_UNREAD;
  const each = `${p.connection_per_month} ${p.currency} a month for each of ${p.connections} connections`;
  const words = p.transfer_per_gb === undefined ? `${each}; the data transfer rate per GB could not be read` : `${each} plus ${p.transfer_per_gb} ${p.currency} per GB data transfer`;
  return `${words}, at list price; ${MAY_HAVE_DISCOUNT}`;
}

/** The addresses the plan will create or replace. */
export const createdBy = (c: CustomSpec): string[] =>
  (c.approved_plan ?? c.last_plan)?.resources.filter((r) => r.action === 'create' || r.action === 'replace').map((r) => r.address) ?? [];

/** What the plan will create or replace, in plain words: the gateway by name, and each connection by the VPC it joins. */
export function createdWords(d: Deployment): string[] {
  const c = d.custom!;
  const fallback = gatewayName(typeof d.inputs.name === 'string' && d.inputs.name ? d.inputs.name : d.name);
  return ((c.approved_plan ?? c.last_plan)?.resources ?? [])
    .filter((r) => r.action === 'create' || r.action === 'replace')
    .map((r) => {
      if (r.type === 'ibm_tg_gateway') return `Transit Gateway ${r.settings.name ?? fallback}`;
      if (r.type === 'ibm_tg_connection') {
        const vpc = c.vpcs.find((v) => v.crn === r.settings.network_id);
        return vpc ? `connection to VPC ${vpc.name}` : 'a connection to one of the chosen VPCs';
      }
      return 'another resource';
    });
}

export type CustomProgress = 'planning' | 'compare' | 'apply' | 'removal';

/** Where a custom build is, in the words the model uses. Undefined when it is not moving. */
export function progressOf(d: Deployment): CustomProgress | undefined {
  const c = d.custom;
  if (!c) return undefined;
  if (d.state === 'validating') return 'planning';
  if (d.state === 'removing') return 'removal';
  if (d.state !== 'deploying') return undefined;
  if (c.job?.kind === 'destroy' || c.undo) return 'removal';
  return c.job?.kind === 'apply' || c.apply_requested ? 'apply' : 'compare';
}
