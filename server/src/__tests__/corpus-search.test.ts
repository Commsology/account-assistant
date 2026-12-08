import { describe, expect, it } from 'vitest';
import { canDeploy, entrySchema, type Entry, type EntryType } from '../corpus/types.js';
import { buildIndex, search } from '../corpus/search.js';

function entry(over: Partial<Entry> & { id: string }): Entry {
  return {
    title: 'Untitled',
    summary: 'Nothing here.',
    when_to_use: 'Never.',
    type: 'doc',
    tags: [],
    source: { kind: 'docs', url: 'https://cloud.ibm.com/docs/example?topic=example' },
    verification: 'documented',
    last_checked: '2026-10-30',
    ...over,
  };
}

describe('corpus search', () => {
  it('title words outrank summary words', () => {
    const ix = buildIndex([
      entry({ id: 'a', summary: 'Covers bastion hosts.' }),
      entry({ id: 'b', title: 'Bastion host' }),
    ]);
    const hits = search(ix, 'bastion', {});
    expect(hits.map((h) => h.entry.id)).toEqual(['b', 'a']);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it('when_to_use outranks summary, and tags count as much as summary', () => {
    const ix = buildIndex([
      entry({ id: 'sum', summary: 'about vpn' }),
      entry({ id: 'when', when_to_use: 'about vpn' }),
      entry({ id: 'tag', tags: ['vpn'] }),
    ]);
    const hits = search(ix, 'vpn', {});
    expect(hits[0]!.entry.id).toBe('when');
    const sum = hits.find((h) => h.entry.id === 'sum')!.score;
    const tag = hits.find((h) => h.entry.id === 'tag')!.score;
    expect(Math.abs(sum - tag)).toBeLessThan(0.2);
  });

  it('"ROKS landing zone" finds "Landing zone for containerized applications with OpenShift"', () => {
    const ix = buildIndex([
      entry({ id: 'lz', title: 'Landing zone for containerized applications with OpenShift' }),
      entry({ id: 'other', title: 'Object storage bucket' }),
    ]);
    expect(search(ix, 'ROKS landing zone', {}).map((h) => h.entry.id)).toEqual(['lz']);
  });

  it('expands the other synonyms on the query side', () => {
    const ix = buildIndex([
      entry({ id: 'os', title: 'OpenShift cluster' }),
      entry({ id: 'lz', title: 'Landing zone' }),
      entry({ id: 'k8s', title: 'Kubernetes service' }),
      entry({ id: 'vs', title: 'Virtual server for VPC' }),
      entry({ id: 'dr', title: 'Disaster recovery plan' }),
    ]);
    expect(search(ix, 'ocp', {})[0]!.entry.id).toBe('os');
    expect(search(ix, 'lz', {})[0]!.entry.id).toBe('lz');
    expect(search(ix, 'k8s', {})[0]!.entry.id).toBe('k8s');
    expect(search(ix, 'vsi', {})[0]!.entry.id).toBe('vs');
    expect(search(ix, 'dr', {})[0]!.entry.id).toBe('dr');
  });

  it('"build me a web server" ranks LAMP and LEMP in the top 3', () => {
    const ix = buildIndex([
      entry({ id: 'catalog:LAMP', title: 'LAMP', summary: 'Linux, Apache, MySQL and PHP on one virtual server.' }),
      entry({ id: 'catalog:LEMP', title: 'LEMP', summary: 'Linux, Nginx, MySQL and PHP on one virtual server.' }),
      entry({ id: 'a', title: 'Virtual server for VPC', summary: 'A server in a VPC.' }),
      entry({ id: 'b', title: 'Web application firewall', summary: 'Protects a web site.' }),
      entry({ id: 'c', title: 'Server backup', summary: 'Back up a server.' }),
      entry({ id: 'd', title: 'Object storage bucket' }),
    ]);
    for (const q of ['build me a web server', 'build me a webserver']) {
      const top = search(ix, q, {}).slice(0, 3).map((h) => h.entry.id);
      expect(top).toContain('catalog:LAMP');
      expect(top).toContain('catalog:LEMP');
    }
  });

  it('still matches an entry that uses the acronym literally', () => {
    const ix = buildIndex([entry({ id: 'v', title: 'VSI backup' }), entry({ id: 'o', title: 'Object storage' })]);
    expect(search(ix, 'vsi', {}).map((h) => h.entry.id)).toEqual(['v']);
  });

  it('type filter returns only those types', () => {
    const ix = buildIndex([
      entry({ id: 'a', title: 'vpc', type: 'deployable' }),
      entry({ id: 'b', title: 'vpc', type: 'doc' }),
      entry({ id: 'c', title: 'vpc', type: 'pattern' }),
    ]);
    const types: EntryType[] = ['deployable', 'pattern'];
    expect(search(ix, 'vpc', { types }).map((h) => h.entry.id).sort()).toEqual(['a', 'c']);
  });

  it('limit caps at 20 and defaults to 8', () => {
    const many = Array.from({ length: 30 }, (_, i) => entry({ id: `e${i}`, title: 'vpc' }));
    const ix = buildIndex(many);
    expect(search(ix, 'vpc', {})).toHaveLength(8);
    expect(search(ix, 'vpc', { limit: 100 })).toHaveLength(20);
    expect(search(ix, 'vpc', { limit: 3 })).toHaveLength(3);
  });

  it('a query with no matching words returns []', () => {
    const ix = buildIndex([entry({ id: 'a', title: 'vpc' })]);
    expect(search(ix, 'zzzxqv', {})).toEqual([]);
    expect(search(buildIndex([]), 'vpc', {})).toEqual([]);
  });

  it('stop words alone return []', () => {
    const ix = buildIndex([entry({ id: 'a', title: 'the build of a vpc', summary: 'for me' })]);
    expect(search(ix, 'me a the for', {})).toEqual([]);
  });

  it('build, create, make, set and setup are searchable words', () => {
    const ix = buildIndex([entry({ id: 'a', title: 'Setup guide' }), entry({ id: 'b', title: 'Make a bucket' }), entry({ id: 'c', title: 'Create a key' }), entry({ id: 'd', title: 'Build pipeline' }), entry({ id: 'e', title: 'Set limits' })]);
    for (const [q, id] of [['setup', 'a'], ['make', 'b'], ['create', 'c'], ['build', 'd'], ['set', 'e']]) {
      expect(search(ix, q, {}).map((h) => h.entry.id), q).toContain(id);
    }
  });

  it('caveat text is searchable at weight 1', () => {
    const ix = buildIndex([
      entry({ id: 'cav', caveats: ['Requires an enterprise account'] }),
      entry({ id: 'title', title: 'Enterprise account' }),
      entry({ id: 'sum', summary: 'Enterprise account' }),
    ]);
    const hits = search(ix, 'enterprise', {});
    expect(hits.map((h) => h.entry.id)).toContain('cav');
    expect(hits[0]!.entry.id).toBe('title');
    const cav = hits.find((h) => h.entry.id === 'cav')!.score;
    const sum = hits.find((h) => h.entry.id === 'sum')!.score;
    expect(Math.abs(cav - sum)).toBeLessThan(0.2);
  });
});

describe('canDeploy', () => {
  it('is true for rovs:cluster (kubernetes-service)', () => {
    expect(canDeploy(entry({ id: 'rovs:cluster', type: 'deployable', deploys_with: 'kubernetes-service' }))).toBe(true);
  });

  it('is true only for deployable and a pattern that deploys with schematics', () => {
    const types: EntryType[] = ['deployable', 'pattern', 'reference-architecture', 'doc', 'skill', 'practice'];
    const yes = types.filter((t) => canDeploy(entry({ id: 'x', type: t, deploys_with: 'schematics' })));
    expect(yes).toEqual(['deployable', 'pattern']);
    expect(canDeploy(entry({ id: 'x', type: 'pattern' }))).toBe(false);
    expect(canDeploy(entry({ id: 'x', type: 'pattern', deploys_with: 'projects' }))).toBe(false);
  });
});

describe('entrySchema', () => {
  it('accepts a valid entry', () => {
    expect(entrySchema.safeParse(entry({ id: 'ok', caveats: ['careful'] })).success).toBe(true);
  });

  it('rejects type "terraform" and verification "tested"', () => {
    expect(entrySchema.safeParse({ ...entry({ id: 'x' }), type: 'terraform' }).success).toBe(false);
    expect(entrySchema.safeParse({ ...entry({ id: 'x' }), verification: 'tested' }).success).toBe(false);
  });
});
