// The link table (spec 4.5, issue 228). Each kind of change in the read-back table lists the skills and corpus entries
// that explain it. A card, and the model's result for it, name them as "read this first". A test fails on a link to a
// skill or entry that does not exist, so the table cannot drift from the skills and the corpus.

import { changeKindOf } from './readBack.js';

export type Links = { skills: string[]; corpus: string[] };
export type LinkTarget = { kind: 'skill' | 'corpus'; id: string };
/** One link on a card, and whether the model read it in this conversation when the card was made. */
export type ReadFirst = LinkTarget & { read: boolean };

/** The most links one card or tool carries; a longer list is noise. */
export const MAX_LINKS = 3;

const VPC = 'ibm-cloud-vpc';
const ATTRIBUTION = 'ibmcloud-resource-attribution';
const ROVS = 'rovs-openshift-virtualization';
const CLEANUP = 'kb:platform-design:safe-cleanup-of-unused-resources';
const CLI_CATCHES = 'kb:vpc-network:vpc-cli-catches';
const VERIFY = 'kb:openshift:verify-the-artefact-not-the-status';

/** By kind of change, as named by CHANGE_KINDS in readBack.ts. Skills are named as in skills/, entries by corpus id. */
export const CHANGE_LINKS: Record<string, Links> = {
  'resource tag-attach': { skills: [ATTRIBUTION], corpus: ['kb:vpc-network:vpc-tags-and-resource-groups', 'kb:platform-design:owner-tagging-and-attribution'] },
  'resource tag-detach': { skills: [ATTRIBUTION], corpus: ['kb:vpc-network:vpc-tags-and-resource-groups', 'kb:platform-design:owner-tagging-and-attribution'] },
  'is instance-stop': { skills: [VPC], corpus: [CLI_CATCHES] },
  'is instance-start': { skills: [VPC], corpus: [CLI_CATCHES] },
  'is instance-reboot': { skills: [VPC], corpus: [CLI_CATCHES] },
  'is vpc-create': { skills: [VPC], corpus: ['kb:vpc-network:vpc-design-basics', CLI_CATCHES] },
  'is subnet-create': { skills: [VPC], corpus: ['kb:vpc-network:vpc-design-basics', CLI_CATCHES] },
  'is volume-create': { skills: [VPC], corpus: ['kb:vpc-network:vpc-block-storage-generations', CLI_CATCHES] },
  'is floating-ip-reserve': { skills: [VPC], corpus: ['kb:vpc-network:internet-access-options', CLI_CATCHES] },
  'is vpc-delete': { skills: [VPC, ATTRIBUTION], corpus: [CLEANUP] },
  'is subnet-delete': { skills: [VPC, ATTRIBUTION], corpus: [CLEANUP] },
  'is volume-delete': { skills: [VPC, ATTRIBUTION], corpus: [CLEANUP] },
  'is floating-ip-release': { skills: [VPC, ATTRIBUTION], corpus: [CLEANUP] },
  'ks worker-pool-resize': { skills: [ROVS], corpus: ['kb:openshift:worker-failure-behaviour-and-recovery'] },
  'kube delete': { skills: [ROVS], corpus: ['kb:openshift:operator-teardown-order', VERIFY] },
  'kube scale': { skills: [ROVS], corpus: [VERIFY] },
};

const targets = (l: Links): LinkTarget[] => [...l.skills.map((id) => ({ kind: 'skill' as const, id })), ...l.corpus.map((id) => ({ kind: 'corpus' as const, id }))];

/** The links behind a card's lines: each once, skills before entries, at most MAX_LINKS. */
export function linksForLines(lines: string[]): LinkTarget[] {
  const all = lines.flatMap((line) => {
    const kind = changeKindOf(line);
    return kind && CHANGE_LINKS[kind] ? [CHANGE_LINKS[kind]] : [];
  });
  const skills = all.flatMap((l) => l.skills);
  const corpus = all.flatMap((l) => l.corpus);
  return targets({ skills: [...new Set(skills)], corpus: [...new Set(corpus)] }).slice(0, MAX_LINKS);
}

/** Each link marked read when the conversation has read that skill or entry. */
export function markRead(links: LinkTarget[], read: { skills: string[]; corpus: string[] }): ReadFirst[] {
  return links.map((l) => ({ ...l, read: (l.kind === 'skill' ? read.skills : read.corpus).includes(l.id) }));
}

/** Problems with a set of named link lists: a link to something that does not exist, or a list over the cap. */
export function checkLinks(lists: { name: string; links: Links }[], known: { skills: string[]; corpus: string[] }): string[] {
  const out: string[] = [];
  for (const { name, links } of lists) {
    for (const s of links.skills) if (!known.skills.includes(s)) out.push(`${name}: skill ${s} does not exist`);
    for (const c of links.corpus) if (!known.corpus.includes(c)) out.push(`${name}: corpus entry ${c} does not exist`);
    const n = links.skills.length + links.corpus.length;
    if (n > MAX_LINKS) out.push(`${name}: ${n} links; the most is ${MAX_LINKS}`);
  }
  return out;
}
