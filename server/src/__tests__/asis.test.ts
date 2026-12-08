// Task 21 (plan 8): the as-is SDD. Everything drawn and written comes from what the commands returned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASIS_COMMANDS, collectAsIs, rgRegionLines, type AsIsInventory, type AsIsScope } from '../asis/collect.js';
import { asIsDocModel } from '../asis/document.js';
import { asIsScene } from '../asis/scene.js';
import { asIsSlug, writeAsIsTool } from '../tools/asIs.js';
import { renderHtml } from '../docs/html.js';
import { sceneToMxfile } from '../docs/diagram/mxfile.js';
import { sceneToSvg } from '../docs/diagram/svg.js';
import { defaultIcons } from '../docs/icons.js';
import { sectionsOf } from '../docs/model.js';
import type { CliSession } from '../command/cliSession.js';
import { runClassified, type RunResult } from '../command/runner.js';
import type { SSEEvent } from '../model/sse-types.js';
import { toAnthropicTools } from '../tools/registry.js';
import { createRecorder } from '../changes/recorder.js';
import { redactor, toolRunner } from '../model/toolResult.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import type { ToolContext } from '../tools/types.js';

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);

const VPC: AsIsScope = { kind: 'vpc', id: 'r010-aaaa', region: 'eu-de' };
const J = {
  vpc: { id: 'r010-aaaa', name: 'prod-vpc', status: 'available', resource_group: { name: 'prod-rg' } },
  subnets: [
    { id: 's1', name: 'sub-a', zone: { name: 'eu-de-1' }, ipv4_cidr_block: '10.0.0.0/24', vpc: { id: 'r010-aaaa' }, public_gateway: { id: 'pg1' } },
    { id: 's2', name: 'sub-b', zone: { name: 'eu-de-2' }, ipv4_cidr_block: '10.0.1.0/24', vpc: { id: 'r010-aaaa' } },
  ],
  instances: [
    { id: 'i1', name: 'web-1', status: 'running', profile: { name: 'bx2-2x8' }, zone: { name: 'eu-de-1' }, vpc: { id: 'r010-aaaa' }, primary_network_interface: { subnet: { id: 's1' }, primary_ip: { address: '10.0.0.4' } } },
    { id: 'i2', name: 'web-2', status: 'stopped', profile: { name: 'bx2-2x8' }, zone: { name: 'eu-de-2' }, vpc: { id: 'r010-aaaa' }, primary_network_interface: { subnet: { id: 's2' }, primary_ip: { address: '10.0.1.4' } } },
  ],
  gateways: [
    { id: 'pg1', name: 'pgw-mine', zone: { name: 'eu-de-1' }, vpc: { id: 'r010-aaaa' } },
    { id: 'pg9', name: 'pgw-other-vpc', zone: { name: 'eu-de-1' }, vpc: { id: 'r010-zzzz' } },
  ],
  groups: [{ id: 'sg1', name: 'sg-web', vpc: { id: 'r010-aaaa' }, rules: [{}, {}] }],
  lbs: [
    { id: 'lb1', name: 'lb-mine', is_public: true, subnets: [{ id: 's1' }] },
    { id: 'lb9', name: 'lb-other-vpc', is_public: true, subnets: [{ id: 'sX' }] },
  ],
  vpns: [
    { id: 'v1', name: 'vpn-mine', subnet: { id: 's2' }, mode: 'route' },
    { id: 'v9', name: 'vpn-other-vpc', subnet: { id: 'sX' }, mode: 'policy' },
  ],
  endpoints: [{ id: 'e1', name: 'ep-cos', vpc: { id: 'r010-aaaa' } }],
};
const ANSWERS: Record<string, unknown> = {
  'ibmcloud is vpc r010-aaaa --output json': J.vpc,
  'ibmcloud is subnets --vpc r010-aaaa --all-resource-groups --output json': J.subnets,
  'ibmcloud is instances --vpc r010-aaaa --all-resource-groups --output json': J.instances,
  'ibmcloud is public-gateways --all-resource-groups --output json': J.gateways,
  'ibmcloud is security-groups --vpc r010-aaaa --all-resource-groups --output json': J.groups,
  'ibmcloud is load-balancers --all-resource-groups --output json': J.lbs,
  'ibmcloud is vpn-gateways --all-resource-groups --output json': J.vpns,
  'ibmcloud is endpoint-gateways --vpc r010-aaaa --all-resource-groups --output json': J.endpoints,
};
type Runner = Parameters<typeof collectAsIs>[1];
const answering = (fail: string[] = [], answers: Record<string, unknown> = ANSWERS): Runner => async (line) => {
  if (fail.some((f) => line.includes(f))) return { ok: false, reason: 'exit 1: not authorised' };
  if (line.startsWith('ibmcloud target')) return { ok: true };
  if (!(line in answers)) return { ok: false, reason: 'unexpected line' };
  return { ok: true, json: answers[line] };
};

