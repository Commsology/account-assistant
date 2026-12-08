import { afterEach, describe, expect, it, vi } from 'vitest';
import { SourceRefused, SourceUnavailable, sourceFetch, type SourceDeps } from '../corpus/fetch.js';

type Seen = { url: string; headers: Record<string, string>; init: RequestInit };

function fake(responses: Array<() => Response | Promise<Response>>) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: { ...((init?.headers as Record<string, string>) ?? {}) }, init: init ?? {} });
    const next = responses[Math.min(seen.length - 1, responses.length - 1)];
    return next();
  }) as unknown as typeof fetch;
  return { seen, fetchFn };
}

const ok = (body = 'hello') => () => new Response(body, { status: 200 });

function deps(fetchFn: typeof fetch, extra: Partial<SourceDeps> = {}): SourceDeps {
  return { fetchFn, signal: new AbortController().signal, ...extra };
}

afterEach(() => vi.useRealTimers());

describe('sourceFetch allow-list', () => {
  it('fetches the catalog on any path', async () => {
    const { fetchFn, seen } = fake([ok('cat')]);
    const r = await sourceFetch('https://cm.globalcatalog.cloud.ibm.com/api/v1-beta/offering?x=1', deps(fetchFn));
    expect(r).toMatchObject({ status: 200, text: 'cat' });
    expect(seen).toHaveLength(1);
  });

  it('a docs url with a path outside /docs/api/ is refused', async () => {
    const { fetchFn, seen } = fake([ok()]);
    for (const u of [
      'https://cloud.ibm.com/docs/vpc?topic=x',
      'https://cloud.ibm.com/docs/apix/foo',
      'https://cloud.ibm.com/resources',
      'https://cloud.ibm.com/docs/api',
    ]) {
      await expect(sourceFetch(u, deps(fetchFn))).rejects.toBeInstanceOf(SourceRefused);
    }
    await expect(sourceFetch('https://cloud.ibm.com/docs/api/vpc/', deps(fetchFn))).resolves.toBeTruthy();
    expect(seen).toHaveLength(1);
  });

  it('http, userinfo, ports and www.ibm.com paths outside /think/architectures and /content/sitemap/ are refused', async () => {
    const { fetchFn, seen } = fake([ok()]);
    for (const u of [
      'http://cm.globalcatalog.cloud.ibm.com/x',
      'https://user:pw@cm.globalcatalog.cloud.ibm.com/x',
      'https://user@cm.globalcatalog.cloud.ibm.com/x',
      'https://cm.globalcatalog.cloud.ibm.com:8443/x',
      'https://www.ibm.com/products/x',
      'https://www.ibm.com/think/architecturesevil',
      'https://www.ibm.com/content/sitemapx/a',
      'https://ibm.com/think/architectures/a',
      'https://evil.example.com/docs/api/x',
      'https://cm.globalcatalog.cloud.ibm.com.evil.com/x',
      'not a url',
      'https://cloud.ibm.com/docs/api/../../resources',
      'https://cloud.ibm.com/docs/api/%2e%2e/resources',
      'https://cloud.ibm.com/docs/api/%2E./resources',
      'https://cloud.ibm.com/docs/api/a#frag/../b',
    ]) {
      await expect(sourceFetch(u, deps(fetchFn))).rejects.toBeInstanceOf(SourceRefused);
    }
    expect(seen).toHaveLength(0);
    await sourceFetch('https://www.ibm.com/think/architectures/a', deps(fetchFn));
    await sourceFetch('https://www.ibm.com/think/architectures', deps(fetchFn));
    await sourceFetch('https://www.ibm.com/content/sitemap/en/x.xml', deps(fetchFn));
    expect(seen).toHaveLength(3);
  });

  it('api.github.com is no longer on the fetch allow-list', async () => {
    const { fetchFn, seen } = fake([ok()]);
    await expect(sourceFetch('https://api.github.com/repos/acme/widgets/contents/README.md', deps(fetchFn))).rejects.toBeInstanceOf(SourceRefused);
    expect(seen).toHaveLength(0);
  });
});

