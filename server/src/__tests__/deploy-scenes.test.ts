import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { asBuiltScene, plannedScene } from '../deploy/scenes.js';
import { sceneToSvg } from '../docs/diagram/svg.js';
import { defaultIcons } from '../docs/icons.js';
import type { Box } from '../docs/diagram/scene.js';
import type { AsBuilt, Deployment } from '../deploy/types.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/projects-config-validated.json', import.meta.url), 'utf-8'));
const planResources: string[] = fixture.last_validated.job.summary.plan_summary.add_resources;

const dep = (resources: string[] | undefined, over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'rg', inputs: {}, state: 'validated',
  preview: resources && { add: resources.length, update: 0, destroy: 0, resources, validated_at: 't', validated_version: 1 },
  ...over,
});
const by = (boxes: Box[], label: string) => boxes.find((b) => b.label === label)!;
const parent = (boxes: Box[], b: Box) => boxes.find((x) => x.id === b.parent);

describe('plannedScene', () => {
  it('draws the real plan: one VPC, collapsed repeats, no sub-resources, no zones', () => {
    const s = plannedScene(dep(planResources));
    expect(s.status).toBe('Planned');
    const labels = s.boxes.map((b) => b.label);
    expect(labels.filter((l) => l.startsWith('VPC '))).toHaveLength(1);
    expect(labels).toContain('subnet ×3');
    expect(labels).toContain('gateway ×3');
    expect(labels.join('|')).not.toMatch(/rule|prefix|time_sleep|wait_for/);
    expect(labels.some((l) => /zone/i.test(l))).toBe(false);
    const vpc = s.boxes.find((b) => b.label.startsWith('VPC '))!;
    expect(parent(s.boxes, by(s.boxes, 'subnet ×3'))).toBe(vpc);
    expect(s.alt).toMatch(/^Planned architecture of My app: \d+ boxes\. A text description follows\.$/);
  });
  it('puts each subnet in the VPC of its own module', () => {
    const s = plannedScene(dep(['module.a.ibm_is_vpc.vpc', 'module.b.ibm_is_vpc.vpc', 'module.a.ibm_is_subnet.sn', 'module.b.ibm_is_subnet.sn2']));
    expect(parent(s.boxes, by(s.boxes, 'sn'))!.id).toContain('module.a.');
    expect(parent(s.boxes, by(s.boxes, 'sn2'))!.id).toContain('module.b.');
  });
  it('puts other IBM services in Services', () => {
    const s = plannedScene(dep(['ibm_is_vpc.vpc', 'ibm_kms_key.key']));
    expect(parent(s.boxes, by(s.boxes, 'key'))!.label).toBe('Services');
  });
  it('shows one node when the plan was not reported', () => {
    const s = plannedScene(dep(undefined));
    expect(s.boxes.filter((b) => b.kind === 'node').map((b) => b.label)).toEqual(['Plan not reported by IBM Cloud']);
  });
});

const crn = (kind: string, id: string, svc = 'is') => `crn:v1:bluemix:public:${svc}:eu-de:a/acc::${kind}:${id}`;
const R = (kind: string, id: string, name: string, placement?: AsBuilt['resources'][number]['placement'], svc = 'is'): AsBuilt['resources'][number] =>
  ({ type: kind, name, id: crn(kind, id, svc), crn: crn(kind, id, svc), region: 'eu-de', resource_group: 'rg', tags: [], ...(placement ? { placement } : {}) });
const V = { id: 'v1', name: 'my-vpc' };
const built = (resources: AsBuilt['resources']): AsBuilt => ({ written: 't', resources, missing_from_plan: [], not_in_plan: [], access: [], day2: [] });
const fixtureBuilt = (): AsBuilt => built([
  R('vpc', 'v1', 'my-vpc', { vpc: V }),
  R('subnet', 's1', 'sn-1', { vpc: V, zone: 'eu-de-1' }),
  R('subnet', 's2', 'sn-2', { vpc: V, zone: 'eu-de-2' }),
  R('floating-ip', 'f1', 'fip-1', { zone: 'eu-de-1', attached_to: 'web-1' }),
  R('instance', 'i1', 'web-1', { vpc: V, zone: 'eu-de-1', subnet: { id: 's1', name: 'sn-1' } }),
  R('security-group', 'g1', 'sg-1', { vpc: V }),
  R('bucket', 'b1', 'my-bucket', {}, 'cloud-object-storage'),
  R('volume', 'x1', 'orphan', {}),
]);

