import { USER_AGENT } from '../../ibm/userAgent.js';
import { redactAndCut } from '../redact.js';

const TIMEOUT_MS = 30_000;
const MAX_CHARS = 1500;
const LINES_AFTER = 6;

/**
 * Schematics API, "Get job logs": GET /v2/jobs/{job_id}/logs on the workspace's location endpoint.
 * https://cloud.ibm.com/apidocs/schematics/schematics#get-job-logs (the answer's `details` holds the log text).
 * The job id of a Projects action is config.last_deployed.job.id (same shape as last_validated.job.id in the proving run).
 */
export const SCHEMATICS_ENDPOINT = { 'eu-de': 'https://eu-de.schematics.cloud.ibm.com', us: 'https://us.schematics.cloud.ibm.com' } as const;

/** Lines containing "Error:" and up to six lines after each (stopping at a blank line), joined, secrets removed, at most 1500 chars. */
function errorLines(log: string): string | undefined {
  const lines = log.split(/\r?\n/);
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (!l.includes('Error:')) return;
    keep.add(i);
    // Terraform ends an error block with a blank line.
    for (let k = i + 1; k <= Math.min(i + LINES_AFTER, lines.length - 1) && lines[k].trim() !== ''; k++) keep.add(k);
  });
  if (keep.size === 0) return undefined;
  const out: string[] = [];
  let prev = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== prev + 1 && out.length > 0) out.push('...');
    out.push(lines[i].trimEnd());
    prev = i;
  }
  // Keys are removed from a bounded part of the text before it is cut, so a cut never leaves part of a key behind and a huge log stays cheap.
  return redactAndCut(out.join('\n'), MAX_CHARS);
}

/** The log text of a "Get job logs" answer: the `details` string when the answer is JSON, otherwise the text as it is. */
export function parseJobLog(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    const details = parsed && typeof parsed === 'object' ? (parsed as { details?: unknown }).details : undefined;
    if (typeof details === 'string') return details;
  } catch {
    // A plain-text log is read as it is.
  }
  return text;
}

/** The error lines of a Schematics job log (secrets removed), or undefined when there are none or the log cannot be read. Never throws. */
export async function readSchematicsJobError(
  fetchFn: typeof fetch,
  token: string,
  jobId: string,
  location: 'eu-de' | 'us',
): Promise<string | undefined> {
  try {
    const res = await fetchFn(`${SCHEMATICS_ENDPOINT[location]}/v2/jobs/${encodeURIComponent(jobId)}/logs`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const log = parseJobLog(await res.text());
    return errorLines(log);
  } catch {
    return undefined;
  }
}
