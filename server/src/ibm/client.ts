import { AbortedError, ApiError, KeyRejectedError, type ApiCall } from './errors.js';
import { exchangeToken } from './token.js';
import { VPC_QUERY, VPC_REGIONS } from './regions.js';
import { USER_AGENT } from './userAgent.js';

export type { ApiCall } from './errors.js';

const RETRY_DELAYS_MS = [1000, 2000, 4000];
const TIMEOUT_MS = 30_000;
const REFRESH_MARGIN_S = 60;

const GLOBAL_SEARCH_HOST = 'api.global-search-tagging.cloud.ibm.com';
const GLOBAL_SEARCH_PATH = '/v3/resources/search';
const CLOUD_LOGS_HOST = /^[0-9a-f-]+\.api\.[a-z0-9-]+\.logs\.cloud\.ibm\.com$/i;
const CLOUD_LOGS_PATH = '/v1/query';

/** The only hosts that ever receive the bearer token: https, no userinfo, no port. */
function parseIbmUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const h = u.hostname.toLowerCase();
  return h.endsWith('.cloud.ibm.com') || h.endsWith('.appdomain.cloud') ? u : null;
}

function assertIbmUrl(raw: string): URL {
  const u = parseIbmUrl(raw);
  if (!u) throw new Error('That URL is not allowed.');
  return u;
}

/** The only two POST endpoints that read data. Matched on parsed host and path. */
function isAllowedReadPost(raw: string): boolean {
  const u = parseIbmUrl(raw);
  if (!u) return false;
  if (u.hostname === GLOBAL_SEARCH_HOST && u.pathname === GLOBAL_SEARCH_PATH) return true;
  return CLOUD_LOGS_HOST.test(u.hostname) && u.pathname === CLOUD_LOGS_PATH;
}

const TAGS_HOST = 'tags.global-search-tagging.cloud.ibm.com';
const IAM_HOST = 'iam.cloud.ibm.com';
const RESOURCE_CONTROLLER_HOST = 'resource-controller.cloud.ibm.com';
const IAAS_HOST = new RegExp(`^(${VPC_REGIONS.join('|')})\\.iaas\\.cloud\\.ibm\\.com$`);
const ID = '[A-Za-z0-9_-]+';
/** VPC collections the app may delete one item from, by ID. */
const VPC_DELETE_PATH = new RegExp(
  `^/v1/(floating_ips|volumes|security_groups|keys|vpcs|public_gateways|images|subnets|shares|dedicated_hosts|load_balancers|vpn_gateways|endpoint_gateways)/${ID}$`,
);
const SERVICE_ID_PATH = new RegExp(`^/v1/serviceids/${ID}$`);
const ACCESS_GROUP_PATH = new RegExp(`^/v2/groups/${ID}$`);
const RESOURCE_GROUP_PATH = new RegExp(`^/v2/resource_groups/${ID}$`);

/**
 * The only calls that change anything, matched on method, parsed host, exact path and exact query:
 * attach or detach tags (exactly `?tag_type=user`), a server action (exactly the VPC version pair),
 * and delete one resource by ID from a short list of kinds.
 * A delete carries no query, except the VPC version pair every VPC call has, and `force=false` on an
 * access group (IBM's default, sent so it is never left to chance).
 */