/** A resource-group runner: `regions` are listed; a region in `bad` fails at `ibmcloud is vpcs`. Tracks the targeted region. */
function rgRunner(regions: string[], bad: string[] = [], seen: string[] = []): Runner {
  let at = '';
  return async (l) => {
    seen.push(l);
    if (l.includes('service-instances')) return { ok: true, json: [{ name: 'my-cos', guid: 'g1', crn: 'crn:v1:bluemix:public:cloud-object-storage:global:a/x:g1::', state: 'active', region_id: 'global' }] };
    if (l.includes('is regions')) return { ok: true, json: regions.map((name) => ({ name, status: 'available' })) };
    if (l.startsWith('ibmcloud target -r ')) {
      at = l.slice('ibmcloud target -r '.length);
      return { ok: true };
    }
    if (l.includes('is vpcs')) return bad.includes(at) ? { ok: false, reason: 'exit 1: timeout' } : { ok: true, json: [{ id: `r-${at}`, name: `vpc-${at}`, status: 'available', crn: `crn:v1:bluemix:public:is:${at}:a/x::vpc:r-${at}` }] };
    return { ok: false, reason: 'unexpected line' };
  };
}

const labels = (inv: AsIsInventory, kind: 'node' | 'group') => asIsScene(inv).boxes.filter((b) => b.kind === kind).map((b) => b.label);

describe('the commands', () => {
  it('only reads, with flags the CLI has (public gateways, load balancers and VPN gateways have no --vpc)', () => {
    const lines = ASIS_COMMANDS(VPC);
    expect(lines[0]).toBe('ibmcloud target -r eu-de');
    expect(lines).toContain('ibmcloud is vpc r010-aaaa --output json');
    for (const l of lines) expect(l).not.toMatch(/(public-gateways|load-balancers|vpn-gateways).*--vpc/);
    expect(lines.filter((l) => /^ibmcloud is (subnets|instances|security-groups|endpoint-gateways) /.test(l)).every((l) => l.includes('--vpc r010-aaaa'))).toBe(true);
    expect(ASIS_COMMANDS({ kind: 'resource_group', name: 'prod-rg' })).toEqual([
      'ibmcloud resource service-instances -g prod-rg --output json',
      'ibmcloud is regions --output json',
    ]);
    expect(rgRegionLines('prod-rg', 'us-south')).toEqual(['ibmcloud target -r us-south', 'ibmcloud is vpcs --resource-group-name prod-rg --output json']);
    expect(ASIS_COMMANDS({ kind: 'cluster', name: 'example-prod-eude' })).toEqual([
      'ibmcloud oc cluster get -c example-prod-eude --output json',
      'ibmcloud oc worker ls -c example-prod-eude --output json',
      'ibmcloud oc worker-pool ls -c example-prod-eude --output json',
      'ibmcloud oc cluster config -c example-prod-eude',
      'oc get nodes -o json',
      'oc get vm -A -o json',
    ]);
  });
});

