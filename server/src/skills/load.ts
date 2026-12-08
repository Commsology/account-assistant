import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

export type SkillSummary = { name: string; useWhen: string; dir: string };

const MAX_USE_WHEN = 300;

/** Reads `name` and `description` from the frontmatter. The description may be plain, quoted, or a `>` or `|` block. */
function frontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const lines = m[1].split(/\r?\n/);
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) parts.push(lines[++i].trim());
      value = parts.filter((p) => p !== '').join(' ');
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    out[kv[1]] = value;
  }
  return out;
}

const firstSentence = (s: string): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  const m = /^.*?[.!?](?=\s|$)/.exec(flat);
  const one = m ? m[0] : flat;
  if (one.length <= MAX_USE_WHEN) return one;
  // Cut at the last word that fits, leaving room for the ellipsis.
  const cut = one.slice(0, MAX_USE_WHEN - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s.,;:]+$/, '')}…`;
};

const subdirs = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)).sort() : [];

/** Every skill under `skills/*` and `skills/app/*` that has a SKILL.md with a name. */
export function loadSkills(root: string): SkillSummary[] {
  const found: SkillSummary[] = [];
  for (const dir of [...subdirs(root).filter((d) => path.basename(d) !== 'app'), ...subdirs(path.join(root, 'app'))]) {
    const file = path.join(dir, 'SKILL.md');
    if (!existsSync(file)) continue;
    const fm = frontmatter(readFileSync(file, 'utf-8'));
    if (!fm.name) continue;
    found.push({ name: fm.name, useWhen: firstSentence(fm.description ?? ''), dir });
  }
  return found;
}