describe('sourceFetch headers', () => {
  it('no request carries Authorization or cookies, and each names the app in User-Agent', async () => {
    const { fetchFn, seen } = fake([ok()]);
    const d = deps(fetchFn);
    await sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', d);
    await sourceFetch('https://cloud.ibm.com/docs/api/a', d);
    await sourceFetch('https://www.ibm.com/think/architectures/a', d);
    const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    expect(seen).toHaveLength(3);
    for (const s of seen) {
      const h = lower(s.headers);
      expect(h.authorization).toBeUndefined();
      expect(h.cookie).toBeUndefined();
      expect(h['x-auth-token']).toBeUndefined();
      expect(h['user-agent']).toMatch(/^account-assistant\//);
      expect(s.init.redirect).toBe('manual');
    }
  });
});

describe('sourceFetch limits', () => {
  it('a non-2xx status is unavailable, with the status and no body in the message', async () => {
    const { fetchFn } = fake([() => new Response('secret body', { status: 503 })]);
    const err = await sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn)).catch((e) => e);
    expect(err).toBeInstanceOf(SourceUnavailable);
    expect(err.status).toBe(503);
    expect(err.message).not.toContain('secret body');
  });

  it('a body over 40 MB is abandoned as soon as the cap is passed', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(10 * 1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(chunk);
      },
    });
    const { fetchFn } = fake([() => new Response(body, { status: 200 })]);
    const err = await sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn)).catch((e) => e);
    expect(err).toBeInstanceOf(SourceUnavailable);
    expect(pulled).toBeLessThan(10);
  });

  it('a declared length over 40 MB is abandoned', async () => {
    const { fetchFn } = fake([() => new Response('x', { status: 200, headers: { 'content-length': String(41 * 1024 * 1024) } })]);
    await expect(sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn))).rejects.toBeInstanceOf(SourceUnavailable);
  });

  it('30 seconds without an answer is abandoned', async () => {
    vi.useFakeTimers();
    const fetchFn = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => {
        init.signal!.addEventListener('abort', () => rej(new Error('aborted')));
      })) as unknown as typeof fetch;
    const p = sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn)).catch((e) => e);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await p).toBeInstanceOf(SourceUnavailable);
  });

  it('a body that stalls past 30 seconds is unavailable', async () => {
    vi.useFakeTimers();
    const fetchFn = (async (_u: string, init: RequestInit) => {
      const body = new ReadableStream({
        start(c) {
          init.signal!.addEventListener('abort', () => c.error(new Error('aborted')));
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const p = sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn)).catch((e) => e);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await p).toBeInstanceOf(SourceUnavailable);
  });

  it('a request already cancelled is unavailable', async () => {
    const ac = new AbortController();
    ac.abort();
    const fetchFn = (async (_u: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new Error('aborted');
      return new Response('x');
    }) as unknown as typeof fetch;
    expect(await sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn, { signal: ac.signal })).catch((e) => e)).toBeInstanceOf(SourceUnavailable);
  });

  it('the caller signal also abandons the fetch', async () => {
    const ac = new AbortController();
    const fetchFn = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => {
        init.signal!.addEventListener('abort', () => rej(new Error('aborted')));
      })) as unknown as typeof fetch;
    const p = sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn, { signal: ac.signal })).catch((e) => e);
    ac.abort();
    expect(await p).toBeInstanceOf(SourceUnavailable);
  });
});

describe('sourceFetch redirects', () => {
  const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });

  it('redirects are followed only to allowed urls', async () => {
    const { fetchFn, seen } = fake([redirect('/b'), ok('done')]);
    const r = await sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn));
    expect(r.text).toBe('done');
    expect(r.url).toBe('https://cm.globalcatalog.cloud.ibm.com/b');
    expect(seen.map((s) => s.url)).toEqual([
      'https://cm.globalcatalog.cloud.ibm.com/a',
      'https://cm.globalcatalog.cloud.ibm.com/b',
    ]);
  });

  it('an off-list redirect is refused and never requested', async () => {
    for (const to of ['https://evil.example.com/x', 'http://cm.globalcatalog.cloud.ibm.com/x', 'https://cloud.ibm.com/resources']) {
      const { fetchFn, seen } = fake([redirect(to), ok()]);
      await expect(sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn))).rejects.toBeInstanceOf(SourceRefused);
      expect(seen).toHaveLength(1);
    }
  });

  it('stops after 5 redirects', async () => {
    const { fetchFn, seen } = fake([redirect('/loop')]);
    await expect(sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn))).rejects.toBeInstanceOf(SourceUnavailable);
    expect(seen).toHaveLength(6);
  });

  it('a redirect with no location is unavailable', async () => {
    const { fetchFn } = fake([() => new Response(null, { status: 302 })]);
    await expect(sourceFetch('https://cm.globalcatalog.cloud.ibm.com/a', deps(fetchFn))).rejects.toBeInstanceOf(SourceUnavailable);
  });
});