describe('asBuiltScene', () => {
  it('nests region, VPC, zone, subnet, instance', () => {
    const s = asBuiltScene(dep(undefined), fixtureBuilt());
    expect(s.status).toBe('As built');
    const chain: string[] = [];
    for (let b: Box | undefined = by(s.boxes, 'web-1'); b; b = parent(s.boxes, b)) chain.unshift(b.label);
    expect(chain).toEqual(['Region eu-de', 'VPC my-vpc', 'eu-de-1', 'Subnet sn-1', 'web-1']);
    expect(by(s.boxes, 'eu-de-2').parent).toBe(by(s.boxes, 'VPC my-vpc').id);
    expect(by(s.boxes, 'Subnet sn-2').parent).toBe(by(s.boxes, 'eu-de-2').id);
  });
  it('puts the floating IP left of its server with one edge', () => {
    const s = asBuiltScene(dep(undefined), fixtureBuilt());
    const fip = by(s.boxes, 'fip-1');
    const web = by(s.boxes, 'web-1');
    expect(fip.x).toBeLessThan(web.x);
    expect(fip.y).toBe(web.y);
    expect(s.edges).toEqual([{ from: fip.id, to: web.id }]);
  });
  it('places guards, services and unplaced resources without guessing a zone', () => {
    const s = asBuiltScene(dep(undefined), fixtureBuilt());
    expect(parent(s.boxes, by(s.boxes, 'sg-1'))!.label).toBe('VPC my-vpc');
    expect(parent(s.boxes, by(s.boxes, 'my-bucket'))!.label).toBe('Services');
    expect(parent(s.boxes, by(s.boxes, 'orphan'))!.label).toBe('Region eu-de');
    const inZone2 = s.boxes.filter((b) => parent(s.boxes, b)?.label === 'eu-de-2' || parent(s.boxes, parent(s.boxes, b) ?? b)?.label === 'eu-de-2');
    expect(inZone2.map((b) => b.label)).toEqual(['Subnet sn-2']);
  });
  it('puts an unplaced resource that has a VPC in the VPC group', () => {
    const s = asBuiltScene(dep(undefined), built([R('vpc', 'v1', 'my-vpc', { vpc: V }), R('load-balancer', 'l1', 'lb', { vpc: V })]));
    expect(parent(s.boxes, by(s.boxes, 'lb'))!.label).toBe('VPC my-vpc');
  });
  it('draws a VPC named only in a placement', () => {
    const s = asBuiltScene(dep(undefined), built([R('security-group', 'g1', 'sg', { vpc: { id: 'vx', name: 'other-vpc' } })]));
    expect(parent(s.boxes, by(s.boxes, 'sg'))!.label).toBe('VPC other-vpc');
  });
  it('draws with no placement at all', () => {
    const s = asBuiltScene(dep(undefined), built([R('vpc', 'v1', 'my-vpc'), R('instance', 'i1', 'web')]));
    expect(parent(s.boxes, by(s.boxes, 'web'))!.label).toBe('Region eu-de');
  });
});

describe('icon fallback', () => {
  it('draws a type with no icon, and renders with no icons at all', () => {
    const s = asBuiltScene(dep(undefined), built([R('mystery', 'm1', 'm', {}, 'weird-service')]));
    expect(by(s.boxes, 'm').icon).toBeUndefined();
    expect(sceneToSvg(s, defaultIcons())).toContain('<svg');
    expect(sceneToSvg(asBuiltScene(dep(undefined), fixtureBuilt()), {})).toContain('web-1');
    expect(sceneToSvg(plannedScene(dep(planResources)), {})).toContain('<svg');
  });
});

describe('plannedScene: data sources, indexes, VPC labels', () => {
  it('does not draw data sources', () => {
    const s = plannedScene(dep(['ibm_is_vpc.vpc', 'data.ibm_is_vpc.other', 'data.ibm_is_image.img', 'module.m.data.ibm_is_image.i2']));
    expect(s.boxes.map((b) => b.label).join('|')).not.toMatch(/other|img|i2/);
  });
  it('collapses indexed addresses into one node', () => {
    const s = plannedScene(dep(['ibm_is_vpc.vpc', 'ibm_is_subnet.subnet[0]', 'ibm_is_subnet.subnet[1]', 'ibm_is_subnet.subnet["a.b"]']));
    expect(s.boxes.filter((b) => b.label.startsWith('subnet')).map((b) => b.label)).toEqual(['subnet ×3']);
  });
  it('names the VPC by module path only when there are several', () => {
    const one = plannedScene(dep(['module.a.ibm_is_vpc.vpc']));
    expect(one.boxes.some((b) => b.label === 'VPC vpc')).toBe(true);
    const two = plannedScene(dep(['module.a.module.net.ibm_is_vpc.vpc', 'module.b.ibm_is_vpc.vpc']));
    expect(two.boxes.filter((b) => b.label.startsWith('VPC ')).map((b) => b.label).sort()).toEqual(['VPC a/net/vpc', 'VPC b/vpc']);
  });
});

