import request from 'supertest';
import { describe, expect, it } from 'vitest';
import express from 'express';
import { reportRouter } from '../routes/report.js';
import { accountDocModel, accountScenes } from '../audit/diagram.js';
import type { AuditResult, InventoryRow } from '../audit/types.js';
import { scenesToMxfile } from '../docs/diagram/mxfile.js';
import { defaultIcons } from '../docs/icons.js';

const row = (o: Partial<InventoryRow> = {}): InventoryRow => ({
  account: 'acc1', type: 'instance', service: 'is', name: 'n', resource_group: 'default',
  region: 'eu-de', created_by: 'a', owner: '', project: '', flags: '', created_at: '2026-01-01',
  crn: 'crn:1', iam_id: '', tags: [], created_by_source: 'resource-controller', ...o,
});
const audit = (o: Partial<AuditResult> = {}): AuditResult => ({
  account_id: 'acc1', generated_at: '2026-10-29T00:00:00Z', inventory: [], relationships: [], dangling: [], unchecked: [], ...o,
});
const crn = (type: string, loc: string, id: string) => `crn:v1:bluemix:public:is:${loc}:a/acc::${type}:${id}`;
const vpcRow = (name: string, region: string) => row({ type: 'vpc', name, region, crn: crn('vpc', region, name) });
const inVpc = (src: string, vpcName: string, region: string) => ({ src, rel: 'in-vpc', dst: crn('vpc', region, vpcName), note: '' });
const labels = (s: { scene: { boxes: { label: string }[] } }) => s.scene.boxes.map((b) => b.label);

