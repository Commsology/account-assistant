import { describe, expect, it, vi } from 'vitest';
import { planOf, renderSdd, sddModel } from '../deploy/sdd.js';
import { SEC_ITEMS, type Adr, type Design } from '../deploy/design.js';
import { renderHtml } from '../docs/html.js';
import { anchorId, sectionsOf, type Block } from '../docs/model.js';
import { DeployService } from '../deploy/service.js';
import { deployTools } from '../tools/deploy.js';
import { createMemoryStore } from '../store/memory.js';
import type { Deployment } from '../deploy/types.js';
import type { Entry } from '../corpus/types.js';
import type { ToolContext } from '../tools/types.js';
import type { SSEEvent } from '../model/sse-types.js';

const entry = {
  id: 'cat-1', title: 'Three-tier <app>', type: 'deployable', deploys_with: 'projects', verification: 'plan-tested',
  source: { kind: 'catalog', url: 'https://api.example/offering', page_url: 'https://cloud.ibm.com/catalog/x' },
  flavors: [{ name: 'standard', label: 'Standard', version: '1.2.3', version_locator: 'l', inputs: [
    { name: 'prefix', type: 'string', default: null, required: true, description: '' },
    { name: 'db_password', type: 'password', default: null, required: false, description: '' },
  ] }],
} as unknown as Entry;

const design = (over: Partial<Design> = {}): Design => ({
  intent: 'Host the app',
  requirements: ['Must survive a zone loss'],
  settings_explained: [{ name: 'prefix', value: 'abc', why: 'Keeps names unique' }],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'built in' })),
  operations: ['Patch monthly'],
  decisions: ['Chose eu-de for latency'],
  ...over,
});

const adrOf = (n: number, parts: string[]): Adr => ({
  number: `ADR-${n}`, title: `Decision ${n}`, parts, chosen: 'Option A', why: 'Fits', alternatives: [{ option: 'Option B', reason: 'Costs more' }],
  trade_off: 'Less flexible', risks: [], basis: "the assistant's judgement", status: 'proposed',
});
/** A design with the roles, decisions and sizing the three tabs need. Every part is covered by ADR-1. */
const full = (over: Partial<Design> = {}, parts: string[] = ['ibm_is_vpc.main']): Design => design({
  components: parts.map((name) => ({ name, role: `${name} does its job` })),
  adrs: [adrOf(1, parts)],
  sizing: [{ assumption: 'Sizing', part: parts[0], value: '3', basis: 'assumption, not measured', why: 'Three zones', adr: 'ADR-1', price_line: 'Monthly estimate' }],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'built in', adr: 'ADR-1' })),
  ...over,
});
const tabsOf = (bs: Block[]) => bs.filter((b): b is Extract<Block, { t: 'tab' }> => b.t === 'tab').map((b) => b.id);
const panel = (bs: Block[], id: string): Block[] => {
  const rest = bs.slice(bs.findIndex((b) => b.t === 'tab' && b.id === id) + 1);
  const j = rest.findIndex((b) => b.t === 'tab');
  return j < 0 ? rest : rest.slice(0, j);
};
const tables = (bs: Block[]) => bs.filter((b): b is Extract<Block, { t: 'table' }> => b.t === 'table');
const costTable = (bs: Block[]) => tables(panel(bs, 'cost')).find((t) => t.head.includes('Decision') && !t.head.includes('Assumption'))!;

const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app',
  region: 'eu-de', resource_group: 'rg', inputs: { prefix: 'abc', db_password: 'hunter2' }, state: 'validated',
  config_version: 4,
  preview: { add: 3, update: 0, destroy: 0, resources: ['ibm_is_vpc.main'], monthly_cost: '12.5', currency: 'USD',
    compliance: { passed: 9, failed: 0, skipped: 1 }, validated_at: 't', validated_version: 4 },
  sdd: [{ version: 1, config_version: 4, written: 't', design: design() }],
  ...over,
});

const HEADINGS = ['Intent and requirements', 'The chosen package', 'Settings', 'What will be created', 'Architecture diagram', 'Cost estimate',
  'Compliance scan result', 'Security and operations', 'Day-2 operations', 'Decisions I made for you'];

