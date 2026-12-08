import { describe, expect, it, vi } from 'vitest';
import { AbortedError, ApiError, KeyRejectedError } from '../ibm/errors.js';
import { IbmClient } from '../ibm/client.js';
import { VPC_REGIONS, vpcUrl } from '../ibm/regions.js';
import { exchangeToken } from '../ibm/token.js';
import { getAccountName, getIdentity } from '../ibm/identity.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (exp: number, bss = 'acc1') =>
  `${b64({ alg: 'none' })}.${b64({ exp, account: { bss } })}.sig`;
const farFuture = () => Math.floor(Date.now() / 1000) + 3600;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const TOKEN_URL = 'https://iam.cloud.ibm.com/identity/token';
const VPC = 'https://us-south.iaas.cloud.ibm.com/v1/instances';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
function stub(handler: Handler, token = jwt(farFuture())) {
  return vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url === TOKEN_URL) return json(200, { access_token: token });
    return handler(url, init);
  });
}
const mk = (f: ReturnType<typeof stub>, delay = vi.fn(async () => {})) => ({
  client: new IbmClient('secret-key', f as unknown as typeof fetch, delay),
  delay,
});
const apiCalls = (f: ReturnType<typeof stub>) =>
  f.mock.calls.filter((c) => String(c[0]) !== TOKEN_URL);

describe('IbmClient.get', () => {
  it('sends GET with a bearer token and returns the call', async () => {
    const token = jwt(farFuture());
    const f = stub(() => json(200, { ok: 1 }), token);
    const { client } = mk(f);
    const r = await client.get<{ ok: number }>(VPC);
    expect(r.data).toEqual({ ok: 1 });
    expect(r.call).toEqual({ method: 'GET', url: VPC, status: 200 });
    const init = apiCalls(f)[0][1]!;
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
  });

  it('sends a User-Agent containing account-assistant on every request', async () => {
    const f = stub(() => json(200, {}));
    const { client } = mk(f);
    await client.get(VPC);
    for (const c of f.mock.calls) {
      expect((c[1]!.headers as Record<string, string>)['User-Agent']).toMatch(
        /^account-assistant\/\d/,
      );
    }
  });

  it('caches the token until 60 s before expiry, then refreshes', async () => {
    const now = Math.floor(Date.now() / 1000);
    const f = stub(() => json(200, {}), jwt(now + 100));
    const { client } = mk(f);
    await client.get(VPC);
    await client.get(VPC);
    expect(f.mock.calls.filter((c) => c[0] === TOKEN_URL)).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 50_000, toFake: ['Date'] });
    try {
      await client.get(VPC);
    } finally {
      vi.useRealTimers();
    }
    expect(f.mock.calls.filter((c) => c[0] === TOKEN_URL)).toHaveLength(2);
  });

  it('a 403 becomes ApiError with the status and call, no secrets in the message', async () => {
    const f = stub(() => json(403, { errors: ['secret-key leaked here'] }));
    const { client } = mk(f);
    const err = await client.get(VPC).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.call).toEqual({ method: 'GET', url: VPC, status: 403 });
    expect(err.message).not.toContain('secret-key');
    expect(apiCalls(f)).toHaveLength(1);
  });

  it('does not retry a 4xx', async () => {
    const f = stub(() => json(404, {}));
    const { client, delay } = mk(f);
    await expect(client.get(VPC)).rejects.toBeInstanceOf(ApiError);
    expect(apiCalls(f)).toHaveLength(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it('retries 5xx three times with 1s/2s/4s, then throws ApiError', async () => {
    const f = stub(() => json(503, {}));
    const { client, delay } = mk(f);
    const err = await client.get(VPC).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);
    expect(apiCalls(f)).toHaveLength(4);
    expect(delay.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 4000]);
  });

  it('retries a network error and succeeds', async () => {
    let n = 0;
    const f = stub(() => {
      if (n++ < 2) throw new TypeError('fetch failed');
      return json(200, { ok: true });
    });
    const { client } = mk(f);
    expect((await client.get<{ ok: boolean }>(VPC)).data.ok).toBe(true);
    expect(apiCalls(f)).toHaveLength(3);
  });

  it('a persistent network error becomes ApiError', async () => {
    const f = stub(() => {
      throw new TypeError('fetch failed secret-key');
    });
    const { client } = mk(f);
    const err = await client.get(VPC).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).not.toContain('secret-key');
    expect(apiCalls(f)).toHaveLength(4);
  });

  it('a rejected key surfaces as KeyRejectedError', async () => {
    const f = vi.fn(async () => json(400, {}));
    const client = new IbmClient('k', f as unknown as typeof fetch, async () => {});
    await expect(client.get(VPC)).rejects.toBeInstanceOf(KeyRejectedError);
  });
});

