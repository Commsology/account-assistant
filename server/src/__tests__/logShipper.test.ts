import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogShipper, logShipperFromEnv } from '../logShipper.js';
import { logger, setLogSink } from '../logger.js';

const URL_ = 'https://guid1.ingress.eu-de.logs.cloud.ibm.com/logs/v1/singles';
const SECRET = 'iam-secret-token-value';

function setup(opts: { status?: number | ((n: number) => number | Error); expiresIn?: number; maxQueue?: number } = {}) {
  let t = 1_000_000;
  const calls: { url: string; init: RequestInit }[] = [];
  const tokens: string[] = [];
  const stderr: string[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    const s = typeof opts.status === 'function' ? opts.status(calls.length) : (opts.status ?? 200);
    if (s instanceof Error) throw s;
    return new Response('response body must never be logged', { status: s });
  }) as unknown as typeof fetch;
  const getToken = vi.fn(async () => {
    const token = `${SECRET}-${tokens.length + 1}`;
    tokens.push(token);
    return { token, expiresAt: t + (opts.expiresIn ?? 3_600_000) };
  });
  const shipper = createLogShipper({ url: URL_, fetch: fetchFn, now: () => t, getToken, stderr: (l) => stderr.push(l) });
  return { shipper, calls, tokens, stderr, getToken, advance: (ms: number) => (t += ms), fetchFn };
}
const body = (c: { init: RequestInit }) => JSON.parse(c.init.body as string) as Record<string, unknown>[];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLogSink(undefined);
});

