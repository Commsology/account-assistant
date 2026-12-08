import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readTgwPrice } from '../deploy/custom/pricing.js';

const real = JSON.parse(readFileSync(join(__dirname, 'fixtures/tgw-pricing.json'), 'utf8')) as { metrics: { metric_id: string; effective_from?: string }[]; effective_from: string };
const ok = (b: unknown) => vi.fn(async () => new Response(JSON.stringify(b), { status: 200 })) as unknown as typeof fetch;
const NOW = () => new Date('2026-11-04T00:00:00Z');

describe('readTgwPrice', () => {
  it('reads the connection and local transfer prices from the real catalog answer', async () => {
    const f = ok(real);
    expect(await readTgwPrice('local', 3, { fetch: f, now: NOW })).toEqual({ connection_per_month: 40, transfer_per_gb: 0.01045, connections: 3, routing: 'local', currency: 'USD' });
    expect(String((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0])).toBe('https://globalcatalog.cloud.ibm.com/api/v1/63d24fd0-ed32-44ff-a2eb-d2b508a895bd/pricing');
  });

  it('uses the global transfer price for global routing, and sets no gateway price', async () => {
    const p = await readTgwPrice('global', 2, { fetch: ok(real), now: NOW });
    expect(p).toMatchObject({ connection_per_month: 40, transfer_per_gb: 0.0209, routing: 'global' });
    expect(p).not.toHaveProperty('gateway_per_month');
  });

  it('gives undefined on a failed read, an unreadable answer or a missing metric', async () => {
    expect(await readTgwPrice('local', 2, { fetch: vi.fn(async () => new Response('no', { status: 500 })) as unknown as typeof fetch, now: NOW })).toBeUndefined();
    expect(await readTgwPrice('local', 2, { fetch: vi.fn(async () => { throw new Error('x'); }) as unknown as typeof fetch, now: NOW })).toBeUndefined();
    expect(await readTgwPrice('local', 2, { fetch: vi.fn(async () => new Response('not json', { status: 200 })) as unknown as typeof fetch, now: NOW })).toBeUndefined();
    expect(await readTgwPrice('local', 2, { fetch: ok({ metrics: [] }), now: NOW })).toBeUndefined();
    expect(await readTgwPrice('local', 2, { fetch: ok({ ...real, metrics: real.metrics.filter((m) => m.metric_id !== 'Transit_Gateway_per_Connection') }), now: NOW })).toBeUndefined();
  });

  it('ignores a price list or a metric that is not in effect yet', async () => {
    expect(await readTgwPrice('local', 2, { fetch: ok({ ...real, effective_from: '2030-01-01T00:00:00Z' }), now: NOW })).toBeUndefined();
    const later = { ...real, metrics: real.metrics.map((m) => (m.metric_id === 'Transit_Gateway_per_Connection' ? { ...m, effective_from: '2030-01-01T00:00:00Z' } : m)) };
    expect(await readTgwPrice('local', 2, { fetch: ok(later), now: NOW })).toBeUndefined();
  });
});
