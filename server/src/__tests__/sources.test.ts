import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import type { Corpus } from '../corpus/service.js';
import type { SourceDeps } from '../corpus/fetch.js';
import { loadCurated } from '../corpus/curated.js';
import type { Entry } from '../corpus/types.js';
import type { IbmClient } from '../ibm/client.js';
import { bobChat, type BobChatArgs } from '../model/bob.js';
import { claudeChat } from '../model/claude.js';
import { openrouterChat } from '../model/openrouter.js';
import type { SSEEvent } from '../model/sse-types.js';
import { corpusTools } from '../tools/corpus.js';

const ibm = {} as IbmClient;
const DOCS_URL = 'https://cloud.ibm.com/docs/vpc?topic=vpc-about';
const [BUILT_IN] = loadCurated(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/curated-builtin'));
const DOCS_ENTRY: Entry = {
  id: 'docs:vpc:vpc-about',
  title: 'About VPC',
  summary: 's',
  when_to_use: 'w',
  type: 'doc',
  tags: [],
  source: { kind: 'docs', url: DOCS_URL },
  verification: 'documented',
  last_checked: '2026-10-30',
};
const EVIL_ENTRY: Entry = { ...DOCS_ENTRY, id: 'docs:evil', title: '[click](https://evil.example) **x**\n_y_ `z` <b>' };
const ENTRIES = [DOCS_ENTRY, BUILT_IN, EVIL_ENTRY];
const API_URL = 'https://cloud.ibm.com/docs/api/v1/secret';
const SEARCHED = 'https://cloud.ibm.com/docs/vpc?topic=vpc-subnets';
const NOT_SEARCHED = 'https://cloud.ibm.com/docs/vpc?topic=vpc-other';

const fetchFn = (async (u: string | URL | Request) => {
  const url = String(u);
  if (url.includes('/toc/vpc')) return new Response('{"topics":{"vpc-about":{"content":"/docs-content/v4/content/abc/p.html"}}}');
  if (url.endsWith('/p.html')) return new Response('<p>text</p>');
  if (url.includes('/docs/api/search')) {
    return new Response(
      JSON.stringify({ topics: [{ title: 'Subnets', href: '/docs/vpc?topic=vpc-subnets' }, { title: 'Other', href: '/docs/vpc?topic=vpc-other' }, { title: 'Api', href: '/docs/api/v1/secret' }] }),
    );
  }
  return new Response('missing', { status: 404 });
}) as unknown as typeof fetch;
const corpus = {
  ready: async () => {},
  get: (id: string) => ENTRIES.find((e) => e.id === id),
  sourceDeps: (signal: AbortSignal): SourceDeps => ({ fetchFn, signal }),
} as unknown as Corpus;
const tools = corpusTools(corpus);

/** One tool call the model makes, then the final answer. */
type Call = { name: 'read_corpus_entry' | 'search_ibm_docs'; input: Record<string, string> };
const read = (id: string): Call => ({ name: 'read_corpus_entry', input: { id } });
const search = (): Call => ({ name: 'search_ibm_docs', input: { query: 'subnets' } });

type Runner = (calls: Call[], answer: string) => Promise<SSEEvent[]>;
const base = { modelKey: 'key-0000-aaaa', ibmKey: 'ibm-0000-bbbb', ibm, tools, history: [], userMessage: 'Q', signal: new AbortController().signal };

const claude: Runner = async (calls, answer) => {
  const script: unknown[] = [
    ...calls.map((c, i) => ({ content: [{ type: 'tool_use', id: `t${i}`, name: c.name, input: c.input }], stop_reason: 'tool_use' })),
    { content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', text: [answer] },
  ];
  let i = 0;
  const client = {
    beta: {
      messages: {
        stream() {
          const step = script[i++] as { content: unknown[]; stop_reason: string; text?: string[] };
          const listeners: ((d: string) => void)[] = [];
          return {
            on(ev: string, fn: (d: string) => void) {
              if (ev === 'text') listeners.push(fn);
              return this;
            },
            async finalMessage() {
              for (const t of step.text ?? []) listeners.forEach((l) => l(t));
              return { id: 'm', type: 'message', role: 'assistant', model: 'x', content: step.content, stop_reason: step.stop_reason, usage: { input_tokens: 0, output_tokens: 0 } };
            },
          };
        },
      },
    },
  };
  const events: SSEEvent[] = [];
  for await (const e of claudeChat({ ...base, makeClient: () => client as unknown as Anthropic })) events.push(e);
  return events;
};

const openrouter: Runner = async (calls, answer) => {
  const delta = (d: unknown, finish: string | null = null) => ({ id: 'g', choices: [{ index: 0, delta: d, finish_reason: finish }] });
  const replies = [
    ...calls.map((c, i) => [
      delta({ tool_calls: [{ index: 0, id: `c${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } }] }),
      delta({}, 'tool_calls'),
    ]),
    [delta({ role: 'assistant', content: answer }), delta({}, 'stop')],
  ];
  let i = 0;
  const fake = (async () => {
    const enc = new TextEncoder();
    const body = replies[i++].map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(body)); c.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  const events: SSEEvent[] = [];
  for await (const e of openrouterChat({ ...base, fetchFn: fake })) events.push(e);
  return events;
};

const bob: Runner = async (calls, answer) => {
  const spawnFn = ((_cmd: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true });
    const workspace = args[args.indexOf('--workspace') + 1];
    const cfg = JSON.parse(readFileSync(join(workspace, '.bob', 'mcp.json'), 'utf8')) as { mcpServers: { aa: { url: string; headers: Record<string, string> } } };
    child.stdin.on('finish', () => {
      void (async () => {
        const client = new Client({ name: 'fake-bob', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.aa.url), { requestInit: { headers: cfg.mcpServers.aa.headers } }));
        for (const c of calls) await client.callTool({ name: c.name, arguments: c.input });
        await client.close();
        child.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: answer }) + '\n');
        child.stdout.write(JSON.stringify({ type: 'result', status: 'success', stats: { session_costs: 0 } }) + '\n');
        child.stdout.end();
        child.emit('close', 0);
      })();
    });
    return child;
  }) as unknown as BobChatArgs['spawnFn'];
  const events: SSEEvent[] = [];
  for await (const e of bobChat({ ...base, spawnFn })) events.push(e);
  return events;
};

const text = (events: SSEEvent[]) =>
  events.filter((e): e is Extract<SSEEvent, { event: 'text_delta' }> => e.event === 'text_delta').map((e) => e.data.delta).join('');

describe.each([['claude', claude], ['openrouter', openrouter], ['bob', bob]] as const)('Sources block (%s)', (_name, runner) => {
  it('one read gives one Sources block with the entry title, id and links, after the answer', async () => {
    const events = await runner([read(DOCS_ENTRY.id)], 'The answer.');
    expect(text(events)).toBe(`The answer.\n\nSources:\n- \` About VPC \` (docs:vpc:vpc-about): <${DOCS_URL}>`);
    expect(events.at(-1)?.event).toBe('done');
    // The block is part of the answer: it comes before the history and the end of the stream.
    expect(events.map((e) => e.event).filter((n) => n !== 'usage').slice(-3)).toEqual(['text_delta', 'history_append', 'done']);
  });

  it('no read gives no block, even after a docs search', async () => {
    const events = await runner([search()], `See ${SEARCHED}`);
    expect(text(events)).toBe(`See ${SEARCHED}`);
    expect(text(events)).not.toContain('Sources:');
  });

  it('two reads of the same id give one line', async () => {
    const events = await runner([read(DOCS_ENTRY.id), read(DOCS_ENTRY.id)], 'A.');
    expect(text(events).match(/^- /gm)).toHaveLength(1);
    expect(text(events).match(/Sources:/g)).toHaveLength(1);
  });

  it('a built-in entry lists its reference urls, one line per entry in the order read', async () => {
    const events = await runner([read(DOCS_ENTRY.id), read(BUILT_IN.id)], 'A.');
    const urls = BUILT_IN.references!.map((r) => `<${r.url}>`).join(', ');
    expect(text(events).split('\n').slice(-3)).toEqual(['Sources:', `- \` About VPC \` (docs:vpc:vpc-about): <${DOCS_URL}>`, `- \` ${BUILT_IN.title} \` (${BUILT_IN.id}): ${urls}`]);
  });

  it('a docs entry lists the public topic url, never the content api url', async () => {
    const events = await runner([read(DOCS_ENTRY.id)], 'A.');
    expect(text(events)).toContain(DOCS_URL);
    expect(text(events)).not.toContain('/docs/api/');
  });

  it('adds a docs search link only when the answer contains it', async () => {
    const events = await runner([read(DOCS_ENTRY.id), search()], `Use ${SEARCHED} for subnets.`);
    const t = text(events);
    expect(t).toContain(`- \` Subnets \`: <${SEARCHED}>`);
    expect(t).not.toContain(NOT_SEARCHED);
  });

  it('a read of an entry that does not exist gives no block', async () => {
    const events = await runner([read('docs:nope')], 'A.');
    expect(text(events)).toBe('A.');
  });

  it('never lists a docs search link under /docs/api/, even when the answer has it', async () => {
    const events = await runner([read(DOCS_ENTRY.id), search()], `Use ${API_URL} and ${SEARCHED}.`);
    expect(text(events).split('Sources:')[1]).not.toContain('/docs/api/');
    expect(text(events)).toContain(`- \` Subnets \`: <${SEARCHED}>`);
  });

  it('prints an entry title as a code span so it cannot become a link or formatting', async () => {
    const events = await runner([read(EVIL_ENTRY.id)], 'A.');
    const line = text(events).split('\n').pop()!;
    expect(line).toBe('- `` [click](https://evil.example) **x** _y_ `z` <b> `` (docs:evil): <' + DOCS_URL + '>');
    expect(text(events).split('\n')).toHaveLength(4);
  });

  const shown = (events: SSEEvent[]) =>
    events
      .filter((e): e is Extract<SSEEvent, { event: 'text_delta' }> => e.event === 'text_delta')
      .reduce((acc, e) => acc.slice(0, e.data.trim ? acc.length - e.data.trim : acc.length) + e.data.delta, '');

  it('strips a model-written sources list', async () => {
    for (const head of ['Sources:', '**Sources**', '## Sources']) {
      const events = await runner([read(DOCS_ENTRY.id)], `The answer.\n\n${head}\n- About VPC\n- Other page`);
      expect(shown(events)).toBe(`The answer.\n\nSources:\n- \` About VPC \` (docs:vpc:vpc-about): <${DOCS_URL}>`);
    }
  });

  it('keeps the word Sources when text follows it or it is in the middle', async () => {
    const mid = 'Sources:\n- a\n\nThen more text.';
    expect(shown(await runner([read(DOCS_ENTRY.id)], mid)).startsWith(mid)).toBe(true);
    const tail = 'Intro.\n\nSources:\n- a\nand a closing sentence.';
    expect(shown(await runner([read(DOCS_ENTRY.id)], tail)).startsWith(tail)).toBe(true);
  });

  it('removes nothing when the app adds no block', async () => {
    const answer = 'Text.\n\nSources:\n- a';
    expect(shown(await runner([], answer))).toBe(answer);
  });
});

describe('read_corpus_entry', () => {
  it('sends the body once: with live source text the entry has no body', async () => {
    const tool = tools.find((t) => t.name === 'read_corpus_entry')!;
    const r = await tool.run({ signal: new AbortController().signal } as never, { id: BUILT_IN.id });
    const data = r.data as { entry: { body?: string }; live: { source_text: string } };
    expect(data.live.source_text).toBe(BUILT_IN.body);
    expect(data.entry.body).toBeUndefined();
  });
});
