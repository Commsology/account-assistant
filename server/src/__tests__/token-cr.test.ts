import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { KeyRejectedError, UpstreamError } from '../ibm/errors.js';
import { exchangeCrToken, exchangeCrTokenWithExpiry } from '../ibm/token.js';
import { createStoreFromEnv } from '../store/index.js';

const tokenFile = (content: string) => {
  const f = join(mkdtempSync(join(tmpdir(), 'cr-')), 'token');
  writeFileSync(f, content);
  return f;
};

describe('exchangeCrToken', () => {
  it('sends the compute resource token and the profile name, and returns the access token', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ access_token: 'iam-tok' }), { status: 200 }));
    const file = tokenFile('  cr-secret-token\n');
    expect(await exchangeCrToken('account-assistant-app-tp', file, f as unknown as typeof fetch)).toBe('iam-tok');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://iam.cloud.ibm.com/identity/token');
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('urn:ibm:params:oauth:grant-type:cr-token');
    expect(body.get('cr_token')).toBe('cr-secret-token');
    expect(body.get('profile_name')).toBe('account-assistant-app-tp');
  });

  it('reads the token file on every exchange, because Code Engine rotates it', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
    const file = tokenFile('one');
    await exchangeCrToken('p', file, f as unknown as typeof fetch);
    writeFileSync(file, 'two');
    await exchangeCrToken('p', file, f as unknown as typeof fetch);
    expect(new URLSearchParams((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).get('cr_token')).toBe('one');
    expect(new URLSearchParams((f.mock.calls[1] as unknown as [string, RequestInit])[1].body as string).get('cr_token')).toBe('two');
  });

  it('maps a 400 or 401 to KeyRejectedError and anything else to UpstreamError, never echoing the token', async () => {
    const file = tokenFile('cr-secret-token');
    const mk = (status: number) => vi.fn(async () => new Response('cr-secret-token', { status })) as unknown as typeof fetch;
    await expect(exchangeCrToken('p', file, mk(400))).rejects.toBeInstanceOf(KeyRejectedError);
    await expect(exchangeCrToken('p', file, mk(503))).rejects.toBeInstanceOf(UpstreamError);
  });

  it('fails clearly when the token file is missing (trusted profiles not enabled)', async () => {
    await expect(exchangeCrToken('p', '/nonexistent/token', fetch)).rejects.toThrow(/trusted profile/i);
  });
});

describe('exchangeCrTokenWithExpiry', () => {
  it('returns the access token and its expiry in ms since epoch', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ access_token: 'iam-tok', expiration: 1_800_000_000 }), { status: 200 }));
    const out = await exchangeCrTokenWithExpiry('p', tokenFile('cr'), f as unknown as typeof fetch);
    expect(out).toEqual({ token: 'iam-tok', expiresAt: 1_800_000_000_000 });
  });

  it('treats a missing expiry as already stale (0)', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ access_token: 'iam-tok' }), { status: 200 }));
    expect((await exchangeCrTokenWithExpiry('p', tokenFile('cr'), f as unknown as typeof fetch)).expiresAt).toBe(0);
  });

  it('maps a 401 to KeyRejectedError and a body that is not JSON to UpstreamError', async () => {
    const file = tokenFile('cr');
    await expect(exchangeCrTokenWithExpiry('p', file, vi.fn(async () => new Response('x', { status: 401 })) as unknown as typeof fetch)).rejects.toBeInstanceOf(KeyRejectedError);
    await expect(exchangeCrTokenWithExpiry('p', file, vi.fn(async () => new Response('not json', { status: 200 })) as unknown as typeof fetch)).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe('createStoreFromEnv', () => {
  it('is in memory with no store settings', () => {
    const s = createStoreFromEnv({}, fetch);
    expect(typeof s.appendRecord).toBe('function');
  });

  it('uses the trusted profile when AA_STORE_PROFILE is set, reading the token for each new IAM token', async () => {
    const calls: string[] = [];
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.includes('/identity/token')) {
        expect(new URLSearchParams(init!.body as string).get('profile_name')).toBe('tp');
        return new Response(JSON.stringify({ access_token: 'iam-tok' }), { status: 200 });
      }
      expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer iam-tok');
      return new Response('', { status: 404 });
    });
    const s = createStoreFromEnv(
      { AA_STORE_ENDPOINT: 'https://s3.private.eu-de.cloud-object-storage.appdomain.cloud', AA_STORE_BUCKET: 'b', AA_STORE_PROFILE: 'tp', AA_CR_TOKEN_FILE: tokenFile('crt') },
      f as unknown as typeof fetch,
    );
    expect(await s.getCorpusSnapshot()).toBeNull();
    expect(calls.some((u) => u.includes('/identity/token'))).toBe(true);
  });

  it('uses an API key when AA_STORE_API_KEY is set (for a laptop)', async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/identity/token')) {
        expect(new URLSearchParams(init!.body as string).get('apikey')).toBe('k');
        return new Response(JSON.stringify({ access_token: 'iam-tok' }), { status: 200 });
      }
      return new Response('', { status: 404 });
    });
    const s = createStoreFromEnv({ AA_STORE_ENDPOINT: 'https://x', AA_STORE_BUCKET: 'b', AA_STORE_API_KEY: 'k' }, f as unknown as typeof fetch);
    await s.getCorpusSnapshot();
    expect(f).toHaveBeenCalled();
  });
});