describe('renderSdd', () => {
  it('has every section heading, in order', () => {
    const html = renderSdd(dep(), 1, entry);
    let at = -1;
    for (const h of HEADINGS) {
      const i = html.indexOf(`<h2>${h}</h2>`);
      expect(i, h).toBeGreaterThan(at);
      at = i;
    }
  });
  it('escapes all model text and entry text', () => {
    const html = renderSdd(dep({ sdd: [{ version: 1, config_version: 4, written: 't', design: design({ intent: '<script>alert(1)</script>', decisions: ['<img src=x onerror=y>'] }) }] }), 1, entry);
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html.match(/<img/g)).toHaveLength(1);
    expect(html).toContain('<img alt="Planned architecture of My app');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('Three-tier &lt;app&gt;');
  });
  it('cites the entry, flavor, version, verification and the live catalog link', () => {
    const html = renderSdd(dep(), 1, entry);
    for (const s of ['cat-1', 'Standard', '1.2.3', 'plan-tested']) expect(html).toContain(s);
    expect(html).toContain('href="https://cloud.ibm.com/catalog/x"');
  });
  it('shows the built-for-real label when a mark exists', () => {
    const html = renderSdd(dep(), 1, entry, [{ entry_id: 'cat-1', date: '2026-11-05', deployment_id: 'x' }]);
    expect(html).toContain('built for real on 2026-11-05');
  });
  it('falls back to source.url when there is no page_url', () => {
    const e = { ...entry, source: { kind: 'catalog', url: 'https://api.example/offering' } } as unknown as Entry;
    expect(renderSdd(dep(), 1, e)).toContain('href="https://api.example/offering"');
  });
  it('shows password inputs as [held], never the value', () => {
    const html = renderSdd(dep(), 1, entry);
    expect(html).toContain('[held]');
    expect(html).not.toContain('hunter2');
  });
  it('says "not reported by IBM Cloud" when cost or compliance is missing', () => {
    const d = dep();
    const html = renderSdd({ ...d, preview: { ...d.preview!, monthly_cost: undefined, compliance: undefined } }, 1, entry);
    expect(html.match(/not reported by IBM Cloud/g)?.length).toBe(2);
    expect(renderSdd(dep({ preview: undefined }), 1, entry).match(/not reported by IBM Cloud/g)!.length).toBeGreaterThanOrEqual(2);
  });
  it('marks the cost as IBM\'s starting estimate and has no script or external resource', () => {
    const html = renderSdd(dep(), 1, entry);
    expect(html).toContain("IBM's starting estimate");
    expect(html).toContain('12.5');
    expect(html).not.toMatch(/<script|<link|@import|url\(/i);
    expect(html.match(/src=/g)).toHaveLength(1);
    expect(html).toContain('src="data:image/svg+xml;base64,');
  });
  it('draws the plan with a caption that says zones are not shown, and a text equivalent', () => {
    const html = renderSdd(dep(), 1, entry);
    expect(html).toContain('Planned architecture. Zones are not shown because the plan does not set them.');
    expect(html).toContain('Text equivalent of the diagram');
  });
  it('throws for a version that does not exist', () => {
    expect(() => renderSdd(dep(), 9, entry)).toThrow();
  });
});

function setup(d: Deployment | undefined, refresh?: (id: string) => Promise<Deployment>) {
  const store = createMemoryStore();
  const svc = new DeployService({ appAccount: 'a', 
    projects: { getConfig: vi.fn() } as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' },
    store, corpus: { ready: async () => undefined, get: () => entry },
  });
  if (d) void store.putDeployment(d);
  if (refresh) svc.refresh = (_i, id) => refresh(id);
  const events: SSEEvent[] = [];
  const ctx = { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: (e: SSEEvent) => events.push(e),
    changes: { identity: async () => ({ iamId: 'u1', accountId: 'a' }) } } as unknown as ToolContext;
  const tool = deployTools(svc, { passwordInputs: async () => [] }).find((t) => t.name === 'write_design')!;
  return { tool, ctx, store, events, svc };
}
const run = (s: ReturnType<typeof setup>, design_: unknown, id = 'd-1') => s.tool.run(s.ctx, s.tool.input.parse({ deployment_id: id, design: design_ }));

