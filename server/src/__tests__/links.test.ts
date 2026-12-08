import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CHANGE_KINDS, changeKindOf } from '../command/readBack.js';
import { CHANGE_LINKS, MAX_LINKS, checkLinks, linksForLines, markRead } from '../command/links.js';
import { loadCurated } from '../corpus/curated.js';
import { loadSkills } from '../skills/load.js';
import { TOOL_REGISTER } from '../tools/register.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const known = { skills: loadSkills(path.join(root, 'skills')).map((s) => s.name), corpus: loadCurated(path.join(root, 'corpus/curated')).map((e) => e.id) };

describe('change kinds', () => {
  it('names the kind of a line the read-back table knows, and null for any other', () => {
    expect(changeKindOf('ibmcloud is instance-stop vsi-1')).toBe('is instance-stop');
    expect(changeKindOf('ibmcloud oc worker-pool resize --cluster c --worker-pool p --size-per-zone 2')).toBe('ks worker-pool-resize');
    expect(changeKindOf('oc delete pod web-1 -n demo')).toBe('kube delete');
    expect(changeKindOf('kubectl scale deployment/web --replicas=2')).toBe('kube scale');
    expect(changeKindOf('terraform apply')).toBeNull();
    expect(changeKindOf('ibmcloud is vpcs')).toBeNull();
  });
});

describe('the link table', () => {
  it('has an entry for every change kind in the read-back table, and none for another', () => {
    expect(Object.keys(CHANGE_LINKS).sort()).toEqual([...CHANGE_KINDS].sort());
  });

  it('has no dangling link and no more than three per kind or tool', () => {
    const tables = [
      ...Object.entries(CHANGE_LINKS).map(([name, links]) => ({ name, links })),
      ...TOOL_REGISTER.filter((e) => e.links).map((e) => ({ name: e.name, links: e.links! })),
    ];
    expect(checkLinks(tables, known)).toEqual([]);
  });

  it('gives every kind at least one link, so a card always points somewhere', () => {
    for (const [kind, l] of Object.entries(CHANGE_LINKS)) expect(l.skills.length + l.corpus.length, kind).toBeGreaterThan(0);
  });

  it('fails a link to a skill or entry that does not exist, and a list over the cap', () => {
    const bad = [
      { name: 'a', links: { skills: ['no-such-skill'], corpus: [] } },
      { name: 'b', links: { skills: [], corpus: ['kb:none:missing'] } },
      { name: 'c', links: { skills: [known.skills[0]!, known.skills[1]!], corpus: [known.corpus[0]!, known.corpus[1]!] } },
    ];
    expect(checkLinks(bad, known)).toEqual([
      'a: skill no-such-skill does not exist',
      'b: corpus entry kb:none:missing does not exist',
      `c: 4 links; the most is ${MAX_LINKS}`,
    ]);
  });
});

describe('links for a card', () => {
  it('joins the links of every line, once each, skills first, at most three', () => {
    const t = linksForLines(['ibmcloud is instance-stop a', 'ibmcloud is instance-start b', 'ibmcloud is volume-delete v -f', 'oc delete pod x']);
    expect(t.length).toBe(MAX_LINKS);
    expect(new Set(t.map((x) => `${x.kind}:${x.id}`)).size).toBe(t.length);
    expect(t.map((x) => x.kind)).toEqual([...t.map((x) => x.kind)].sort((a, b) => (a === b ? 0 : a === 'skill' ? -1 : 1)));
  });

  it('is empty for lines with no known kind', () => {
    expect(linksForLines(['terraform apply'])).toEqual([]);
  });

  it('marks each link read or not from what the conversation read', () => {
    const [first, ...rest] = linksForLines(['ibmcloud is instance-stop a']);
    const marked = markRead([first!, ...rest], { skills: [first!.kind === 'skill' ? first!.id : ''], corpus: [] });
    expect(marked[0]).toEqual({ ...first, read: true });
    for (const m of marked.slice(1)) expect(m.read).toBe(false);
  });
});

describe('the tool register links', () => {
  const LOOKUPS = ['read_skill', 'search_corpus', 'read_corpus_entry', 'search_ibm_docs'];
  it('gives every tool that is not a plain look-up its skills or entries', () => {
    for (const e of TOOL_REGISTER.filter((t) => !LOOKUPS.includes(t.name))) expect(e.links, e.name).toBeDefined();
  });
});