describe('accountScenes', () => {
  it('no VPCs gives only the summary page', () => {
    const pages = accountScenes(audit({ inventory: [row({ type: 'cluster', service: 'containers-kubernetes', name: 'k1', crn: 'crn:x' })] }));
    expect(pages).toHaveLength(1);
    expect(pages[0].scene.status).toBe('As built');
    expect(labels(pages[0])).toContain('containers-kubernetes (1)');
  });

  it('an empty audit still gives a summary page', () => {
    expect(accountScenes(audit())).toHaveLength(1);
  });

  it('one page per VPC sorted by region then name', () => {
    const pages = accountScenes(audit({ inventory: [vpcRow('zeta', 'eu-de'), vpcRow('beta', 'us-south'), vpcRow('alpha', 'us-south')] }));
    expect(pages).toHaveLength(4);
    expect(pages.slice(1).map((p) => p.name)).toEqual(['eu-de / zeta', 'us-south / alpha', 'us-south / beta']);
  });

  it('summary counts per VPC and lists unlinked items per region', () => {
    const s1 = row({ type: 'subnet', name: 's1', region: 'eu-de', crn: crn('subnet', 'eu-de-1', 's1') });
    const vsi = row({ type: 'instance', name: 'v1', crn: crn('instance', 'eu-de-1', 'v1') });
    const lb = row({ type: 'load-balancer', name: 'lb1', crn: crn('load-balancer', 'eu-de', 'lb1') });
    const pages = accountScenes(audit({
      inventory: [vpcRow('main', 'eu-de'), s1, vsi, lb],
      relationships: [inVpc(s1.crn, 'main', 'eu-de'), inVpc(vsi.crn, 'main', 'eu-de')],
    }));
    const l = labels(pages[0]);
    expect(l).toContain('main\n1 subnet, 1 server');
    expect(l).toContain('Not linked to a VPC');
    expect(l).toContain('1 load balancer');
  });

  it('zone comes from the CRN', () => {
    const vsi = row({ type: 'instance', name: 'v1', crn: crn('instance', 'eu-de-2', 'v1') });
    const pages = accountScenes(audit({ inventory: [vpcRow('main', 'eu-de'), vsi], relationships: [inVpc(vsi.crn, 'main', 'eu-de')] }));
    const page = pages[1].scene;
    const zone = page.boxes.find((b) => b.kind === 'group' && b.label === 'eu-de-2')!;
    const node = page.boxes.find((b) => b.label === 'v1')!;
    expect(zone).toBeDefined();
    expect(node.parent).toBe(zone.id);
    expect(node.icon).toBe('virtual_server');
  });

  it('regional items sit under the zones', () => {
    const sn = row({ type: 'subnet', name: 'regional-sn', crn: crn('subnet', 'eu-de', 'r') });
    const pages = accountScenes(audit({ inventory: [vpcRow('main', 'eu-de'), sn], relationships: [inVpc(sn.crn, 'main', 'eu-de')] }));
    const page = pages[1].scene;
    const reg = page.boxes.find((b) => b.label === 'Regional')!;
    expect(page.boxes.find((b) => b.label === 'regional-sn')!.parent).toBe(reg.id);
    expect(reg.parent).toBe(page.boxes.find((b) => b.label === 'VPC main')!.id);
  });

  it('a crowded zone shows 12 then and N more', () => {
    const inv: InventoryRow[] = [vpcRow('main', 'eu-de')];
    const rels = [];
    for (let i = 0; i < 30; i++) {
      const r = row({ type: 'instance', name: `vsi${i}`, crn: crn('instance', 'eu-de-1', `i${i}`) });
      inv.push(r);
      rels.push(inVpc(r.crn, 'main', 'eu-de'));
    }
    const page = accountScenes(audit({ inventory: inv, relationships: rels }))[1].scene;
    expect(page.boxes.filter((b) => b.kind === 'node' && b.icon === 'virtual_server')).toHaveLength(12);
    expect(page.boxes.filter((b) => b.label === 'and 18 more virtual servers')).toHaveLength(1);
  });

  it('owner shown on a second line', () => {
    const vsi = row({ type: 'instance', name: 'v1', owner: 'sam@x.com', crn: crn('instance', 'eu-de-1', 'v1') });
    const page = accountScenes(audit({ inventory: [vpcRow('main', 'eu-de'), vsi], relationships: [inVpc(vsi.crn, 'main', 'eu-de')] }))[1].scene;
    expect(page.boxes.map((b) => b.label)).toContain('v1\nowner: sam@x.com');
  });

  it('bare metal, load balancers, volumes and clusters linked to a VPC are drawn and counted', () => {
    const bm = row({ type: 'bare-metal-server', name: 'bm1', crn: crn('bare-metal-server', 'eu-de-1', 'b') });
    const lb = row({ type: 'load-balancer', name: 'lb1', crn: crn('load-balancer', 'eu-de', 'l') });
    const cl = row({ type: 'cluster', service: 'containers-kubernetes', name: 'k1', crn: 'crn:v1:bluemix:public:containers-kubernetes:eu-de:a/acc:k1::' });
    const pages = accountScenes(audit({
      inventory: [vpcRow('main', 'eu-de'), bm, lb, cl],
      relationships: [bm, lb, cl].map((r) => inVpc(r.crn, 'main', 'eu-de')),
    }));
    expect(labels(pages[0])).toContain('main\n1 bare metal, 1 load balancer, 1 cluster');
    expect(labels(pages[1])).toEqual(expect.arrayContaining(['bm1', 'lb1']));
    expect(labels(pages[0]).some((l) => l.startsWith('Not linked'))).toBe(false);
  });

  describe('clusters with no in-vpc link', () => {
    const id = 'd0abc1234567890abcde';
    const cl = row({ type: 'cluster', service: 'containers-kubernetes', name: 'rovs1', crn: `crn:v1:bluemix:public:containers-kubernetes:eu-de:a/acc:${id}::` });
    const lbIn = (n: string) => row({ type: 'load-balancer', name: n, crn: crn('load-balancer', 'eu-de', n) });
    const belongs = (src: string) => ({ src, rel: 'belongs-to-cluster', dst: `cluster:${id}`, note: '' });

    it('is drawn in the VPC its load balancers are in', () => {
      const lb1 = lbIn('kube-lb1'), lb2 = lbIn('kube-lb2');
      const pages = accountScenes(audit({
        inventory: [vpcRow('v1', 'eu-de'), cl, lb1, lb2],
        relationships: [inVpc(lb1.crn, 'v1', 'eu-de'), inVpc(lb2.crn, 'v1', 'eu-de'), belongs(lb1.crn), belongs(lb2.crn)],
      }));
      expect(labels(pages[0])).toContain('v1\n2 load balancers, 1 cluster');
      expect(labels(pages[1])).toContain('rovs1');
      expect(labels(pages[0]).some((l) => l.startsWith('containers-kubernetes'))).toBe(false);
    });

    it('goes in the VPC named by most of its load balancers, a tie to the first VPC', () => {
      const a = lbIn('a'), b = lbIn('b'), c = lbIn('c');
      const inv = [vpcRow('v1', 'eu-de'), vpcRow('v2', 'eu-de'), cl, a, b, c];
      const majority = accountScenes(audit({
        inventory: inv,
        relationships: [inVpc(a.crn, 'v1', 'eu-de'), inVpc(b.crn, 'v2', 'eu-de'), inVpc(c.crn, 'v2', 'eu-de'), belongs(a.crn), belongs(b.crn), belongs(c.crn)],
      }));
      expect(labels(majority[2])).toContain('rovs1');
      expect(labels(majority[1])).not.toContain('rovs1');
      const tie = accountScenes(audit({
        inventory: inv,
        relationships: [inVpc(a.crn, 'v2', 'eu-de'), inVpc(b.crn, 'v1', 'eu-de'), belongs(a.crn), belongs(b.crn)],
      }));
      expect(labels(tie[1])).toContain('rovs1');
    });

    it('with no linked resources stays under Other services', () => {
      const pages = accountScenes(audit({ inventory: [vpcRow('v1', 'eu-de'), cl] }));
      expect(labels(pages[0])).toContain('containers-kubernetes (1)');
      expect(labels(pages[1])).not.toContain('rovs1');
    });
  });

  it('undrawn VPC items get readable names, not is (N)', () => {
    const sg = row({ type: 'security-group', name: 'sg', crn: crn('security-group', 'eu-de', 'sg') });
    const l = labels(accountScenes(audit({ inventory: [sg] }))[0]);
    expect(l).toContain('security groups (1)');
    expect(l.some((x) => x.startsWith('is ('))).toBe(false);
  });

  it('the summary shows 24 VPCs per region then and N more', () => {
    const inv = Array.from({ length: 30 }, (_, i) => vpcRow(`v${String(i).padStart(2, '0')}`, 'eu-de'));
    const l = labels(accountScenes(audit({ inventory: inv }))[0]);
    expect(l).toContain('and 6 more VPCs');
    expect(l.filter((x) => /^v\d\d$/.test(x))).toHaveLength(24);
  });

  it('the caption does not promise a text description', () => {
    expect(accountScenes(audit())[0].scene.alt).not.toContain('text description');
  });

  it('a type with no icon does not crash', () => {
    expect(() => accountScenes(audit({ inventory: [row({ type: 'weird', service: 'odd', crn: 'x' })] }))).not.toThrow();
  });

  it('names are escaped in the drawio file', () => {
    const pages = accountScenes(audit({ inventory: [vpcRow('a<b>&"c', 'eu-de')] }));
    const xml = scenesToMxfile(pages, defaultIcons());
    expect(xml).not.toContain('a<b>');
    expect(xml).toContain('a&lt;b&gt;&amp;&quot;c');
  });
});

