// Issue 290: the account's effective discount, read with the user's own key by the laptop app, once a day, kept as
// percentages only. No real billing call is made: every answer here is a fixture.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeMonth, createDiscountSource, discountNote, discountRouter, discountsOf, type Discounts } from '../local/discount.js';
import { loadLocalConfig } from '../local/config.js';
import { createLocalApp } from '../local/app.js';
import { stubService } from './service-stub.js';
import type { Deployment } from '../deploy/types.js';

/** Shaped like the Usage Reports answer: per plan, cost is billed (after discounts) and rated_cost is list. */
const report = (over: Record<string, unknown> = {}) => ({
  account_id: 'acc1', pricing_country: 'USA', currency_code: 'USD', month: '2026-11', billing_country_code: 'USA', currency_rate: 1,
  resources: [
    { resource_id: 'containers-kubernetes', resource_name: 'Kubernetes Service', billable_cost: 4900, billable_rated_cost: 10000, non_billable_cost: 0, non_billable_rated_cost: 0,
      plans: [
        { plan_id: 'p1', plan_name: 'Bare metal workers', pricing_region: 'eu-de', billable: true, cost: 4000, rated_cost: 8000, usage: [{ metric: 'HOURS', quantity: 730, cost: 4000, rated_cost: 8000 }], discounts: [] },
        { plan_id: 'p2', pricing_region: 'eu-de', billable: true, cost: 900, rated_cost: 2000, usage: [], discounts: [] },
      ] },
    { resource_id: 'transit.gateway', resource_name: 'Transit Gateway', plans: [{ plan_id: 'p3', cost: 60, rated_cost: 100 }] },
    { resource_id: 'free-thing', resource_name: 'Free service', plans: [{ plan_id: 'p4', cost: 0, rated_cost: 0 }] },
    { resource_id: 'is.volume', plans: [{ plan_id: 'p5', cost: 40, rated_cost: 0 }, { plan_id: 'p6', cost: 300, rated_cost: 600 }] },
  ],
  ...over,
});

describe('completeMonth', () => {
  it('is the last calendar month, or the one before in the first four days while IBM still adds usage', () => {
    expect(completeMonth(Date.parse('2026-12-05T00:00:00Z'))).toBe('2026-11');
    expect(completeMonth(Date.parse('2026-12-04T23:59:59Z'))).toBe('2026-10');
    expect(completeMonth(Date.parse('2026-01-10T12:00:00Z'))).toBe('2025-12');
    expect(completeMonth(Date.parse('2026-01-02T12:00:00Z'))).toBe('2025-11');
  });
});

describe('discountsOf', () => {
  it('works out 1 - billed / list per service and overall, ignoring plans with no list price', () => {
    expect(discountsOf(report(), '2026-11')).toEqual({
      month: '2026-11',
      overall: 51,
      services: {
        'containers-kubernetes': { name: 'Kubernetes Service', percent: 51 },
        'transit.gateway': { name: 'Transit Gateway', percent: 40 },
        'is.volume': { name: 'is.volume', percent: 50 },
      },
    });
  });
  it('names the two services a sentence can name even when the report gives no names', () => {
    const r = report({ resources: report().resources.map(({ resource_name: _n, ...rest }) => rest) });
    const got = discountsOf(r, '2026-11')!;
    expect(got.services['containers-kubernetes']!.name).toBe('Kubernetes Service');
    expect(got.services['transit.gateway']!.name).toBe('Transit Gateway');
    expect(got.services['is.volume']!.name).toBe('is.volume');
  });
  it('counts only billable plans, so a free allowance at list price does not inflate the discount', () => {
    const r = report();
    (r.resources[0] as { plans: Record<string, unknown>[] }).plans.push({ plan_id: 'free', billable: false, cost: 0, rated_cost: 5000 });
    r.resources.push({ resource_id: 'lite-only', resource_name: 'Lite', plans: [{ plan_id: 'lite', billable: false, cost: 0, rated_cost: 300 }] } as never);
    const got = discountsOf(r, '2026-11')!;
    expect(got.services['containers-kubernetes']!.percent).toBe(51);
    expect(got.services['lite-only']).toBeUndefined();
    expect(got.overall).toBe(51);
  });
  it('refuses a report with mixed currencies', () => {
    const r = report();
    (r.resources[1] as { plans: Record<string, unknown>[] }).plans[0]!.currency_code = 'EUR';
    expect(discountsOf(r, '2026-11')).toBeUndefined();
    expect(discountsOf(report({ resources: [{ resource_id: 'x', currency_code: 'EUR', plans: [{ cost: 1, rated_cost: 2 }] }] }), '2026-11')).toBeUndefined();
  });
  it('refuses a report for another month, with no currency, or with nothing at list price', () => {
    expect(discountsOf(report({ month: '2026-12' }), '2026-11')).toBeUndefined();
    expect(discountsOf(report({ currency_code: undefined }), '2026-11')).toBeUndefined();
    expect(discountsOf(report({ resources: [{ resource_id: 'x', plans: [{ cost: 0, rated_cost: 0 }] }] }), '2026-11')).toBeUndefined();
    expect(discountsOf('not a report', '2026-11')).toBeUndefined();
  });
  it('leaves out a service billed above its list price, and gives no figure when the account as a whole is', () => {
    const r = report({ resources: [...report().resources, { resource_id: 'odd', plans: [{ cost: 5, rated_cost: 1 }] }] });
    expect(discountsOf(r, '2026-11')!.services.odd).toBeUndefined();
    expect(discountsOf(report({ resources: [{ resource_id: 'odd', plans: [{ cost: 5, rated_cost: 1 }] }] }), '2026-11')).toBeUndefined();
  });
});

