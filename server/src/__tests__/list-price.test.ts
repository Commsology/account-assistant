// Issue 290: every price on a card or a design document says it is a list price, and that the account may have a discount.
import { describe, expect, it } from 'vitest';
import { priceLinesOf, MAY_HAVE_DISCOUNT } from '../deploy/prices.js';
import { priceWords } from '../deploy/custom/words.js';
import { renderSdd } from '../deploy/sdd.js';
import { buildAsBuilt } from '../deploy/asbuilt.js';
import { renderHtml } from '../docs/html.js';
import { designDocModel, type DesignInput } from '../design/document.js';
import { SEC_ITEMS, type Design } from '../deploy/design.js';
import type { Deployment } from '../deploy/types.js';
import type { Entry } from '../corpus/types.js';

const entry = {
  id: 'cat-1', title: 'App', type: 'deployable', deploys_with: 'projects', verification: 'plan-tested',
  source: { kind: 'built-in' }, flavors: [{ name: 'standard', label: 'Standard', version: '1', version_locator: 'l', inputs: [] }],
} as unknown as Entry;

const design: Design = {
  intent: 'i', requirements: ['r'], settings_explained: [], operations: ['o'], decisions: ['d'],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })),
};

const catalog = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'App',
  region: 'eu-de', resource_group: 'rg', inputs: {}, state: 'validated', config_version: 1,
  preview: { add: 1, update: 0, destroy: 0, resources: ['ibm_is_vpc.main'], monthly_cost: '12.5', currency: 'USD', validated_at: 't', validated_version: 1 },
  sdd: [{ version: 1, config_version: 1, written: 't', design }],
  ...over,
});

const cluster = (): Deployment => catalog({
  engine: 'cluster', preview: undefined, inputs: {},
  cluster: { vpc_deployment_id: 'v', vpc_id: 'vpc1', vpc_crn: 'crn:vpc', zones: [{ zone: 'eu-de-1', subnet_id: 's1', subnet_name: 'a', cidr: '10.0.0.0/24' }], flavor: 'mx3d.metal.16x128', workers_per_zone: 2, version: '4.21', storage: 'odf', cluster_name: 'c' },
  cluster_preview: { creates: [], price: { worker_part: 6, licence_part: 0.3, per_worker_hour: 6.3, workers: 2, per_hour: 12.6, per_month: 9198, currency: 'USD' }, checked_at: 't' },
});

const custom = (): Deployment => catalog({
  engine: 'custom', preview: undefined,
  custom: { routing: 'local', vpcs: [], outside: [], attempts: [], price: { connection_per_month: 5.2, connections: 2, transfer_per_gb: 0.04, routing: 'local', currency: 'USD' } } as unknown as Deployment['custom'],
});

describe('list price labels', () => {
  it('every priced line of every kind of build says list price', () => {
    for (const d of [catalog(), cluster(), custom()]) {
      const priced = priceLinesOf(d).lines.filter((l) => l.priced);
      expect(priced.length).toBeGreaterThan(0);
      for (const l of priced) expect(l.value, l.item).toMatch(/list price/);
    }
  });
  it('the price row names do not change, so stored designs still link to them', () => {
    expect(priceLinesOf(catalog()).lines.map((l) => l.item)).toEqual(['Monthly estimate']);
    expect(priceLinesOf(cluster()).lines.map((l) => l.item)).toEqual(['Worker part, per worker per hour', 'ROVS licence part, per worker per hour', 'Workers', 'Per hour', 'Per month (730 hours)']);
  });
  it('the Transit Gateway price words say list price and may have a discount', () => {
    expect(priceWords(custom().custom!.price)).toBe('5.2 USD a month for each of 2 connections plus 0.04 USD per GB data transfer, at list price; your account may have a discount');
  });
  it('each design document says the prices are list prices and the account may have a discount', () => {
    for (const d of [catalog(), cluster(), custom()]) {
      const html = renderSdd(d, 1, entry);
      expect(html, d.engine ?? 'catalog').toContain('list price');
      expect(html, d.engine ?? 'catalog').toContain(MAY_HAVE_DISCOUNT);
    }
  });
  it('the as-built cost line says the estimate was a list price', () => {
    const a = buildAsBuilt(catalog(), [], [], 'w');
    const cost = a.day2.find((l) => l.startsWith('Cost:'))!;
    expect(cost).toBe("Cost: IBM's starting estimate at list price was 12.5 USD a month; your account may have a discount, so check Billing for the real figure.");
  });
  it("the laptop's design document says its prices are list prices", () => {
    const input: DesignInput = {
      title: 'T', design: { ...design, security_ops: design.security_ops.map((o) => ({ ...o, adr: 'ADR-1' })) },
      parts: [{ name: 'vpc', kind: 'vpc', count: 1, role: 'The network.' }],
      costs: [{ item: 'vpc', part: 'vpc', unit_price_usd: 10, price_field: 'price', period: 'month', command: 'x' }],
      caveats: [], tested: [],
      adrs: [{ number: 'ADR-1', title: 't', parts: ['vpc'], chosen: 'c', why: 'w', alternatives: [], trade_off: 't', risks: [], basis: 'b', status: 'proposed' }],
      sizing: [{ assumption: 'a', part: 'vpc', value: '1', basis: 'given by you', why: 'w', adr: 'ADR-1' }],
    };
    const html = renderHtml(designDocModel(input));
    expect(html).toContain('These are list prices; your account may have a discount.');
  });
});
