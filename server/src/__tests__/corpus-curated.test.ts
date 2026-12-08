import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BODY_MAX, BODY_MIN, REFERENCES_MAX, canDeploy, entrySchema, referenceAllowed, type Entry } from '../corpus/types.js';
import { applyCaveats, loadCaveats, loadCurated, ruleMatches } from '../corpus/curated.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../corpus/curated');
const entries = loadCurated(DIR);
const rules = loadCaveats(DIR);

/** Customer names that must never appear in the corpus, one per line. The file is not in git, so no source file names a customer. */
const CUSTOMER_NAMES_FILE = 'customer-names.local.txt';
const customerNamesPath = join(dirname(fileURLToPath(import.meta.url)), '../../..', CUSTOMER_NAMES_FILE);
const customerNames = existsSync(customerNamesPath)
  ? readFileSync(customerNamesPath, 'utf8').split('\n').map((line) => line.trim().toLowerCase()).filter(Boolean)
  : [];

/** Where a linked entry's source.url may point. Built-in entries have no source.url. */
function citationAllowed(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.hostname === 'cloud.ibm.com') return u.pathname.startsWith('/docs/');
  if (u.hostname === 'www.ibm.com') return u.pathname.startsWith('/think/architectures/');
  if (u.hostname === 'cm.globalcatalog.cloud.ibm.com') return true;
  return false;
}

function fakeEntry(over: Partial<Entry> & { id: string; title: string }): Entry {
  return {
    summary: 's', when_to_use: 'w', type: 'deployable', tags: [],
    source: { kind: 'catalog', url: 'https://cm.globalcatalog.cloud.ibm.com/api/v1-beta/offering/x' },
    verification: 'documented', last_checked: '2026-10-30',
    ...over,
  };
}