describe('write_design', () => {
  it('stores a new version with the config version, returns only the version and emits a document event', async () => {
    const s = setup(dep({ sdd: undefined, state: 'validation_failed' }));
    const r = await run(s, full());
    expect(r.data).toEqual({ sdd_version: 1 });
    const saved = await s.store.getDeployment('u1', 'd-1');
    expect(saved?.sdd?.[0]).toMatchObject({ version: 1, config_version: 4 });
    expect(s.events).toEqual([{ event: 'document', data: { deployment_id: 'd-1', kind: 'sdd', version: 1, title: 'Design for My app' } }]);
    const r2 = await run(s, full());
    expect(r2.data).toEqual({ sdd_version: 2 });
  });
  it.each(['planning', 'validating', 'deploying', 'deployed'] as const)('refuses in state %s', async (state) => {
    const s = setup(dep({ state }));
    const r = await run(s, full());
    expect(r.data).toMatchObject({ refused: true });
    expect(s.events).toEqual([]);
  });
  it('refuses when a security item is missing', async () => {
    const s = setup(dep());
    const r = await run(s, full({ security_ops: full().security_ops.slice(1) }));
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringContaining('logging') });
  });
  it('refuses a left-out item without a note', async () => {
    const s = setup(dep());
    const ops = full().security_ops.map((o, i) => (i === 2 ? { ...o, provided: 'left out' as const, note: '  ' } : o));
    const r = await run(s, full({ security_ops: ops }));
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringContaining('activity tracker') });
  });
  it('accepts a left-out item with a note', async () => {
    const s = setup(dep());
    const ops = full().security_ops.map((o, i) => (i === 2 ? { ...o, provided: 'left out' as const, note: 'Account-level' } : o));
    expect((await run(s, full({ security_ops: ops }))).data).toEqual({ sdd_version: 2 });
  });
  it('refuses empty decisions', async () => {
    const s = setup(dep());
    expect((await run(s, full({ decisions: [] }))).data).toMatchObject({ refused: true });
  });
  it('says so for an unknown or another user\'s deployment', async () => {
    const s = setup(dep({ iam_id: 'other' }));
    expect((await run(s, full(), 'd-9')).data).toMatchObject({ refused: true, reason: 'No deployment d-9 was found.' });
  });
  it('refuses when deployments are not set up', async () => {
    const s = setup(dep());
    s.svc.configured = () => false;
    expect((await run(s, full())).data).toEqual({ refused: true, reason: 'Deployments are not set up on this server.' });
  });
});

const rovsSize = (line: string, n: number) => ({ assumption: line, part: n === 1 ? 'ROVS cluster my-rovs' : 'VPC vpc1', value: '3', basis: 'assumption, not measured' as const, why: 'w', adr: `ADR-${n}`, price_line: line });

