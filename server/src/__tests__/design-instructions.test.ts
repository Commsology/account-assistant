import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEPLOY_TOOL_DEFS } from '../tools/deploy.js';
import { systemPrompt } from '../model/systemPrompt.js';
import { writeDesignDocumentTool } from '../tools/designDoc.js';

const here = import.meta.dirname;
const read = (rel: string) => readFileSync(resolve(here, rel), 'utf8');

const NEW_ITEMS = ['disaster recovery', 'high availability', 'network security', 'identity and access', 'compliance profile', 'day-2 operations', 'data protection'];
const REASONING = "An alternative is the assistant's reasoning unless a basis is cited";

const texts: Record<string, string> = {
  'the writing-an-sdd skill': read('../../../skills/app/writing-an-sdd/SKILL.md'),
  'the write_design_document description': writeDesignDocumentTool({} as never).description,
  'the write_design description': DEPLOY_TOOL_DEFS.find((d) => d.name === 'write_design')!.description,
  'the system prompt': systemPrompt([], { commands: true }),
};

describe('decision corpus entry', () => {
  for (const name of ['the writing-an-sdd skill', 'the write_design_document description']) {
    it(`${name} says a decision's corpus_entry must have been read in this conversation`, () => {
      expect(texts[name]).toContain('corpus_entry');
      expect(texts[name]).toContain('read_corpus_entry');
    });
  }
});

describe('design instructions', () => {
  for (const [name, t] of Object.entries(texts)) {
    describe(name, () => {
      it('names the 14 items, role, alternative and sizing', () => {
        for (const w of ['14', 'role', 'alternative', 'sizing']) expect(t).toContain(w);
      });
      it('says an alternative is the assistant\'s reasoning unless a basis is cited', () => {
        expect(t).toContain(REASONING);
      });
      it('names the seven new items and never says "seven"', () => {
        for (const i of NEW_ITEMS) expect(t.toLowerCase()).toContain(i);
        expect(t.toLowerCase()).not.toMatch(/\bseven\b/);
      });
      it('mentions the three views and "left out"', () => {
        for (const w of ['Components', 'Decisions', 'Cost', 'left out']) expect(t).toContain(w);
      });
    });
  }
});