const d: Discounts = { month: '2026-11', overall: 49, services: { 'containers-kubernetes': { name: 'Kubernetes Service', percent: 51 }, 'transit.gateway': { name: 'Transit Gateway', percent: 40 } } };

const base: Deployment = { id: 'd-1', iam_id: 'u1', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'n', region: 'eu-de', resource_group: 'rg', inputs: {}, state: 'validated' } as Deployment;

describe('discountNote', () => {
  it('uses the Kubernetes Service figure for a ROVS cluster', () => {
    const c = { ...base, engine: 'cluster', cluster_preview: { creates: [], checked_at: 't', price: { worker_part: 1, licence_part: 1, per_worker_hour: 2, workers: 6, per_hour: 40.59, per_month: 29630.7, currency: 'USD' } } } as Deployment;
    expect(discountNote(c, d)).toBe('Expected bill (an estimate): this account\'s recent discount is about 51% on Kubernetes Service (49% overall, in November 2026), so expect roughly 14,519 USD a month instead of the 29,630.7 USD list price.');
  });
  it('uses the Transit Gateway figure for a custom build, from the connection price', () => {
    const c = { ...base, engine: 'custom', custom: { price: { connection_per_month: 50, connections: 2, routing: 'local', currency: 'USD' } } } as unknown as Deployment;
    expect(discountNote(c, d)).toBe('Expected bill (an estimate): this account\'s recent discount is about 40% on Transit Gateway (49% overall, in November 2026), so expect roughly 60 USD a month instead of the 100 USD list price.');
  });
  it('uses the overall figure for a catalog package, and when the service has no figure', () => {
    const c = { ...base, preview: { add: 1, update: 0, destroy: 0, resources: [], monthly_cost: '200', currency: 'USD', validated_at: 't', validated_version: 1 } } as Deployment;
    expect(discountNote(c, d)).toBe('Expected bill (an estimate): this account\'s recent discount is about 49% overall (in November 2026), so expect roughly 102 USD a month instead of the 200 USD list price.');
    const k = { ...base, engine: 'cluster', cluster_preview: { creates: [], checked_at: 't', price: { worker_part: 1, licence_part: 1, per_worker_hour: 2, workers: 1, per_hour: 1, per_month: 100, currency: 'USD' } } } as Deployment;
    expect(discountNote(k, { ...d, services: {} })).toContain('about 49% overall (in November 2026), so expect roughly 51 USD');
  });
  it('says nothing without a figure or without a price', () => {
    expect(discountNote({ ...base, preview: { add: 1, update: 0, destroy: 0, resources: [], monthly_cost: '200', validated_at: 't', validated_version: 1 } } as Deployment, undefined)).toBeUndefined();
    expect(discountNote(base, d)).toBeUndefined();
  });
});

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});
const tmpHome = () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-discount-'));
  homes.push(h);
  return h;
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function billing(answer: () => Response) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const f = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    return answer();
  });
  return { f: f as unknown as typeof fetch, calls };
}