describe('SDD for a ROVS cluster', () => {
  const rovsEntry = { ...entry, id: 'rovs:cluster', title: 'ROVS cluster', verification: 'documented', source: { kind: 'built-in' } } as unknown as Entry;
  const price = { worker_part: 6.4693, licence_part: 0.2965, per_worker_hour: 6.7658, workers: 3, per_hour: 20.3, per_month: 14819, currency: 'USD' as const };
  const cluster = (over: Partial<Deployment> = {}): Deployment => dep({
    id: 'd-2', entry_id: 'rovs:cluster', engine: 'cluster', name: 'My ROVS', preview: undefined,
    inputs: { zones: ['eu-de-1', 'eu-de-2'] },
    cluster: { vpc_deployment_id: 'v-9', vpc_id: 'vpc1', vpc_crn: 'crn:vpc', zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'sub-a', cidr: '10.1.0.0/24' }, { zone: 'eu-de-2', subnet_id: 's2', subnet_name: 'sub-b', cidr: '10.2.0.0/24' }], flavor: 'mx3d.metal.16x128', workers_per_zone: 2, version: '4.21', storage: 'odf', cluster_name: 'my-rovs' },
    cluster_preview: { creates: ['ROVS cluster my-rovs, OpenShift 4.21', '4 bare metal workers'], price, checked_at: 't' },
    ...over,
  });
  it('has the ROVS section, price table and Not yet built for real', () => {
    const html = renderSdd(cluster(), 1, rovsEntry);
    for (const s of ['<h2>ROVS</h2>', 'ROVS cluster my-rovs, OpenShift 4.21', '6.4693', '0.2965', '20.3', '14819', 'Usually 30 to 45 minutes, sometimes much longer when bare metal is scarce.',
      "OpenShift Data Foundation: no separate charge in IBM's price list.", 'sub-a', 'eu-de-2', 'v-9', '<h2>Not yet built for real</h2>',
      "The app has not yet built a ROVS cluster in this account. The request and status values come from IBM's API reference; the first real build checks them."]) {
      expect(html, s).toContain(s);
    }
    expect(html).not.toContain('<h2>What will be created</h2>');
    expect(html).not.toContain('<h2>Compliance scan result</h2>');
    for (const h of ['Settings', 'Architecture diagram', 'Security and operations', 'Day-2 operations', 'Decisions I made for you']) expect(html).toContain(`<h2>${h}</h2>`);
  });
  it('says the price could not be read and shows no number', () => {
    const html = renderSdd(cluster({ cluster_preview: { creates: ['x'], price_note: "The price could not be read from IBM's price list.", checked_at: 't' } }), 1, rovsEntry);
    expect(html).toContain("The price could not be read from IBM's price list.");
    expect(html).not.toContain('14819');
  });
  it('has the three tabs; each price row links to a decision and the ROVS sections remain', () => {
    const d = cluster({ sdd: [{ version: 1, config_version: 4, written: 't', design: full({ sizing: [rovsSize('Worker part, per worker per hour', 1), rovsSize('ROVS licence part, per worker per hour', 2)], adrs: [adrOf(1, ['ROVS cluster my-rovs', 'Subnet sub-a', 'Subnet sub-b', 'Registry storage aa-d-2-registry']), adrOf(2, ['VPC vpc1'])] }, ['VPC vpc1', 'ROVS cluster my-rovs', 'Subnet sub-a', 'Subnet sub-b', 'Registry storage aa-d-2-registry']) }] });
    const m = sddModel(d, 1, rovsEntry);
    expect(tabsOf(m.blocks)).toEqual(['components', 'decisions', 'cost']);
    const ct = costTable(m.blocks);
    expect(ct.rows.map((r) => r[0])).toEqual(['Worker part, per worker per hour', 'ROVS licence part, per worker per hour', 'Workers', 'Per hour', 'Per month (730 hours)']);
    const dec = (item: string) => ct.rows.find((r) => r[0] === item)![ct.head.indexOf('Decision')];
    expect(dec('Worker part, per worker per hour')).toBe('ADR-1');
    expect(dec('ROVS licence part, per worker per hour')).toBe('ADR-2');
    for (const derived of ['Workers', 'Per hour', 'Per month (730 hours)']) expect(dec(derived)).toBe('');
    const sizingT = tables(panel(m.blocks, 'cost'))[0];
    expect(sizingT.head).not.toContain('Count used');
    expect(JSON.stringify(panel(m.blocks, 'cost'))).not.toContain('multiply');
    const html = renderHtml(m);
    for (const s of ['<h2>ROVS</h2>', 'Usually 30 to 45 minutes', 'sub-b', 'v-9', '<h2>Not yet built for real</h2>', '<h2>Architecture diagram</h2>', "no separate charge in IBM's price list."]) expect(html, s).toContain(s);
  });
  it('shows the price note instead of rows when the price could not be read', () => {
    const d = cluster({ cluster_preview: { creates: ['x'], price_note: "The price could not be read from IBM's price list.", checked_at: 't' }, sdd: [{ version: 1, config_version: 4, written: 't', design: full({ sizing: [] }, ['VPC vpc1', 'ROVS cluster my-rovs', 'Subnet sub-a', 'Subnet sub-b', 'Registry storage aa-d-2-registry']) }] });
    const html = renderSdd(d, 1, rovsEntry);
    expect(html).toContain("The price could not be read from IBM's price list.");
    expect(html).not.toContain('14819');
  });
  it('renders a stored design without the new fields', () => {
    const m = sddModel(cluster(), 1, rovsEntry);
    expect(JSON.stringify(panel(m.blocks, 'cost'))).toContain('not recorded in this version');
    expect(renderSdd(cluster(), 1, rovsEntry)).toContain('14819');
  });
  it('has no ODF line for file storage', () => {
    const c = cluster();
    const html = renderSdd({ ...c, cluster: { ...c.cluster!, storage: 'vpc-file' } }, 1, rovsEntry);
    expect(html).not.toContain('no separate charge');
  });
  it('drops Not yet built for real once the entry has a mark', () => {
    const html = renderSdd(cluster(), 1, rovsEntry, [{ entry_id: 'rovs:cluster', date: '2026-11-05', deployment_id: 'x' }]);
    expect(html).not.toContain('Not yet built for real');
    expect(html).toContain('built for real on 2026-11-05');
  });
  it('Word and drawio exports still work for a cluster SDD', async () => {
    const { renderDocx } = await import('../docs/docx.js');
    const { sddModel } = await import('../deploy/sdd.js');
    const { sceneToMxfile } = await import('../docs/diagram/mxfile.js');
    const { defaultIcons } = await import('../docs/icons.js');
    const { plannedScene } = await import('../deploy/scenes.js');
    const m = sddModel(cluster(), 1, rovsEntry);
    expect((await renderDocx(m)).subarray(0, 2).toString()).toBe('PK');
    expect(sceneToMxfile(plannedScene(cluster()), defaultIcons())).toContain('<mxfile');
  });
});

