import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { capForModel, exactForms } from '../command/output.js';
import { KEY_RULES } from '../keyGuard.js';
import type { SkillSummary } from '../skills/load.js';
import type { ReadTool } from './types.js';

const MAX_TEXT = 60_000;

// The 44-character IBM key rule and the token rule only make sense next to a credential word; shipped text is reviewed at
// copy time and holds long hashes and example tokens, so those two are left out.
const SKILL_RULES = KEY_RULES.filter((r) => r.rule !== 'ibm_api_key' && r.rule !== 'jwt').map((r) => new RegExp(r.pattern.source, 'g'));

/**
 * Shipped skill text is trusted: only real key shapes (the key rules and private key blocks) and the user's own keys are
 * removed. The field, line and Bearer rules of the command-output check would break example commands.
 */
function trusted(text: string, exact: string[]): string {
  let t = text;
  for (const form of exactForms(exact)) t = t.split(form).join('[redacted]');
  for (const re of SKILL_RULES) t = t.replace(re, '[redacted]');
  return t;
}

/** The skill's file, or a reason it cannot be read. Only relative `.md` paths that stay inside the skill's folder. */
function resolveInside(dir: string, rel: string): string {
  if (!rel.endsWith('.md')) throw new Error('path must end in .md');
  if (path.isAbsolute(rel) || rel.includes('\0') || rel.split(/[\\/]/).includes('..')) throw new Error('path must be relative and stay inside the skill');
  const base = realpathSync(dir);
  let real: string;
  try {
    real = realpathSync(path.join(base, rel));
  } catch {
    throw new Error(`no such file in this skill: ${rel}`);
  }
  if (real !== base && !real.startsWith(base + path.sep)) throw new Error('path must stay inside the skill');
  if (!statSync(real).isFile()) throw new Error(`not a file: ${rel}`);
  return real;
}

/** The skills each conversation has read, so a card can say whether the model read the skills behind it. Memory only. */
export interface SkillReads {
  note(conversationId: string, name: string): void;
  names(conversationId: string): string[];
}

/** The newest conversations kept; older ones are forgotten, so the map cannot grow for the life of the process. */
const MAX_CONVERSATIONS = 200;

export function createSkillReads(): SkillReads {
  const byConversation = new Map<string, Set<string>>();
  return {
    note(conversationId, name) {
      let s = byConversation.get(conversationId);
      if (!s) {
        s = new Set();
        if (byConversation.size >= MAX_CONVERSATIONS) byConversation.delete(byConversation.keys().next().value as string);
      } else {
        byConversation.delete(conversationId);
      }
      byConversation.set(conversationId, s);
      s.add(name);
    },
    names: (conversationId) => [...(byConversation.get(conversationId) ?? [])],
  };
}

/** read_skill: a skill's SKILL.md, or a reference file inside it. Real key shapes and the user's own keys are removed. */
export function readSkillTool(skills: SkillSummary[], exact: string[] = [], reads?: SkillReads): ReadTool {
  return {
    name: 'read_skill',
    description:
      'Read a skill by name. With no path you get its SKILL.md; pass a relative .md path (for example references/routing.md) for a file it points to. Read a skill when its subject comes up, and its references only when needed.',
    input: z.object({
      name: z.string().describe('The skill name from the skill list.'),
      path: z.string().optional().describe('A .md file inside the skill, relative to its folder. Default SKILL.md.'),
    }),
    async run(ctx, input) {
      const { name, path: rel = 'SKILL.md' } = input as { name: string; path?: string };
      const skill = skills.find((s) => s.name === name);
      if (!skill) throw new Error(`unknown skill: ${name}`);
      const file = resolveInside(skill.dir, rel);
      const text = capForModel(trusted(readFileSync(file, 'utf-8'), exact), MAX_TEXT);
      if (ctx.conversationId) reads?.note(ctx.conversationId, name);
      return { data: { name, path: rel, text }, unchecked: [], calls: [] };
    },
  };
}