describe('the diagram', () => {
  it('the diagram holds exactly the subnets and servers the commands returned', async () => {
    const { inventory } = await collectAsIs(VPC, answering());
    const nodes = labels(inventory, 'node');
    const groups = labels(inventory, 'group');
    for (const s of ['sub-a', 'sub-b']) expect(groups.some((g) => g.includes(s))).toBe(true);
    expect(nodes.filter((n) => n.startsWith('web-')).sort()).toEqual(['web-1', 'web-2']);
    expect(groups.filter((g) => /^Subnet /.test(g))).toHaveLength(2);
    // Resources of other VPCs came back from the unfiltered lists and are not drawn.
    expect(nodes).toContain('pgw-mine');
    expect(nodes).toContain('lb-mine');
    expect(nodes).toContain('vpn-mine');
    for (const n of ['pgw-other-vpc', 'lb-other-vpc', 'vpn-other-vpc']) expect(nodes).not.toContain(n);
    // Nothing else: every label comes from the fixtures or the fixed frame.
    const allowed = new Set(['web-1', 'web-2', 'pgw-mine', 'lb-mine', 'vpn-mine', 'sg-web', 'ep-cos']);
    expect(nodes.filter((n) => !allowed.has(n))).toEqual([]);
    expect(JSON.stringify(inventory.subnets.map((s) => s.cidr).sort())).toBe('["10.0.0.0/24","10.0.1.0/24"]');
  });

  it('a failed command is listed under Not checked and drawn as nothing', async () => {
    const r = await collectAsIs(VPC, answering(['is instances']));
    expect(r.unchecked.map((u) => u.scope)).toEqual(['servers']);
    expect(r.unchecked[0].reason).toContain('not authorised');
    expect(r.inventory.instances).toEqual([]);
    expect(labels(r.inventory, 'node').filter((n) => n.startsWith('web-'))).toEqual([]);
    const m = asIsDocModel(r.inventory, r.ran, r.unchecked);
    const html = renderHtml(m);
    expect(html).toMatch(/Not checked[\s\S]*servers[\s\S]*not authorised/);
    expect(html).not.toContain('web-1');
  });

  it('a list that is shaped wrong is Not checked, not drawn', async () => {
    const r = await collectAsIs(VPC, answering([], { ...ANSWERS, 'ibmcloud is instances --vpc r010-aaaa --all-resource-groups --output json': { oops: 1 } }));
    expect(r.unchecked.map((u) => u.scope)).toEqual(['servers']);
    expect(r.inventory.instances).toEqual([]);
  });

  it('load balancers and VPN gateways need the subnet list to be matched to the VPC; without it they are Not checked, not guessed', async () => {
    const r = await collectAsIs(VPC, answering(['is subnets']));
    const scopes = r.unchecked.map((u) => u.scope);
    expect(scopes).toEqual(expect.arrayContaining(['subnets', 'load balancers', 'VPN gateways']));
    expect(r.inventory.loadBalancers).toEqual([]);
    expect(r.inventory.vpnGateways).toEqual([]);
  });

  it('when the region cannot be set nothing else runs', async () => {
    const seen: string[] = [];
    const r = await collectAsIs(VPC, async (l) => {
      seen.push(l);
      return { ok: false, reason: 'no such region' };
    });
    expect(seen).toEqual(['ibmcloud target -r eu-de']);
    expect(r.ran).toEqual(['ibmcloud target -r eu-de']);
    expect(r.unchecked.length).toBeGreaterThan(1);
    expect(r.unchecked.some((u) => /not run/i.test(u.reason))).toBe(true);
    expect(r.inventory.subnets).toEqual([]);
  });

  it('a cluster whose sign-in failed does not read nodes from some other cluster', async () => {
    const seen: string[] = [];
    const r = await collectAsIs({ kind: 'cluster', name: 'c1' }, async (l) => {
      seen.push(l);
      if (l.includes('cluster config')) return { ok: false, reason: 'exit 1' };
      if (l.startsWith('oc ')) return { ok: true, json: { items: [{ metadata: { name: 'stale-node' } }] } };
      if (l.includes('cluster get')) return { ok: true, json: { name: 'c1', id: 'abc', state: 'normal', masterKubeVersion: '4.18.3_1500_openshift', provider: 'vpc-gen2' } };
      return { ok: true, json: [] };
    });
    expect(seen.some((l) => l.startsWith('oc '))).toBe(false);
    expect(r.inventory.nodes).toEqual([]);
    expect(r.unchecked.map((u) => u.scope)).toEqual(expect.arrayContaining(['cluster sign-in', 'nodes', 'virtual machines']));
    expect(JSON.stringify(asIsScene(r.inventory).boxes)).not.toContain('stale-node');
  });

  it('draws a cluster and a resource group from what was read', async () => {
    const c = await collectAsIs({ kind: 'cluster', name: 'c1' }, async (l) => {
      if (l.includes('cluster get')) return { ok: true, json: { name: 'c1', id: 'abc', state: 'normal', masterKubeVersion: '4.18.3', provider: 'vpc-gen2' } };
      if (l.includes('worker ls')) return { ok: true, json: [{ id: 'w1', state: 'normal', poolName: 'default', flavor: 'bx2.16x64', location: 'eu-de-1', networkInterfaces: [{ ipAddress: '10.0.0.9' }] }] };
      if (l.includes('worker-pool')) return { ok: true, json: [{ poolName: 'default', flavor: 'bx2.16x64', zones: [{ id: 'eu-de-1', workerCount: 1 }] }] };
      if (l.includes('cluster config')) return { ok: true };
      if (l.includes('get nodes')) return { ok: true, json: { items: [{ metadata: { name: 'n1', labels: { 'node-role.kubernetes.io/worker': '' } }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }] } };
      return { ok: true, json: { items: [{ metadata: { name: 'vm-a', namespace: 'apps' }, status: { printableStatus: 'Running' } }] } };
    });
    expect(c.unchecked).toEqual([]);
    const cl = labels(c.inventory, 'node').concat(labels(c.inventory, 'group')).join('|');
    expect(cl).toContain('c1');
    expect(cl).toContain('default');
    expect(cl).toContain('vm-a');
    const g = await collectAsIs({ kind: 'resource_group', name: 'rg1' }, rgRunner(['eu-de']));
    const gl = labels(g.inventory, 'node');
    expect(gl.sort()).toEqual(['my-cos', 'vpc-eu-de']);
  });
});