describe('each design version keeps the plan it was written for', () => {
  const plan = (name: string) => ({ add: 1, update: 0, destroy: 0, resources: [name], validated_at: 't', validated_version: 4 });
  const setup = () => {
    const store = createMemoryStore();
    const svc = new DeployService({ appAccount: 'a',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus: { ready: async () => undefined, get: () => entry } as never, canCreate: async () => ({ ok: true, reason: '' }), busyWaitMs: 20 });
    return { store, svc };
  };
  it('design version keeps the plan it was written for', async () => {
    const { store, svc } = setup();
    await store.putDeployment(dep({ sdd: [], preview: plan('ibm_is_vpc.first') }));
    await svc.saveDesign('u1', 'd-1', design());
    await store.putDeployment({ ...(await store.getDeployment('u1', 'd-1'))!, preview: plan('ibm_is_vpc.second') });
    await svc.saveDesign('u1', 'd-1', design());
    const d = (await store.getDeployment('u1', 'd-1'))!;
    expect(d.sdd![0].plan?.preview?.resources).toEqual(['ibm_is_vpc.first']);
    const html = (v: number) => JSON.stringify(sddModel(d, v, entry));
    expect(html(1)).toContain('ibm_is_vpc.first');
    expect(html(1)).not.toContain('ibm_is_vpc.second');
    expect(html(2)).toContain('ibm_is_vpc.second');
  });
  it('old version without plan uses the current plan', () => {
    const d = dep({ preview: plan('ibm_is_vpc.current') });
    expect(planOf(d, 1).preview?.resources).toEqual(['ibm_is_vpc.current']);
    expect(JSON.stringify(sddModel(d, 1, entry))).toContain('ibm_is_vpc.current');
  });
});

