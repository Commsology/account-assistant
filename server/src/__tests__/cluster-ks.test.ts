import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKsClient, createClusterBody, KsError } from '../deploy/cluster/ks.js';
import type { ClusterSpec } from '../deploy/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n: string): unknown => JSON.parse(readFileSync(path.join(here, 'fixtures', n), 'utf-8'));
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const auth = { token: async () => 'SECRET-TOKEN' };
const RG = 'rg-123';

function setup(res: () => Response) {
  const f = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => res());
  return { f, ks: createKsClient(auth, { fetch: f as unknown as typeof fetch }) };
}
const call = (f: ReturnType<typeof setup>['f']) => ({ url: String(f.mock.calls[0][0]), init: f.mock.calls[0][1] as RequestInit });

const spec: ClusterSpec = {
  vpc_deployment_id: 'd1',
  vpc_id: 'r010-vpc',
  vpc_crn: 'crn:vpc',
  zones: [
    { zone: 'eu-de-1', subnet_id: '02b7-a', subnet_name: 'a', cidr: '10.0.0.0/24' },
    { zone: 'eu-de-2', subnet_id: '02c7-b', subnet_name: 'b', cidr: '10.0.1.0/24' },
  ],
  flavor: 'mx3d.metal.16x128',
  workers_per_zone: 2,
  version: '4.21',
  storage: 'odf',
  cluster_name: 'aa-rovs',
};

