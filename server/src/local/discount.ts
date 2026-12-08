// The account's effective discount (issue 290). The laptop app's own code reads IBM Cloud's usage report for the last
// complete month with the user's own key (never the read key: the model's commands run with that one, and it is not
// given billing access), at most once a day per user. Only the month and the percentages are kept, in a 0600 file under
// the app home. Any failure means no figure, never an error: the price then shows only its list-price label.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Deployment } from '../deploy/types.js';

export type Discounts = { month: string; overall: number; services: Record<string, { name: string; percent: number }> };

const BILLING = 'https://billing.cloud.ibm.com/v4/accounts';
const TIMEOUT_MS = 15_000;
/** IBM keeps adding usage to a month for its first days; until this day of the next month, the month before is used. */
const SETTLED_DAY = 5;
const KUBERNETES = 'containers-kubernetes';
const TRANSIT_GATEWAY = 'transit.gateway';
/** The catalog names of the two services a sentence can name, for a report that carries no names. */
const NAMES: Record<string, string> = { [KUBERNETES]: 'Kubernetes Service', [TRANSIT_GATEWAY]: 'Transit Gateway' };

/** The last complete calendar month in UTC, as YYYY-MM. */
export function completeMonth(now: number): string {
  const t = new Date(now);
  const back = t.getUTCDate() < SETTLED_DAY ? 2 : 1;
  const m = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - back, 1));
  return `${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`;
}

type Plan = { billable?: unknown; cost?: unknown; rated_cost?: unknown; currency_code?: unknown };
type Resource = { resource_id?: unknown; resource_name?: unknown; currency_code?: unknown; plans?: unknown };

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
/** 1 - billed / list as a whole percent, or undefined when it is not between 0 and 100. */
const percentOf = (cost: number, rated: number): number | undefined => {
  const p = Math.round((1 - cost / rated) * 100);
  return p >= 0 && p <= 100 ? p : undefined;
};

/**
 * The discount per service and overall from a usage report: 1 - sum(cost) / sum(rated_cost) over the plans, where cost is
 * billed and rated_cost is list. Only billable plans count (a free allowance is listed at its list price but billed 0, which
 * would look like a discount); a plan with no list price is ignored. A report for another month, with no currency or
 * with more than one currency, gives nothing.
 */
export function discountsOf(report: unknown, month: string): Discounts | undefined {
  if (!report || typeof report !== 'object') return undefined;
  const r = report as { month?: unknown; currency_code?: unknown; resources?: unknown };
  if (r.month !== month || typeof r.currency_code !== 'string' || !Array.isArray(r.resources)) return undefined;
  const currency = r.currency_code;
  const services: Discounts['services'] = {};
  let cost = 0;
  let rated = 0;
  for (const res of r.resources as Resource[]) {
    if (res.currency_code !== undefined && res.currency_code !== currency) return undefined;
    if (typeof res.resource_id !== 'string' || !Array.isArray(res.plans)) continue;
    let c = 0;
    let l = 0;
    for (const p of res.plans as Plan[]) {
      if (p.currency_code !== undefined && p.currency_code !== currency) return undefined;
      const pc = num(p.cost);
      const pl = num(p.rated_cost);
      if (p.billable === false || pc === undefined || pl === undefined || pl <= 0) continue;
      c += pc;
      l += pl;
    }
    if (l <= 0) continue;
    cost += c;
    rated += l;
    const percent = percentOf(c, l);
    const name = typeof res.resource_name === 'string' && res.resource_name.trim() ? res.resource_name.trim().slice(0, 100) : (NAMES[res.resource_id] ?? res.resource_id);
    if (percent !== undefined) services[res.resource_id] = { name, percent };
  }
  const overall = rated > 0 ? percentOf(cost, rated) : undefined;
  return overall === undefined ? undefined : { month, overall, services };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthWords = (m: string): string => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const money = (n: number, digits: number): string => n.toLocaleString('en-US', { maximumFractionDigits: digits });

/** The expected bill for a monthly list price, as an estimate, using the service's figure when there is one. */
function expectedWords(listMonthly: number, currency: string, d: Discounts, service?: string): string {
  const s = service ? d.services[service] : undefined;
  const pct = s?.percent ?? d.overall;
  const when = monthWords(d.month);
  const rate = s ? `${s.percent}% on ${s.name} (${d.overall}% overall, in ${when})` : `${d.overall}% overall (in ${when})`;
  return `Expected bill (an estimate): this account's recent discount is about ${rate}, so expect roughly ${money(listMonthly * (1 - pct / 100), 0)} ${currency} a month instead of the ${money(listMonthly, 2)} ${currency} list price.`;
}

/** A deployment's monthly list price and the service it is billed under (none for a catalog package, which builds several). */
function monthlyListOf(dep: Deployment): { amount: number; currency: string; service?: string } | undefined {
  if (dep.engine === 'cluster') {
    const p = dep.cluster_preview?.price;
    return p ? { amount: p.per_month, currency: p.currency, service: KUBERNETES } : undefined;
  }
  if (dep.engine === 'custom') {
    const p = dep.custom?.price;
    return p?.connection_per_month === undefined ? undefined : { amount: p.connection_per_month * p.connections, currency: p.currency, service: TRANSIT_GATEWAY };
  }
  const amount = Number(dep.preview?.monthly_cost);
  return dep.preview?.monthly_cost && Number.isFinite(amount) && amount > 0 ? { amount, currency: dep.preview.currency ?? 'USD' } : undefined;
}

/** The expected-bill sentence for a deployment, or undefined without a figure or a price. */
export function discountNote(dep: Deployment, d: Discounts | undefined): string | undefined {
  const m = d && monthlyListOf(dep);
  return m ? expectedWords(m.amount, m.currency, d, m.service) : undefined;
}

type Cached = { checked_day: string; discounts?: Discounts };

const isPercent = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100;

/** A cache file's contents when they have exactly the shape this module writes, else undefined. */
function cachedOf(v: unknown): Cached | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const c = v as { checked_day?: unknown; discounts?: unknown };
  if (typeof c.checked_day !== 'string') return undefined;
  if (c.discounts === undefined) return { checked_day: c.checked_day };
  const d = c.discounts as { month?: unknown; overall?: unknown; services?: unknown } | null;
  if (!d || typeof d !== 'object' || typeof d.month !== 'string' || !/^\d{4}-\d{2}$/.test(d.month) || !isPercent(d.overall)) return undefined;
  if (!d.services || typeof d.services !== 'object' || Array.isArray(d.services)) return undefined;
  for (const s of Object.values(d.services as Record<string, unknown>)) {
    const x = s as { name?: unknown; percent?: unknown } | null;
    if (!x || typeof x.name !== 'string' || !isPercent(x.percent)) return undefined;
  }
  return c as Cached;
}