describe('the document', () => {
  it('the document lists each command that ran', async () => {
    const r = await collectAsIs(VPC, answering(['is instances']));
    const m = asIsDocModel(r.inventory, r.ran, r.unchecked);
    expect(sectionsOf(m)).toEqual(['Overview', 'Diagram', 'Inventory', 'Commands run', 'Not checked']);
    const html = renderHtml(m);
    for (const line of r.ran) expect(html).toContain(line.replace(/&/g, '&amp;'));
    expect(r.ran).toEqual(ASIS_COMMANDS(VPC));
    expect(m.blocks.some((b) => b.t === 'diagram')).toBe(true);
  });

  it('says so when everything was checked', async () => {
    const r = await collectAsIs(VPC, answering());
    expect(renderHtml(asIsDocModel(r.inventory, r.ran, r.unchecked))).toMatch(/Not checked<\/h2>\s*<p>Nothing/);
  });

  it('text from the commands is escaped in the page, the diagram and the draw.io file', async () => {
    const evil = '<script>alert(1)</script>';
    const r = await collectAsIs(VPC, answering([], { ...ANSWERS, 'ibmcloud is instances --vpc r010-aaaa --all-resource-groups --output json': [{ ...J.instances[0], name: evil }] }));
    const html = renderHtml(asIsDocModel(r.inventory, r.ran, r.unchecked));
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
    const scene = asIsScene(r.inventory);
    expect(sceneToSvg(scene, defaultIcons())).not.toContain('<script');
    expect(sceneToMxfile(scene, defaultIcons())).not.toContain('<script');
  });
});


