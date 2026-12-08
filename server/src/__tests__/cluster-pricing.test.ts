import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readClusterPrice } from '../deploy/cluster/pricing.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(here, 'fixtures', 'gc-pricing-mx3-roks.json'), 'utf-8')) as unknown;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('ROVS price', () => {
  it('readClusterPrice from the fixture: 3 workers in eu-de gives worker_part 4.5542, licence_part 0.2965, per_worker_hour 4.8507, per_hour 14.55, per_month 10622.95', async () => {
    const f = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => json(fixture));
    const price = await readClusterPrice('mx3.metal.16x128', 'eu-de', 3, { fetch: f as unknown as typeof fetch });
    expect(price).toEqual({ worker_part: 4.5542, licence_part: 0.2965, per_worker_hour: 4.8507, workers: 3, per_hour: 14.55, per_month: 10622.95, currency: 'USD' });
    expect(String(f.mock.calls[0][0])).toBe('https://globalcatalog.cloud.ibm.com/api/v1/containers.kubernetes.vpc.mx3.metal.16x128.roks/pricing/deployment');
    expect(JSON.stringify(f.mock.calls[0][1])).not.toMatch(/authorization/i);
  });

  it('readClusterPrice returns undefined for a region with no entry, and on a 500', async () => {
    const ok = vi.fn(async () => json(fixture));
    expect(await readClusterPrice('mx3.metal.16x128', 'ca-tor', 3, { fetch: ok as unknown as typeof fetch })).toBeUndefined();
    const bad = vi.fn(async () => json({}, 500));
    expect(await readClusterPrice('mx3.metal.16x128', 'eu-de', 3, { fetch: bad as unknown as typeof fetch })).toBeUndefined();
    const down = vi.fn(async () => {
      throw new Error('boom');
    });
    expect(await readClusterPrice('mx3.metal.16x128', 'eu-de', 3, { fetch: down as unknown as typeof fetch })).toBeUndefined();
  });

  const amount = (country: string, currency: string, price: number, tier = 1) => ({ country, currency, prices: [{ quantity_tier: tier + 1, price: 999 }, { quantity_tier: tier, price }] });
  const metrics = (worker: number, licence: number, flavor = 'mx3.metal.16x128') => [
    { metric_id: `part-roks.vpc.${flavor}`, amounts: [amount('GBR', 'USD', 99), amount('USA', 'USD', worker), amount('EUR', 'EUR', 77)] },
    { metric_id: 'part-roks.rove.instance', amounts: [amount('DEU', 'USD', 88), amount('USA', 'USD', licence)] },
  ];
  const entry = (from: string, worker: number, licence: number) => ({ deployment_region: 'eu-de', deployment_location: 'eu-de', effective_from: from, metrics: metrics(worker, licence) });
  it('picks the USA amount and price tier 1, not another USD country or tier', async () => {
    const f = vi.fn(async () => json({ resources: [entry('2026-01-01T00:00:00Z', 4, 0.5)] }));
    const price = await readClusterPrice('mx3.metal.16x128', 'eu-de', 1, { fetch: f as unknown as typeof fetch, now: () => new Date('2026-11-02T10:00:00Z') });
    expect(price).toMatchObject({ worker_part: 4, licence_part: 0.5, per_worker_hour: 4.5 });
  });
  it('uses the latest entry already in effect and ignores a future-dated one', async () => {
    const body = { resources: [entry('2026-12-01T00:00:00Z', 9, 9), entry('2026-01-01T00:00:00Z', 3, 0.1), entry('2026-06-01T00:00:00Z', 4, 0.2)] };
    const f = vi.fn(async () => json(body));
    const price = await readClusterPrice('mx3.metal.16x128', 'eu-de', 1, { fetch: f as unknown as typeof fetch, now: () => new Date('2026-11-02T10:00:00Z') });
    expect(price).toMatchObject({ worker_part: 4, licence_part: 0.2 });
  });
  it('returns undefined when the only entry is future-dated', async () => {
    const f = vi.fn(async () => json({ resources: [entry('2026-12-01T00:00:00Z', 9, 9)] }));
    expect(await readClusterPrice('mx3.metal.16x128', 'eu-de', 1, { fetch: f as unknown as typeof fetch, now: () => new Date('2026-11-02T10:00:00Z') })).toBeUndefined();
  });
});
