// Word is checked with full designs (spec 6.3): every decision heading, alternative, reason, sizing assumption and cost
// decision label of a laptop design and of a shared-service design appears in word/document.xml, and the three tabs
// appear in order.
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import type { Entry } from '../corpus/types.js';
import { SEC_ITEMS, type Adr, type Design, type Sizing } from '../deploy/design.js';
import { sddModel } from '../deploy/sdd.js';
import type { Deployment } from '../deploy/types.js';
import { designDocModel, type DesignInput } from '../design/document.js';
import { renderDocx } from '../docs/docx.js';
import type { DocModel } from '../docs/model.js';

const adr = (n: number, parts: string[]): Adr => ({
  number: `ADR-${n}`, title: `Decision title ${n}`, parts, chosen: `Chosen option ${n}`, why: `Reason it fits ${n}`,
  alternatives: [{ option: `Rejected option ${n}a`, reason: `Rejected because ${n}a` }, { option: `Rejected option ${n}b`, reason: `Rejected because ${n}b` }],
  trade_off: `Trade-off ${n}`, risks: [`Risk ${n}`], basis: "the assistant's judgement", status: 'proposed',
});

const text = async (m: DocModel): Promise<string> => {
  const zip = await JSZip.loadAsync(await renderDocx(m));
  const xml = await zip.file('word/document.xml')!.async('string');
  return [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join('\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
};

const expectFull = (xml: string, adrs: Adr[], sizing: Sizing[], costLabels: string[]) => {
  for (const a of adrs) {
    expect(xml).toContain(`${a.number}: ${a.title}`);
    for (const x of a.alternatives) {
      expect(xml).toContain(x.option);
      expect(xml).toContain(x.reason);
    }
  }
  for (const s of sizing) {
    expect(xml).toContain(s.assumption);
    expect(xml).toContain(s.value);
  }
  const costTab = xml.slice(xml.indexOf('\nCost\n'));
  for (const l of costLabels) expect(costTab).toContain(l);
  const at = ['Components', 'Decisions', 'Cost'].map((t) => xml.indexOf(`\n${t}\n`));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
};

describe('Word export of a full design', () => {
  it('a laptop design carries every decision, alternative, sizing assumption and cost decision, and the three tabs in order', async () => {
    const adrs = [adr(1, ['web']), adr(2, ['db'])];
    const sizing: Sizing[] = [
      { assumption: 'Web servers: 2', part: 'web', value: '2 servers', basis: 'given by you', why: 'Two zones', adr: 'ADR-1' },
      { assumption: 'One database', part: 'db', value: '1 instance', basis: 'assumption, not measured', why: 'Enough', adr: 'ADR-2' },
    ];
    const design: Design = {
      intent: 'Host the app', requirements: ['r'], settings_explained: [], operations: [], decisions: ['d'],
      security_ops: SEC_ITEMS.map((item, i) => ({ item, provided: 'added' as const, note: 'on', adr: i % 2 ? 'ADR-1' : 'ADR-2' })),
    };
    const input: DesignInput = {
      title: 'Full laptop design', design,
      parts: [{ name: 'web', kind: 'instance', count: 2, role: 'Serves pages.' }, { name: 'db', kind: 'database', count: 1, role: 'Stores data.' }],
      costs: [
        { item: 'web cost', part: 'web', unit_price_usd: 10, price_field: 'price', period: 'month', command: 'ibmcloud x' },
        { item: 'db cost', part: 'db', unit_price_usd: 5, price_field: 'price', period: 'month', command: 'ibmcloud y' },
      ],
      caveats: [], tested: [], adrs, sizing,
    };
    const xml = await text(designDocModel(input));
    expectFull(xml, adrs, sizing, ['ADR-1', 'ADR-2']);
  });

  it('a ROVS design carries every decision, alternative, sizing assumption and cost decision, and the three tabs in order', async () => {
    const entry = { id: 'rovs:cluster', title: 'ROVS cluster', type: 'deployable', deploys_with: 'projects', verification: 'documented', source: { kind: 'built-in' }, flavors: [{ name: 'standard', label: 'Standard', version: '1.0', version_locator: 'l', inputs: [] }] } as unknown as Entry;
    const adrs = [adr(1, ['ROVS cluster my-rovs', 'Subnet sub-a', 'Registry storage aa-d-2-registry']), adr(2, ['VPC vpc1'])];
    const sizing: Sizing[] = [
      { assumption: 'Worker part, per worker per hour', part: 'ROVS cluster my-rovs', value: '3 workers', basis: 'assumption, not measured', why: 'w', adr: 'ADR-1', price_line: 'Worker part, per worker per hour' },
      { assumption: 'ROVS licence part, per worker per hour', part: 'VPC vpc1', value: '3 licences', basis: 'given by you', why: 'w', adr: 'ADR-2', price_line: 'ROVS licence part, per worker per hour' },
    ];
    const design: Design = {
      intent: 'Run VMs', requirements: ['r'], settings_explained: [], operations: ['o'], decisions: ['d'],
      security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'built in', adr: 'ADR-1' })),
      components: ['VPC vpc1', 'ROVS cluster my-rovs', 'Subnet sub-a', 'Registry storage aa-d-2-registry'].map((name) => ({ name, role: 'Runs the VMs' })), adrs, sizing,
    };
    const price = { worker_part: 6.4693, licence_part: 0.2965, per_worker_hour: 6.7658, workers: 3, per_hour: 20.3, per_month: 14819, currency: 'USD' as const };
    const d = {
      id: 'd-2', iam_id: 'u1', created: 't', entry_id: 'rovs:cluster', flavor: 'standard', locator: 'l', name: 'My ROVS', region: 'eu-de', resource_group: 'rg',
      inputs: { zones: ['eu-de-1'] }, state: 'validated', config_version: 4, engine: 'cluster',
      cluster: { vpc_deployment_id: 'v-9', vpc_id: 'vpc1', vpc_crn: 'crn:vpc', zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'sub-a', cidr: '10.1.0.0/24' }], flavor: 'mx3d.metal.16x128', workers_per_zone: 3, version: '4.21', storage: 'odf', cluster_name: 'my-rovs' },
      cluster_preview: { creates: ['ROVS cluster my-rovs'], price, checked_at: 't' },
      sdd: [{ version: 1, config_version: 4, written: 't', design }],
    } as unknown as Deployment;
    const xml = await text(sddModel(d, 1, entry));
    expectFull(xml, adrs, sizing, ['ADR-1', 'ADR-2']);
  });
});