describe('accountDocModel', () => {
  it('has a heading and a diagram block per page', () => {
    const m = accountDocModel(audit({ inventory: [vpcRow('main', 'eu-de')] }));
    expect(m.blocks.filter((b) => b.t === 'diagram')).toHaveLength(2);
    expect(m.blocks.filter((b) => b.t === 'h')).toHaveLength(2);
  });
});

describe('diagram routes', () => {
  // The route holds no key and checks no one: on the laptop the session guard in front of it does.
  const app = express().use('/api', reportRouter());
  const bin = (res: request.Response, cb: (e: Error | null, b: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  it('refuse a bad body with 400', async () => {
    for (const p of ['/api/report-diagram.docx', '/api/report-diagram.drawio']) {
      const res = await request(app).post(p).send({ account_id: 1 });
      expect(res.status).toBe(400);
    }
  });

  it('return docx starting PK and an mxfile with N+1 diagrams', async () => {
    const body = audit({ account_id: 'ac/c1', inventory: [vpcRow('a', 'eu-de'), vpcRow('b', 'eu-de')] });
    const docx = await request(app).post('/api/report-diagram.docx').send(body).buffer().parse(bin as never);
    expect(docx.status).toBe(200);
    expect(docx.headers['content-type']).toContain('wordprocessingml.document');
    expect(docx.headers['content-disposition']).toMatch(/^attachment; filename="account-acc1-\d{4}-\d{2}-\d{2}-diagram\.docx"$/);
    expect((docx.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    const dio = await request(app).post('/api/report-diagram.drawio').send(body);
    expect(dio.status).toBe(200);
    expect(dio.headers['content-type']).toContain('application/vnd.jgraph.mxfile');
    expect(dio.headers['content-disposition']).toMatch(/-diagram\.drawio"$/);
    expect(dio.text.match(/<diagram /g)).toHaveLength(3);
  });
});
