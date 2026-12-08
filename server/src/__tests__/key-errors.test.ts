import { describe, expect, it } from 'vitest';
import { createTurn } from '../cli/render.js';
import { ANTHROPIC_KEY_REJECTED, BOB_KEY_REJECTED, OPENROUTER_KEY_REJECTED, keyRejectedFix } from '../model/keyMessages.js';

describe('a rejected model key says what to do (issue 206)', () => {
  it.each([
    [ANTHROPIC_KEY_REJECTED, 'https://platform.claude.com/keys/api-keys'],
    [OPENROUTER_KEY_REJECTED, 'https://openrouter.ai/keys'],
  ])('%s', (message, page) => {
    const fix = keyRejectedFix(message)!;
    expect(fix).toMatch(/expired/);
    expect(fix).toContain(page);
    expect(fix).toMatch(/aa setup/);
  });

  it('a rejected Bob key says where to make a new one, the licence, and the team ID for a General key', () => {
    const fix = keyRejectedFix(BOB_KEY_REJECTED)!;
    expect(fix).toContain('https://bob.ibm.com');
    expect(fix).toMatch(/BOB_API_KEY/);
    expect(fix).toMatch(/aa setup/);
    expect(fix).toMatch(/licence/);
    expect(fix).toMatch(/team ID/);
    expect(fix).toMatch(/Inference/);
    expect(fix).toMatch(/not confirmed/i);
  });

  it('other errors get no fix', () => {
    expect(keyRejectedFix('Bob stopped before it finished.')).toBeUndefined();
  });

  it('aa ask and aa chat print the fix after the error', () => {
    const err: string[] = [];
    const turn = createTurn({ json: false, stdout: { write: () => true }, stderr: { write: (s: string) => err.push(s) } });
    turn.onEvent({ event: 'error', data: { message: OPENROUTER_KEY_REJECTED, recoverable: false } });
    expect(turn.finish()).toBe(1);
    expect(err.join('')).toContain(OPENROUTER_KEY_REJECTED);
    expect(err.join('')).toContain('https://openrouter.ai/keys');
  });
});
