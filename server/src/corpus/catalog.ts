import { SourceUnavailable, sourceFetch, type SourceDeps } from './fetch.js';
import type { Entry, Flavor, Input, PartResult } from './types.js';

const CATALOG_BASE =
  'https://cm.globalcatalog.cloud.ibm.com/api/v1-beta/catalogs/1082e7d2-5e2f-0a11-a3bc-f88a8e1931fc/offerings';
const PAGE_SIZE = 20;
const MAX_PAGES = 20;

type Config = { options?: { value?: unknown }[]; key?: string; type?: string; default_value?: unknown; description?: string; required?: boolean; hidden?: boolean };
type Version = {
  version?: string;
  version_locator?: string;
  deprecated?: boolean;
  state?: { current?: string };
  flavor?: { label?: string; name?: string };
  configuration?: Config[];
  licenses?: { name?: string }[];
};
type Kind = { install_kind?: string; versions?: Version[] };
type Offering = {
  id?: string;
  name?: string;
  label?: string;
  short_description?: string;
  long_description?: string;
  tags?: string[];
  url?: string;
  kinds?: Kind[];
  product_kind_label?: string;
};

/** The public catalog page: deployable architectures and software have separate routes, both ending in the offering id. */
export const catalogPageUrl = (o: { name: string; id: string; product_kind_label?: string }): string =>
  `https://cloud.ibm.com/catalog/${o.product_kind_label === 'Deployable architecture' ? 'architecture' : 'content'}/${encodeURIComponent(o.name)}-${o.id}`;

const LICENCE_TERMS: [string, RegExp][] = [
  ['BYOL', /\bbyol\b/i],
  ['Fortinet', /fortinet|fortigate/i],
  ['Check Point', /check ?point/i],
  ['F5', /\bf5\b/i],
  ['SAP', /\bsap\b/i],
];

/** Numeric comparison of dotted versions such as "v8.15.1". */
function compareVersions(a: string, b: string): number {
  const pa = a.match(/\d+/g)?.map(Number) ?? [];
  const pb = b.match(/\d+/g)?.map(Number) ?? [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function firstLine(text: string | undefined): string {
  return (text ?? '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
}

function inputsOf(v: Version): Input[] {
  return (v.configuration ?? [])
    .filter((c) => c.key)
    .map((c) => ({
      name: c.key as string,
      type: c.type ?? 'string',
      default: c.default_value,
      required: c.required === true,
      description: (c.description ?? '').trim(),
      ...(c.hidden === true ? { hidden: true } : {}),
    }));
}

/** Regions only when the version's `region` input lists its options; never inferred. */
function regionsOf(v: Version): string[] | undefined {
  const options = (v.configuration ?? []).find((c) => c.key === 'region')?.options;
  const values = (options ?? []).map((o) => o.value).filter((x): x is string => typeof x === 'string' && x !== '');
  return values.length ? [...new Set(values)] : undefined;
}

/** Each named flavor with its newest version's own locator, inputs and regions. */
function flavorsOf(current: Version[]): Flavor[] {
  const newest = new Map<string, Version>();
  for (const v of current) {
    const name = v.flavor?.name?.trim();
    if (!name || !v.version_locator) continue;
    const have = newest.get(name);
    if (!have || compareVersions(v.version ?? '', have.version ?? '') > 0) newest.set(name, v);
  }
  return [...newest].map(([name, v]) => ({
    name,
    label: (v.flavor?.label ?? name).trim(),
    version: v.version ?? '',
    version_locator: v.version_locator as string,
    inputs: inputsOf(v),
    ...(regionsOf(v) ? { regions: regionsOf(v) } : {}),
  }));
}

/** One entry per offering that installs with Terraform and still has a current version. */
export function catalogEntry(o: Offering, lastChecked: string): Entry | undefined {
  if (!o.name || !o.id) return undefined;
  const versions = (o.kinds ?? []).filter((k) => k.install_kind === 'terraform').flatMap((k) => k.versions ?? []);
  // A version with no state in the listing is taken as consumable; one that says otherwise (validated, pending) is not offered.
  const current = versions.filter((v) => !v.deprecated && (v.state?.current === undefined || v.state.current === 'consumable'));
  if (current.length === 0) return undefined;

  let latest = current[0];
  for (const v of current) if (compareVersions(v.version ?? '', latest.version ?? '') > 0) latest = v;

  const label = (o.label ?? o.name).trim();
  const summary = (o.short_description ?? '').trim() || firstLine(o.long_description) || label;
  const flavors = flavorsOf(current);
  const inputs = inputsOf(latest);

  const evidence = [label, ...(o.tags ?? []).map((t) => t.replace(/[_-]/g, ' ')), ...current.flatMap((v) => (v.licenses ?? []).map((l) => l.name ?? ''))].join('\n');
  const licence = LICENCE_TERMS.filter(([, re]) => re.test(evidence)).map(([name]) => name);

  return {
    id: `catalog:${o.name}`,
    title: label,
    summary,
    when_to_use: `Use when the customer needs "${label}" from the IBM Cloud catalog, which deploys with Terraform.`,
    type: 'deployable',
    tags: o.tags ?? [],
    source: {
      kind: 'catalog',
      url: o.url ?? `${CATALOG_BASE}/${o.id}`,
      page_url: catalogPageUrl({ name: o.name, id: o.id, product_kind_label: o.product_kind_label }),
      offering_id: o.id,
      ...(latest.version_locator ? { version_locator: latest.version_locator } : {}),
    },
    inputs,
    ...(flavors.length ? { variations: flavors.map((f) => f.label), flavors } : {}),
    deploys_with: 'projects',
    ...(licence.length ? { licence } : {}),
    verification: 'documented',
    last_checked: lastChecked,
  };
}

/** The IBM Cloud catalog's Terraform offerings. A failed listing call throws. */
export async function fetchCatalogEntries(deps: SourceDeps, now: Date = new Date()): Promise<PartResult> {
  const lastChecked = now.toISOString();
  const offerings: Offering[] = [];
  let total = Infinity;
  for (let page = 0; offerings.length < total && page < MAX_PAGES; page++) {
    const { text } = await sourceFetch(
      `${CATALOG_BASE}?limit=${PAGE_SIZE}${offerings.length ? `&offset=${offerings.length}` : ''}`,
      deps,
      'application/json',
    );
    let body: { total_count?: unknown; resources?: unknown };
    try {
      body = JSON.parse(text);
    } catch {
      throw new SourceUnavailable('The catalog answered with something that is not JSON.');
    }
    if (!Array.isArray(body.resources)) throw new SourceUnavailable('The catalog answer had no offering list.');
    offerings.push(...(body.resources as Offering[]));
    total = typeof body.total_count === 'number' ? body.total_count : offerings.length;
    if (body.resources.length === 0) break;
  }
  const entries: Entry[] = [];
  const taken = new Set<string>();
  for (const o of offerings) {
    const e = catalogEntry(o, lastChecked);
    if (!e) continue;
    // A second offering with the same name keeps its own id by adding the offering id.
    if (taken.has(e.id)) e.id = `${e.id}~${o.id}`;
    taken.add(e.id);
    entries.push(e);
  }
  return { entries, unchecked: [] };
}
