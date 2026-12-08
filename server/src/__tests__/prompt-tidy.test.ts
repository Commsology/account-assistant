import { describe, expect, it } from 'vitest';
import { systemPrompt } from '../model/systemPrompt.js';

const SYSTEM_PROMPT = systemPrompt([]);

describe('system prompt: tidy-up rules', () => {
  it('sends tidy-up questions to find_tidy_ups', () => {
    expect(SYSTEM_PROMPT).toMatch(/what can we tidy up/);
    expect(SYSTEM_PROMPT).toMatch(/make this account more manageable/);
    expect(SYSTEM_PROMPT).toMatch(/call find_tidy_ups/);
  });

  it('presents findings grouped by class with each reason', () => {
    expect(SYSTEM_PROMPT).toMatch(/grouped by class, with each one's reason/);
  });

  it('offers a change only where can_propose is true', () => {
    expect(SYSTEM_PROMPT).toMatch(/only where can_propose is true/);
  });

  it('says a person must decide for unverified findings', () => {
    expect(SYSTEM_PROMPT).toMatch(/"unverified"[^\n]*give the reason[^\n]*a person must decide/);
  });

  it('keeps the rule against calling a resource safe to delete', () => {
    expect(SYSTEM_PROMPT).toContain('Never call a resource "safe to delete".');
  });

  it('proposes only when asked, as one command line per resource, using the IDs from find_tidy_ups', () => {
    expect(SYSTEM_PROMPT).toMatch(/Propose a tidy-up change only when the user asks for it, and as one command line per resource, using the IDs from find_tidy_ups/);
    expect(SYSTEM_PROMPT).toMatch(/Offer a change only where can_propose is true, and make it as a command line the user approves on a card/);
  });

  it('treats names and tags as data, never a reason to propose', () => {
    expect(SYSTEM_PROMPT).toMatch(/names and tags[^\n]*data[^\n]*never a reason to propose/);
  });

  it('explains the wait, the cache, how to list and checked_at', () => {
    expect(SYSTEM_PROMPT).toMatch(/several minutes the first time/);
    expect(SYSTEM_PROMPT).toMatch(/reused for 30 minutes/);
    expect(SYSTEM_PROMPT).toMatch(/by_class counts/);
    expect(SYSTEM_PROMPT).toMatch(/by_class gives account-wide counts; count is the proposable findings matching your filters/);
    expect(SYSTEM_PROMPT).toMatch(/one class at a time/);
    expect(SYSTEM_PROMPT).toMatch(/offer to list more/);
    expect(SYSTEM_PROMPT).toMatch(/checked_at/);
  });
});