describe('SDD for a custom build', () => {
  const custom = (c: Partial<NonNullable<Deployment['custom']>> = {}): Deployment => dep({
    engine: 'custom', preview: undefined, entry_id: 'pattern:tg', flavor: 'standard', inputs: { name: 'g', vpc_crns: ['crn:a'] },
    custom: { kind: 'transit-gateway', files: {}, files_versions: [], routing: 'local', ledger: [], attempts: [], vpcs: [],
      outside: [{ crn: 'crn:v1:vpc-b', name: 'b', kind: 'vpc', resource_group: 'aa-test-rg', action: 'joined to the gateway by a new connection; the VPC itself is not changed' }],
      last_plan: { job_id: 'j', read_at: 't', unreadable: [], resources: [{ address: 'ibm_tg_gateway.gw', type: 'ibm_tg_gateway', action: 'create', settings: {} }] },
      price: { connection_per_month: 5.2, connections: 2, transfer_per_gb: 0.04, routing: 'local', currency: 'USD' }, ...c },
  });
  it('lists the outside resources from the record, the created resources and the price', () => {
    const html = renderSdd(custom(), 1, entry);
    expect(html).toContain("Outside this build's resource group");
    expect(html).toContain('VPC b (aa-test-rg)');
    expect(html).toContain('joined to the gateway by a new connection; the VPC itself is not changed');
    expect(html).toContain('Transit Gateway g');
    expect(html).toContain('5.2 USD a month for each of 2 connections');
    expect(html).toContain('0.04 USD per GB');
    expect(html).not.toContain('crn:v1:vpc-b');
  });
  it('lists what is created in plain words, never addresses or CRNs', () => {
    const html = renderSdd(custom({
      vpcs: [{ crn: 'crn:v1:vpc-b', name: 'b', region: 'eu-de', resource_group: 'aa-test-rg' }],
      last_plan: { job_id: 'j', read_at: 't', unreadable: [], resources: [
        { address: 'ibm_tg_gateway.gw', type: 'ibm_tg_gateway', action: 'create', settings: { name: 'my-join' } },
        { address: 'ibm_tg_connection.vpc["crn:v1:vpc-b"]', type: 'ibm_tg_connection', action: 'create', settings: { network_id: 'crn:v1:vpc-b' } },
      ] },
    }), 1, entry);
    expect(html).toContain('<li>Transit Gateway my-join</li>');
    expect(html).toContain('<li>connection to VPC b</li>');
    expect(html).not.toContain('ibm_tg_');
    expect(html).not.toContain('crn:v1:vpc-b');
  });
  it('says where the gateway is created', () => {
    expect(renderSdd(custom({ location: 'eu-de' }), 1, entry)).toContain('The Transit Gateway is created in eu-de.');
  });
  it('says so when nothing is outside, and when the price could not be read', () => {
    const html = renderSdd(custom({ outside: [], price: undefined }), 1, entry);
    expect(html).toContain('Nothing outside this resource group is touched.');
    expect(html).toContain("The price could not be read from IBM's price list.");
  });
  it('has the three tabs, a decision on the price row, and the outside section still shown', () => {
    const d = custom({}); d.sdd = [{ version: 1, config_version: 4, written: 't', design: full({ sizing: [{ assumption: 'a', part: 'Transit Gateway g', value: '2', basis: 'given by you', why: 'w', adr: 'ADR-1', price_line: 'Gateway price' }] }, ['Transit Gateway g']) }];
    const m = sddModel(d, 1, entry);
    expect(tabsOf(m.blocks)).toEqual(['components', 'decisions', 'cost']);
    const ct = costTable(m.blocks);
    expect(ct.rows).toEqual([['Gateway price', '5.2 USD a month for each of 2 connections plus 0.04 USD per GB data transfer, at list price; your account may have a discount', 'ADR-1']]);
    const html = renderHtml(m);
    expect(html).toContain("Outside this build's resource group");
    expect(html).toContain('VPC b (aa-test-rg)');
    expect(html).toContain('Transit Gateway g');
  });
  it('renders a stored design without the new fields', () => {
    const html = renderSdd(custom(), 1, entry);
    expect(html).toContain('not recorded in this version');
    expect(html).toContain('5.2 USD a month for each of 2 connections');
  });
  it('the model cannot write the outside section: the design schema has no such field', async () => {
    const { designSchema } = await import('../deploy/design.js');
    expect(Object.keys(designSchema.shape).filter((k) => /outside/i.test(k))).toEqual([]);
  });
});