describe('curated corpus files', () => {
  it('every file in corpus/curated parses and every entry passes entrySchema', () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'caveats.json').sort();
    expect(files).toContain('practice.json');
    for (const f of files) expect(f === 'practice.json' || f === 'deployable-rovs.json' || f === 'pattern-transit-gateway.json' || /^knowledge-[a-z0-9-]+\.json$/.test(f), f).toBe(true);
    for (const f of files) {
      const raw = JSON.parse(readFileSync(join(DIR, f), 'utf8')) as unknown[];
      expect(raw.length).toBeGreaterThan(0);
      for (const e of raw) expect(entrySchema.safeParse(e).success, `${f}: ${(e as Entry).id}`).toBe(true);
    }
    expect(entries.length).toBeGreaterThanOrEqual(14);
  });

  it('no entry names a person in text a user sees, and no id uses a name', () => {
    const NAME = /\bneil\b|neil's|neil taylor/i;
    for (const e of entries) {
      expect(e.id.startsWith('neil:'), e.id).toBe(false);
      for (const f of userText(e)) expect(NAME.test(f), `${e.id}: ${f}`).toBe(false);
    }
  });

  it('a body of only whitespace is rejected, however long', () => {
    const e = {
      id: 'kb:test:blank', title: 't', summary: 's', when_to_use: 'w', type: 'doc', tags: [],
      source: { kind: 'built-in' }, body: ' \n'.repeat(200),
      references: [{ title: 'r', url: 'https://cloud.ibm.com/docs/vpc' }],
      verification: 'documented', last_checked: '2026-10-30',
    };
    expect(entrySchema.safeParse(e).success).toBe(false);
  });

  it('ids are unique across files', () => {
    const ids = entries.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every linked entry's url passes the citation allow-list, and built-in entries have none", () => {
    for (const e of entries) {
      if (e.source.kind === 'built-in') expect('url' in e.source, e.id).toBe(false);
      else expect(citationAllowed(e.source.url), `${e.id}: ${e.source.url}`).toBe(true);
    }
  });

  it('every non-built-in source is a docs or web page', () => {
    for (const e of entries.filter((x) => x.source.kind !== 'built-in')) expect(['docs', 'web']).toContain(e.source.kind);
  });

  it('built-in entries have a body in range and 1 to 6 references on the allow-list', () => {
    for (const e of entries.filter((x) => x.source.kind === 'built-in')) {
      expect(e.body!.length, e.id).toBeGreaterThanOrEqual(BODY_MIN);
      expect(e.body!.length, e.id).toBeLessThanOrEqual(BODY_MAX);
      expect(e.references!.length, e.id).toBeGreaterThanOrEqual(1);
      expect(e.references!.length, e.id).toBeLessThanOrEqual(REFERENCES_MAX);
      for (const r of e.references!) expect(referenceAllowed(r.url), `${e.id}: ${r.url}`).toBe(true);
    }
  });

  it('built-in entries are doc or practice, never pattern, apart from pattern:transit-gateway; the only deployable one is rovs:cluster', () => {
    for (const e of entries.filter((x) => x.source.kind === 'built-in' && x.id !== 'rovs:cluster' && x.id !== 'pattern:transit-gateway')) expect(['doc', 'practice'], e.id).toContain(e.type);
  });

  it('the only curated deployable is rovs:cluster', () => {
    expect(entries.filter((e) => e.type === 'deployable').map((e) => e.id)).toEqual(['rovs:cluster']);
  });

  it('curated loader accepts rovs:cluster with deploys_with kubernetes-service', () => {
    const e = entries.find((x) => x.id === 'rovs:cluster')!;
    expect(e.deploys_with).toBe('kubernetes-service');
    expect(e.verification).toBe('documented');
    expect(e.flavors?.map((f) => f.name)).toEqual(['rovs']);
    expect(e.flavors![0]!.inputs.map((i) => i.name)).toEqual(['vpc_deployment_id', 'zones', 'worker_flavor', 'workers_per_zone', 'openshift_version', 'storage', 'subnets']);
    expect(e.regions).toEqual(['us-south', 'us-east', 'ca-tor', 'ca-mon', 'eu-de']);
  });

  it('pattern entries have inputs', () => {
    for (const p of entries.filter((e) => e.type === 'pattern')) expect((p.inputs?.length ?? 0) + (p.flavors?.[0]?.inputs.length ?? 0) > 0, p.id).toBe(true);
  });

  it('curated pattern entry loads', () => {
    const e = entries.find((x) => x.id === 'pattern:transit-gateway')!;
    expect(e.type).toBe('pattern');
    expect(e.deploys_with).toBe('schematics');
    expect(e.verification).toBe('documented');
    expect(canDeploy(e)).toBe(true);
    expect(e.flavors?.map((f) => f.name)).toEqual(['vpc-join']);
    expect(e.flavors![0]!.inputs.map((i) => i.name)).toEqual(['name', 'vpc_crns', 'routing']);
    const tf = e.terraform as { terraform: { required_providers: { ibm: { version: string } } }; resource: Record<string, unknown>; data?: Record<string, unknown>; variable: Record<string, unknown> };
    expect(Object.keys(tf.resource).sort()).toEqual(['ibm_tg_connection', 'ibm_tg_gateway']);
    expect(Object.keys(tf.data ?? {}).filter((k) => k !== 'ibm_is_vpc')).toEqual([]);
    expect(Object.keys(tf.variable).sort()).toEqual(['deployment_tag', 'global', 'iam_token', 'name', 'resource_group_id', 'vpc_crns']);
    expect(tf.terraform.required_providers.ibm.version).toBe('1.84.0');
  });

  it('a missing terraform file is an error naming the entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cur-'));
    const base = JSON.parse(JSON.stringify(entries.find((x) => x.id === 'pattern:transit-gateway')));
    delete base.terraform;
    base.terraform_file = 'terraform/nope.tf.json';
    writeFileSync(join(dir, 'p.json'), JSON.stringify([base]));
    expect(() => loadCurated(dir)).toThrow(/pattern:transit-gateway.*nope\.tf\.json/);
  });

  it.skipIf(customerNames.length === 0)('nothing names a customer', () => {
    const text = JSON.stringify(entries).toLowerCase();
    const found = customerNames.filter((name) => text.includes(name)).length;
    expect(found, `${found} name(s) from ${CUSTOMER_NAMES_FILE} appear in the curated entries`).toBe(0);
  });
});