function isAllowedChange(method: string, raw: string): boolean {
  const u = parseIbmUrl(raw);
  if (!u) return false;
  // The URL parser resolves ".." and "%2e%2e", so a path that changes when parsed names a different
  // resource than the one the caller wrote. Nothing with an encoded or dotted path goes through.
  const rawPath = raw.slice(raw.indexOf(u.host) + u.host.length).split(/[?#]/)[0];
  if (raw.includes('#') || (raw.includes('?') && u.search === '') || rawPath !== u.pathname || /%|\.\./.test(rawPath)) return false;
  if (u.hostname === TAGS_HOST) return method === 'POST' && /^\/v3\/tags\/(attach|detach)$/.test(u.pathname) && u.search === '?tag_type=user';
  if (u.hostname === IAM_HOST) {
    if (method !== 'DELETE') return false;
    if (SERVICE_ID_PATH.test(u.pathname)) return u.search === '';
    return ACCESS_GROUP_PATH.test(u.pathname) && u.search === '?force=false';
  }
  if (u.hostname === RESOURCE_CONTROLLER_HOST) {
    return method === 'DELETE' && RESOURCE_GROUP_PATH.test(u.pathname) && u.search === '';
  }
  if (!IAAS_HOST.test(u.hostname)) return false;
  if (method === 'POST') return /^\/v1\/instances\/[A-Za-z0-9_-]+\/actions$/.test(u.pathname) && u.search === `?${VPC_QUERY}`;
  return method === 'DELETE' && VPC_DELETE_PATH.test(u.pathname) && (u.search === '' || u.search === `?${VPC_QUERY}`);
}

/** Drop caller headers that would collide with the fixed ones, whatever their case. */
function safeHeaders(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(h).filter(([k]) => !['authorization', 'user-agent'].includes(k.toLowerCase())),
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function jwtClaims(token: string): { exp?: number; account?: { bss?: string } } {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'));
  } catch {
    return {};
  }
}

/**
 * The only way code in this app reaches IBM Cloud. It can GET, and it can POST to two
 * read-only search endpoints. There is no generic request method.
 */
export class IbmClient {
  private token: string | null = null;
  private tokenExp = 0;
  private inflight: Promise<string> | null = null;
  /** Set by withToken: the caller's own token, used as it is. */
  private fixedToken: string | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly delay: (ms: number) => Promise<void> = sleep,
  ) {}

  /**
   * A client that uses the caller's own IAM token. It never exchanges a key, and refuses once the
   * token has expired (or has no readable expiry).
   */
  static withToken(token: string, fetchFn: typeof fetch = fetch): IbmClient {
    const c = new IbmClient('', fetchFn);
    c.fixedToken = token;
    return c;
  }

  async get<T>(
    url: string,
    signal?: AbortSignal,
    headers: Record<string, string> = {},
  ): Promise<{ data: T; call: ApiCall }> {
    return this.send<T>('GET', url, undefined, headers, signal);
  }

  /** GET a response that is not JSON (Object Storage returns XML). */
  async getText(
    url: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<{ data: string; call: ApiCall }> {
    return this.send<string>('GET', url, undefined, headers, signal, true);
  }

  async getAll<T>(
    url: string,
    itemsKey: string,
    signal?: AbortSignal,
  ): Promise<{ items: T[]; calls: ApiCall[] }> {
    const items: T[] = [];
    const calls: ApiCall[] = [];
    const origin = assertIbmUrl(url).origin;
    let next: string | undefined = url;
    type Page = Record<string, unknown>;
    while (next) {
      const { data, call }: { data: Page; call: ApiCall } = await this.send<Page>(
        'GET',
        next,
        undefined,
        {},
        signal,
      );
      calls.push(call);
      const page = data[itemsKey];
      if (!Array.isArray(page)) throw new ApiError(0, call);
      items.push(...(page as T[]));
      const link: string | undefined =
        (data.next as { href?: string } | null | undefined)?.href ??
        (data.next_url as string | null | undefined) ??
        undefined;
      if (!link) break;
      const resolved: URL = new URL(link, next);
      // The bearer token goes with every page, so never follow a link to another host.
      if (resolved.origin !== origin || !parseIbmUrl(resolved.toString())) {
        throw new ApiError(0, { method: 'GET', url: next, status: 0 });
      }
      next = resolved.toString();
    }
    return { items, calls };
  }

  async readPost<T>(
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<{ data: T; call: ApiCall }> {
    if (!isAllowedReadPost(url)) throw new Error('POST to that URL is not allowed.');
    return this.send<T>('POST', url, body, headers, signal);
  }

  /**
   * One change call, from the apply step only. One attempt: a change is never retried, because a
   * second attempt after a lost reply could act twice. Not for the model: no tool reaches this.
   */
  async change<T>(
    method: 'POST' | 'DELETE',
    url: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ data: T | null; call: ApiCall }> {
    // Send the URL as parsed, so what is sent is what was checked.
    const parsed = isAllowedChange(method, url) ? parseIbmUrl(url) : null;
    if (!parsed) throw new Error('That change call is not allowed.');
    if (signal?.aborted) throw new AbortedError();
    const token = await this.bearer();
    let res: Response | undefined;
    try {
      res = await this.fetchFn(parsed.href, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          Authorization: `Bearer ${token}`,
          'User-Agent': USER_AGENT,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // network error or timeout: status stays 0
    }
    if (signal?.aborted) throw new AbortedError();
    const call: ApiCall = { method, url: parsed.href, status: res?.status ?? 0 };
    if (!res?.ok) throw new ApiError(call.status, call);
    const text = await res.text().catch(() => '');
    try {
      return { data: text ? (JSON.parse(text) as T) : null, call };
    } catch {
      return { data: null, call };
    }
  }

  /** The account id: the `account.bss` claim of the IAM token. */
  async accountId(): Promise<string> {
    const bss = jwtClaims(await this.bearer()).account?.bss;
    if (!bss) throw new Error('The IAM token carries no account id.');
    return bss;
  }

  private async bearer(): Promise<string> {
    if (this.fixedToken !== null) {
      const exp = jwtClaims(this.fixedToken).exp;
      if (typeof exp !== 'number' || exp + 60 <= Date.now() / 1000) throw new KeyRejectedError();
      return this.fixedToken;
    }
    if (this.token && Date.now() / 1000 < this.tokenExp - REFRESH_MARGIN_S) return this.token;
    // Share one exchange between concurrent callers; a failure is not kept.
    this.inflight ??= exchangeToken(this.apiKey, this.fetchFn)
      .then((token) => {
        this.token = token;
        this.tokenExp = jwtClaims(token).exp ?? 0; // no readable expiry: exchange next time
        return token;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async send<T>(
    method: 'GET' | 'POST',
    url: string,
    body?: unknown,
    extra: Record<string, string> = {},
    signal?: AbortSignal,
    asText = false,
  ): Promise<{ data: T; call: ApiCall }> {
    assertIbmUrl(url);
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new AbortedError();
      const token = await this.bearer();
      let status = 0;
      let res: Response | undefined;
      try {
        res = await this.fetchFn(url, {
          method,
          headers: {
            Accept: 'application/json',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...safeHeaders(extra),
            Authorization: `Bearer ${token}`,
            'User-Agent': USER_AGENT,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
            : AbortSignal.timeout(TIMEOUT_MS),
        });
        status = res.status;
      } catch {
        // network error or timeout: status stays 0
      }
      if (signal?.aborted) throw new AbortedError();
      const call: ApiCall = { method, url, status };
      if (res?.ok) {
        try {
          return { data: (asText ? await res.text() : await res.json()) as T, call };
        } catch {
          throw new ApiError(status, call);
        }
      }
      const retryable = status === 0 || status >= 500;
      if (!retryable || attempt >= RETRY_DELAYS_MS.length) throw new ApiError(status, call);
      await this.delay(RETRY_DELAYS_MS[attempt]);
      if (signal?.aborted) throw new AbortedError();
    }
  }
}
