import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliSession } from '../command/cliSession.js';
import { classify } from '../command/classify.js';
import { NOT_CHECKED, checkDeletes, deleteCardProblem, hardStops, type DeleteTarget } from '../command/deleteChecks.js';
import { runClassified, type RunResult } from '../command/runner.js';

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);

const KEY = 'fake-model-key-0123456789';
const ok = (stdout: string, over: Partial<RunResult> = {}): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false, removed: [], ...over });
const failed = (stderr: string): RunResult => ok('', { exitCode: 1, stderr });
let pinned: { id: string; name: string } | undefined;
const session = { kind: 'read', workDir: '/tmp/w', appHome: '/tmp/a', sessionHome: '/tmp/s', pinnedCluster: () => pinned } as unknown as CliSession;
const ctx = { workDir: '/tmp/w', home: '/tmp/h', named: [], appHome: '/tmp/a' };
const check = (lines: string[]) => checkDeletes(lines, { session, ctx, exact: [KEY], signal: new AbortController().signal });

/** Answers each read line from a table; a line not in the table fails the test. */
function answers(table: Record<string, RunResult>) {
  run.mockImplementation(async (c) => {
    const r = table[c.line];
    if (!r) throw new Error(`unexpected read: ${c.line}`);
    return r;
  });
}

const stops = (t: DeleteTarget) => t.checks.filter((c) => c.class === 'hard_stop').map((c) => c.text).join(' | ');

const SUBNET = JSON.stringify({ id: '0717-sn', name: 'sn-1', ipv4_cidr_block: '10.0.0.0/24', network_acl: { name: 'acl-1' }, routing_table: { name: 'rt-default' }, zone: { name: 'eu-de-1' } });
const PROVIDER_IPS = [{ address: '10.0.0.0', name: 'net', owner: 'provider' }, { address: '10.0.0.1', name: 'gw', owner: 'provider' }];

beforeEach(() => {
  run.mockReset();
  pinned = undefined;
});

describe('delete checks: every read the app runs is a read, in the read session, never approved', () => {
  it('runs only lines that classify as reads, with the read session and approved false', async () => {
    answers({ 'ibmcloud is subnet sn-1 --output json': ok(SUBNET), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok(JSON.stringify(PROVIDER_IPS)) });
    await check(['ibmcloud is subnet-delete sn-1 -f']);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [c, s, o] of run.mock.calls) {
      expect(c.verdict.kind).toBe('read');
      expect(s).toBe(session);
      expect(o.approved).toBe(false);
    }
  });
});

