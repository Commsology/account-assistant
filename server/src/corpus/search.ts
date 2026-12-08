import type { Entry, EntryType } from './types.js';

export type Hit = { entry: Entry; score: number };

type Doc = { entry: Entry; tf: Map<string, number>; len: number };
export type Index = { docs: Doc[]; df: Map<string, number>; avgLen: number };

const K1 = 1.2;
const B = 0.75;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;

const SYNONYMS: Record<string, string[]> = {
  roks: ['openshift'],
  ocp: ['openshift'],
  lz: ['landing', 'zone'],
  k8s: ['kubernetes'],
  vsi: ['virtual', 'server'],
  dr: ['disaster', 'recovery'],
  webserver: ['lamp', 'lemp', 'apache', 'nginx'],
};

const PHRASE_SYNONYMS: Record<string, string[]> = {
  'web server': ['lamp', 'lemp', 'apache', 'nginx'],
};

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'for', 'from', 'how',
  'i', 'in', 'is', 'it', 'me', 'my', 'need', 'of', 'on', 'or', 'that', 'the',
  'to', 'up', 'want', 'we', 'with',
]);

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

const docTerms = (text: string): string[] => words(text).filter((w) => !STOP_WORDS.has(w));

function queryTerms(query: string): string[] {
  const out = new Set<string>();
  const ws = words(query);
  for (let i = 0; i + 1 < ws.length; i++) {
    for (const t of PHRASE_SYNONYMS[`${ws[i]} ${ws[i + 1]}`] ?? []) out.add(t);
  }
  for (const w of ws) {
    for (const t of [w, ...(SYNONYMS[w] ?? [])]) if (!STOP_WORDS.has(t)) out.add(t);
  }
  return [...out];
}

export function buildIndex(entries: Entry[]): Index {
  const df = new Map<string, number>();
  const docs = entries.map((entry): Doc => {
    const tf = new Map<string, number>();
    let len = 0;
    const add = (text: string, weight: number): void => {
      for (const t of docTerms(text)) {
        tf.set(t, (tf.get(t) ?? 0) + weight);
        len += weight;
      }
    };
    add(entry.title, 3);
    add(entry.when_to_use, 2);
    add(entry.summary, 1);
    add(entry.body ?? '', 1);
    add(entry.tags.join(' '), 1);
    add((entry.caveats ?? []).join(' '), 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    return { entry, tf, len };
  });
  const avgLen = docs.length ? docs.reduce((s, d) => s + d.len, 0) / docs.length : 0;
  return { docs, df, avgLen };
}

export function search(ix: Index, query: string, opts: { types?: EntryType[]; limit?: number }): Hit[] {
  const terms = queryTerms(query);
  if (!terms.length || !ix.docs.length) return [];
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const n = ix.docs.length;
  const hits: Hit[] = [];
  for (const d of ix.docs) {
    if (opts.types && !opts.types.includes(d.entry.type)) continue;
    let score = 0;
    for (const t of terms) {
      const f = d.tf.get(t);
      if (!f) continue;
      const dfT = ix.df.get(t) ?? 0;
      const idf = Math.log(1 + (n - dfT + 0.5) / (dfT + 0.5));
      score += (idf * (f * (K1 + 1))) / (f + K1 * (1 - B + B * (d.len / ix.avgLen)));
    }
    if (score > 0) hits.push({ entry: d.entry, score });
  }
  return hits.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id)).slice(0, limit);
}