describe('createDiscountSource', () => {
  const now = () => Date.parse('2026-12-05T10:00:00Z');
  const who = (iamId = 'iam-u1', accountId = 'acc1') => async () => ({ iamId, accountId });

  it("reads the last complete month with the user's own token and keeps only percentages, in a 0600 file", async () => {
    const home = tmpHome();
    const b = billing(() => json(200, report()));
    const source = createDiscountSource({ home, token: async () => 'user-token', identity: who(), fetch: b.f, now });
    expect(await source()).toMatchObject({ month: '2026-11', overall: 51 });
    expect(b.calls).toEqual([{ url: 'https://billing.cloud.ibm.com/v4/accounts/acc1/usage/2026-11?_names=true', auth: 'Bearer user-token' }]);
    const files = fs.readdirSync(home).filter((n) => n.startsWith('discount-'));
    expect(files).toHaveLength(1);
    const file = path.join(home, files[0]!);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(file, 'utf8');
    for (const word of ['cost', 'rated_cost', 'plan', 'Bare metal workers', '4900', '10000', 'user-token', 'acc1', 'iam-u1']) expect(text, word).not.toContain(word);
    expect(JSON.parse(text)).toEqual({ checked_day: '2026-12-05', discounts: { month: '2026-11', overall: 51, services: expect.any(Object) } });
  });

  it('reads at most once a day, also across app restarts', async () => {
    const home = tmpHome();
    const b = billing(() => json(200, report()));
    await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now })();
    await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now })();
    expect(b.calls).toHaveLength(1);
    await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now: () => Date.parse('2026-12-06T01:00:00Z') })();
    expect(b.calls).toHaveLength(2);
  });

  it('asks again once without names when the names option is refused, and keeps only that answer', async () => {
    const home = tmpHome();
    const b = billing(() => (b.calls.at(-1)!.url.endsWith('?_names=true') ? json(400, {}) : json(200, report({ resources: report().resources.map(({ resource_name: _n, ...rest }) => rest) }))));
    const source = createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now });
    expect((await source())!.services['containers-kubernetes']!.name).toBe('Kubernetes Service');
    expect(b.calls.map((c) => c.url)).toEqual(['https://billing.cloud.ibm.com/v4/accounts/acc1/usage/2026-11?_names=true', 'https://billing.cloud.ibm.com/v4/accounts/acc1/usage/2026-11']);
    expect(await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now })()).toMatchObject({ overall: 51 });
    expect(b.calls).toHaveLength(2);
  });

  it('a cache file of the wrong shape, or a link, is treated as absent', async () => {
    for (const bad of [{ checked_day: '2026-12-05', discounts: { month: '2026-11' } }, { checked_day: '2026-12-05', discounts: { month: '2026-11', overall: 'x', services: {} } }, { checked_day: 5 }, []]) {
      const home = tmpHome();
      const b = billing(() => json(200, report()));
      const source = createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now });
      await source();
      const file = path.join(home, fs.readdirSync(home).find((n) => n.startsWith('discount-'))!);
      fs.writeFileSync(file, JSON.stringify(bad));
      const fresh = billing(() => json(200, report()));
      expect(await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: fresh.f, now })(), JSON.stringify(bad)).toMatchObject({ overall: 51 });
      expect(fresh.calls).toHaveLength(1);
    }
  });

  it('never writes through a link at the cache path, and still asks billing once a day when the file cannot be written', async () => {
    const home = tmpHome();
    const b = billing(() => json(200, report()));
    await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now })();
    const name = fs.readdirSync(home).find((n) => n.startsWith('discount-'))!;
    const file = path.join(home, name);
    const victim = path.join(home, 'victim.txt');
    fs.writeFileSync(victim, 'keep me');
    fs.rmSync(file);
    fs.symlinkSync(victim, file);
    const again = billing(() => json(200, report()));
    expect(await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: again.f, now })()).toMatchObject({ overall: 51 });
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);

    const ro = tmpHome();
    fs.chmodSync(ro, 0o500);
    const c = billing(() => json(200, report()));
    const source = createDiscountSource({ home: ro, token: async () => 't', identity: who(), fetch: c.f, now });
    expect(await source()).toMatchObject({ overall: 51 });
    expect(await source()).toMatchObject({ overall: 51 });
    fs.chmodSync(ro, 0o700);
    expect(c.calls).toHaveLength(1);
  });

  it('a 403 gives no figure and no error, and is not asked again the same day', async () => {
    const home = tmpHome();
    const b = billing(() => json(403, { errors: [{ code: 'forbidden' }] }));
    const source = createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now });
    expect(await source()).toBeUndefined();
    expect(await source()).toBeUndefined();
    expect(await createDiscountSource({ home, token: async () => 't', identity: who(), fetch: b.f, now })()).toBeUndefined();
    expect(b.calls).toHaveLength(1);
  });

  it('any other failure gives no figure and never throws', async () => {
    for (const fail of [
      async () => { throw new Error('network'); },
      async () => new Response('not json', { status: 200 }),
      async () => json(500, {}),
    ]) {
      const source = createDiscountSource({ home: tmpHome(), token: async () => 't', identity: who(), fetch: vi.fn(fail) as unknown as typeof fetch, now });
      expect(await source()).toBeUndefined();
    }
    const noToken = createDiscountSource({ home: tmpHome(), token: async () => { throw new Error('iam down'); }, identity: who(), fetch: vi.fn() as unknown as typeof fetch, now });
    expect(await noToken()).toBeUndefined();
    const noIdentity = createDiscountSource({ home: tmpHome(), token: async () => 't', identity: async () => { throw new Error('x'); }, fetch: vi.fn() as unknown as typeof fetch, now });
    expect(await noIdentity()).toBeUndefined();
  });

  it('keeps each user apart: a colleague without billing access never sees the figure another user read', async () => {
    const home = tmpHome();
    await createDiscountSource({ home, token: async () => 'a', identity: who('iam-a'), fetch: billing(() => json(200, report())).f, now })();
    const colleague = billing(() => json(403, {}));
    expect(await createDiscountSource({ home, token: async () => 'b', identity: who('iam-b'), fetch: colleague.f, now })()).toBeUndefined();
    expect(colleague.calls).toHaveLength(1);
    expect(fs.readdirSync(home).filter((n) => n.startsWith('discount-'))).toHaveLength(2);
  });
});