describe('subnet', () => {
  it('a subnet with an attached instance is a hard stop that names it', async () => {
    const ips = [...PROVIDER_IPS, { address: '10.0.0.4', name: 'eth0', owner: 'provider', target: { resource_type: 'network_interface', name: 'web-1-eth0' } }];
    answers({ 'ibmcloud is subnet sn-1 --output json': ok(SUBNET), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok(JSON.stringify(ips)) });
    const [t] = await check(['ibmcloud is subnet-delete sn-1 -f']);
    expect(t).toMatchObject({ kind: 'subnet', name: 'sn-1', checked: true });
    expect(stops(t)).toMatch(/10\.0\.0\.4.*web-1-eth0/);
  });

  it('load balancers, VPN gateways, endpoint gateways and any other target are hard stops; so is an unknown target type', async () => {
    for (const type of ['load_balancer', 'vpn_gateway', 'vpn_server', 'endpoint_gateway', 'virtual_network_interface', 'cloud_resource', 'something_new']) {
      answers({ 'ibmcloud is subnet sn-1 --output json': ok(SUBNET), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok(JSON.stringify({ reserved_ips: [{ address: '10.0.0.9', owner: 'provider', target: { resource_type: type, name: 'x-1' } }] })) });
      const [t] = await check(['ibmcloud is subnet-delete sn-1']);
      expect(hardStops([t]).length).toBe(1);
    }
  });

  it('an attached public gateway is a hard stop; the routing table is information', async () => {
    answers({
      'ibmcloud is subnet sn-1 --vpc v1 --output json': ok(JSON.stringify({ ...JSON.parse(SUBNET), public_gateway: { name: 'pgw-1' } })),
      'ibmcloud is subnet-reserved-ips sn-1 --vpc v1 --output json': ok(JSON.stringify(PROVIDER_IPS)),
    });
    const [t] = await check(['ibmcloud is subnet-delete sn-1 --vpc v1 -f']);
    expect(stops(t)).toMatch(/public gateway.*pgw-1/i);
    expect(t.checks.find((c) => /rt-default/.test(c.text))?.class).toBe('information');
  });

  it('a clean subnet has no hard stop, shows that protection is not checked, and a user-reserved address as a warning', async () => {
    const ips = [...PROVIDER_IPS, { address: '10.0.0.20', name: 'kept', owner: 'user' }];
    answers({ 'ibmcloud is subnet sn-1 --output json': ok(SUBNET), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok(JSON.stringify(ips)) });
    const [t] = await check(['ibmcloud is subnet-delete sn-1']);
    expect(hardStops([t])).toEqual([]);
    expect(t.checks.some((c) => c.class === 'information' && /protection not checked/i.test(c.text))).toBe(true);
    expect(t.checks.find((c) => /10\.0\.0\.20/.test(c.text))?.class).toBe('warning');
  });

  it('checks every subnet a line names', async () => {
    answers({
      'ibmcloud is subnet a --output json': ok(SUBNET),
      'ibmcloud is subnet-reserved-ips a --output json': ok('[]'),
      'ibmcloud is subnet b --output json': ok(SUBNET),
      'ibmcloud is subnet-reserved-ips b --output json': ok(JSON.stringify([{ address: '10.0.0.5', owner: 'provider', target: { resource_type: 'load_balancer', name: 'lb-1' } }])),
    });
    const ts = await check(['ibmcloud is subnet-delete a b -f']);
    expect(ts.map((t) => t.name)).toEqual(['a', 'b']);
    expect(hardStops(ts).map((h) => h.name)).toEqual(['b']);
  });
});

describe('volume', () => {
  const VOL = (attachments: unknown[]) => JSON.stringify({ id: 'r010-v', name: 'data-1', zone: { name: 'eu-de-2' }, volume_attachments: attachments });

  it('a volume attached to a server is a hard stop that names the server', async () => {
    answers({
      'ibmcloud is volume data-1 --output json': ok(VOL([{ type: 'data', name: 'att-1', instance: { name: 'web-1' } }])),
      'ibmcloud is snapshots --volume data-1 --all-resource-groups --output json': ok('[]'),
    });
    const [t] = await check(['ibmcloud is volume-delete data-1 -f']);
    expect(t.kind).toBe('volume');
    expect(stops(t)).toMatch(/attached.*web-1/i);
  });

  it('a boot volume is a hard stop', async () => {
    answers({
      'ibmcloud is volume data-1 --output json': ok(VOL([{ type: 'boot', name: 'att-1', instance: { name: 'web-1' } }])),
      'ibmcloud is snapshots --volume data-1 --all-resource-groups --output json': ok('[]'),
    });
    const [t] = await check(['ibmcloud is volume-delete data-1']);
    expect(stops(t)).toMatch(/boot volume.*web-1/i);
  });

  it('an unattached volume with no snapshot passes with a warning that its data cannot be recovered', async () => {
    answers({ 'ibmcloud is volume data-1 --output json': ok(VOL([])), 'ibmcloud is snapshots --volume data-1 --all-resource-groups --output json': ok('[]') });
    const [t] = await check(['ibmcloud is volume-delete data-1 -f']);
    expect(hardStops([t])).toEqual([]);
    expect(t.checks.find((c) => /no snapshot/i.test(c.text))?.class).toBe('warning');
    expect(t.checks.some((c) => /protection not checked/i.test(c.text))).toBe(true);
  });

  it('snapshots only in the same region are a warning; a copy in another region is information', async () => {
    answers({
      'ibmcloud is volume data-1 --output json': ok(VOL([])),
      'ibmcloud is snapshots --volume data-1 --all-resource-groups --output json': ok(JSON.stringify([{ name: 'snap-1', copies: [] }])),
    });
    let [t] = await check(['ibmcloud is volume-delete data-1']);
    expect(t.checks.find((c) => /snap-1/.test(c.text))).toMatchObject({ class: 'warning', text: expect.stringMatching(/same region.*eu-de/i) });
    answers({
      'ibmcloud is volume data-1 --output json': ok(VOL([])),
      'ibmcloud is snapshots --volume data-1 --all-resource-groups --output json': ok(JSON.stringify({ snapshots: [{ name: 'snap-1', copies: [{ name: 'snap-1-copy', remote: { region: { name: 'eu-gb' } } }] }] })),
    });
    [t] = await check(['ibmcloud is volume-delete data-1']);
    expect(t.checks.find((c) => /eu-gb/.test(c.text))?.class).toBe('information');
  });
});

