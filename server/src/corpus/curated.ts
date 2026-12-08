import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { entrySchema, type Entry } from './types.js';

export type CaveatRule = {
  match: { id_prefix?: string; title_includes?: string };
  caveat: string;
  source: string;
};

const CAVEATS_FILE = 'caveats.json';

const caveatRuleSchema = z.object({
  match: z.object({ id_prefix: z.string().optional(), title_includes: z.string().optional() }),
  caveat: z.string().min(1),
  source: z.string().min(1),
}) as unknown as z.ZodType<CaveatRule>;

function readJson(dir: string, file: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dir, file), 'utf8'));
  } catch (err) {
    throw new Error(`${file}: cannot read as JSON (${(err as Error).message})`);
  }
}

/** Load every curated entry file in `dir`. Throws naming the file and entry on anything invalid. */
export function loadCurated(dir: string): Entry[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== CAVEATS_FILE)
    .sort();
  const seen = new Map<string, string>();
  const out: Entry[] = [];
  for (const file of files) {
    const raw = readJson(dir, file);
    if (!Array.isArray(raw)) throw new Error(`${file}: expected an array of entries`);
    raw.forEach((item, i) => {
      const parsed = entrySchema.safeParse(item);
      const id = (item as { id?: unknown } | null)?.id;
      const label = typeof id === 'string' && id ? id : `#${i}`;
      if (!parsed.success) {
        const why = parsed.error.issues.map((x) => `${x.path.join('.') || '(entry)'}: ${x.message}`).join('; ');
        throw new Error(`${file}: entry ${label} is invalid: ${why}`);
      }
      const prior = seen.get(parsed.data.id);
      if (prior) throw new Error(`${file}: duplicate id ${parsed.data.id} (also in ${prior})`);
      seen.set(parsed.data.id, file);
      const entry = parsed.data;
      if (entry.terraform_file) {
        try {
          entry.terraform = JSON.parse(readFileSync(join(dir, entry.terraform_file), 'utf8'));
        } catch (err) {
          throw new Error(`${file}: entry ${entry.id} terraform_file ${entry.terraform_file} cannot be read as JSON (${(err as Error).message})`);
        }
      }
      out.push(entry);
    });
  }
  return out;
}

/** Load the hand-written caveat rules. */
export function loadCaveats(dir: string): CaveatRule[] {
  const raw = readJson(dir, CAVEATS_FILE);
  if (!Array.isArray(raw)) throw new Error(`${CAVEATS_FILE}: expected an array of rules`);
  return raw.map((item, i) => {
    const parsed = caveatRuleSchema.safeParse(item);
    if (!parsed.success) throw new Error(`${CAVEATS_FILE}: rule #${i} is invalid: ${parsed.error.issues.map((x) => x.message).join('; ')}`);
    if (!parsed.data.match.id_prefix && !parsed.data.match.title_includes) {
      throw new Error(`${CAVEATS_FILE}: rule #${i} has an empty match`);
    }
    return parsed.data;
  });
}

/** A rule matches when every condition it names holds. */
export function ruleMatches(rule: CaveatRule, entry: Entry): boolean {
  const { id_prefix, title_includes } = rule.match;
  if (!id_prefix && !title_includes) return false;
  if (id_prefix && !entry.id.startsWith(id_prefix)) return false;
  if (title_includes && !entry.title.toLowerCase().includes(title_includes.toLowerCase())) return false;
  return true;
}

/** Return new entries with matching caveat text appended. Inputs are not changed. */
export function applyCaveats(entries: Entry[], rules: CaveatRule[]): Entry[] {
  return entries.map((entry) => {
    const added = rules.filter((r) => ruleMatches(r, entry)).map((r) => r.caveat);
    if (added.length === 0) return entry;
    const caveats = [...(entry.caveats ?? [])];
    for (const c of added) if (!caveats.includes(c)) caveats.push(c);
    return { ...entry, caveats };
  });
}
