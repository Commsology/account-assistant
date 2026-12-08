import type { ToolOutcome } from './toolResult.js';
import { referenceAllowed } from '../corpus/types.js';
import type { SSEEvent } from './sse-types.js';

type Read = { id: string; title: string; cite: string[] };
type DocsHit = { title: string; url: string; asked: string };

/** A link may be listed only if it is a plain https url on a known host. The block lists it as <url>, which renders as exactly that link. */
const linkable = (x: unknown): x is string => typeof x === 'string' && !/[\s<>]/.test(x) && referenceAllowed(x);

/**
 * The one form of a link: scheme and host in lower case, no fragment, no trailing slash, and the
 * characters a renderer rewrites (quote, bar, backslash, caret, backtick, braces, brackets) percent-encoded.
 * Null when the text is not a link that may be listed.
 */
const normalise = (x: unknown): string | null => {
  if (typeof x !== 'string' || /[\s<>]/.test(x)) return null;
  let u: URL;
  try {
    u = new URL(x);
  } catch {
    return null;
  }
  u.hash = '';
  const href = u.href.replace(/[|\\^`{}[\]"']/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`).replace(/\/$/, '');
  return linkable(href) ? href : null;
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.flatMap((x) => normalise(x) ?? []))] : []);

const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
const SOURCES_HEAD = /^\s*(?:#{1,6}\s*)?(?:\*\*)?Sources:?(?:\*\*)?:?\s*$/i;

/** How many characters at the end of the answer are a list the model wrote under a Sources heading; 0 when it does not end with one. */
const trailingList = (answer: string): number => {
  const lines = answer.split('\n');
  let i = lines.length - 1;
  let items = 0;
  while (i >= 0 && (lines[i]!.trim() === '' || LIST_LINE.test(lines[i]!))) {
    if (lines[i]!.trim() !== '') items++;
    i--;
  }
  if (items === 0 || i < 0 || !SOURCES_HEAD.test(lines[i]!)) return 0;
  while (i > 0 && lines[i - 1]!.trim() === '') i--;
  return answer.length - Math.max(0, lines.slice(0, i).reduce((n, l) => n + l.length + 1, 0) - 1);
};

/** A title as a code span, so nothing in it can become a link, formatting or html. The fence is longer than any backtick run inside. */
const code = (t: string): string => {
  const text = t.replace(/\s+/g, ' ').trim();
  const fence = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  return `${fence} ${text} ${fence}`;
};

/** A command line as a code span, exactly as it ran (spaces kept); a line break shows as a space. */
const commandCode = (line: string): string => {
  const text = line.replace(/\r?\n/g, ' ');
  const fence = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
};

/** Whether the answer holds the url as a whole, not as the start of a longer url. */
const mentions = (answer: string, url: string): boolean => {
  for (let i = answer.indexOf(url); i !== -1; i = answer.indexOf(url, i + 1)) {
    const next = answer[i + url.length];
    const after = answer[i + url.length + 1];
    if (next === undefined || !/[\w\-/%~&=?#]/.test(next) && !(next === '.' && after !== undefined && /\w/.test(after))) return true;
  }
  return false;
};

/** An id of the usual shape (kind:name) cannot make a link and is printed as it is; any other id is printed as code. */
const idOf = (id: string): string => (/^[a-z0-9-]+:[A-Za-z0-9._:-]+$/.test(id) ? id : code(id));

/**
 * What one question read from the corpus, so the app can list the sources itself. The list does not
 * depend on the model remembering to write it. Fed with every tool outcome; builds the closing block.
 */
export class Sources {
  private reads = new Map<string, Read>();
  private docs = new Map<string, DocsHit>();
  private commands: string[] = [];

  observe(toolName: string, outcome: ToolOutcome): void {
    if (toolName === 'run_command') return this.observeCommands(outcome);
    if (outcome.isError || (toolName !== 'read_corpus_entry' && toolName !== 'search_ibm_docs')) return;
    let body: { data?: unknown };
    try {
      body = JSON.parse(outcome.content) as { data?: unknown };
    } catch {
      return;
    }
    if (toolName === 'read_corpus_entry') {
      const d = body.data as { entry?: { id?: unknown; title?: unknown } | null; cite?: unknown } | undefined;
      const e = d?.entry;
      if (!e || typeof e.id !== 'string' || this.reads.has(e.id)) return;
      this.reads.set(e.id, { id: e.id, title: typeof e.title === 'string' ? e.title : e.id, cite: strings(d?.cite) });
      return;
    }
    if (!Array.isArray(body.data)) return;
    for (const h of body.data as { title?: unknown; url?: unknown }[]) {
      const key = normalise(h.url);
      if (key && !this.docs.has(key)) this.docs.set(key, { title: typeof h.title === 'string' ? h.title : key, url: key, asked: h.url as string });
    }
  }

  /** Keeps the command lines that ran. A card or a refusal ran nothing, so it adds no line. */
  private observeCommands(outcome: ToolOutcome): void {
    if (outcome.isError) return;
    let body: { data?: { results?: unknown } };
    try {
      body = JSON.parse(outcome.content) as typeof body;
    } catch {
      return;
    }
    const results = body.data?.results;
    if (!Array.isArray(results)) return;
    for (const r of results as { command?: unknown }[]) {
      if (typeof r?.command === 'string' && !this.commands.includes(r.command)) this.commands.push(r.command);
    }
  }

  /** The text to append after a final answer, or null when the run read no corpus entry and ran no command. */
  block(answer: string): string | null {
    const sources = this.sourcesBlock(answer);
    const commands = this.commands.length ? `\n\nCommands behind this answer:\n${this.commands.map((l) => `- ${commandCode(l)}`).join('\n')}` : '';
    return sources === null && commands === '' ? null : `${sources ?? ''}${commands}`;
  }

  private sourcesBlock(answer: string): string | null {
    if (this.reads.size === 0) return null;
    const lines = [...this.reads.values()].map((r) => `- ${code(r.title)} (${idOf(r.id)})${r.cite.length ? `: ${r.cite.map((u) => `<${u}>`).join(', ')}` : ''}`);
    // A docs search link is listed only when the model's answer used it.
    const cited = new Set([...this.reads.values()].flatMap((r) => r.cite));
    for (const h of this.docs.values()) if ((mentions(answer, h.url) || mentions(answer, h.asked)) && !h.url.includes('/docs/api/') && !cited.has(h.url)) lines.push(`- ${code(h.title)}: <${h.url}>`);
    return `\n\nSources:\n${lines.join('\n')}`;
  }

  /** The event that carries the block to the browser, as the end of the answer text. */
  event(answer: string): SSEEvent | null {
    const text = this.block(answer);
    if (text === null) return null;
    // A list the model wrote at the end is taken back, so the answer holds the list once.
    const trim = this.reads.size > 0 ? trailingList(answer) : 0;
    return { event: 'text_delta', data: trim ? { delta: text, trim } : { delta: text } };
  }
}