describe('createLogShipper', () => {
  it('posts a JSON array to the ingestion URL with the right headers and entry shape', async () => {
    const s = setup();
    s.shipper.send({ ts: '2026-11-05T10:00:00.000Z', level: 'info', msg: 'request', path: '/api/chat', status: 200, outcome: 'ok', first_byte_ms: 12 });
    s.shipper.send({ ts: 'x', level: 'warn', msg: 'w' });
    s.shipper.send({ ts: 'x', level: 'error', msg: 'e' });
    await s.shipper.flush();
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.url).toBe(URL_);
    const init = s.calls[0]!.init;
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}-1` });
    const entries = body(s.calls[0]!);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toEqual({
      applicationName: 'account-assistant',
      subsystemName: 'app',
      severity: 3,
      timestamp: 1_000_000,
      text: { ts: '2026-11-05T10:00:00.000Z', level: 'info', msg: 'request', path: '/api/chat', status: 200, outcome: 'ok', first_byte_ms: 12 },
    });
    expect(entries.map((e) => e.severity)).toEqual([3, 4, 5]);
  });

  it('sends nothing when the queue is empty', async () => {
    const s = setup();
    await s.shipper.flush();
    expect(s.calls).toHaveLength(0);
    expect(s.getToken).not.toHaveBeenCalled();
  });

  it('drops the oldest queued lines when more than 1000 wait, and counts them', async () => {
    const s = setup({ status: 503 });
    // The first 200 go out at once and are in flight; the other 1005 overfill the queue by 5.
    // That batch then fails with no room to come back, so its 200 are dropped too.
    for (let i = 0; i < 1205; i++) s.shipper.send({ level: 'info', msg: 'm', i });
    await s.shipper.flush();
    expect(s.stderr).toHaveLength(1);
    expect(s.stderr[0]).toMatch(/205 lines dropped/);
    expect(s.stderr[0]).toMatch(/503/);
  });

  it('keeps the newest lines when the queue overflows', async () => {
    const s = setup();
    for (let i = 0; i < 1300; i++) s.shipper.send({ level: 'info', msg: 'm', i });
    await s.shipper.flush();
    const all = s.calls.flatMap(body).map((e) => (e.text as { i: number }).i);
    expect(all).toContain(199); // already in flight
    expect(all).not.toContain(200);
    expect(all).not.toContain(299);
    expect(all).toContain(300);
    expect(all[all.length - 1]).toBe(1299);
  });

  it('sends at once when 200 lines are waiting, with no timer tick', async () => {
    const s = setup();
    for (let i = 0; i < 200; i++) s.shipper.send({ level: 'info', msg: 'm', i });
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    expect(body(s.calls[0]!)).toHaveLength(200);
  });

  it('sends on a 2 second timer, and the timer does not keep the process alive', async () => {
    vi.useFakeTimers();
    const s = setup();
    s.shipper.send({ level: 'info', msg: 'one' });
    expect(s.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.calls).toHaveLength(1);
    s.shipper.stop();
  });

  it('keeps each request under 2 MB by splitting the batch', async () => {
    const s = setup();
    const big = 'x'.repeat(500_000);
    for (let i = 0; i < 6; i++) s.shipper.send({ level: 'info', msg: 'big', big });
    await s.shipper.flush();
    expect(s.calls.length).toBeGreaterThan(1);
    for (const c of s.calls) expect(Buffer.byteLength(c.init.body as string)).toBeLessThan(2_000_000);
    expect(s.calls.flatMap(body)).toHaveLength(6);
  });

  it('has one request in flight at a time', async () => {
    let active = 0;
    let max = 0;
    const fetchFn = (async () => {
      active++;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const shipper = createLogShipper({ url: URL_, fetch: fetchFn, now: Date.now, getToken: async () => ({ token: 't', expiresAt: Date.now() + 3_600_000 }), stderr: () => {} });
    for (let i = 0; i < 450; i++) shipper.send({ level: 'info', msg: 'm' });
    await shipper.flush();
    expect(max).toBe(1);
  });

  it('caches the token across batches and fetches a new one 60 s before it expires', async () => {
    const s = setup({ expiresIn: 300_000 });
    s.shipper.send({ level: 'info', msg: 'a' });
    await s.shipper.flush();
    s.advance(100_000);
    s.shipper.send({ level: 'info', msg: 'b' });
    await s.shipper.flush();
    expect(s.getToken).toHaveBeenCalledTimes(1);
    s.advance(150_000); // 250 s in; 50 s left, inside the 60 s margin
    s.shipper.send({ level: 'info', msg: 'c' });
    await s.shipper.flush();
    expect(s.getToken).toHaveBeenCalledTimes(2);
    expect((s.calls[2]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}-2`);
  });

  it('on a 401 drops the token, fetches a new one and retries the batch once', async () => {
    const s = setup({ status: (n) => (n === 1 ? 401 : 200) });
    s.shipper.send({ level: 'info', msg: 'a' });
    await s.shipper.flush();
    expect(s.getToken).toHaveBeenCalledTimes(2);
    expect(s.calls).toHaveLength(2);
    expect((s.calls[1]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}-2`);
    expect(body(s.calls[1]!)).toEqual(body(s.calls[0]!));
    expect(s.stderr).toHaveLength(0);
  });

  it('retries a 401 only once', async () => {
    const s = setup({ status: 401 });
    s.shipper.send({ level: 'info', msg: 'a' });
    await s.shipper.flush();
    expect(s.calls).toHaveLength(2);
    expect(s.stderr).toHaveLength(1);
    expect(s.stderr[0]).toMatch(/401/);
  });

  it('backs off after a failure: new lines do not each start a request, the timer does', async () => {
    vi.useFakeTimers();
    const s = setup({ status: 503 });
    for (let i = 0; i < 450; i++) s.shipper.send({ level: 'info', msg: 'm', i });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toHaveLength(1);
    for (let i = 0; i < 450; i++) s.shipper.send({ level: 'info', msg: 'm', i });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.calls).toHaveLength(1);
    // The clock the shipper reads is the injected one: move it past the back-off, then let the timer tick.
    s.advance(61_000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.calls.length).toBe(2);
    s.shipper.stop();
  });

  it('keeps a failed batch for the next tick when the queue has room', async () => {
    const s = setup({ status: (n) => (n === 1 ? 503 : 200) });
    s.shipper.send({ level: 'info', msg: 'a' });
    await s.shipper.flush();
    expect(s.calls).toHaveLength(1);
    await s.shipper.flush();
    expect(s.calls).toHaveLength(2);
    expect(body(s.calls[1]!)[0]!.text).toMatchObject({ msg: 'a' });
  });

  it('drops a failed batch when the queue has no room for it', async () => {
    const s = setup({ status: (n) => (n === 1 ? 503 : 200) });
    for (let i = 0; i < 200; i++) s.shipper.send({ level: 'info', msg: 'old', i });
    // The send starts at once; while it is in flight, fill the queue to 1000 with newer lines.
    for (let i = 0; i < 1000; i++) s.shipper.send({ level: 'info', msg: 'new', i });
    await s.shipper.flush();
    await s.shipper.flush();
    const sent = s.calls.slice(1).flatMap(body).map((e) => (e.text as { msg: string }).msg);
    expect(sent).not.toContain('old');
    expect(s.stderr[0]).toMatch(/200 lines dropped/);
  });

  it('reports a failure on stderr, never through logger, and at most once a minute', async () => {
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    const out = vi.spyOn(process.stdout, 'write');
    const s = setup({ status: new TypeError('fetch failed') });
    for (let i = 0; i < 3; i++) {
      s.shipper.send({ level: 'info', msg: 'x' });
      await s.shipper.flush();
    }
    expect(s.stderr).toHaveLength(1);
    expect(s.stderr[0]).toMatch(/TypeError/);
    s.advance(61_000);
    s.shipper.send({ level: 'info', msg: 'x' });
    await s.shipper.flush();
    expect(s.stderr).toHaveLength(2);
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(out).not.toHaveBeenCalled();
  });

  it('never puts the token, the Authorization header or a response body in any output', async () => {
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    for (const status of [401, 500, new Error(`boom ${SECRET}`)]) {
      const s = setup({ status });
      s.shipper.send({ level: 'info', msg: 'x' });
      await s.shipper.flush();
      const text = s.stderr.join('\n');
      expect(text).not.toContain(SECRET);
      expect(text).not.toMatch(/bearer|authorization/i);
      expect(text).not.toContain('response body must never be logged');
    }
    expect([...out.mock.calls, ...err.mock.calls].flat().join('')).not.toContain(SECRET);
  });

  it('survives a token failure without throwing', async () => {
    const stderr: string[] = [];
    const shipper = createLogShipper({
      url: URL_,
      fetch: vi.fn() as unknown as typeof fetch,
      now: () => 1,
      getToken: async () => {
        throw new Error(`no ${SECRET}`);
      },
      stderr: (l) => stderr.push(l),
    });
    shipper.send({ level: 'info', msg: 'x' });
    await expect(shipper.flush()).resolves.toBeUndefined();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).not.toContain(SECRET);
  });

  it('send never throws, even for a value JSON cannot hold', () => {
    const s = setup();
    const circular: Record<string, unknown> = { level: 'info', msg: 'c' };
    circular.self = circular;
    expect(() => s.shipper.send(circular)).not.toThrow();
  });
});

describe('logger with a sink', () => {
  it('writes the same line to stdout as before and hands the same object to the sink', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const seen: Record<string, unknown>[] = [];
    setLogSink((e) => seen.push(e));
    logger.info('health', { ready: true, checks: { store: 'ok' } });
    const line = JSON.parse(String(out.mock.calls[0]![0]));
    expect(line).toMatchObject({ level: 'info', msg: 'health', ready: true, checks: { store: 'ok' } });
    expect(seen).toEqual([line]);
  });

  it('still writes to stdout when the sink throws', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    setLogSink(() => {
      throw new Error('x');
    });
    expect(() => logger.error('e')).not.toThrow();
    expect(out).toHaveBeenCalledTimes(1);
  });
});

describe('logShipperFromEnv token call', () => {
  it('gives the IAM token call a time limit so a hung call cannot hold the sender', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const file = join(mkdtempSync(join(tmpdir(), 'cr-')), 'token');
    writeFileSync(file, 'cr');
    const signals: (AbortSignal | null | undefined)[] = [];
    const f = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
      if (String(u).includes('iam.cloud.ibm.com')) signals.push(init?.signal);
      throw new Error('stop here');
    }) as unknown as typeof fetch;
    const shipper = logShipperFromEnv({ AA_LOGS_INGEST_URL: URL_, AA_STORE_PROFILE: 'p', AA_CR_TOKEN_FILE: file }, { warn: vi.fn(), fetch: f })!;
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    shipper.send({ level: 'info', msg: 'x' });
    await shipper.flush();
    shipper.stop();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});

describe('logShipperFromEnv', () => {
  it('returns nothing and warns once when the URL is missing', () => {
    const warn = vi.fn();
    const f = vi.fn();
    expect(logShipperFromEnv({ AA_STORE_PROFILE: 'p' }, { warn, fetch: f as unknown as typeof fetch })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/stdout only/i);
    expect(f).not.toHaveBeenCalled();
  });

  it('returns nothing and warns once when the profile is missing', () => {
    const warn = vi.fn();
    expect(logShipperFromEnv({ AA_LOGS_INGEST_URL: URL_ }, { warn })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('builds a shipper when both are set, and AA_LOGS_PROFILE wins over AA_STORE_PROFILE', async () => {
    const warn = vi.fn();
    const f = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
      if (String(u).includes('iam.cloud.ibm.com')) {
        expect(new URLSearchParams(init!.body as string).get('profile_name')).toBe('logs-tp');
        return new Response(JSON.stringify({ access_token: 't', expiration: 4_000_000_000 }), { status: 200 });
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const file = join(mkdtempSync(join(tmpdir(), 'cr-')), 'token');
    writeFileSync(file, 'cr');
    const shipper = logShipperFromEnv(
      { AA_LOGS_INGEST_URL: URL_, AA_STORE_PROFILE: 'store-tp', AA_LOGS_PROFILE: 'logs-tp', AA_CR_TOKEN_FILE: file },
      { warn, fetch: f },
    );
    expect(shipper).toBeDefined();
    expect(warn).not.toHaveBeenCalled();
    shipper!.send({ level: 'info', msg: 'x' });
    await shipper!.flush();
    shipper!.stop();
    expect((f as unknown as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[0]) === URL_)).toBe(true);
  });
});