describe('Kubernetes Service client', () => {
  it('flavors parses tags', async () => {
    const { f, ks } = setup(() => json(fx('ks-flavors-eu-de-2.json')));
    const flavors = await ks.flavors('eu-de-2');
    expect(flavors.find((x) => x.name === 'mx3.metal.16x128')?.tags).toContain('openshift-vs');
    expect(flavors.find((x) => x.name === 'bx2.16x64')?.tags).not.toContain('openshift-vs');
    expect(call(f).url).toBe('https://containers.cloud.ibm.com/global/v2/getFlavors?zone=eu-de-2&provider=vpc-gen2');
  });

  it('versions lists 4.20 4.21 4.22 and defaultVersion is 4.21', async () => {
    const { ks } = setup(() => json(fx('ks-versions.json')));
    expect(await ks.versions()).toEqual(['4.18', '4.19', '4.20', '4.21', '4.22']);
    expect(await ks.defaultVersion()).toBe('4.21');
  });

  it('getCluster maps the ROVS fixture', async () => {
    const { f, ks } = setup(() => json(fx('ks-cluster-rovs.json')));
    const c = await ks.getCluster('abcdefghij0123456789', RG);
    expect(c).toMatchObject({ id: 'abcdefghij0123456789', name: 'example-dr-eude', state: 'normal', masterState: 'deployed', version: '4.21', offering: 'openshift-vs' });
    expect(c?.crn).toContain('containers-kubernetes');
    expect(call(f).url).toBe('https://containers.cloud.ibm.com/global/v2/vpc/getCluster?cluster=abcdefghij0123456789');
    expect((call(f).init.headers as Record<string, string>)['X-Auth-Resource-Group']).toBe(RG);
  });

  it('getCluster returns undefined on 404', async () => {
    const { ks } = setup(() => json({ description: 'not found' }, 404));
    expect(await ks.getCluster('x', RG)).toBeUndefined();
  });

  it('findClusterByName matches the name in the vpc-gen2 list', async () => {
    const c = fx('ks-cluster-rovs.json');
    const { f, ks } = setup(() => json([{ id: 'other', name: 'nope' }, c]));
    expect((await ks.findClusterByName('example-dr-eude', RG))?.id).toBe('abcdefghij0123456789');
    expect(call(f).url).toBe('https://containers.cloud.ibm.com/global/v2/vpc/getClusters?provider=vpc-gen2');
    const none = setup(() => json([]));
    expect(await none.ks.findClusterByName('x', RG)).toBeUndefined();
  });

  it('workers maps zone, subnet and state', async () => {
    const { f, ks } = setup(() => json(fx('ks-workers-rovs.json')));
    const w = await ks.workers('c1', RG);
    expect(w.length).toBeGreaterThan(0);
    expect(w[0]).toEqual({ id: 'kube-abcdefghij0123456789-exampledreu-try5-0000105a', flavor: 'bx2d.metal.96x384', zone: 'eu-de-2', subnet_id: '02c7-f300aa62-2148-4cec-a2c4-06f2fe8cd388', state: 'deployed', health: 'normal', message: 'Soft reboot request successful' });
    expect(w[1].message).toBe('Ready');
    expect(call(f).url).toBe('https://containers.cloud.ibm.com/global/v2/vpc/getWorkers?cluster=c1');
  });

  it('addons maps health', async () => {
    const { f, ks } = setup(() => json(fx('ks-addons-rovs.json')));
    const a = await ks.addons('c1', RG);
    expect(a).toContainEqual({ name: 'openshift-data-foundation', version: '4.21.0', health: 'normal' });
    expect(call(f).url).toBe('https://containers.cloud.ibm.com/global/v1/clusters/c1/addons');
  });

  it('enableAddon sends the PATCH body', async () => {
    const { f, ks } = setup(() => new Response(null, { status: 200 }));
    await ks.enableAddon('c1', 'openshift-virtualization', '4.21', RG);
    const { url, init } = call(f);
    expect(url).toBe('https://containers.cloud.ibm.com/global/v1/clusters/c1/addons');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ enable: true, addons: [{ name: 'openshift-virtualization', version: '4.21' }] });
  });

  it('createClusterBody matches the expected body for a 2-zone ODF spec', () => {
    expect(createClusterBody(spec, 'crn:cos')).toEqual({
      name: 'aa-rovs',
      provider: 'vpc-gen2',
      offering: 'openshift-vs',
      kubeVersion: '4.21_openshift',
      cosInstanceCRN: 'crn:cos',
      disableOutboundTrafficProtection: true,
      workerPool: {
        name: 'default',
        flavor: 'mx3d.metal.16x128',
        operatingSystem: 'RHCOS',
        workerCount: 2,
        vpcID: 'r010-vpc',
        zones: [
          { id: 'eu-de-1', subnetID: '02b7-a' },
          { id: 'eu-de-2', subnetID: '02c7-b' },
        ],
      },
    });
  });

  it('createCluster sends X-Auth-Resource-Group and returns the id', async () => {
    const { f, ks } = setup(() => json({ clusterID: 'new-id' }, 201));
    const r = await ks.createCluster(createClusterBody(spec, 'crn:cos'), RG);
    expect(r).toEqual({ id: 'new-id' });
    const { url, init } = call(f);
    expect(url).toBe('https://containers.cloud.ibm.com/global/v2/vpc/createCluster');
    expect(init.method).toBe('POST');
    const h = init.headers as Record<string, string>;
    expect(h['X-Auth-Resource-Group']).toBe(RG);
    expect(h.Authorization).toBe('Bearer SECRET-TOKEN');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeDefined();
  });

  it('deleteCluster sends both query flags; 404 resolves', async () => {
    const { f, ks } = setup(() => new Response(null, { status: 204 }));
    await ks.deleteCluster('c1', RG);
    const { url, init } = call(f);
    expect(init.method).toBe('DELETE');
    expect(url).toBe('https://containers.cloud.ibm.com/global/v1/clusters/c1?deleteResources=true&deleteOpenShiftRegistryCOSBucket=true');
    const gone = setup(() => json({ description: 'gone' }, 404));
    await expect(gone.ks.deleteCluster('c1', RG)).resolves.toBeUndefined();
  });

  it("errors carry IBM's description and no token", async () => {
    const { ks } = setup(() => json({ code: 'E1', description: 'Flavor not available in zone' }, 400));
    const err = await ks.createCluster(createClusterBody(spec, 'crn:cos'), RG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KsError);
    expect((err as KsError).status).toBe(400);
    expect((err as KsError).message).toContain('400');
    expect((err as KsError).message).toContain('Flavor not available in zone');
    expect((err as KsError).message).not.toContain('SECRET-TOKEN');
    expect((err as KsError).message).not.toContain('Bearer');
  });
});