describe('grounding after review', () => {
  it('the Overview gives a count only for lists that were read', async () => {
    const r = await collectAsIs(VPC, answering(['is subnets', 'is instances']));
    const html = renderHtml(asIsDocModel(r.inventory, r.ran, r.unchecked));
    const overview = html.slice(html.indexOf('Overview'), html.indexOf('Diagram'));
    expect(overview).not.toMatch(/0 subnets|0 servers/);
    expect(overview).toMatch(/subnets: not checked/);
    expect(overview).toMatch(/servers: not checked/);
    expect(overview).toMatch(/2 security groups|1 security group/);
    const rg = await collectAsIs({ kind: 'resource_group', name: 'rg1' }, async () => ({ ok: false, reason: 'exit 1' }));
    const rgo = renderHtml(asIsDocModel(rg.inventory, rg.ran, rg.unchecked));
    expect(rgo.slice(rgo.indexOf('Overview'), rgo.indexOf('Diagram'))).not.toMatch(/0 VPCs|0 service instances/);
  });

  it('when the VPC cannot be read (wrong region) nothing after it runs and every list is Not checked', async () => {
    const seen: string[] = [];
    const r = await collectAsIs(VPC, async (l) => {
      seen.push(l);
      return l.startsWith('ibmcloud is vpc ') ? { ok: false, reason: 'exit 1: not found' } : { ok: true, json: [] };
    });
    expect(seen).toEqual(['ibmcloud target -r eu-de', 'ibmcloud is vpc r010-aaaa --output json']);
    const scopes = r.unchecked.map((u) => u.scope);
    for (const x of ['VPC', 'subnets', 'servers', 'public gateways', 'security groups', 'load balancers', 'VPN gateways', 'endpoint gateways']) expect(scopes).toContain(x);
    expect(r.unchecked.find((u) => u.scope === 'public gateways')?.reason).toMatch(/not run/);
  });

  it('a VPC answer for a different VPC is not accepted', async () => {
    const r = await collectAsIs(VPC, answering([], { ...ANSWERS, 'ibmcloud is vpc r010-aaaa --output json': { id: 'r010-other', name: 'other' } }));
    expect(r.unchecked.map((u) => u.scope)).toContain('VPC');
    expect(r.inventory.vpc).toBeUndefined();
  });

  it('a resource group is read in every region that is listed, one at a time; a region that fails is Not checked and named', async () => {
    const seen: string[] = [];
    const r = await collectAsIs({ kind: 'resource_group', name: 'rg1' }, rgRunner(['eu-de', 'us-south', 'jp-tok'], ['us-south'], seen));
    expect(seen).toEqual([
      'ibmcloud resource service-instances -g rg1 --output json',
      'ibmcloud is regions --output json',
      'ibmcloud target -r eu-de', 'ibmcloud is vpcs --resource-group-name rg1 --output json',
      'ibmcloud target -r us-south', 'ibmcloud is vpcs --resource-group-name rg1 --output json',
      'ibmcloud target -r jp-tok', 'ibmcloud is vpcs --resource-group-name rg1 --output json',
    ]);
    expect(r.inventory.vpcs.map((v) => v.name).sort()).toEqual(['vpc-eu-de', 'vpc-jp-tok']);
    expect(r.unchecked.map((u) => u.scope)).toEqual(['VPCs in us-south']);
    const html = renderHtml(asIsDocModel(r.inventory, r.ran, r.unchecked));
    expect(html).toMatch(/regions[^<]*eu-de[^<]*jp-tok/);
    expect(html.slice(html.indexOf('Overview'), html.indexOf('Diagram'))).toContain('us-south');
  });

  it('a resource group whose region list failed does not guess a region', async () => {
    const seen: string[] = [];
    const r = await collectAsIs({ kind: 'resource_group', name: 'rg1' }, async (l) => {
      seen.push(l);
      return l.includes('is regions') ? { ok: false, reason: 'exit 1' } : { ok: true, json: [] };
    });
    expect(seen.some((l) => l.includes('is vpcs'))).toBe(false);
    expect(r.unchecked.map((u) => u.scope)).toEqual(expect.arrayContaining(['regions', 'VPCs']));
  });

  it('strips NUL and bidi controls from names in the page and the diagram', async () => {
    const r = await collectAsIs(VPC, answering([], { ...ANSWERS, 'ibmcloud is instances --vpc r010-aaaa --all-resource-groups --output json': [{ ...J.instances[0], name: 'ab\u0000c\u202Ed\u200Be' }] }));
    const html = renderHtml(asIsDocModel(r.inventory, r.ran, r.unchecked));
    const drawio = sceneToMxfile(asIsScene(r.inventory), defaultIcons());
    for (const t of [html, drawio]) expect(t).not.toMatch(/[\u0000\u202A-\u202E\u2066-\u2069\u200B-\u200F]/);
    expect(html).toContain('abcde');
  });

  it('the same id twice is one resource', async () => {
    const r = await collectAsIs(VPC, answering([], { ...ANSWERS, 'ibmcloud is subnets --vpc r010-aaaa --all-resource-groups --output json': [J.subnets[0], J.subnets[0]] }));
    expect(r.inventory.subnets).toHaveLength(1);
  });
});

