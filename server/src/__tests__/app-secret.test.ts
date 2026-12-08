import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createMemoryStore } from '../store/memory.js';

afterEach(() => vi.unstubAllEnvs());

describe('the approval signing secret', () => {
  it('in production the server refuses to start without one, because several copies must agree', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AA_PROPOSAL_SECRET', '');
    expect(() => createApp({ staticDir: '/nonexistent', store: createMemoryStore() })).toThrow(/AA_PROPOSAL_SECRET/);
  });

  it('in production it starts when the secret is set', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AA_PROPOSAL_SECRET', 'ab'.repeat(32));
    expect(() => createApp({ staticDir: '/nonexistent', store: createMemoryStore() })).not.toThrow();
  });

  it('a secret shorter than 32 bytes is refused', () => {
    vi.stubEnv('AA_PROPOSAL_SECRET', 'abcd');
    expect(() => createApp({ staticDir: '/nonexistent', store: createMemoryStore() })).toThrow(/32 bytes/);
  });

  it('outside production a random secret is used when none is set', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('AA_PROPOSAL_SECRET', '');
    expect(() => createApp({ staticDir: '/nonexistent', store: createMemoryStore() })).not.toThrow();
  });
});