describe('IbmClient.getAll', () => {
  it('follows next.href until there is none', async () => {
    const page = (n: number) => `${VPC}?start=${n}`;
    const f = stub((url) => {
      if (url === VPC) return json(200, { instances: Array(100).fill(1), next: { href: page(2) } });
      if (url === page(2))
        return json(200, { instances: Array(100).fill(2), next: { href: page(3) } });
      return json(200, { instances: Array(50).fill(3) });
    });
    const { client } = mk(f);
    const r = await client.getAll<number>(VPC, 'instances');
    expect(r.items).toHaveLength(250);
    expect(r.calls).toHaveLength(3);
  });

  it('follows a relative next_url against the request origin', async () => {
    const start = 'https://resource-controller.cloud.ibm.com/v2/resource_instances?limit=2';
    const f = stub((url) =>
      url === start
        ? json(200, { resources: [1, 2], next_url: '/v2/resource_instances?start=abc' })
        : json(200, { resources: [3], next_url: null }),
    );
    const { client } = mk(f);
    const r = await client.getAll<number>(start, 'resources');
    expect(r.items).toEqual([1, 2, 3]);
    expect(String(apiCalls(f)[1][0])).toBe(
      'https://resource-controller.cloud.ibm.com/v2/resource_instances?start=abc',
    );
  });

  it('refuses to follow a next link to another host', async () => {
    const f = stub(() => json(200, { instances: [1], next: { href: 'https://evil.example/x' } }));
    const { client } = mk(f);
    await expect(client.getAll(VPC, 'instances')).rejects.toThrow();
    expect(apiCalls(f)).toHaveLength(1);
  });
});