/** A dotted run of four numbers is an address, unless it follows "version", "v", "build" or "release", or a part is over 255. */
const ipAddress = {
  test(text: string): boolean {
    for (const m of text.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)) {
      if (m[0].split('.').some((n) => Number(n) > 255)) continue;
      if (/\b(?:version|v|build|release)\.?\s{0,2}$/i.test(text.slice(Math.max(0, m.index - 12), m.index))) continue;
      return true;
    }
    return false;
  },
};

const LEAKS: [string, { test(text: string): boolean }][] = [
  ['url', /https?:\/\//i],
  ['@name', /(^|[\s(])@[A-Za-z][\w.-]*/],
  ['hostname', /\b(?:[a-z0-9-]+\.){2,}[a-z]{2,}\b/i],
  ['host:port', /\b[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{2,5}\b/i],
  ['w3 or github.ibm.com', /\b(?:w3|github)\.ibm\.com\b/i],
  ['private github account', /github\.com\/neil1taylor|neilrtaylor/i],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['long key', /\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}\b/],
  ['ip address', ipAddress],
  ['email', /[\w.+-]+@[\w-]+\.[\w.-]+/],
  ['home path', /\/(?:Users|home)\//],
  ['credential', /(?:api[_ -]?key|apikey|token|password|passwd|secret|bearer)\s*[:=]/i],
];

/** Every field a user can see or the model can quote, as [field, text]. */
function userText(e: Entry): string[] {
  return [
    e.title, e.summary, e.when_to_use, ...(e.caveats ?? []), ...e.tags,
    ...(e.inputs ?? []).flatMap((i) => [i.name, i.description ?? '']),
    e.body ?? '', ...(e.references ?? []).map((r) => r.title),
  ];
}

/** Leaks in one entry. A body may link only to pages on the reference allow-list, so those links are checked, then removed before the scan. */
function leaksIn(e: Entry): string[] {
  const hits: string[] = [];
  const scan = (field: string, text: string, skip: string[] = []) => {
    for (const [name, re] of LEAKS) if (!skip.includes(name) && re.test(text)) hits.push(`${e.id} ${field}: ${name}`);
  };
  scan('title', e.title);
  scan('summary', e.summary);
  scan('when_to_use', e.when_to_use);
  for (const c of e.caveats ?? []) scan('caveat', c);
  const quiet = ['url', '@name', 'ip address', 'credential'];
  for (const t of e.tags) scan('tag', t, quiet);
  for (const i of e.inputs ?? []) {
    scan('input name', i.name, quiet);
    scan('input description', i.description, quiet);
    if (i.default !== null && i.default !== undefined) scan('input default', JSON.stringify(i.default), quiet);
  }
  if (e.body !== undefined) {
    const urls = e.body.match(/https?:\/\/[^\s)>"'`]+/g) ?? [];
    for (const u of urls) if (!referenceAllowed(u)) hits.push(`${e.id} body: link off the allow-list`);
    scan('body', urls.reduce((t, u) => t.replace(u, ''), e.body));
  }
  for (const r of e.references ?? []) {
    scan('reference title', r.title);
    if (!referenceAllowed(r.url)) hits.push(`${e.id} reference url: off the allow-list`);
    if (/neil1taylor|neilrtaylor|github\.ibm\.com/i.test(r.url)) hits.push(`${e.id} reference url: private account`);
  }
  return hits;
}

describe('built-in verification', () => {
  it('every entry is documented, because the app itself has tested none', () => {
    expect(entries.filter((e) => e.verification !== 'documented').map((e) => e.id)).toEqual([]);
  });
});

describe('no leaks', () => {
  const withCaveats = applyCaveats(entries, rules);

  it('no title, summary, when_to_use, caveat, tag, input, body or reference holds a URL, host, @name, key, address or path', () => {
    expect(withCaveats.flatMap(leaksIn)).toEqual([]);
  });

  it('the scan catches a planted leak in a body, a reference title and a reference url', () => {
    const planted = {
      id: 'kb:test:planted', title: 't', summary: 's', when_to_use: 'w', type: 'doc', tags: [],
      source: { kind: 'built-in' },
      body: 'Connect to 10.1.2.3 then open https://example.com/x and see https://cloud.ibm.com/docs/vpc',
      references: [
        { title: 'Mail me at a@b.example', url: 'https://github.com/neil1taylor/vsa/blob/main/a.md' },
        { title: 'Fine', url: 'https://cloud.ibm.com/docs/vpc' },
      ],
      verification: 'documented', last_checked: '2026-10-30',
    } as unknown as Entry;
    const hits = leaksIn(planted).join('\n');
    expect(hits).toContain('body: ip address');
    expect(hits).toContain('body: link off the allow-list');
    expect(hits).toContain('reference title: email');
    expect(hits).toContain('reference url: off the allow-list');
    expect(hits).toContain('reference url: private account');
  });

  it('a four-part version number is not an address, but a real address still is', () => {
    expect(ipAddress.test('OpenShift version 7.7.4.19 was used')).toBe(false);
    expect(ipAddress.test('build 7.7.4.19')).toBe(false);
    expect(ipAddress.test('release v 1.2.3.4')).toBe(false);
    expect(ipAddress.test('part 300.1.2.3 is over 255')).toBe(false);
    expect(ipAddress.test('Connect to 10.1.2.3 now')).toBe(true);
    expect(ipAddress.test('version 7.7.4.19 then 10.1.2.3')).toBe(true);
    expect(ipAddress.test('the version of 10.1.2.3')).toBe(true);
  });

  it('no curated practice entry duplicates a refreshed Architecture Center page', () => {
    expect(entries.filter((e) => e.id.startsWith('practice:well-architected'))).toEqual([]);
  });

  it('every pattern entry says it deploys with schematics', () => {
    for (const e of entries.filter((x) => x.type === 'pattern')) expect(e.deploys_with, e.id).toBe('schematics');
  });
});

describe('caveat rules', () => {
  it('are valid and each names a generic provenance, not a repo path', () => {
    expect(rules.length).toBeGreaterThan(5);
    for (const r of rules) {
      expect(r.caveat.length).toBeGreaterThan(20);
      expect(r.source).toMatch(/^owner's VPC notes, /);
      expect(r.source).not.toMatch(/[/\\]|\.md$/);
      expect(r.match.id_prefix || r.match.title_includes).toBeTruthy();
    }
  });

  it('every rule matches at least one curated entry, unless it targets catalog entries (Ruling B)', () => {
    for (const r of rules) {
      if (r.match.id_prefix?.startsWith('catalog:')) continue;
      expect(entries.some((e) => ruleMatches(r, e)), JSON.stringify(r.match)).toBe(true);
    }
  });

  it('catalog-targeting rules match the known offering labels', () => {
    const labels = [
      'Landing zone for applications with virtual servers',
      'Landing zone for containerized applications with OpenShift',
      'Cloud foundation for VPC',
      'Fortinet FortiGate VM NGFW (BYOL) - Single',
      'Fortinet FortiGate VM NGFW (BYOL) - A/P HA',
      'Fortinet FortiGate VM NGFW (BYOL) - Cross Zone A/P HA',
    ];
    for (const label of labels) {
      const e = fakeEntry({ id: `catalog:${label}`, title: label });
      expect(rules.some((r) => ruleMatches(r, e)), label).toBe(true);
    }
  });

  it('applyCaveats adds the caveat to a matching catalog entry, without changing the input', () => {
    const input = [fakeEntry({ id: 'catalog:fortigate-single', title: 'Fortinet FortiGate VM NGFW (BYOL) - Single' }), fakeEntry({ id: 'catalog:2-zone-vpc', title: 'Two zone VPC' })];
    const out = applyCaveats(input, rules);
    expect(out[0].caveats?.join(' ')).toContain('pay-as-you-go');
    expect(out[1].caveats ?? []).toEqual([]);
    expect(input[0].caveats).toBeUndefined();
    expect(out[0]).not.toBe(input[0]);
  });

  it('applyCaveats keeps existing caveats and does not duplicate', () => {
    const rule = { match: { id_prefix: 'x:' }, caveat: 'Be careful here, please.', source: 'a.md' };
    const e = fakeEntry({ id: 'x:1', title: 't', caveats: ['Old caveat.'] });
    const once = applyCaveats([e], [rule]);
    expect(once[0].caveats).toEqual(['Old caveat.', 'Be careful here, please.']);
    expect(applyCaveats(once, [rule])[0].caveats).toEqual(['Old caveat.', 'Be careful here, please.']);
  });

  it('applies to curated entries too: Activity Tracker', () => {
    const out = applyCaveats(entries, rules);
    expect(out.find((e) => e.id === 'practice:atracker')?.caveats?.join(' ')).toContain('retired');
  });
});

describe('loadCurated errors', () => {
  it('throws naming the file and the entry on an invalid entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'curated-'));
    const good = fakeEntry({ id: 'a:1', title: 't', type: 'doc', source: { kind: 'docs', url: 'https://cloud.ibm.com/docs/x?topic=x' } });
    writeFileSync(join(dir, 'one.json'), JSON.stringify([good, { ...good, id: 'a:2', type: 'bogus' }]));
    expect(() => loadCurated(dir)).toThrow(/one\.json.*a:2/);
  });

  it('throws on a duplicate id across files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'curated-'));
    const e = fakeEntry({ id: 'a:1', title: 't', type: 'doc', source: { kind: 'docs', url: 'https://cloud.ibm.com/docs/x?topic=x' } });
    writeFileSync(join(dir, 'one.json'), JSON.stringify([e]));
    writeFileSync(join(dir, 'two.json'), JSON.stringify([e]));
    expect(() => loadCurated(dir)).toThrow(/duplicate.*a:1/i);
  });

  it('ignores caveats.json and reads an empty dir as no entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'curated-'));
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'caveats.json'), '[]');
    expect(loadCurated(dir)).toEqual([]);
  });
});

