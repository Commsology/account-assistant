import { exchangeCrTokenWithExpiry } from './ibm/token.js';

/**
 * Sends the app's own log lines to IBM Cloud Logs (POST .../logs/v1/singles), so the alerts see them without
 * an account-wide Logs Routing route. It never blocks a request, never throws into the caller, and never
 * writes through `logger` (a failure would feed the queue forever): its own trouble goes to stderr, at most
 * once a minute. https://cloud.ibm.com/docs/cloud-logs?topic=cloud-logs-send-logs-api
 */

const APPLICATION = 'account-assistant';
const SUBSYSTEM = 'app';
const MAX_QUEUE = 1000;
const SEND_AT = 200;
const TICK_MS = 2000;
const MAX_BODY_BYTES = 1_900_000; // IBM's limit is 2 MB per request
const TOKEN_MARGIN_MS = 60_000;
const REPORT_EVERY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const BACKOFF_START_MS = 2000;
const BACKOFF_MAX_MS = 60_000;

const SEVERITY: Record<string, number> = { info: 3, warn: 4, error: 5 };

export interface LogShipper {
  /** Queues one line. Never throws and never waits. */
  send(entry: Record<string, unknown>): void;
  /** Sends what is queued (for shutdown). Stops at the first failure. Never throws. */
  flush(): Promise<void>;
  /** Stops the timer. */
  stop(): void;
}

export interface LogShipperDeps {
  url: string;
  fetch: typeof fetch;
  now: () => number;
  getToken: () => Promise<{ token: string; expiresAt: number }>;
  stderr?: (line: string) => void;
}

interface Queued {
  json: string;
  bytes: number;
}

export function createLogShipper(deps: LogShipperDeps): LogShipper {
  const stderr = deps.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`));
  let queue: Queued[] = [];
  let inFlight: Promise<boolean> | undefined;
  let cached: { token: string; expiresAt: number } | undefined;
  let droppedSinceReport = 0;
  let lastReport = Number.NEGATIVE_INFINITY;
  // After a failed send, neither the size trigger nor the timer sends until this time; it doubles per failure up to a minute.
  let failures = 0;
  let backoffUntil = Number.NEGATIVE_INFINITY;
  const backingOff = (): boolean => deps.now() < backoffUntil;

  const token = async (): Promise<string> => {
    if (!cached || cached.expiresAt - TOKEN_MARGIN_MS <= deps.now()) cached = await deps.getToken();
    return cached.token;
  };

  const report = (why: string): void => {
    const at = deps.now();
    if (at - lastReport < REPORT_EVERY_MS) return;
    lastReport = at;
    const n = droppedSinceReport;
    droppedSinceReport = 0;
    stderr(`Cloud Logs sending failed (${why}); ${n} ${n === 1 ? 'line' : 'lines'} dropped since the last report.`);
  };

  const post = async (bearer: string, body: string): Promise<number> => {
    const res = await deps.fetch(deps.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.status;
  };

  /** Takes the next batch off the queue, under the size limit, and sends it. True when it was accepted. */
  const run = async (): Promise<boolean> => {
    const batch: Queued[] = [];
    let bytes = 2;
    while (queue.length > 0 && (batch.length === 0 || bytes + queue[0]!.bytes + 1 <= MAX_BODY_BYTES)) {
      const next = queue.shift()!;
      if (next.bytes + 2 > MAX_BODY_BYTES) {
        droppedSinceReport++; // one line alone is over the limit: it can never be sent
        continue;
      }
      batch.push(next);
      bytes += next.bytes + 1;
    }
    if (batch.length === 0) return true;
    const body = `[${batch.map((b) => b.json).join(',')}]`;
    let failure: string | undefined;
    try {
      let status = await post(await token(), body);
      if (status === 401) {
        cached = undefined;
        status = await post(await token(), body);
      }
      if (status < 200 || status >= 300) failure = `HTTP ${status}`;
    } catch (e) {
      failure = e instanceof Error && e.name ? e.name : 'error';
    }
    if (failure === undefined) {
      failures = 0;
      return true;
    }
    failures++;
    backoffUntil = deps.now() + Math.min(BACKOFF_START_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
    if (queue.length + batch.length <= MAX_QUEUE) queue = [...batch, ...queue];
    else droppedSinceReport += batch.length;
    report(failure);
    return false;
  };

  const kick = (): Promise<boolean> => {
    if (inFlight) return inFlight;
    const p = run()
      .catch(() => false)
      .finally(() => {
        inFlight = undefined;
      });
    inFlight = p;
    return p;
  };

  const timer = setInterval(() => {
    if (queue.length > 0 && !backingOff()) void kick();
  }, TICK_MS);
  timer.unref();

  return {
    send(entry) {
      try {
        const json = JSON.stringify({
          applicationName: APPLICATION,
          subsystemName: SUBSYSTEM,
          severity: SEVERITY[String(entry.level)] ?? 3,
          timestamp: deps.now(),
          text: entry,
        });
        queue.push({ json, bytes: Buffer.byteLength(json) });
        if (queue.length > MAX_QUEUE) {
          queue.shift();
          droppedSinceReport++;
        }
        if (queue.length >= SEND_AT && !backingOff()) {
          void kick().then((ok) => {
            if (ok && queue.length >= SEND_AT) void kick();
          });
        }
      } catch {
        // A line that cannot be written as JSON is skipped; the caller must not notice.
      }
    },
    async flush() {
      try {
        while (inFlight || queue.length > 0) {
          if (!(await kick())) return;
        }
      } catch {
        // kick() never rejects; this is a guard so a shutdown never throws.
      }
    },
    stop() {
      clearInterval(timer);
    },
  };
}

/** The same fetch, with a time limit on each call, so a hung IAM call cannot hold the single in-flight slot. */
function withTimeout(fetchFn: typeof fetch): typeof fetch {
  return ((input, init) => fetchFn(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })) as typeof fetch;
}

/**
 * The shipper for this process, or undefined (after one warning) when AA_LOGS_INGEST_URL or the trusted
 * profile (AA_LOGS_PROFILE, else AA_STORE_PROFILE) is missing: then lines go to stdout only.
 */
export function logShipperFromEnv(
  env: NodeJS.ProcessEnv,
  opts: { warn: (msg: string) => void; fetch?: typeof fetch; now?: () => number },
): LogShipper | undefined {
  const url = env.AA_LOGS_INGEST_URL;
  const profile = env.AA_LOGS_PROFILE || env.AA_STORE_PROFILE;
  if (!url || !profile) {
    opts.warn('Cloud Logs is not configured (AA_LOGS_INGEST_URL or the trusted profile is missing): logs go to stdout only.');
    return undefined;
  }
  const fetchFn = opts.fetch ?? fetch;
  return createLogShipper({
    url,
    fetch: fetchFn,
    now: opts.now ?? Date.now,
    getToken: () => exchangeCrTokenWithExpiry(profile, env.AA_CR_TOKEN_FILE, withTimeout(fetchFn)),
  });
}
