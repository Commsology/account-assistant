import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { catalogEntry, fetchCatalogEntries } from '../corpus/catalog.js';
import { loadCaveats, ruleMatches } from '../corpus/curated.js';
import { SourceUnavailable, type SourceDeps } from '../corpus/fetch.js';
import { createCorpus } from '../corpus/service.js';
import { createMemoryStore } from '../store/memory.js';
import { entrySchema, flavorOf, referenceAllowed } from '../corpus/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, 'fixtures/catalog-offerings.json'), 'utf8')) as {
  resources: unknown[];
};

function deps(fetchFn: typeof fetch): SourceDeps {
  return { fetchFn, signal: new AbortController().signal };
}

function serving(body: unknown, seen: string[] = []): typeof fetch {
  return (async (url: string | URL | Request) => {
    seen.push(String(url));
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
}

const NOW = new Date('2026-10-30T12:00:00.000Z');

async function load() {
  const seen: string[] = [];
  const r = await fetchCatalogEntries(deps(serving(fixture, seen)), NOW);
  return { ...r, seen, byId: new Map(r.entries.map((e) => [e.id, e])) };
}

describe('fetchCatalogEntries', () => {
  it('one entry per offering with an install_kind terraform kind, type deployable', async () => {
    const { entries, unchecked } = await load();
    expect(unchecked).toEqual([]);
    expect(entries.map((e) => e.id).sort()).toEqual(
      [
        'catalog:2-zone-vpc',
        'catalog:check-point-cloudguard-network-security-management',
        'catalog:deploy-arch-ibm-pvs-sap',
        'catalog:deploy-arch-ibm-slz-ocp',
        'catalog:deploy-arch-ibm-slz-vpc',
        'catalog:deploy-arch-ibm-slz-vsi',
        'catalog:ibm-fortigate-terraform-deploy',
        'catalog:ibm-fortigate-terraform-payg',
        'catalog:ibmcloud_schematics_bigip_multinic_declared-1.0',
      ].sort(),
    );
    for (const e of entries) {
      expect(e.type).toBe('deployable');
      expect(e.verification).toBe('documented');
      expect(e.last_checked).toBe(NOW.toISOString());
      expect(() => entrySchema.parse(e)).not.toThrow();
    }
  });

  it('helm and image-only offerings are skipped', async () => {
    const { byId } = await load();
    expect(byId.has('catalog:vizivault-platform')).toBe(false);
    expect(byId.has('catalog:content-ibm-backup-recovery-ds-connector-7')).toBe(false);
  });

  it('an offering whose versions are all deprecated is skipped', async () => {
    const { byId } = await load();
    expect(byId.has('catalog:all-deprecated-example')).toBe(false);
  });

  it('variations are the distinct flavor labels of non-deprecated versions', async () => {
    const { byId } = await load();
    expect(byId.get('catalog:deploy-arch-ibm-slz-ocp')?.variations).toEqual([
      'Standard - Financial Services edition',
      'QuickStart - Financial Services edition',
    ]);
    expect(byId.get('catalog:2-zone-vpc')?.variations).toBeUndefined();
  });

  it('inputs come from the latest non-deprecated version, hidden inputs kept and marked', async () => {
    const { byId } = await load();
    const ocp = byId.get('catalog:deploy-arch-ibm-slz-ocp');
    expect(ocp?.inputs?.map((i) => i.name)).toEqual(['region', 'kube_version', 'flavor', 'ibmcloud_api_key', 'prefix']);
    expect(ocp?.inputs?.find((i) => i.name === 'kube_version')?.hidden).toBe(true);
    expect(ocp?.inputs?.find((i) => i.name === 'prefix')).not.toHaveProperty('hidden');
    expect(ocp?.inputs?.[0]).toMatchObject({ name: 'region', required: true, type: expect.any(String) });
    expect(ocp?.source.version_locator).toMatch(/\.[0-9a-f-]+-global$/);
  });

  it('source holds offering_id, version_locator and the offering url', async () => {
    const { byId } = await load();
    const raw = (fixture.resources as any[]).find((o) => o.name === 'deploy-arch-ibm-slz-ocp');
    const latest = raw.kinds[0].versions[0];
    expect(byId.get('catalog:deploy-arch-ibm-slz-ocp')?.source).toEqual({
      kind: 'catalog',
      url: raw.url,
      offering_id: raw.id,
      version_locator: latest.version_locator,
      page_url: `https://cloud.ibm.com/catalog/architecture/${raw.name}-${raw.id}`,
    });
  });

  it('page_url is the public catalog page: /catalog/architecture/ for a deployable architecture, /catalog/content/ for software', async () => {
    const { byId } = await load();
    const page = (id: string) => (byId.get(id)?.source as { page_url?: string }).page_url;
    expect(page('catalog:deploy-arch-ibm-slz-vpc')).toBe('https://cloud.ibm.com/catalog/architecture/deploy-arch-ibm-slz-vpc-9fc0fa64-27af-4fed-9dce-47b3640ba739-global');
    expect(page('catalog:2-zone-vpc')).toBe('https://cloud.ibm.com/catalog/content/2-zone-vpc-f10d9ae9-ac94-4718-b24a-3994241ae2a4-global');
    expect(page('catalog:ibm-fortigate-terraform-deploy')).toMatch(/^https:\/\/cloud\.ibm\.com\/catalog\/content\/ibm-fortigate-terraform-deploy-[0-9a-f-]+-global$/);
  });

  it('page_url is a url the reference check accepts, and an entry without one still passes the schema', async () => {
    const { entries } = await load();
    for (const e of entries) expect(referenceAllowed((e.source as { page_url: string }).page_url), e.id).toBe(true);
    const { page_url: _p, ...old } = entries[0].source as { page_url: string };
    expect(entrySchema.safeParse({ ...entries[0], source: old }).success).toBe(true);
  });

  it('deploys_with is projects', async () => {
    const { entries } = await load();
    expect(entries.every((e) => e.deploys_with === 'projects')).toBe(true);
  });

  it('licence lists BYOL, Fortinet, Check Point, F5 or SAP when the label, tags or licenses name them', async () => {
    const { byId } = await load();
    expect(byId.get('catalog:ibm-fortigate-terraform-deploy')?.licence).toEqual(['BYOL', 'Fortinet']);
    expect(byId.get('catalog:ibm-fortigate-terraform-payg')?.licence).toEqual(['Fortinet']);
    expect(byId.get('catalog:check-point-cloudguard-network-security-management')?.licence).toEqual(['Check Point']);
    expect(byId.get('catalog:ibmcloud_schematics_bigip_multinic_declared-1.0')?.licence).toContain('F5');
    expect(byId.get('catalog:deploy-arch-ibm-pvs-sap')?.licence).toEqual(['SAP']);
    expect(byId.get('catalog:2-zone-vpc')?.licence).toBeUndefined();
  });

  it('id is "catalog:<offering name>" and title is the label', async () => {
    const { byId } = await load();
    expect(byId.get('catalog:2-zone-vpc')?.title).toBe('2 Zone VPC');
  });

  it('pages with offset until total_count is reached', async () => {
    const all = fixture.resources;
    const seen: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      seen.push(String(url));
      const offset = Number(new URL(String(url)).searchParams.get('offset') ?? 0);
      const page = all.slice(offset, offset + 5);
      return new Response(JSON.stringify({ total_count: all.length, resources: page }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await fetchCatalogEntries(deps(fetchFn), NOW);
    expect(seen.length).toBe(Math.ceil(all.length / 5));
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((u) => new URL(u).searchParams.get('limit') === '20')).toBe(true);
    expect(seen.map((u) => new URL(u).searchParams.get('offset'))).toEqual([null, '5', '10']);
    expect(r.entries).toHaveLength(9);
  });

  it('a failed listing call throws', async () => {
    const fetchFn = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    await expect(fetchCatalogEntries(deps(fetchFn), NOW)).rejects.toBeInstanceOf(SourceUnavailable);
  });

  it('a listing that is not the expected shape throws', async () => {
    await expect(fetchCatalogEntries(deps(serving({ nope: 1 })), NOW)).rejects.toBeInstanceOf(SourceUnavailable);
  });

  it('every catalog-targeted caveat rule matches at least one entry built from the catalog fixture', async () => {
    const rules = loadCaveats(join(here, '../../../corpus/curated')).filter(
      (r) => r.match.id_prefix === 'catalog:',
    );
    expect(rules.length).toBeGreaterThan(0);
    const { entries } = await load();
    for (const rule of rules) {
      expect(entries.some((e) => ruleMatches(rule, e)), JSON.stringify(rule.match)).toBe(true);
    }
  });
});

describe('flavors', () => {
  const slz = () => (fixture.resources as { name: string }[]).find((r) => r.name === 'deploy-arch-ibm-slz-vpc') as any;

  it('each flavor has its own newest consumable version, locator and inputs', async () => {
    const { byId } = await load();
    const e = byId.get('catalog:deploy-arch-ibm-slz-vpc')!;
    expect(e.flavors?.map((f) => f.name).sort()).toEqual(['fully-configurable', 'quickstart', 'standard']);
    const quick = flavorOf(e, 'quickstart')!;
    expect(quick.version).toBe('v10.0.0');
    expect(quick.label).toBe('QuickStart - Basic and simple');
    expect(quick.version_locator.endsWith('62f88af1-42f3-4196-85e1-68b1babb55cd-global')).toBe(true);
    const full = flavorOf(e, 'fully-configurable')!;
    expect(full.version_locator).not.toBe(quick.version_locator);
    expect(full.inputs.length).toBeGreaterThan(quick.inputs.length);
    expect(flavorOf(e, 'nope')).toBeUndefined();
    expect(e.variations).toEqual(e.flavors!.map((f) => f.label));
    expect(e.source).toMatchObject({ version_locator: quick.version_locator });
    expect(() => entrySchema.parse(e)).not.toThrow();
  });

  it('a deprecated version is skipped', () => {
    const o = structuredClone(slz());
    const vs = o.kinds[0].versions;
    const quick = vs.find((v: any) => v.flavor.name === 'quickstart');
    vs.push({ ...structuredClone(quick), version: 'v11.0.0', version_locator: 'x.deprecated-global', deprecated: true });
    vs.push({ ...structuredClone(quick), version: 'v12.0.0', version_locator: 'x.validated-global', state: { current: 'validated' } });
    const e = catalogEntry(o, 'now')!;
    expect(flavorOf(e, 'quickstart')!.version).toBe('v10.0.0');
  });

  it('regions come only from a region input that lists options', () => {
    const o = structuredClone(slz());
    expect(catalogEntry(o, 'now')!.flavors!.every((f) => f.regions === undefined)).toBe(true);
    for (const v of o.kinds[0].versions) {
      if (v.flavor.name !== 'quickstart') continue;
      const r = v.configuration.find((c: any) => c.key === 'region');
      r.options = [{ displayname: 'Dallas (us-south)', value: 'us-south' }, { displayname: 'Frankfurt (eu-de)', value: 'eu-de' }];
    }
    const e = catalogEntry(o, 'now')!;
    expect(flavorOf(e, 'quickstart')!.regions).toEqual(['us-south', 'eu-de']);
    expect(flavorOf(e, 'standard')!.regions).toBeUndefined();
  });
});

describe('duplicate offering names', () => {
  it('two offerings with one name get catalog:<name> and catalog:<name>~<offering id>', async () => {
    const one = (fixture.resources as any[]).find((o) => o.name === '2-zone-vpc');
    const dup = { ...one, id: 'other-offering-id' };
    const { entries } = await fetchCatalogEntries(deps(serving({ total_count: 2, resources: [one, dup] })), NOW);
    expect(entries.map((e) => e.id).sort()).toEqual(['catalog:2-zone-vpc', 'catalog:2-zone-vpc~other-offering-id']);
  });

  it('both are found by id in the corpus', async () => {
    const one = (fixture.resources as any[]).find((o) => o.name === '2-zone-vpc');
    const dup = { ...one, id: 'other-offering-id' };
    const { entries } = await fetchCatalogEntries(deps(serving({ total_count: 2, resources: [one, dup] })), NOW);
    const corpus = createCorpus({ store: createMemoryStore(), fetchFn: fetch, curatedDir: join(here, 'fixtures/curated-builtin'), fetchers: { catalog: async () => ({ entries, unchecked: [] }), refarch: async () => ({ entries: [], unchecked: [] }), archcenter: async () => ({ entries: [], unchecked: [] }) } });
    await corpus.ready();
    await corpus.refreshIfStale();
    corpus.stop();
    expect(corpus.get('catalog:2-zone-vpc')?.source).toMatchObject({ offering_id: one.id });
    expect(corpus.get('catalog:2-zone-vpc~other-offering-id')?.source).toMatchObject({ offering_id: 'other-offering-id' });
  });

  it('malformed catalog JSON is unavailable, not a crash', async () => {
    const f = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    await expect(fetchCatalogEntries(deps(f), NOW)).rejects.toBeInstanceOf(SourceUnavailable);
  });
});