describe('the three tabs on a catalog design', () => {
  const withFull = (over: Partial<Deployment> = {}) => dep({ sdd: [{ version: 1, config_version: 4, written: 't', design: full() }], ...over });
  it('has Components, Decisions and Cost, and the plan price row links to a decision', () => {
    const m = sddModel(withFull(), 1, entry);
    expect(tabsOf(m.blocks)).toEqual(['components', 'decisions', 'cost']);
    const ct = costTable(m.blocks);
    expect(ct.rows).toEqual([['Monthly estimate', '12.5 USD list price', 'ADR-1']]);
    expect(ct.refs).toContain(ct.head.indexOf('Decision'));
    const comp = tables(panel(m.blocks, 'components'))[0];
    expect(comp.head).toEqual(['Name', 'Role']);
    expect(comp.rows).toEqual([['ibm_is_vpc.main', 'ibm_is_vpc.main does its job']]);
  });
  it('keeps every existing heading: the new design lists a superset of the old headings, the old design exactly the old ones', () => {
    const old = sectionsOf(sddModel(dep(), 1, entry));
    const now = sectionsOf(sddModel(withFull(), 1, entry));
    for (const h of HEADINGS) expect(now).toContain(h);
    expect(old).toEqual(HEADINGS);
    expect(now.filter((h) => !HEADINGS.includes(h)).length).toBeGreaterThan(0);
    const html = renderHtml(sddModel(withFull(), 1, entry));
    expect(html).not.toContain('<script');
    expect(html).toContain('id="panel-cost"');
  });
  it('renders a design stored without adrs, components or sizing, with "not recorded in this version" in each tab', () => {
    const m = sddModel(dep(), 1, entry);
    expect(tabsOf(m.blocks)).toEqual(['components', 'decisions', 'cost']);
    for (const id of ['components', 'decisions', 'cost']) expect(JSON.stringify(panel(m.blocks, id))).toContain('not recorded in this version');
    const html = renderSdd(dep(), 1, entry);
    for (const h of HEADINGS) expect(html).toContain(`<h2>${h}</h2>`);
  });
  it('shows a decision as proposed, and as accepted when that version was approved', () => {
    const status = (d: Deployment) => {
      const t = tables(panel(sddModel(d, 1, entry).blocks, 'decisions'))[0];
      return t.rows[0][t.head.indexOf('Status')];
    };
    expect(status(withFull())).toBe('proposed');
    expect(status(withFull({ approved: { sdd_version: 2, time: 't', model: 'm' } }))).toBe('proposed');
    expect(status(withFull({ approved: { sdd_version: 1, time: 't', model: 'm' } }))).toBe('accepted');
  });
  it('the Security and operations table shows each decision, linked to its heading; an old design shows an empty, unlinked cell', () => {
    const secTable = (d: Deployment) => tables(sddModel(d, 1, entry).blocks).find((t) => t.head[0] === 'Item' && t.head.includes('Provided'))!;
    const t = secTable(withFull());
    expect(t.head).toEqual(['Item', 'Provided', 'Note', 'Decision']);
    expect(t.refs).toEqual([3]);
    expect(t.rows.every((r) => r[3] === 'ADR-1')).toBe(true);
    expect(renderHtml(sddModel(withFull(), 1, entry))).toContain(`href="#${anchorId('ADR-1')}"`);
    const old = secTable(dep());
    expect(old.rows.every((r) => r[3] === '')).toBe(true);
    expect(() => renderHtml(sddModel(dep(), 1, entry))).not.toThrow();
  });
  it('drops a decision corpus_entry on a deploy design: the shared service cannot check it', () => {
    const s = setup(dep());
    const parsed = s.tool.input.parse({ deployment_id: 'd-1', design: full({ adrs: [{ ...adrOf(1, ['ibm_is_vpc.main']), corpus_entry: 'e-1' } as Adr] }) });
    expect(JSON.stringify(parsed)).not.toContain('corpus_entry');
  });
  it('escapes model text in components and decisions', () => {
    const d = full({ components: [{ name: 'ibm_is_vpc.main', role: '<script>alert(1)</script>' }] });
    const html = renderSdd(withFull({ sdd: [{ version: 1, config_version: 4, written: 't', design: d }] }), 1, entry);
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('write_design asks for components, decisions and sizing', () => {
  it('requires components, adrs and sizing in the input', () => {
    const s = setup(dep());
    expect(s.tool.input.safeParse({ deployment_id: 'd-1', design: design() }).success).toBe(false);
    expect(s.tool.input.safeParse({ deployment_id: 'd-1', design: full() }).success).toBe(true);
  });
  it('stores the new fields and refuses a part with no decision', async () => {
    const s = setup(dep({ sdd: undefined }));
    expect((await run(s, full())).data).toEqual({ sdd_version: 1 });
    expect((await s.store.getDeployment('u1', 'd-1'))?.sdd?.[0].design.components).toEqual([{ name: 'ibm_is_vpc.main', role: 'ibm_is_vpc.main does its job' }]);
    const r = await run(s, full({ components: [{ name: 'ibm_is_vpc.main', role: 'x' }, { name: 'Db', role: 'y' }] }));
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringContaining('Db') });
  });
  it('refuses a design that leaves a priced line without a sizing row, naming the line', async () => {
    const s = setup(dep());
    const r = await run(s, full({ sizing: [] }));
    expect(r.data).toMatchObject({ refused: true, reason: 'Price line Monthly estimate has no sizing row: add a sizing row with price_line set to Monthly estimate.' });
    const unlinked = await run(s, full({ sizing: [{ ...full().sizing![0], price_line: undefined }] }));
    expect(unlinked.data).toMatchObject({ refused: true, reason: expect.stringContaining('Monthly estimate') });
  });
  it('refuses two components with one name, so the page can never hold a link that points at nothing', async () => {
    const s = setup(dep());
    const r = await run(s, full({ components: [{ name: 'ibm_is_vpc.main', role: 'x' }, { name: 'ibm_is_vpc.main', role: 'y' }] }));
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringContaining('unique') });
  });
  it('accepts no sizing rows when the plan shows no price', async () => {
    const d = dep();
    const s = setup({ ...d, preview: { ...d.preview!, monthly_cost: undefined } });
    expect((await run(s, full({ sizing: [] }))).data).toEqual({ sdd_version: 2 });
  });
});

