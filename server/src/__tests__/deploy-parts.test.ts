import { describe, expect, it } from 'vitest';
import { planParts } from '../deploy/parts.js';
import type { Deployment } from '../deploy/types.js';

const base = { id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'n', region: 'eu-de', resource_group: 'rg', inputs: {}, state: 'validated', config_version: 1 } as unknown as Deployment;
const preview = (resources: string[]): Deployment['preview'] => ({ add: resources.length, update: 0, destroy: 0, resources, validated_at: 't', validated_version: 1 });

describe('planParts', () => {
  it('catalog: one part per created resource address, repeats counted once, data sources and sub-resources left out', () => {
    const d = { ...base, preview: preview(['ibm_is_vpc.main', 'ibm_is_subnet.s[0]', 'ibm_is_subnet.s[1]', 'data.ibm_is_image.i', 'ibm_is_security_group_rule.r', 'ibm_resource_instance.db', 'random_id.x']) };
    expect(planParts(d)).toEqual(['ibm_is_vpc.main', 'ibm_is_subnet.s', 'ibm_resource_instance.db']);
  });
  it('catalog: no plan means no known parts', () => {
    expect(planParts({ ...base, preview: undefined })).toEqual([]);
  });
  it('ROVS: the VPC, the cluster, a subnet for each zone and the registry storage', () => {
    const d = { ...base, engine: 'cluster', cluster: { vpc_deployment_id: 'v', vpc_id: 'vpc1', vpc_crn: 'c', zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'sub-a', cidr: 'x' }, { zone: 'eu-de-2', subnet_id: 's2', subnet_name: 'sub-b', cidr: 'y' }], flavor: 'f', workers_per_zone: 2, version: '4.21', storage: 'odf', cluster_name: 'my-rovs' } } as Deployment;
    expect(planParts(d)).toEqual(['VPC vpc1', 'ROVS cluster my-rovs', 'Subnet sub-a', 'Subnet sub-b', 'Registry storage aa-d-1-registry']);
  });
  it('custom: what the plan creates, with repeated names made unique', () => {
    const d = { ...base, engine: 'custom', inputs: { name: 'g' }, custom: { vpcs: [], last_plan: { job_id: 'j', read_at: 't', unreadable: [], resources: [
      { address: 'ibm_tg_gateway.gw', type: 'ibm_tg_gateway', action: 'create', settings: {} },
      { address: 'ibm_tg_connection.a', type: 'ibm_tg_connection', action: 'create', settings: {} },
      { address: 'ibm_tg_connection.b', type: 'ibm_tg_connection', action: 'create', settings: {} },
    ] } } } as unknown as Deployment;
    expect(planParts(d)).toEqual(['Transit Gateway g', 'a connection to one of the chosen VPCs', 'a connection to one of the chosen VPCs (2)']);
  });
});
