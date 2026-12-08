import { describe, it, expect, vi } from 'vitest';
import { checkCluster, overlaps, type ClusterRequest } from '../deploy/cluster/check.js';
import type { Deployment, ClusterPrice } from '../deploy/types.js';
import type { VpcInventory, Subnet } from '../deploy/vpc.js';
import type { KsClient } from '../deploy/cluster/ks.js';
import { buildAsBuilt } from '../deploy/asbuilt.js';

const VPC_CRN = 'crn:v1:bluemix:public:is:eu-de:a/acct::vpc:r010-vpc1';
const price: ClusterPrice = { worker_part: 6.4693, licence_part: 0.2965, per_worker_hour: 6.7658, workers: 4, per_hour: 27.06, per_month: 19756.84, currency: 'USD' };

const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd1', iam_id: 'u', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'My VPC_1', region: 'eu-de', resource_group: 'rg', inputs: {}, state: 'deployed',
  as_built: [{ written: 't', resources: [
    { type: 'subnet', name: 'x', id: 's9', crn: 'crn:v1:bluemix:public:is:eu-de:a/acct::subnet:s9', region: 'eu-de', resource_group: 'rg', tags: [] },
    { type: 'vpc', name: 'my-vpc', id: 'r010-vpc1', crn: VPC_CRN, region: 'eu-de', resource_group: 'rg', tags: [] },
  ], missing_from_plan: [], not_in_plan: [], access: [], day2: [] }],
  ...over,
});
const sn = (id: string, zone: string, cidr: string, gw: string | undefined = 'pgw'): Subnet => ({ id, crn: `crn:${id}`, name: `sn-${id}`, vpc: 'r010-vpc1', zone, cidr, ...(gw ? { public_gateway: gw } : {}) });
const inv = (subnets: Subnet[]): VpcInventory => ({ vpcs: [], subnets, instances: [], publicGateways: [], floatingIps: [], securityGroups: [], networkAcls: [], loadBalancers: [], failed: [] });

function deps(o: { subnets?: Subnet[]; flavors?: string[]; versions?: string[]; def?: string; existing?: boolean; price?: ClusterPrice | undefined } = {}) {
  const ks = {
    flavors: vi.fn(async () => (o.flavors ?? ['mx3d.metal.16x128']).map((name) => ({ name, tags: ['openshift-vs'] }))),
    versions: vi.fn(async () => o.versions ?? ['4.20', '4.21', '4.22']),
    defaultVersion: vi.fn(async () => o.def ?? '4.21'),
    findClusterByName: vi.fn(async () => (o.existing ? { id: 'c', name: 'n', crn: '', state: '', masterState: '', version: '', offering: '' } : undefined)),
  } as unknown as KsClient;
  const vpc = { inventory: vi.fn(async () => inv(o.subnets ?? [sn('s1', 'eu-de-1', '10.1.0.0/24'), sn('s2', 'eu-de-2', '10.2.0.0/24')])) };
  const priceFn = vi.fn(async () => ('price' in o ? o.price : price));
  return { ks, vpc, price: priceFn, now: () => new Date('2026-11-02T10:00:00Z') };
}
const req = (over: Partial<ClusterRequest> = {}): ClusterRequest => ({
  vpc_deployment: dep(), zones: ['eu-de-1', 'eu-de-2'], worker_flavor: 'mx3d.metal.16x128', workers_per_zone: 2, openshift_version: '', storage: 'odf', subnets: [], region: 'eu-de', cluster_name: '', allowed_regions: ['eu-de', 'us-south'], rg_id: 'rg1', ...over,
});
const refused = async (r: ClusterRequest, d = deps()) => {
  const out = await checkCluster(r, d as never);
  if (out.ok) throw new Error('expected a refusal');
  return out.reason;
};

describe('overlaps', () => {
  it('detects overlap and separation of IPv4 ranges', () => {
    expect(overlaps('172.16.5.0/24', '172.16.0.0/16')).toBe(true);
    expect(overlaps('172.16.0.0/16', '172.16.5.0/24')).toBe(true);
    expect(overlaps('10.0.0.0/8', '172.16.0.0/16')).toBe(false);
    expect(overlaps('172.17.0.0/16', '172.16.0.0/16')).toBe(false);
    expect(overlaps('0.0.0.0/0', '10.1.0.0/24')).toBe(true);
  });
});

