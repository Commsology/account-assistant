import { AbortedError } from '../ibm/errors.js';
import { catalogEntry } from './catalog.js';
import { SourceUnavailable, sourceFetch, type SourceDeps } from './fetch.js';
import { htmlToText } from './html.js';
import { isBuiltIn, type Entry, type LinkedEntry } from './types.js';

const MAX_CHARS = 20_000;
const DOCS_API = 'https://cloud.ibm.com/docs/api';

export type Live =
  | { source_text: string; url: string; fetched_at: string; truncated: boolean }
  | { unchecked: { scope: string; reason: string } };

/** Cut at the last blank line before the limit, else the last line break, else hard at the limit. */
function cut(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_CHARS) return { text, truncated: false };
  const head = text.slice(0, MAX_CHARS);
  for (const sep of ['\n\n', '\n']) {
    const i = head.lastIndexOf(sep);
    if (i > 0) return { text: head.slice(0, i).trimEnd(), truncated: true };
  }
  return { text: head, truncated: true };
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceUnavailable(`The ${what} answered with something that is not JSON.`);
  }
}

async function readDocs(e: LinkedEntry, deps: SourceDeps): Promise<{ text: string; url: string }> {
  const m = /^https:\/\/cloud\.ibm\.com\/docs\/([^?/#]+)\?topic=([^&#]+)$/.exec(e.source.url);
  if (!m) throw new SourceUnavailable('The docs address is not one this app can read.');
  const [, sub, topic] = m;
  const toc = await sourceFetch(`${DOCS_API}/docs-content/v4/toc/${sub}?locale=en`, deps, 'application/json');
  const body = parseJson(toc.text, 'docs contents list') as { topics?: Record<string, { content?: unknown }> };
  const content = body?.topics?.[decodeURIComponent(topic)]?.content;
  if (typeof content !== 'string' || !content.startsWith('/')) throw new SourceUnavailable('the docs page was not found');
  const page = await sourceFetch(`${DOCS_API}${content}`, deps, 'text/html');
  return { text: htmlToText(page.text), url: page.url };
}

async function readCatalog(e: LinkedEntry, deps: SourceDeps, now: Date): Promise<{ text: string; url: string }> {
  const r = await sourceFetch(e.source.url, deps, 'application/json');
  const offering = parseJson(r.text, 'catalog') as Parameters<typeof catalogEntry>[0] & { long_description?: string };
  // catalogEntry picks the latest non-deprecated Terraform version and lists its visible inputs.
  const latest = catalogEntry(offering, now.toISOString());
  if (!latest) throw new SourceUnavailable('the catalog offering has no current version');
  const lines = [(offering.long_description ?? '').trim() || latest.summary, '', 'Inputs:'];
  for (const i of latest.inputs ?? []) {
    const def = i.default === undefined || i.default === null || i.default === '' ? 'none' : JSON.stringify(i.default);
    lines.push(`- ${i.name} (${i.type}, ${i.required ? 'required' : 'optional'}, default ${def}): ${i.description}`.trimEnd());
  }
  if (!latest.inputs?.length) lines.push('(none listed)');
  return { text: lines.join('\n'), url: r.url };
}

async function readWeb(e: LinkedEntry, deps: SourceDeps): Promise<{ text: string; url: string }> {
  const r = await sourceFetch(e.source.url, deps, 'text/html');
  return { text: htmlToText(r.text), url: r.url };
}

/**
 * Read the live detail behind one entry so the model can cite it. A source that cannot be read is
 * returned as `unchecked`, never thrown. Only a caller abort is rethrown.
 */
export async function readLive(e: Entry, deps: SourceDeps, now: Date = new Date()): Promise<Live> {
  try {
    if (isBuiltIn(e)) {
      // The text is in the entry. Nothing is requested.
      return { source_text: e.body, url: `built-in:${e.id}`, fetched_at: now.toISOString(), truncated: false };
    }
    const read =
      e.source.kind === 'docs'
        ? await readDocs(e, deps)
        : e.source.kind === 'catalog'
          ? await readCatalog(e, deps, now)
          : await readWeb(e, deps);
    if (!read.text.trim()) throw new SourceUnavailable('The source had no readable text.');
    const { text, truncated } = cut(read.text);
    return { source_text: text, url: read.url, fetched_at: now.toISOString(), truncated };
  } catch (err) {
    if (deps.signal.aborted) throw new AbortedError();
    const reason = err instanceof Error && err.message ? err.message : 'The source failed.';
    return { unchecked: { scope: `live source ${e.id}`, reason } };
  }
}
