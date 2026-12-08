import { describe, expect, it } from 'vitest';
import { checkModelKey } from '../cli/modelKeys.js';

const SECRET = 'sk-test-distinctive-4455';
const reply = (status: number): typeof fetch => (async () => new Response('{}', { status })) as unknown as typeof fetch;

describe('checkModelKey: one cheap authenticated call per provider (issue 208)', () => {
  it('Anthropic: lists one model with the key in x-api-key', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const f = (async (url: string, init: RequestInit) => (calls.push({ url, headers: init.headers as Record<string, string> }), new Response('{}', { status: 200 }))) as unknown as typeof fetch;
    expect(await checkModelKey('claude', SECRET, f)).toBe('ok');
    expect(calls[0]!.url).toBe('https://api.anthropic.com/v1/models?limit=1');
    expect(calls[0]!.headers['x-api-key']).toBe(SECRET);
    expect(calls[0]!.headers['anthropic-version']).toBe('2023-06-01');
  });

  it('OpenRouter: reads the key itself with a bearer header', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const f = (async (url: string, init: RequestInit) => (calls.push({ url, headers: init.headers as Record<string, string> }), new Response('{}', { status: 200 }))) as unknown as typeof fetch;
    expect(await checkModelKey('openrouter', SECRET, f)).toBe('ok');
    expect(calls[0]!.url).toBe('https://openrouter.ai/api/v1/key');
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${SECRET}`);
  });

  it.each([401, 403])('status %i is a rejected key', async (s) => {
    expect(await checkModelKey('claude', SECRET, reply(s))).toBe('rejected');
    expect(await checkModelKey('openrouter', SECRET, reply(s))).toBe('rejected');
  });

  it('any other failure is unreachable, never rejected', async () => {
    expect(await checkModelKey('claude', SECRET, reply(500))).toBe('unreachable');
    const down = (async () => {
      throw new Error(`connect failed ${SECRET}`);
    }) as unknown as typeof fetch;
    expect(await checkModelKey('openrouter', SECRET, down)).toBe('unreachable');
  });
});