describe('checkCluster refusal kind', () => {
  it('marks a server type ROVS does not offer as a profile refusal, and no other refusal', async () => {
    const profile = await checkCluster(req(), deps({ flavors: ['other.metal'] }) as never);
    expect(profile).toMatchObject({ ok: false, kind: 'profile' });
    const other = await checkCluster(req({ region: 'au-syd', allowed_regions: ['au-syd', 'eu-de'] }), deps() as never);
    expect(other).toMatchObject({ ok: false });
    expect(other).not.toHaveProperty('kind');
  });
});
describe('checkCluster refusals', () => {
  it('region outside ROVS or the allowed list', async () => {
    expect(await refused(req({ region: 'au-syd', allowed_regions: ['au-syd', 'eu-de'] }))).toBe('ROVS clusters can be built in eu-de only.');
    expect(await refused(req({ region: 'eu-de', allowed_regions: ['us-south'] }))).toBe('ROVS clusters can be built in us-south only.');
  });
  it('missing VPC deployment, wrong state, wrong engine, other region or no VPC in as-built', async () => {
    const msg = 'Build a VPC first from the catalog, then ask again with that deployment.';
    expect(await refused(req({ vpc_deployment: undefined }))).toBe(msg);
    expect(await refused(req({ vpc_deployment: dep({ state: 'deploying' }) }))).toBe(msg);
    expect(await refused(req({ vpc_deployment: dep({ engine: 'cluster' }) }))).toBe(msg);
    expect(await refused(req({ vpc_deployment: dep({ region: 'us-south' }) }))).toBe(msg);
    expect(await refused(req({ vpc_deployment: dep({ as_built: [] }) }))).toBe(msg);
  });
  it('an empty or duplicated zone list', async () => {
    expect(await refused(req({ zones: [] }))).toBe('Choose one or more different zones.');
    expect(await refused(req({ zones: ['eu-de-1', 'eu-de-1'] }))).toBe('Choose one or more different zones.');
  });
  it('a zone of another region', async () => {
    expect(await refused(req({ zones: ['eu-de-1', 'us-south-1'] }))).toBe('us-south-1 is not a zone of eu-de.');
  });
  it('a subnet name that matches nothing in the chosen zones', async () => {
    expect(await refused(req({ subnets: ['nope'] }))).toBe('No subnet named nope in the chosen zones.');
  });
  it('storage other than odf or vpc-file', async () => {
    expect(await refused(req({ storage: 'ceph' }))).toBe('Storage ceph is not supported. Use odf or vpc-file.');
  });
  it('fewer than 2 workers per zone, or ODF under 3 workers', async () => {
    expect(await refused(req({ workers_per_zone: 1 }))).toBe('Workers per zone is 1; at least 2 are needed.');
    expect(await refused(req({ zones: ['eu-de-1'], workers_per_zone: 2 }))).toBe('ODF needs at least 3 workers in total; 2 were asked for.');
  });
  it('ODF on a type without local disks', async () => {
    expect(await refused(req({ worker_flavor: 'mx3.metal.16x128' }), deps({ flavors: ['mx3.metal.16x128'] }))).toBe('mx3.metal.16x128 has no local disks, and ODF needs them. Use a type such as mx3d.');
  });
  it('type not tagged openshift-vs in a zone', async () => {
    expect(await refused(req(), deps({ flavors: ['other.metal'] }))).toBe('mx3d.metal.16x128 is not offered for ROVS in eu-de-1.');
  });
  it('a version that is not offered', async () => {
    expect(await refused(req({ openshift_version: '4.99' }))).toBe('OpenShift 4.99 is not offered. Offered: 4.20, 4.21, 4.22.');
  });
  it('4.20 is refused for ROVS', async () => {
    expect(await refused(req({ openshift_version: '4.20' }))).toBe('OpenShift 4.20 is refused for ROVS, which needs 4.21 or later.');
  });
  it('a zone with no subnet, two subnets and no name, no public gateway, or a reserved range', async () => {
    expect(await refused(req({ zones: ['eu-de-1', 'eu-de-3'] }), deps({ subnets: [sn('s1', 'eu-de-1', '10.1.0.0/24')] }))).toBe('Zone eu-de-3 has no subnet in the VPC.');
    expect(await refused(req(), deps({ subnets: [sn('s1', 'eu-de-1', '10.1.0.0/24'), sn('s3', 'eu-de-1', '10.3.0.0/24'), sn('s2', 'eu-de-2', '10.2.0.0/24')] }))).toBe('Zone eu-de-1 has more than one subnet; name the one to use.');
    expect(await refused(req(), deps({ subnets: [sn('s1', 'eu-de-1', '10.1.0.0/24', ''), sn('s2', 'eu-de-2', '10.2.0.0/24')] }))).toBe('Subnet sn-s1 in eu-de-1 has no public gateway.');
    expect(await refused(req(), deps({ subnets: [sn('s1', 'eu-de-1', '172.18.4.0/24'), sn('s2', 'eu-de-2', '10.2.0.0/24')] }))).toBe('Subnet sn-s1 in eu-de-1 uses 172.18.4.0/24, which overlaps the reserved range 172.18.0.0/16.');
  });
  it('a cluster with that name already exists', async () => {
    expect(await refused(req(), deps({ existing: true }))).toBe('A cluster named my-vpc-1 already exists.');
  });
});

