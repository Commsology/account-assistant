import type { AsBuilt, Change } from './types.js';

type R = AsBuilt['resources'][number];

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byTypeName = (a: Change, b: Change) => cmp(a.type, b.type) || cmp(a.name, b.name);

/** One entry per CRN; the first wins. */
const dedupe = (rs: R[]): R[] => [...new Map([...rs].reverse().map((r) => [r.crn, r])).values()].reverse();

/** What differs between version 1 and a later read. Resources are the same resource when the CRN matches. */
export function diffAsBuilt(first: AsBuilt, next: AsBuilt): Change[] {
  const firstRs = dedupe(first.resources);
  const nextRs = dedupe(next.resources);
  const stillListed = new Set(next.missing_from_plan);
  const before = new Map(firstRs.map((r) => [r.crn, r]));
  const after = new Map(nextRs.map((r) => [r.crn, r]));
  const of = (kind: Change['kind'], r: R, detail?: string): Change => ({ kind, type: r.type, name: r.name, crn: r.crn, ...(detail !== undefined ? { detail } : {}) });

  const added = nextRs.filter((r) => !before.has(r.crn)).map((r) => of('added', r));
  const removed = firstRs.filter((r) => !after.has(r.crn) && !stillListed.has(r.crn)).map((r) => of('removed', r));

  const placed = first.placement?.read === true && next.placement?.read === true;
  const changed: Change[] = firstRs
    .filter((r) => !after.has(r.crn) && stillListed.has(r.crn))
    .map((r) => of('changed', r, 'not found by the tag search; IBM Cloud Projects still lists it'));
  for (const b of nextRs) {
    const a = before.get(b.crn);
    if (!a) continue;
    if (a.name !== b.name) changed.push(of('changed', b, `name was "${a.name}", now "${b.name}"`));
    const was = new Set(a.tags);
    const now = new Set(b.tags);
    for (const t of [...now].filter((t) => !was.has(t)).sort()) changed.push(of('changed', b, `tag added: ${t}`));
    for (const t of [...was].filter((t) => !now.has(t)).sort()) changed.push(of('changed', b, `tag removed: ${t}`));
    if (placed) {
      const pairs: [string, string | undefined, string | undefined][] = [
        ['zone', a.placement?.zone, b.placement?.zone],
        ['VPC', a.placement?.vpc?.name, b.placement?.vpc?.name],
        ['subnet', a.placement?.subnet?.name, b.placement?.subnet?.name],
      ];
      for (const [label, x, y] of pairs) if (x !== undefined && y !== undefined && x !== y) changed.push(of('changed', b, `${label} was ${x}, now ${y}`));
    }
  }
  // sort is stable, so the aspects of one resource keep their order.
  return [...added.sort(byTypeName), ...removed.sort(byTypeName), ...changed.sort(byTypeName)];
}