describe('the file name', () => {
  it.each([
    ['prod-vpc', 'prod-vpc'],
    ['My VPC  Name', 'my-vpc-name'],
    ['A/B\\C', 'a-b-c'],
    ['../../etc/passwd', 'etc-passwd'],
    ['v1.2.3', 'v1-2-3'],
    ['Zürich-ÅÖ', 'zurich-ao'],
    ['日本語', 'unnamed'],
    ['  --  ', 'unnamed'],
    ['', 'unnamed'],
  ])('%j becomes %j', (name, slug) => {
    expect(asIsSlug(name)).toBe(slug);
  });
  it('a very long name is cut and still ends in a letter or digit', () => {
    const s = asIsSlug(`${'a'.repeat(39)} ${'b'.repeat(100)}`);
    expect(s.length).toBeLessThanOrEqual(40);
    expect(s).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
  });
});

describe('write_as_is_document', () => {
  let root: string;
  let session: CliSession;
  const KEY = 'fake-model-key-0123456789';
  const ok = (stdout: string, over: Partial<RunResult> = {}): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false, removed: [], ...over });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-asis-'));
    session = { workDir: path.join(root, 'work', 'conv-1234'), appHome: root, sessionHome: path.join(root, 'sessions', 'conv-1234') } as unknown as CliSession;
    fs.mkdirSync(session.workDir, { recursive: true });
    run.mockReset();
    run.mockImplementation(async (c) => {
      const line = c.line;
      if (line in ANSWERS) return ok(JSON.stringify(ANSWERS[line]).replace('web-1', `web-1 ${KEY}`));
      return ok('');
    });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const tool = () => writeAsIsTool({ session: () => session, named: () => [], iamToken: async () => 'fake-iam-token', exact: [KEY] });
  const ctx = (events: SSEEvent[] = []): ToolContext => ({ client: {} as never, apiKey: '', signal: new AbortController().signal, emit: (e) => events.push(e), conversationId: 'conv-1234' });

  it('is named write_as_is_document, is not strict and checks its input', () => {
    const t = tool();
    expect(t.name).toBe('write_as_is_document');
    expect(toAnthropicTools([t])[0].strict).toBe(false);
    expect(t.input.safeParse({ scope: VPC }).success).toBe(true);
    expect(t.input.safeParse({ scope: { kind: 'cluster', name: 'c1' } }).success).toBe(true);
    for (const bad of [
      { kind: 'vpc', id: 'r010; rm -rf /', region: 'eu-de' },
      { kind: 'vpc', id: 'r010-aaaa', region: 'eu de' },
      { kind: 'cluster', name: '$(id)' },
      { kind: 'cluster', name: '-c' },
      { kind: 'resource_group', name: 'a b' },
      { kind: 'other', name: 'x' },
    ]) expect(t.input.safeParse({ scope: bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it('runs every line through the same reads path, writes three files and announces them', async () => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctx(events), { scope: VPC });
    expect(run).toHaveBeenCalledTimes(ASIS_COMMANDS(VPC).length);
    for (const [c, s, opts] of run.mock.calls) {
      expect(c.verdict.kind).toBe('read');
      expect(s).toBe(session);
      expect(opts.approved).toBe(false);
      expect(opts.exact).toEqual([KEY]);
    }
    const ev = events.find((e) => e.event === 'local_document');
    expect(ev).toBeDefined();
    const d = (ev as Extract<SSEEvent, { event: 'local_document' }>).data;
    expect(d.kind).toBe('as-is');
    expect(d.files).toEqual({
      html: '/api/work/conv-1234/as-is-vpc-prod-vpc-v1.html',
      docx: '/api/work/conv-1234/as-is-vpc-prod-vpc-v1.docx',
      drawio: '/api/work/conv-1234/as-is-vpc-prod-vpc-v1.drawio',
    });
    for (const f of Object.values(d.files)) expect(fs.existsSync(path.join(session.workDir, path.basename(f)))).toBe(true);
    // The output check ran before anything was drawn.
    for (const f of fs.readdirSync(session.workDir)) {
      if (f.endsWith('.html') || f.endsWith('.drawio')) expect(fs.readFileSync(path.join(session.workDir, f), 'utf8')).not.toContain(KEY);
    }
    expect(fs.readFileSync(path.join(session.workDir, 'as-is-vpc-prod-vpc-v1.docx')).subarray(0, 2).toString()).toBe('PK');
    expect(JSON.stringify(r.data)).not.toContain(KEY);
    expect(r.data).toMatchObject({ status: 'written', unchecked: [] });
  });

  it('the version goes up by one for the same name in the same conversation', async () => {
    const events: SSEEvent[] = [];
    await tool().run(ctx(events), { scope: VPC });
    await tool().run(ctx(events), { scope: VPC });
    const docs = events.filter((e) => e.event === 'local_document') as Extract<SSEEvent, { event: 'local_document' }>[];
    expect(docs[1].data.files.html).toBe('/api/work/conv-1234/as-is-vpc-prod-vpc-v2.html');
    expect(fs.readdirSync(session.workDir).filter((f) => f.startsWith('as-is-vpc'))).toHaveLength(6);
  });

  it('a failed command is reported to the model and the document says so', async () => {
    run.mockImplementation(async (c) => (c.line.includes('is instances') ? ok('', { exitCode: 1, stderr: 'no access' }) : ok(JSON.stringify(ANSWERS[c.line] ?? ''))));
    const r = await tool().run(ctx(), { scope: VPC });
    expect((r.data as { unchecked: { scope: string }[] }).unchecked.map((u) => u.scope)).toContain('servers');
    expect(r.unchecked.map((u) => u.scope)).toContain('servers');
    expect(fs.readFileSync(path.join(session.workDir, 'as-is-vpc-prod-vpc-v1.html'), 'utf8')).not.toContain('web-1');
  });


  it('two calls at once for different regions do not switch each other\'s region', async () => {
    const order: string[] = [];
    run.mockImplementation(async (c) => {
      order.push(c.line);
      await new Promise((r) => setTimeout(r, 2));
      if (c.line.startsWith('ibmcloud is vpc r010-')) return ok(JSON.stringify({ id: c.line.split(' ')[3], name: 'n' }));
      return ok(c.line.includes('--output json') ? '[]' : '');
    });
    const a = { kind: 'vpc', id: 'r010-aaaa', region: 'us-south' } as const;
    const b = { kind: 'vpc', id: 'r010-bbbb', region: 'eu-de' } as const;
    await Promise.all([tool().run(ctx(), { scope: a }), tool().run(ctx(), { scope: b })]);
    const first = order.findIndex((l) => l === 'ibmcloud target -r eu-de');
    const second = order.findIndex((l) => l === 'ibmcloud target -r us-south');
    const [lo, hi] = [Math.min(first, second), Math.max(first, second)];
    // Everything between the two target lines belongs to the first call.
    const mid = order.slice(lo + 1, hi);
    const owner = order[lo] === 'ibmcloud target -r us-south' ? 'r010-aaaa' : 'r010-bbbb';
    expect(mid.filter((l) => l.includes('--vpc ') || l.startsWith('ibmcloud is vpc ')).every((l) => l.includes(owner))).toBe(true);
    expect(mid.length).toBe(ASIS_COMMANDS(a).length - 1);
  });

  it('two calls at once for the same scope both succeed, as v1 and v2', async () => {
    const events: SSEEvent[] = [];
    const rs = await Promise.all([tool().run(ctx(events), { scope: VPC }), tool().run(ctx(events), { scope: VPC })]);
    expect(rs.every((r) => (r.data as { status: string }).status === 'written')).toBe(true);
    expect(fs.readdirSync(session.workDir).filter((f) => f.endsWith('.html')).sort()).toEqual(['as-is-vpc-prod-vpc-v1.html', 'as-is-vpc-prod-vpc-v2.html']);
  });

  it('two names with the same slug get different file names; the same scope keeps its name', async () => {
    const named = (name: string) => async (c: { line: string }) => {
      const line = c.line.replace('r010-zzzz', 'r010-aaaa');
      const id = c.line.includes('r010-zzzz') ? 'r010-zzzz' : 'r010-aaaa';
      return ok(line in ANSWERS ? JSON.stringify(line.startsWith('ibmcloud is vpc ') ? { ...J.vpc, id, name } : ANSWERS[line]) : '');
    };
    const events: SSEEvent[] = [];
    run.mockImplementation(named('prod.vpc') as never);
    await tool().run(ctx(events), { scope: VPC });
    run.mockImplementation(named('prod-vpc') as never);
    await tool().run(ctx(events), { scope: { kind: 'vpc', id: 'r010-zzzz', region: 'eu-de' } });
    run.mockImplementation(named('prod.vpc') as never);
    await tool().run(ctx(events), { scope: VPC });
    const html = (events.filter((e) => e.event === 'local_document') as Extract<SSEEvent, { event: 'local_document' }>[]).map((e) => path.basename(e.data.files.html));
    expect(html[0]).toBe('as-is-vpc-prod-vpc-v1.html');
    expect(html[1]).toMatch(/^as-is-vpc-prod-vpc-[0-9a-f]{8}-v1\.html$/);
    expect(html[2]).toBe('as-is-vpc-prod-vpc-v2.html');
  });

  it('a link at the index name is never written through, and the tool still works', async () => {
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'UNTOUCHED');
    fs.symlinkSync(outside, path.join(session.workDir, 'as-is-index.json'));
    const events: SSEEvent[] = [];
    const r = await tool().run(ctx(events), { scope: VPC });
    expect((r.data as { status: string }).status).toBe('written');
    expect(fs.readFileSync(outside, 'utf8')).toBe('UNTOUCHED');
    expect(fs.lstatSync(path.join(session.workDir, 'as-is-index.json')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(session.workDir, 'as-is-vpc-prod-vpc-v1.html'))).toBe(true);
  });

  it('the index is written as a plain file, leaves no temp file, and is replaced not edited in place', async () => {
    await tool().run(ctx(), { scope: VPC });
    const idx = path.join(session.workDir, 'as-is-index.json');
    expect(fs.lstatSync(idx).isFile()).toBe(true);
    expect(fs.statSync(idx).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(session.workDir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });

  it('refuses outside a conversation', async () => {
    const r = await tool().run({ ...ctx(), conversationId: '' }, { scope: VPC });
    expect(r.data).toMatchObject({ status: 'refused' });
    expect(run).not.toHaveBeenCalled();
  });

  describe('records', () => {
    const withChanges = (store: Store): ToolContext => ({ ...ctx(), changes: { identity: async () => ({ iamId: 'IBMid-1', accountId: 'acc-1' }), store, secret: Buffer.alloc(32, 7), model: 'claude' } });

    it('writes a command record for every line and lists the lines for the tool_call record', async () => {
      const store = createMemoryStore();
      const r = await tool().run(withChanges(store), { scope: VPC });
      const cmds = (await store.listRecords('IBMid-1', {})).filter((x) => x.type === 'command').reverse();
      expect(cmds.map((x) => x.detail.command).sort()).toEqual([...ASIS_COMMANDS(VPC)].sort());
      expect(cmds[0].detail).toMatchObject({ exit_code: 0, conversation_id: 'conv-1234' });
      expect(JSON.stringify(cmds)).not.toContain('web-1');
      expect(r.commands?.map((x) => x.command)).toEqual(ASIS_COMMANDS(VPC));
    });

    it('a record that cannot be written does not stop the reads or the document', async () => {
      const store = { ...createMemoryStore(), appendRecord: vi.fn(async () => { throw new StoreUnavailable(); }) };
      const r = await tool().run(withChanges(store), { scope: VPC });
      expect(run).toHaveBeenCalledTimes(ASIS_COMMANDS(VPC).length);
      expect((r.data as { status: string }).status).toBe('written');
    });

    it('the tool_call record carries the commands', async () => {
      const store = createMemoryStore();
      const redact = redactor([]);
      const runner = toolRunner({ tools: [tool()], ctx: withChanges(store), push: () => undefined, redact, isAbort: () => false, record: createRecorder({ store, iamId: 'IBMid-1', model: 'claude', redact }) });
      await runner({ id: 'c1', name: 'write_as_is_document', input: { scope: VPC } });
      const rec = (await store.listRecords('IBMid-1', {})).find((x) => x.type === 'tool_call')!;
      expect((rec.detail.commands as { command: string }[]).map((x) => x.command)).toEqual(ASIS_COMMANDS(VPC));
      expect(rec.detail.calls).toEqual([]);
    });
  });
});