describe('floating IP', () => {
  it('a bound floating IP is a hard stop; a free one passes', async () => {
    answers({ 'ibmcloud is floating-ip fip-1 --output json': ok(JSON.stringify({ name: 'fip-1', address: '161.1.2.3', target: { resource_type: 'network_interface', name: 'eth0' } })) });
    let [t] = await check(['ibmcloud is floating-ip-release fip-1 -f']);
    expect(stops(t)).toMatch(/eth0/);
    answers({ 'ibmcloud is floating-ip fip-1 --output json': ok(JSON.stringify({ name: 'fip-1', address: '161.1.2.3' })) });
    [t] = await check(['ibmcloud is floating-ip-release fip-1 -f']);
    expect(hardStops([t])).toEqual([]);
    expect(t.checks.find((c) => /161\.1\.2\.3/.test(c.text))?.class).toBe('warning');
  });
});

describe('Object Storage bucket', () => {
  const NO_LOCK = failed('FAILED\nObjectLockConfigurationNotFoundError: Object Lock configuration does not exist for this bucket');
  it('a non-empty bucket is a hard stop', async () => {
    answers({
      'ibmcloud cos objects --bucket b1 --max-items 1 --output json': ok(JSON.stringify({ Contents: [{ Key: 'a.txt', Size: 3 }], Name: 'b1' })),
      'ibmcloud cos object-lock-configuration-get --bucket b1 --output json': NO_LOCK,
    });
    const [t] = await check(['ibmcloud cos bucket-delete --bucket b1 --force']);
    expect(t).toMatchObject({ kind: 'bucket', name: 'b1' });
    expect(stops(t)).toMatch(/not empty.*a\.txt/i);
  });

  it('a bucket with Object Lock retention is a hard stop, even when empty', async () => {
    answers({
      'ibmcloud cos objects --bucket b1 --region eu-de --max-items 1 --output json': ok(JSON.stringify({ Name: 'b1' })),
      'ibmcloud cos object-lock-configuration-get --bucket b1 --region eu-de --output json': ok(JSON.stringify({ ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled', Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: 30 } } } })),
    });
    const [t] = await check(['ibmcloud cos bucket-delete --bucket b1 --region eu-de --force']);
    expect(stops(t)).toMatch(/Object Lock.*COMPLIANCE.*30 days/i);
  });

  it('an empty bucket with no lock passes, and says the backup was not checked', async () => {
    answers({ 'ibmcloud cos objects --bucket b1 --max-items 1 --output json': ok(JSON.stringify({ Name: 'b1', Contents: [] })), 'ibmcloud cos object-lock-configuration-get --bucket b1 --output json': NO_LOCK });
    const [t] = await check(['ibmcloud cos bucket-delete --bucket b1']);
    expect(hardStops([t])).toEqual([]);
    expect(t.checks.some((c) => /backup not checked/i.test(c.text))).toBe(true);
  });

  it('any other lock read failure is a hard stop, not a pass', async () => {
    answers({ 'ibmcloud cos objects --bucket b1 --max-items 1 --output json': ok('{}'), 'ibmcloud cos object-lock-configuration-get --bucket b1 --output json': failed('AccessDenied') });
    const [t] = await check(['ibmcloud cos bucket-delete --bucket b1']);
    expect(stops(t)).toMatch(/could not read/i);
  });
});

describe('cluster', () => {
  const CL = JSON.stringify({ id: 'c0ffee', name: 'lab', state: 'normal', workerCount: 3 });
  it('lists workloads and PVCs as warnings when oc is signed in to that cluster, and says no etcd backup is known', async () => {
    pinned = { id: 'c0ffee', name: 'lab' };
    answers({
      'ibmcloud oc cluster get --cluster lab --output json': ok(CL),
      'oc get pvc -A -o json': ok(JSON.stringify({ items: [{ metadata: { namespace: 'db', name: 'data-pg-0' } }] })),
      'oc get deployments,statefulsets -A -o json': ok(JSON.stringify({ items: [{ kind: 'StatefulSet', metadata: { namespace: 'db', name: 'pg' } }] })),
    });
    const [t] = await check(['ibmcloud oc cluster rm --cluster lab -f --delete-storage']);
    expect(t).toMatchObject({ kind: 'cluster', name: 'lab' });
    expect(hardStops([t])).toEqual([]);
    expect(t.checks.find((c) => /data-pg-0/.test(c.text))?.class).toBe('warning');
    expect(t.checks.find((c) => /db\/pg/.test(c.text))?.class).toBe('warning');
    expect(t.checks.find((c) => /storage/i.test(c.text) && /cannot be recovered/i.test(c.text))?.class).toBe('warning');
    expect(t.checks.find((c) => /etcd/i.test(c.text))?.class).toBe('information');
  });

  it('never reads workloads from another cluster: says they were not checked', async () => {
    pinned = { id: 'other', name: 'other' };
    answers({ 'ibmcloud oc cluster get --cluster lab --output json': ok(CL) });
    const [t] = await check(['ibmcloud oc cluster rm -c lab -f']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(t.checks.find((c) => /workloads.*not (listed|checked)/i.test(c.text))?.class).toBe('warning');
  });
});

describe('failing reads and lines the app cannot read', () => {
  it('a read that fails, times out, throws or prints something unreadable is a hard stop, never a pass', async () => {
    for (const r of [failed('Not Found'), ok('', { exitCode: null, timedOut: true }), ok('not json')]) {
      answers({ 'ibmcloud is volume data-1 --output json': r, 'ibmcloud is snapshots --volume data-1 --all-resource-groups --output json': ok('[]') });
      const [t] = await check(['ibmcloud is volume-delete data-1']);
      expect(stops(t)).toMatch(/could not read/i);
    }
    run.mockRejectedValue(new Error('boom'));
    const [t] = await check(['ibmcloud is floating-ip-release fip-1']);
    expect(stops(t)).toMatch(/could not read/i);
  });

  it('a known delete whose target the app cannot parse is a hard stop, with no read', async () => {
    const [t] = await check(['ibmcloud is subnet-delete --mystery x sn-1']);
    expect(stops(t)).toMatch(/could not tell/i);
    expect(run).not.toHaveBeenCalled();
  });

  it('a delete of a type with no check says dependencies not checked, runs no read, and still names what to type', async () => {
    const ts = await check(['oc delete pod web-1 -n demo', 'ibmcloud is instance-delete web-2 -f', 'terraform destroy -auto-approve']);
    expect(run).not.toHaveBeenCalled();
    expect(ts.map((t) => [t.kind, t.checked, t.name])).toEqual([['other', false, 'web-1'], ['other', false, 'web-2'], ['other', false, 'destroy']]);
    for (const t of ts) expect(t.checks).toEqual([{ class: 'warning', text: NOT_CHECKED }]);
    expect(NOT_CHECKED).toBe('dependencies not checked');
  });

  it('keeps secrets out of the check text', async () => {
    answers({ 'ibmcloud is floating-ip fip-1 --output json': ok(JSON.stringify({ name: 'fip-1', address: '1.2.3.4', target: { resource_type: 'network_interface', name: `n-${KEY}` } })) });
    const [t] = await check(['ibmcloud is floating-ip-release fip-1']);
    expect(JSON.stringify(t)).not.toContain(KEY);
  });
});

describe('one card per resource type group', () => {
  const items = (lines: string[]) => lines.map((l) => classify(l, ctx));
  it('refuses a card that mixes resource types, or deletes with other changes', () => {
    expect(deleteCardProblem(items(['ibmcloud is volume-delete v1 -f', 'ibmcloud is subnet-delete s1 -f']))).toMatch(/one resource type/i);
    expect(deleteCardProblem(items(['ibmcloud is vpc-create v1', 'ibmcloud is subnet-delete s1 -f']))).toMatch(/own card/i);
    expect(deleteCardProblem(items(['ibmcloud is volume-delete v1 -f', 'oc delete pod p']))).toMatch(/one resource type/i);
  });
  it('allows several deletes of one type, and cards with no delete', () => {
    expect(deleteCardProblem(items(['ibmcloud is volume-delete v1 -f', 'ibmcloud is volume-delete v2 v3 -f']))).toBeUndefined();
    expect(deleteCardProblem(items(['ibmcloud is vpc-create v1']))).toBeUndefined();
  });
});

describe('the reads the bucket check needs are reads; their changing forms stay cards', () => {
  it('classifies them', () => {
    expect(classify('ibmcloud cos object-lock-configuration-get --bucket b1 --output json', ctx).verdict.kind).toBe('read');
    expect(classify('ibmcloud cos object-lock-configuration-put --bucket b1 --object-lock-configuration file://x.json', ctx).verdict.kind).toBe('card');
    expect(classify('ibmcloud is snapshots --volume v1 --all-resource-groups --output json', ctx).verdict.kind).toBe('read');
  });
});

describe('fail closed: a delete under a plugin with checks is checked or stopped, never a plain card', () => {
  const kindsOf = async (line: string) => (await check([line]))[0];

  it('maps every alias the CLI accepts to the checked kind', async () => {
    run.mockResolvedValue(ok('[]'));
    const cases: [string, string, string][] = [
      ['ibmcloud is subnetd sn-1 -f', 'subnet', 'sn-1'],
      ['ibmcloud is vold v1 -f', 'volume', 'v1'],
      ['ibmcloud is ipd fip-1 -f', 'floating-ip', 'fip-1'],
      ['ibmcloud vpc-infrastructure subnet-delete sn-1', 'subnet', 'sn-1'],
      ['ibmcloud infrastructure-service volume-delete v1', 'volume', 'v1'],
      ['ibmcloud cos delete-bucket --bucket b1 --force', 'bucket', 'b1'],
      ['ibmcloud cloud-object-storage bucket-delete --bucket b1', 'bucket', 'b1'],
      ['ibmcloud ks cluster rm --cluster c1 -f', 'cluster', 'c1'],
      ['ibmcloud kubernetes-service cluster rm -c c1', 'cluster', 'c1'],
      ['ibmcloud container-service cluster rm -c c1', 'cluster', 'c1'],
      ['ibmcloud cs cluster rm -c c1', 'cluster', 'c1'],
    ];
    for (const [line, kind, name] of cases) expect(await kindsOf(line)).toMatchObject({ kind, name, checked: true });
  });

  it('option words before the subcommand or before the plugin are a hard stop', async () => {
    for (const line of [
      'ibmcloud is --output json subnet-delete sn-1',
      'ibmcloud -q is subnet-delete sn-1',
      'ibmcloud cos --region eu-de bucket-delete --bucket b1',
      'ibmcloud oc -q cluster rm -c c1',
      'ibmcloud oc cluster -q rm -c c1',
      'ibmcloud is -q instance-delete web-1',
    ]) {
      const t = await kindsOf(line);
      expect(t.checked).toBe(true);
      expect(hardStops([t])).toHaveLength(1);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('an unrecognised delete form for a checked kind is a hard stop', async () => {
    for (const line of ['ibmcloud is subnet-rm sn-1', 'ibmcloud is volume-remove v1', 'ibmcloud is floating-ip-delete fip-1', 'ibmcloud ks cluster-rm --cluster c1', 'ibmcloud oc cluster delete -c c1', 'ibmcloud oc cluster remove -c c1']) {
      const t = await kindsOf(line);
      expect(hardStops([t])).toHaveLength(1);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('a well-formed delete of a type with no check under the same plugins stays a plain card marked not checked', async () => {
    for (const line of ['ibmcloud is instance-delete web-1 -f', 'ibmcloud cos object-delete --bucket b1 --key k', 'ibmcloud oc worker rm --cluster c1 --worker w1', 'ibmcloud is volume-attachment-delete web-1 att-1']) {
      expect(await kindsOf(line)).toMatchObject({ kind: 'other', checked: false });
    }
  });
});

describe('the classifier marks the short aliases of is delete verbs as deletes', () => {
  it('flags subnetd, vold, ipd and the other short delete aliases', () => {
    for (const l of ['ibmcloud is subnetd sn-1 -f', 'ibmcloud is vold v1', 'ibmcloud is ipd f1', 'ibmcloud is ind web-1', 'ibmcloud vpc-infrastructure vpcd v1', 'ibmcloud is voljobcancel v1 j1']) {
      expect(classify(l, ctx).verdict, l).toMatchObject({ kind: 'card', deletes: true });
    }
    expect(classify('ibmcloud is subnetc sn-1 --vpc v1', ctx).verdict).toMatchObject({ kind: 'card', deletes: false });
  });
});

describe('an answer that is not the resource asked for is a hard stop, never "none found"', () => {
  it('an object listing or lock setting with an unexpected shape stops a bucket delete', async () => {
    const NO_LOCK = failed('ObjectLockConfigurationNotFoundError');
    answers({ 'ibmcloud cos objects --bucket b1 --max-items 1 --output json': ok('{}'), 'ibmcloud cos object-lock-configuration-get --bucket b1 --output json': NO_LOCK });
    let [t] = await check(['ibmcloud cos bucket-delete --bucket b1']);
    expect(stops(t)).toMatch(/could not read the objects/);
    answers({ 'ibmcloud cos objects --bucket b1 --max-items 1 --output json': ok(JSON.stringify({ Name: 'b1' })), 'ibmcloud cos object-lock-configuration-get --bucket b1 --output json': ok('{}') });
    [t] = await check(['ibmcloud cos bucket-delete --bucket b1']);
    expect(stops(t)).toMatch(/could not read the Object Lock/);
  });

  it('a subnet, floating IP or cluster answer with no id or name stops the delete', async () => {
    answers({ 'ibmcloud is subnet sn-1 --output json': ok('{}'), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok('[]') });
    expect(stops((await check(['ibmcloud is subnet-delete sn-1']))[0])).toMatch(/could not read the subnet/);
    answers({ 'ibmcloud is floating-ip f1 --output json': ok('{}') });
    expect(stops((await check(['ibmcloud is floating-ip-release f1']))[0])).toMatch(/could not read the floating IP/);
    answers({ 'ibmcloud oc cluster get --cluster c1 --output json': ok('{}') });
    expect(stops((await check(['ibmcloud oc cluster rm -c c1']))[0])).toMatch(/could not read the cluster/);
  });
});
