import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadSkills } from '../skills/load.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const skillsRoot = path.resolve(here, '../../../skills');
const read = (n: string) => readFileSync(path.join(skillsRoot, 'app', n, 'SKILL.md'), 'utf-8');

const wording: Record<string, string[]> = {
  'health-and-troubleshooting': ['verdict', 'guess', 'card'],
  'cost-questions': ['billing period', 'memory', 'do not cover'],
  'migration-and-dr-planning': ['alternatives', 'only when the user asks', 'decision'],
  'security-and-compliance-review': ['ranked', 'possible problem', 'secret', 'card'],
  'proposing-a-change': ['depends', "I couldn't check what depends on it", 'dependency map'],
};

describe('category skills', () => {
  for (const [name, words] of Object.entries(wording)) {
    it(`${name} says what the spec requires`, () => {
      const t = read(name);
      for (const w of words) expect(t, w).toContain(w);
      expect(t.split('\n').length).toBeLessThan(60);
    });
  }

  for (const name of Object.keys(wording).filter((n) => n !== 'proposing-a-change')) {
    it(`${name} loads with a use-when line and its folder name`, () => {
      const s = loadSkills(skillsRoot).find((x) => x.name === name);
      expect(s).toBeDefined();
      expect(s!.useWhen).toMatch(/^Use when/);
      expect(s!.useWhen.length).toBeGreaterThanOrEqual(10);
      expect(s!.useWhen.length).toBeLessThanOrEqual(300);
      expect(path.basename(s!.dir)).toBe(name);
    });
  }
});