describe('IbmClient.readPost', () => {
  const SEARCH = 'https://api.global-search-tagging.cloud.ibm.com/v3/resources/search';
  const LOGS = 'https://abc-123.api.us-south.logs.cloud.ibm.com/v1/query';

  it('refuses a URL outside the allow-list without calling fetch', async () => {
    const f = stub(() => json(200, {}));
    const { client } = mk(f);
    for (const url of [
      VPC,
      'https://resource-controller.cloud.ibm.com/v2/resource_instances',
      'https://api.global-search-tagging.cloud.ibm.com/v3/resources/other',
      'https://api.global-search-tagging.cloud.ibm.com.evil.com/v3/resources/search',
      'https://evil.com/?https://api.global-search-tagging.cloud.ibm.com/v3/resources/search',
      'http://api.global-search-tagging.cloud.ibm.com/v3/resources/search',
      'https://abc.api.us-south.logs.cloud.ibm.com.evil.com/v1/query',
      'https://abc.api.us-south.logs.cloud.ibm.com/v1/query/extra',
      'https://evil.com/api.us-south.logs.cloud.ibm.com/v1/query',
    ]) {
      await expect(client.readPost(url, {})).rejects.toThrow(/not allowed/i);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('accepts Global Search (with a query string) and a Cloud Logs query URL', async () => {
    const f = stub(() => json(200, { items: [] }));
    const { client } = mk(f);
    const a = await client.readPost(`${SEARCH}?account_id=acc1`, { query: '*' });
    const b = await client.readPost(LOGS, { query: 'x' }, { 'Content-Type': 'application/json' });
    expect(a.call).toEqual({ method: 'POST', url: `${SEARCH}?account_id=acc1`, status: 200 });
    expect(b.call.method).toBe('POST');
    const init = apiCalls(f)[0][1]!;
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ query: '*' }));
    expect((apiCalls(f)[1][1]!.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
  });

  it('caller headers cannot replace Authorization or User-Agent', async () => {
    const f = stub(() => json(200, {}));
    const { client } = mk(f);
    await client.readPost(SEARCH, {}, { Authorization: 'Bearer x', 'User-Agent': 'x' });
    const h = apiCalls(f)[0][1]!.headers as Record<string, string>;
    expect(h.Authorization).not.toBe('Bearer x');
    expect(h['User-Agent']).toMatch(/^account-assistant\//);
  });
});

describe('IbmClient.accountId', () => {
  it('reads the account.bss claim of the token', async () => {
    const f = stub(() => json(200, {}), jwt(farFuture(), 'acc-xyz'));
    const { client } = mk(f);
    expect(await client.accountId()).toBe('acc-xyz');
  });
});

describe('regions', () => {
  it('VPC_REGIONS has 11 regions including ca-mon', () => {
    expect(VPC_REGIONS).toHaveLength(11);
    expect(VPC_REGIONS).toContain('ca-mon');
  });
  it('vpcUrl builds the versioned URL', () => {
    expect(vpcUrl('eu-de', 'instances')).toBe(
      'https://eu-de.iaas.cloud.ibm.com/v1/instances?version=2026-08-07&generation=2',
    );
  });
  it('vpcUrl appends to an existing query string', () => {
    expect(vpcUrl('eu-de', 'instances?limit=5')).toBe(
      'https://eu-de.iaas.cloud.ibm.com/v1/instances?limit=5&version=2026-08-07&generation=2',
    );
  });
});

describe('User-Agent on existing calls', () => {
  it('exchangeToken, getIdentity and getAccountName send it', async () => {
    const f = vi.fn(async (input: string | URL | Request) =>
      String(input).includes('apikeys')
        ? json(200, { iam_id: 'i', account_id: 'a', name: 'n' })
        : json(200, { access_token: 't', entity: { name: 'N' } }),
    );
    const ft = f as unknown as typeof fetch;
    await exchangeToken('k', ft);
    await getIdentity('k', 't', ft);
    await getAccountName('a', 't', ft);
    expect(f).toHaveBeenCalledTimes(3);
    for (const c of f.mock.calls) {
      expect(((c as unknown[])[1] as RequestInit).headers).toMatchObject({
        'User-Agent': expect.stringMatching(/^account-assistant\/\d/),
      });
    }
  });
});

describe('fix round 1', () => {
  const SEARCH = 'https://api.global-search-tagging.cloud.ibm.com/v3/resources/search';

  it('a 307 on readPost rejects with ApiError and is not followed or retried', async () => {
    const redirect = () =>
      new Response(null, { status: 307, headers: { Location: 'https://x.io' } });
    const f = stub(redirect);
    const { client, delay } = mk(f);
    const err = await client.readPost(SEARCH, {}).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(307);
    expect(apiCalls(f)).toHaveLength(1);
    expect(apiCalls(f)[0][1]!.redirect).toBe('manual');
    expect(delay).not.toHaveBeenCalled();
  });

  it('a 302 on get rejects with ApiError and fetch is called once', async () => {
    const f = stub(() => new Response(null, { status: 302 }));
    const { client } = mk(f);
    const err = await client.get(VPC).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(302);
    expect(apiCalls(f)).toHaveLength(1);
  });

  it('getAll rejects when itemsKey is missing from a 200 response', async () => {
    const f = stub(() => json(200, { other: [] }));
    const { client } = mk(f);
    const err = await client.getAll(VPC, 'instances').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(0);
    expect(err.call).toEqual({ method: 'GET', url: VPC, status: 200 });
  });

  it('getAll accepts a present, empty items array', async () => {
    const f = stub(() => json(200, { instances: [] }));
    const { client } = mk(f);
    expect((await client.getAll(VPC, 'instances')).items).toEqual([]);
  });

  it.each([403, 503])('a %i on page 2 rejects with ApiError, no partial result', async (code) => {
    const p2 = `${VPC}?start=2`;
    const f = stub((url) =>
      url === VPC ? json(200, { instances: [1], next: { href: p2 } }) : json(code, {}),
    );
    const { client } = mk(f);
    const err = await client.getAll(VPC, 'instances').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(code);
  });

  it.each([
    'https://example.com/x',
    'http://iaas.cloud.ibm.com/v1/instances',
    'https://cloud.ibm.com.evil.com/',
    'https://evil.com/.cloud.ibm.com',
    'https://user:pw@us-south.iaas.cloud.ibm.com/v1/x',
    'https://us-south.iaas.cloud.ibm.com:8443/v1/x',
    'not a url',
  ])('get refuses %s without calling fetch', async (url) => {
    const f = stub(() => json(200, {}));
    const { client } = mk(f);
    await expect(client.get(url)).rejects.toThrow(/not allowed/i);
    await expect(client.getAll(url, 'x')).rejects.toThrow(/not allowed/i);
    expect(f).not.toHaveBeenCalled();
  });

  it('get accepts an appdomain.cloud host', async () => {
    const f = stub(() => json(200, { ok: 1 }));
    const { client } = mk(f);
    const url = 'https://s3.us.cloud-object-storage.appdomain.cloud/b';
    expect((await client.get(url)).call.status).toBe(200);
  });

  it('5 parallel gets cause exactly one token exchange', async () => {
    const f = stub(() => json(200, {}));
    const { client } = mk(f);
    await Promise.all([1, 2, 3, 4, 5].map(() => client.get(VPC)));
    expect(f.mock.calls.filter((c) => c[0] === TOKEN_URL)).toHaveLength(1);
  });

  it('a failed exchange is not cached; the next call tries again', async () => {
    let n = 0;
    const f = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === TOKEN_URL) {
        return n++ === 0 ? json(500, {}) : json(200, { access_token: jwt(farFuture()) });
      }
      return json(200, {});
    });
    const client = new IbmClient('k', f as unknown as typeof fetch, async () => {});
    await expect(client.get(VPC)).rejects.toThrow();
    await expect(client.get(VPC)).resolves.toBeDefined();
  });
});