/** Reads the cache file without following a link at its name. */
function readCache(file: string): Cached | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    return cachedOf(JSON.parse(fs.readFileSync(fd, 'utf8')));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Writes the cache as a new 0600 file and renames it over the name, so a link left at the name is replaced, never followed. */
function writeCache(file: string, c: Cached): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(c));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
  }
}

export type DiscountSourceDeps = {
  home: string;
  /** An IAM token of the user's own key. Never the read key's. */
  token: () => Promise<string>;
  identity: () => Promise<{ iamId: string; accountId: string }>;
  fetch: typeof fetch;
  now?: () => number;
};

/**
 * The user's discounts, read from billing at most once a day (whatever the answer) and kept in a file of their own. A
 * user whose key cannot read billing gets undefined, and so does any failure.
 */
export function createDiscountSource(deps: DiscountSourceDeps): () => Promise<Discounts | undefined> {
  const now = deps.now ?? Date.now;
  let pending: Promise<Discounts | undefined> | undefined;
  // What was read today, per user, so billing is asked once a day even when the cache file cannot be written.
  const readToday = new Map<string, Cached>();

  async function read(): Promise<Discounts | undefined> {
    let who: { iamId: string; accountId: string };
    try {
      who = await deps.identity();
    } catch {
      return undefined;
    }
    const file = path.join(deps.home, `discount-${createHash('sha256').update(`${who.accountId}:${who.iamId}`).digest('hex').slice(0, 32)}.json`);
    const today = new Date(now()).toISOString().slice(0, 10);
    const known = readToday.get(file) ?? readCache(file);
    if (known?.checked_day === today) return known.discounts;
    const month = completeMonth(now());
    let discounts: Discounts | undefined;
    try {
      const url = `${BILLING}/${encodeURIComponent(who.accountId)}/usage/${month}`;
      const ask = async (u: string) => deps.fetch(u, { headers: { Authorization: `Bearer ${await deps.token()}`, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      let res = await ask(`${url}?_names=true`);
      // The names option refused: once more without it; the two services a sentence names are named here anyway.
      if (res.status === 400) res = await ask(url);
      discounts = res.ok ? discountsOf(await res.json(), month) : undefined;
    } catch {
      discounts = undefined;
    }
    const keep: Cached = { checked_day: today, ...(discounts ? { discounts } : {}) };
    readToday.set(file, keep);
    writeCache(file, keep);
    return discounts;
  }

  return () => {
    pending ??= read().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

const ID = /^[A-Za-z0-9_-]{1,100}$/;

/** GET /discount/:id: the expected-bill sentence for one of the user's deployments, or {} when there is none to give. */
export function discountRouter(deps: { discounts: () => Promise<Discounts | undefined>; deployment: (id: string) => Promise<Deployment | undefined> }): express.Router {
  const router = express.Router();
  router.get('/discount/:id', async (req, res) => {
    const id = String(req.params.id);
    if (!ID.test(id)) return void res.status(404).json({ error: 'Not found' });
    let text: string | undefined;
    try {
      const d = await deps.discounts();
      const dep = d ? await deps.deployment(id) : undefined;
      text = dep && discountNote(dep, d);
    } catch {
      text = undefined;
    }
    res.json(text ? { text } : {});
  });
  return router;
}
