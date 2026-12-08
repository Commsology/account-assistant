import type { Scene } from './diagram/scene.js';

export type TabId = 'components' | 'decisions' | 'cost';

/** A `tab` block starts a tab: the blocks after it, up to the next `tab`, belong to it. A cell in a table's `refs` column holds a visible label (for example "ADR-4"); the renderer links it to `#` + anchorId(label), so the target heading or row gets `id: anchorId(label)` from the same string. */
export type Block =
  | { t: 'tab'; id: TabId; title: string }
  | { t: 'h'; level: 1 | 2 | 3; text: string; id?: string }
  | { t: 'p'; text: string; link?: string }
  | { t: 'ul'; items: string[] }
  | { t: 'table'; head: string[]; rows: string[][]; mono?: number[]; refs?: number[]; rowIds?: string[] }
  | { t: 'diagram'; scene: Scene; caption: string };

export type DocModel = { title: string; blocks: Block[] };

/** The second-level headings, in order. */
export const sectionsOf = (m: DocModel): string[] =>
  m.blocks.flatMap((b) => (b.t === 'h' && b.level === 2 ? [b.text] : []));

/** A lowercase id of a-z, 0-9 and hyphen. A short hash of the original keeps names that differ only by case or punctuation apart. */
export const anchorId = (s: string): string => {
  let h = 0x811c9dc5;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  const slug = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return `${slug || 'x'}-${h.toString(36)}`;
};