describe('asBuiltScene: floating IP matching', () => {
  const sn = (z: number) => R('subnet', `s${z}`, `sn-${z}`, { vpc: V, zone: `eu-de-${z}` });
  const web = (z: number) => R('instance', `i${z}`, 'web', { vpc: V, zone: `eu-de-${z}`, subnet: { id: `s${z}`, name: `sn-${z}` } });
  it('draws no edge and no cross-zone box when two servers share the name', () => {
    const s = asBuiltScene(dep(undefined), built([R('vpc', 'v1', 'my-vpc', { vpc: V }), sn(1), sn(2), web(1), web(2), R('floating-ip', 'f1', 'fip', { zone: 'eu-de-1', attached_to: 'web' })]));
    expect(s.edges).toEqual([]);
    expect(parent(s.boxes, by(s.boxes, 'fip'))!.label).toBe('eu-de-1');
  });
  it('draws no edge when the server is in another zone than the floating IP', () => {
    const s = asBuiltScene(dep(undefined), built([R('vpc', 'v1', 'my-vpc', { vpc: V }), sn(2), web(2), R('floating-ip', 'f1', 'fip', { zone: 'eu-de-1', attached_to: 'web' })]));
    expect(s.edges).toEqual([]);
    expect(parent(s.boxes, by(s.boxes, 'fip'))!.label).toBe('eu-de-1');
  });
});

describe('cluster scenes', () => {
  const cl = (over: Partial<Deployment> = {}): Deployment => dep(undefined, {
    engine: 'cluster', name: 'My ROVS',
    cluster: { vpc_deployment_id: 'v', vpc_id: 'vpc1', vpc_crn: 'crn:vpc', zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'sub-a', cidr: '10.1.0.0/24' }, { zone: 'eu-de-2', subnet_id: 's2', subnet_name: 'sub-b', cidr: '10.2.0.0/24' }], flavor: 'mx3d.metal.16x128', workers_per_zone: 2, version: '4.21', storage: 'odf', cluster_name: 'my-rovs' },
    ...over,
  });
  const chain = (boxes: Box[], b: Box): string[] => { const out: string[] = []; for (let p = parent(boxes, b); p; p = parent(boxes, p)) out.push(p.label); return out; };
  it('planned: one worker box per worker in the right zone group, inside the cluster group', () => {
    const s = plannedScene(cl());
    const workers = s.boxes.filter((b) => b.icon === 'bare_metal_server');
    expect(workers).toHaveLength(4);
    for (const w of workers) {
      const up = chain(s.boxes, w);
      expect(up).toContain('ROVS cluster my-rovs');
      expect(up.some((l) => l.startsWith('VPC '))).toBe(true);
    }
    const inZone = (z: string) => workers.filter((w) => chain(s.boxes, w).includes(z)).length;
    expect(inZone('eu-de-1')).toBe(2);
    expect(inZone('eu-de-2')).toBe(2);
    expect(by(s.boxes, 'Subnet sub-a')).toBeDefined();
    expect(by(s.boxes, 'ROVS cluster my-rovs').icon).toBe('openshift_cluster');
    const cos = s.boxes.find((b) => b.icon === 'object_storage')!;
    expect(parent(s.boxes, cos)!.label).toBe('Services');
    expect(s.status).toBe('Planned');
  });
  it('planned: an older design version draws the cluster plan it was written for', () => {
    const d = cl();
    const older = { ...d.cluster!, zones: [d.cluster!.zones[0]], workers_per_zone: 1 };
    const full = { ...d, sdd: [{ version: 1, config_version: 1, written: 't', design: {} as never, plan: { cluster: older } }, { version: 2, config_version: 2, written: 't', design: {} as never }] };
    const workers = (s: ReturnType<typeof plannedScene>) => s.boxes.filter((b) => b.icon === 'bare_metal_server').length;
    expect(workers(plannedScene(full, 1))).toBe(1);
    expect(workers(plannedScene(full, 2))).toBe(4);
    expect(workers(plannedScene(full))).toBe(4);
  });
  it('as built: draws workers from the parts lines', () => {
    const a: AsBuilt = {
      written: 'w', resources: [{ type: 'cloud-object-storage', name: 'aa-d-1-registry', id: 'crn:cos', crn: 'crn:v1:bluemix:public:cloud-object-storage:global:a/x:g::', region: 'eu-de', resource_group: 'rg', tags: [] }],
      missing_from_plan: [], not_in_plan: [], access: [], day2: [],
      parts: ['worker w1: mx3d.metal.16x128, eu-de-1, subnet sub-a, normal', 'worker w2: mx3d.metal.16x128, eu-de-2, subnet sub-b, warning'],
    };
    const s = asBuiltScene(cl(), a);
    expect(s.status).toBe('As built');
    const workers = s.boxes.filter((b) => b.icon === 'bare_metal_server');
    expect(workers.map((w) => w.label).sort()).toEqual(['worker w1', 'worker w2']);
    expect(chain(s.boxes, workers[0])).toContain('eu-de-1');
    expect(chain(s.boxes, workers[1])).toContain('eu-de-2');
    expect(s.boxes.some((b) => b.icon === 'object_storage')).toBe(true);
  });
});