describe('discountRouter', () => {
  const cluster = { ...base, engine: 'cluster', cluster_preview: { creates: [], checked_at: 't', price: { worker_part: 1, licence_part: 1, per_worker_hour: 2, workers: 1, per_hour: 1, per_month: 100, currency: 'USD' } } } as Deployment;
  const app = (discounts: Discounts | undefined, deployment = vi.fn(async () => cluster as Deployment | undefined)) => {
    const a = express();
    a.use('/api', discountRouter({ discounts: async () => discounts, deployment }));
    return { a, deployment };
  };
  it('answers the sentence when the figure is known', async () => {
    const r = await request(app(d).a).get('/api/discount/d-1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ text: expect.stringContaining('about 51% on Kubernetes Service') });
  });
  it('answers {} without a figure, and does not read the deployment', async () => {
    const { a, deployment } = app(undefined);
    expect((await request(a).get('/api/discount/d-1')).body).toEqual({});
    expect(deployment).not.toHaveBeenCalled();
  });
  it('answers {} when the discount read itself fails', async () => {
    const a = express();
    a.use('/api', discountRouter({ discounts: async () => { throw new Error('boom'); }, deployment: vi.fn() }));
    const r = await request(a).get('/api/discount/d-1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({});
  });
  it('answers {} when the deployment cannot be read, and 404 for a bad id', async () => {
    expect((await request(app(d, vi.fn(async () => { throw new Error('down'); })).a).get('/api/discount/d-1')).body).toEqual({});
    expect((await request(app(d).a).get('/api/discount/a.b')).status).toBe(404);
  });
});

describe('the laptop app', () => {
  it("reads billing with the user's own key, never the read key, and serves the sentence", async () => {
    const home = tmpHome();
    const seen: { url: string; auth?: string }[] = [];
    const f = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      seen.push({ url, auth });
      if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'k' });
      if (url.includes('/identity/token')) return json(200, { access_token: String(init?.body).includes('fake-read-key') ? 'read-token' : 'own-token', expiration: 9_999_999_999 });
      if (url.startsWith('https://billing.cloud.ibm.com/')) return json(200, report({ month: completeMonth(Date.now()) }));
      throw new Error(`unexpected ${url}`);
    });
    const config = loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' }, { home });
    const cluster = { ...base, engine: 'cluster', cluster_preview: { creates: [], checked_at: 't', price: { worker_part: 1, licence_part: 1, per_worker_hour: 2, workers: 1, per_hour: 1, per_month: 100, currency: 'USD' } } } as Deployment;
    const app = createLocalApp({
      config, fetch: f as never, staticDir: '/nonexistent', chatByModel: {} as never, runAudit: vi.fn() as never, runTidy: vi.fn() as never,
      service: stubService({ token: vi.fn(async () => 'service-user-token'), deployment: vi.fn(async () => cluster) }),
      secret: randomBytes(32), runToken: 'fake-run-token-0000', newCode: () => randomBytes(32).toString('hex'),
    });
    app.locals.port = 47125;
    const r = await request(app).get('/api/discount/d-1').set({ Host: '127.0.0.1:47125', Authorization: 'Bearer fake-run-token-0000' });
    expect(r.status).toBe(200);
    expect(r.body.text).toContain('about 51% on Kubernetes Service');
    const bill = seen.filter((s) => s.url.startsWith('https://billing.cloud.ibm.com/'));
    expect(bill).toHaveLength(1);
    expect(bill[0]!.auth).toBe('Bearer service-user-token');
    expect(seen.some((s) => s.auth === 'Bearer read-token')).toBe(false);
  });
});