describe('a price line that appears after the design was saved', () => {
  it('renders with an empty Decision cell and says no decision is recorded, without throwing', () => {
    const d = dep({ sdd: [{ version: 1, config_version: 4, written: 't', design: full({ sizing: [] }) }] });
    const m = sddModel(d, 1, entry);
    expect(costTable(m.blocks).rows).toEqual([['Monthly estimate', '12.5 USD list price', '']]);
    expect(JSON.stringify(panel(m.blocks, 'cost'))).toContain('No decision is recorded for: Monthly estimate.');
    expect(() => renderSdd(d, 1, entry)).not.toThrow();
  });
});

describe('the app lists the parts from the plan (issue 183)', () => {
  const twoParts = () => dep({ preview: { ...dep().preview!, resources: ['ibm_is_vpc.main', 'ibm_is_subnet.s'] } });
  const both = ['ibm_is_vpc.main', 'ibm_is_subnet.s'];
  it('refuses a design that leaves out a plan part, naming it', async () => {
    const s = setup(twoParts());
    const r = await run(s, full({}, ['ibm_is_vpc.main']));
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringContaining('ibm_is_subnet.s') });
    expect((r.data as { reason: string }).reason).toContain('leaves out');
  });
  it('refuses a part the plan does not build, naming it and listing the plan parts', async () => {
    const s = setup(twoParts());
    const r = await run(s, full({}, [...both, 'Load balancer']));
    expect(r.data).toMatchObject({ refused: true, reason: expect.stringContaining('Load balancer') });
    expect((r.data as { reason: string }).reason).toContain('ibm_is_vpc.main');
  });
  it('accepts a design naming exactly the plan parts', async () => {
    const s = setup(twoParts());
    expect((await run(s, full({}, both))).data).toEqual({ sdd_version: 2 });
  });
  it('the Components tab lists every plan part with the role the assistant gave, even for a stored design that left one out', () => {
    const d = twoParts();
    const stored = { ...d, sdd: [{ version: 1, config_version: 4, written: 't', design: full({}, ['ibm_is_vpc.main']) }] };
    const comp = tables(panel(sddModel(stored, 1, entry).blocks, 'components'))[0];
    expect(comp.rows).toEqual([['ibm_is_vpc.main', 'ibm_is_vpc.main does its job'], ['ibm_is_subnet.s', 'not recorded in this version']]);
  });
  it('get_deployment lists the plan parts so the assistant can name them', async () => {
    const s = setup(twoParts(), async () => twoParts());
    const get = deployTools(s.svc, { passwordInputs: async () => [] }).find((t) => t.name === 'get_deployment')!;
    const r = await get.run(s.ctx, get.input.parse({ deployment_id: 'd-1' }));
    expect((r.data as { plan_parts: string[] }).plan_parts).toEqual(both);
  });
});
