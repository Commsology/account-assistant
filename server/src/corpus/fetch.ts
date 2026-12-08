import { USER_AGENT } from '../ibm/userAgent.js';

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const CATALOG_HOST = 'cm.globalcatalog.cloud.ibm.com';

/** Refused: the URL is outside the allow-list. Nothing was requested. */
export class SourceRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceRefused';
  }
}

/** The source was allowed but did not give a usable answer. Messages never hold tokens or bodies. */
export class SourceUnavailable extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SourceUnavailable';
  }
}

export type SourceDeps = {
  fetchFn: typeof fetch;
  signal: AbortSignal;
};

const underPrefix = (p: string, prefix: string) => p === prefix || p.startsWith(`${prefix}/`);

/**
 * Parse and check a URL against the fetch allow-list. Only https, no userinfo, no port, no dot
 * segments (written plainly or percent-encoded), and a host and path on the list.
 */
function parseAllowed(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SourceRefused('That URL is not allowed.');
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || raw.includes('#') || raw.includes('\\')) {
    throw new SourceRefused('That URL is not allowed.');
  }
  // The parser resolves ".." and "%2e%2e", so a path that changes when parsed names a different
  // resource than the one written. Check the text as written.
  const rawPath = raw.slice(raw.indexOf(u.host) + u.host.length).split('?')[0];
  if (/%2e|\.\.|\/\.(\/|$)/i.test(rawPath)) throw new SourceRefused('That URL is not allowed.');

  const host = u.hostname;
  const path = u.pathname;
  if (host === CATALOG_HOST) return u;
  if (host === 'cloud.ibm.com' && path.startsWith('/docs/api/')) return u;
  if (host === 'www.ibm.com' && (underPrefix(path, '/think/architectures') || path.startsWith('/content/sitemap/'))) return u;
  throw new SourceRefused('That URL is not allowed.');
}

async function readCapped(res: Response, abort: () => void): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    abort();
    throw new SourceUnavailable('The source response is too large.');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      abort();
      await reader.cancel().catch(() => undefined);
      throw new SourceUnavailable('The source response is too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * The one way the corpus reaches a source. It never sees the IBM key or token, and it sends no
 * Authorization header.
 */
export async function sourceFetch(
  url: string,
  deps: SourceDeps,
  accept?: string,
): Promise<{ status: number; text: string; url: string }> {
  let current = parseAllowed(url);
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  const onCaller = () => ctl.abort();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, TIMEOUT_MS);
  if (deps.signal.aborted) ctl.abort();
  else deps.signal.addEventListener('abort', onCaller, { once: true });

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const headers: Record<string, string> = { 'User-Agent': USER_AGENT };
      if (accept) headers.Accept = accept;
      let res: Response;
      try {
        res = await deps.fetchFn(current.toString(), { method: 'GET', headers, redirect: 'manual', signal: ctl.signal });
      } catch {
        throw new SourceUnavailable(timedOut ? 'The source timed out.' : 'The source could not be reached.');
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!loc) throw new SourceUnavailable('The source sent a redirect with no destination.', res.status);
        if (hop === MAX_REDIRECTS) throw new SourceUnavailable('The source redirected too many times.', res.status);
        let next: string;
        try {
          const resolved = new URL(loc, current);
          resolved.hash = '';
          next = resolved.toString();
        } catch {
          throw new SourceRefused('That URL is not allowed.');
        }
        current = parseAllowed(next);
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => undefined);
        throw new SourceUnavailable(`The source answered with status ${res.status}.`, res.status);
      }
      try {
        const text = await readCapped(res, abort);
        return { status: res.status, text, url: current.toString() };
      } catch (e) {
        if (e instanceof SourceUnavailable) throw e;
        throw new SourceUnavailable(timedOut ? 'The source timed out.' : 'The source could not be read.');
      }
    }
    throw new SourceUnavailable('The source redirected too many times.');
  } finally {
    clearTimeout(timer);
    deps.signal.removeEventListener('abort', onCaller);
  }
}
