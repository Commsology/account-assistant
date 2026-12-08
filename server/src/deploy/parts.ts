import type { Deployment } from './types.js';
import { SUB_RESOURCE, isData, unindexed } from './scenes.js';
import { createdWords } from './custom/words.js';

/** The names the app gives the parts of a plan, in plan order. Empty when the plan is not known. */
export function planParts(d: Deployment): string[] {
  if (d.engine === 'cluster' && d.cluster) {
    const c = d.cluster;
    return [`VPC ${c.vpc_id}`, `ROVS cluster ${c.cluster_name}`, ...c.zones.map((z) => `Subnet ${z.subnet_name}`), `Registry storage aa-${d.id}-registry`];
  }
  if (d.engine === 'custom' && d.custom) {
    const seen = new Map<string, number>();
    return createdWords(d).map((w) => {
      const n = (seen.get(w) ?? 0) + 1;
      seen.set(w, n);
      return n === 1 ? w : `${w} (${n})`;
    });
  }
  const names = new Set<string>();
  for (const raw of d.preview?.resources ?? []) {
    if (isData(raw)) continue;
    const address = unindexed(raw);
    const type = address.split('.').slice(-2)[0] ?? '';
    if (type.startsWith('ibm_') && !SUB_RESOURCE.test(type)) names.add(address);
  }
  return [...names];
}

/** What is wrong with the parts a design names compared with the plan's parts, in words for the model, or undefined. */
export function partsProblem(planned: string[], named: string[]): string | undefined {
  if (planned.length === 0) return undefined;
  const left = planned.filter((p) => !named.includes(p));
  if (left.length) return `The design leaves out parts the plan builds: ${left.join(', ')}. Every part of the plan needs a component with a role.`;
  const extra = named.filter((n) => !planned.includes(n));
  if (extra.length) return `The design names parts the plan does not build: ${extra.join(', ')}. The parts are exactly: ${planned.join(', ')}.`;
  return undefined;
}