describe('abort signal', () => {
  it('aborting mid-call rejects with AbortedError and does not retry', async () => {
    const ac = new AbortController();
    const f = stub(() => {
      ac.abort();
      throw new TypeError('aborted');
    });
    const { client, delay } = mk(f);
    await expect(client.get(VPC, ac.signal)).rejects.toBeInstanceOf(AbortedError);
    expect(apiCalls(f)).toHaveLength(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it('an already aborted signal makes no request', async () => {
    const f = stub(() => json(200, {}));
    const { client } = mk(f);
    const ac = new AbortController();
    ac.abort();
    await expect(client.get(VPC, ac.signal)).rejects.toBeInstanceOf(AbortedError);
    expect(apiCalls(f)).toHaveLength(0);
  });

  it('getAll and readPost accept a signal', async () => {
    const f = stub(() => json(200, { items: [] }));
    const { client } = mk(f);
    const ac = new AbortController();
    await client.getAll(VPC, 'items', ac.signal);
    ac.abort();
    await expect(client.getAll(VPC, 'items', ac.signal)).rejects.toBeInstanceOf(AbortedError);
    await expect(
      client.readPost(
        'https://api.global-search-tagging.cloud.ibm.com/v3/resources/search',
        {},
        {},
        ac.signal,
      ),
    ).rejects.toBeInstanceOf(AbortedError);
  });
});

describe('IbmClient.get headers and getText', () => {
  it('get sends caller headers but they cannot replace Authorization or User-Agent', async () => {
    const f = stub(() => json(200, {}));
    const { client } = mk(f);
    await client.get(VPC, undefined, {
      'ibm-service-instance-id': 'g1',
      Authorization: 'Bearer x',
      'User-Agent': 'x',
    });
    const h = apiCalls(f)[0][1]!.headers as Record<string, string>;
    expect(h['ibm-service-instance-id']).toBe('g1');
    expect(h.Authorization).not.toBe('Bearer x');
    expect(h['User-Agent']).toMatch(/^account-assistant\//);
  });

  it('getText returns the body as text and sends the headers', async () => {
    const f = stub(() => new Response('<a>1</a>', { status: 200 }));
    const { client } = mk(f);
    const r = await client.getText(VPC, { 'ibm-service-instance-id': 'g1' });
    expect(r.data).toBe('<a>1</a>');
    expect(r.call.status).toBe(200);
    expect((apiCalls(f)[0][1]!.headers as Record<string, string>)['ibm-service-instance-id']).toBe(
      'g1',
    );
  });

  it('getText throws ApiError on a 403', async () => {
    const f = stub(() => new Response('no', { status: 403 }));
    const { client } = mk(f);
    await expect(client.getText(VPC)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('IbmClient header case collisions', () => {
  const SEARCH = 'https://api.global-search-tagging.cloud.ibm.com/v3/resources/search';
  const evil = { authorization: 'Bearer evil', 'User-agent': 'evil', AUTHORIZATION: 'Bearer evil2' };
  const check = (f: ReturnType<typeof stub>) => {
    const h = apiCalls(f)[0][1]!.headers as Record<string, string>;
    const keys = Object.keys(h).map((k) => k.toLowerCase());
    expect(keys.filter((k) => k === 'authorization')).toHaveLength(1);
    expect(keys.filter((k) => k === 'user-agent')).toHaveLength(1);
    expect(h.Authorization).toMatch(/^Bearer ey/);
    expect(JSON.stringify(h)).not.toContain('evil');
  };
  it('get ignores differently-cased Authorization and User-Agent', async () => {
    const f = stub(() => json(200, {}));
    await mk(f).client.get(VPC, undefined, evil);
    check(f);
  });
  it('readPost ignores differently-cased Authorization and User-Agent', async () => {
    const f = stub(() => json(200, {}));
    await mk(f).client.readPost(SEARCH, {}, evil);
    check(f);
  });
});
