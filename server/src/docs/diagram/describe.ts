import type { Scene } from './scene.js';

function join(names: string[]): string {
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function describeScene(scene: Scene): string[] {
  const lines: string[] = [];
  for (const g of scene.boxes.filter((b) => b.kind === 'group')) {
    const kids = scene.boxes.filter((b) => b.parent === g.id).map((b) => b.label);
    lines.push(kids.length ? `${g.label} contains ${join(kids)}.` : `${g.label} contains nothing.`);
  }
  const label = new Map(scene.boxes.map((b) => [b.id, b.label]));
  for (const e of scene.edges) lines.push(`${label.get(e.from)} connects to ${label.get(e.to)}.`);
  return lines;
}
