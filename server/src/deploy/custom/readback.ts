import type { DeployService } from '../service.js';
import type { AsBuilt, Deployment } from '../types.js';

/**
 * The as-built record of a custom Transit Gateway build, read from IBM Cloud by the ids in the ledger: the gateway with its tag,
 * each connection with its state, and the joined VPCs as lines marked as outside the build. The connection ids are the `parts`.
 * `live` is false when the gateway or its connections could not be read, so an unreadable answer is never taken for an empty one.
 */
export async function readCustom(service: DeployService, d: Deployment): Promise<{ live: boolean; record: AsBuilt }> {
  const c = d.custom!;
  const deps = service.customDeps();
  const record: AsBuilt = { written: service.timestamp(), state_when_written: d.state, resources: [], missing_from_plan: [], not_in_plan: [], parts: [], access: [], day2: [] };
  const gateway = c.ledger.find((l) => l.type === 'ibm_tg_gateway' && !l.gone_at);
  const connections = c.ledger.filter((l) => l.type === 'ibm_tg_connection' && !l.gone_at);
  const outside = c.vpcs.map((v) => `outside this build: VPC ${v.name} (${v.resource_group}), joined, not changed`);
  if (!deps) return { live: false, record };
  if (!gateway) return { live: true, record: { ...record, access: outside } };
  try {
    const gw = await deps.tgw.get(gateway.id);
    if (!gw) {
      record.missing_from_plan.push(gateway.id, ...connections.map((x) => x.id));
      return { live: true, record: { ...record, access: outside } };
    }
    record.resources.push({ type: 'ibm_tg_gateway', name: gw.name, id: gw.id, crn: gw.crn || gateway.crn || '', region: gw.location || d.region, resource_group: d.resource_group, tags: [`aa-deployment:${d.id}`] });
    const live = await deps.tgw.connections(gateway.id);
    const vpcName = (crn: string) => c.vpcs.find((v) => v.crn === crn)?.name ?? crn;
    for (const item of connections) {
      const conn = live.find((x) => x.id === item.id);
      if (!conn) {
        record.missing_from_plan.push(item.id);
        continue;
      }
      record.parts!.push(conn.id);
      record.resources.push({ type: 'ibm_tg_connection', name: conn.name, id: conn.id, crn: conn.network_id, region: d.region, resource_group: d.resource_group, tags: [] });
      record.access.push(`connection ${conn.name} (${conn.id}) to VPC ${vpcName(conn.network_id)}: ${conn.status}`);
    }
    for (const conn of live) if (!connections.some((x) => x.id === conn.id)) record.not_in_plan.push(conn.id);
    record.access.push(...outside);
    return { live: true, record };
  } catch {
    return { live: false, record };
  }
}