describe('checkCluster passes', () => {
  it('a 2-zone ODF request on mx3d passes and the preview lists five items with the fixture price', async () => {
    const d = deps();
    const out = await checkCluster(req(), d as never);
    if (!out.ok) throw new Error(out.reason);
    expect(out.spec).toMatchObject({ vpc_deployment_id: 'd1', vpc_id: 'r010-vpc1', vpc_crn: VPC_CRN, flavor: 'mx3d.metal.16x128', workers_per_zone: 2, version: '4.21', storage: 'odf', cluster_name: 'my-vpc-1' });
    expect(out.spec.zones).toEqual([
      { zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'sn-s1', cidr: '10.1.0.0/24' },
      { zone: 'eu-de-2', subnet_id: 's2', subnet_name: 'sn-s2', cidr: '10.2.0.0/24' },
    ]);
    expect(out.preview.creates).toEqual([
      'ROVS cluster my-vpc-1, OpenShift 4.21',
      '4 bare metal workers mx3d.metal.16x128 in eu-de-1, eu-de-2',
      'Cloud Object Storage instance (standard) for the image registry',
      'Registry bucket, created by IBM in that instance',
      'Storage add-on: OpenShift Data Foundation',
    ]);
    expect(out.preview.price).toEqual(price);
    expect(out.preview.checked_at).toBe('2026-11-02T10:00:00.000Z');
    expect(d.price).toHaveBeenCalledWith('mx3d.metal.16x128', 'eu-de', 4);
    expect(d.ks.findClusterByName).toHaveBeenCalledWith('my-vpc-1', 'rg1');
  });
  it('price missing gives price_note', async () => {
    const out = await checkCluster(req(), deps({ price: undefined }) as never);
    if (!out.ok) throw new Error(out.reason);
    expect(out.preview.price).toBeUndefined();
    expect(out.preview.price_note).toBe("The price could not be read from IBM's price list.");
  });
  it('zone with two subnets passes when a name is given', async () => {
    const subnets = [sn('s1', 'eu-de-1', '10.1.0.0/24'), sn('s3', 'eu-de-1', '10.3.0.0/24'), sn('s2', 'eu-de-2', '10.2.0.0/24')];
    const out = await checkCluster(req({ subnets: ['sn-s3'] }), deps({ subnets }) as never);
    if (!out.ok) throw new Error(out.reason);
    expect(out.spec.zones[0].subnet_id).toBe('s3');
  });
  it('default below 4.21 falls back to the newest allowed', async () => {
    const out = await checkCluster(req(), deps({ def: '4.20', versions: ['4.19', '4.20', '4.21', '4.22'] }) as never);
    if (!out.ok) throw new Error(out.reason);
    expect(out.spec.version).toBe('4.22');
  });
  it('vpc-file storage needs no local disks', async () => {
    const out = await checkCluster(req({ storage: 'vpc-file', worker_flavor: 'mx3.metal.16x128', zones: ['eu-de-1'] }), deps({ flavors: ['mx3.metal.16x128'] }) as never);
    if (!out.ok) throw new Error(out.reason);
    expect(out.preview.creates[4]).toBe('Storage add-on: File Storage for VPC');
  });
});

describe('checkCluster on an as-built record made by the app', () => {
  it('finds the VPC and its subnets when the record holds the VPC by CRN, as buildAsBuilt writes it', async () => {
    const found = [{ name: 'my-vpc', type: 'vpc', region: 'eu-de', resource_group_id: 'rg', tags: [], crn: VPC_CRN, family: 'is' }];
    const base = dep();
    const d = dep({ as_built: [buildAsBuilt(base, found, [], 't')] });
    const out = await checkCluster(req({ vpc_deployment: d }), deps() as never);
    if (!out.ok) throw new Error(out.reason);
    expect(out.spec).toMatchObject({ vpc_id: 'r010-vpc1', vpc_crn: VPC_CRN });
    expect(out.spec.zones.map((z) => z.subnet_id)).toEqual(['s1', 's2']);
  });
});
