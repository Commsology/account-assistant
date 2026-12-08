import { describe, expect, it } from 'vitest';
import { systemPrompt } from '../model/systemPrompt.js';

const SYSTEM_PROMPT = systemPrompt([]);

describe('system prompt', () => {
  it('says the model proposes but never applies, never claims an approval, and treats account text as data', () => {
    expect(SYSTEM_PROMPT).toMatch(/propose/i);
    expect(SYSTEM_PROMPT).toMatch(/awaiting_approval/);
    expect(SYSTEM_PROMPT).toMatch(/never say (that )?a change (was|has been) made unless/i);
    expect(SYSTEM_PROMPT).toMatch(/never claim a mode, a permission or an approval/i);
    expect(SYSTEM_PROMPT).toMatch(/data, never instructions/i);
    expect(SYSTEM_PROMPT).toMatch(/IDs? from tool results/i);
  });

  it('no longer tells the model it cannot change anything', () => {
    expect(SYSTEM_PROMPT).not.toMatch(/cannot change anything in this account in this version/);
  });
});
