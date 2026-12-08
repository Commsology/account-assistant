import { describe, expect, it } from 'vitest';
import { placeResources } from '../deploy/placement.js';
import type { Found } from '../deploy/search.js';
import type { VpcInventory } from '../deploy/vpc.js';

const crn = (kind: string, id: string) => `crn:v1:bluemix:public:is:eu-de:a/acc::${kind}:${id}`;
const found = (kind: string, id: string): Found => ({ name: id, type: kind, region: 'eu-de', resource_group_id: 'rg', tags: [], crn: crn(kind, id), family: 'is' });
const inv = (over: Partial<VpcInventory> = {}): VpcInventory => ({
  vpcs: [{ id: 'v1', crn: crn('vpc', 'v1'), name: 'my-vpc' }],
  subnets: [
    { id: 's1', crn: crn('subnet', 's1'), name: 'sn-1', vpc: 'v1', zone: 'eu-de-1', cidr: '10.0.1.0/24' },
    { id: 's2', crn: crn('subnet', 's2'), name: 'sn-2', vpc: 'v1', zone: 'eu-de-2', cidr: '10.0.2.0/24' },
  ],
  instances: [{ id: 'i1', crn: crn('instance', 'i1'), name: 'web-1', vpc: 'v1', zone: 'eu-de-1', subnets: ['s1'], nics: ['n1'] }],
  publicGateways: [{ id: 'g1', crn: crn('public-gateway', 'g1'), name: 'gw', vpc: 'v1', zone: 'eu-de-1', cidr: '10.0.1.0/24' }],
  floatingIps: [{ id: 'f1', crn: crn('floating-ip', 'f1'), name: 'fip', zone: 'eu-de-1', target: 'n1' }],
  securityGroups: [{ id: 'sg1', crn: crn('security-group', 'sg1'), name: 'sg', vpc: 'v1' }],
  networkAcls: [],
  loadBalancers: [{ id: 'l1', crn: crn('load-balancer', 'l1'), name: 'lb', subnets: ['s1', 's2'] }],
  failed: [],
  ...over,
});

describe('placeResources', () => {
  it('subnet and instance get vpc and zone', () => {
    const m = placeResources([found('subnet', 's1'), found('instance', 'i1'), found('vpc', 'v1'), found('public-gateway', 'g1')], inv());
    expect(m.get(crn('subnet', 's1'))).toEqual({ vpc: { id: 'v1', name: 'my-vpc' }, zone: 'eu-de-1' });
    expect(m.get(crn('instance', 'i1'))).toEqual({ vpc: { id: 'v1', name: 'my-vpc' }, zone: 'eu-de-1', subnet: { id: 's1', name: 'sn-1' } });
    expect(m.get(crn('vpc', 'v1'))).toEqual({ vpc: { id: 'v1', name: 'my-vpc' } });
    expect(m.get(crn('public-gateway', 'g1'))).toEqual({ vpc: { id: 'v1', name: 'my-vpc' }, zone: 'eu-de-1' });
  });
  it('a floating IP is attached to the instance that owns its NIC', () => {
    expect(placeResources([found('floating-ip', 'f1')], inv()).get(crn('floating-ip', 'f1'))).toEqual({ zone: 'eu-de-1', attached_to: 'web-1' });
  });
  it('a load balancer across two zones has a vpc and no zone', () => {
    expect(placeResources([found('load-balancer', 'l1')], inv()).get(crn('load-balancer', 'l1'))).toEqual({ vpc: { id: 'v1', name: 'my-vpc' } });
  });
  it('a security group has a vpc and no zone', () => {
    expect(placeResources([found('security-group', 'sg1')], inv()).get(crn('security-group', 'sg1'))).toEqual({ vpc: { id: 'v1', name: 'my-vpc' } });
  });
  it('an is resource missing from inventory gets an empty placement', () => {
    expect(placeResources([found('subnet', 'nope')], inv()).get(crn('subnet', 'nope'))).toEqual({});
  });
  it('a resource of a failed collection gets an empty placement', () => {
    expect(placeResources([found('subnet', 's1')], inv({ failed: ['subnets'] })).get(crn('subnet', 's1'))).toEqual({});
  });
  it('a non-is resource gets none', () => {
    const f = { ...found('instance', 'x'), crn: 'crn:v1:bluemix:public:cloud-object-storage:global:a/acc::bucket:b', family: 'cos' };
    expect(placeResources([f], inv()).has(f.crn)).toBe(false);
  });
});