describe('landing zone caveat rules', () => {
  it('do not match the Power Virtual Server landing zone title', () => {
    const powervs = fakeEntry({ id: 'catalog:powervs-lz', title: 'Power Virtual Server with VPC landing zone' });
    const landing = rules.filter((r) => r.caveat.includes('landing zone'));
    expect(landing.length).toBeGreaterThan(0);
    expect(landing.some((r) => ruleMatches(r, powervs))).toBe(false);
  });
});

describe('referenceAllowed rejects links that are not what they look like', () => {
  it('rejects a string the parser rewrites, such as spaces or brackets', () => {
    expect(referenceAllowed('https://cloud.ibm.com/docs/vpc?topic=a [IBM sign-in](https://evil.example)')).toBe(false);
    expect(referenceAllowed('https://cloud.ibm.com/docs/vpc topic')).toBe(false);
    expect(referenceAllowed('https://cloud.ibm.com/docs/vpc?topic=vpc-about')).toBe(true);
  });

  it('matches a prefix exactly or as a folder, so /think/architecturesX is refused', () => {
    expect(referenceAllowed('https://www.ibm.com/think/architectures')).toBe(true);
    expect(referenceAllowed('https://www.ibm.com/think/architectures/a-b')).toBe(true);
    expect(referenceAllowed('https://www.ibm.com/think/architecturesX')).toBe(false);
  });

  it('allows the public catalog page of an offering', () => {
    expect(referenceAllowed('https://cloud.ibm.com/catalog/content/2-zone-vpc-f10d9ae9-ac94-4718-b24a-3994241ae2a4-global')).toBe(true);
  });
});

describe('declared input types', () => {
  const known = ['string', 'password', 'number', 'boolean', 'array', 'object'];
  const declared = entries.flatMap((e) => [...(e.inputs ?? []), ...(e.flavors ?? []).flatMap((f) => f.inputs)].map((i) => ({ entry: e.id, name: i.name, type: i.type })));
  it('uses only types the deploy decoder understands', () => {
    expect(declared.filter((d) => !known.includes(d.type))).toEqual([]);
  });
});
