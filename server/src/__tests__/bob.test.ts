import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { IbmClient } from '../ibm/client.js';
import { BOB_FLAGS, bobChat, type BobChatArgs } from '../model/bob.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { ReadTool } from '../tools/types.js';
import { createMemoryStore } from '../store/memory.js';
import { logger } from '../logger.js';
import { verifyLicenceCard } from '../bob/licenceCard.js';
import { LICENCE_NOT_ACCEPTED } from '../bob/licence.js';

const BOB_KEY = 'bob-key-SECRET-123';
const IBM_KEY = 'ibm-key-SECRET-456';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  prompt = '';
  killed = false;
  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => (this.prompt += d.toString()));
  }
  kill(): boolean {
    this.killed = true;
    this.stdout.end();
    this.emit('close', null);
    return true;
  }
  say(o: unknown): void {
    // A killed process writes nothing more.
    if (this.killed) return;
    this.stdout.write(JSON.stringify(o) + '\n');
  }
  finish(code = 0): void {
    if (this.killed) return;
    this.stdout.end();
    this.emit('close', code);
  }
}

type Spawned = { cmd: string; args: string[]; env: Record<string, string>; workspace: string; mcpJson: string; modes: string; child: FakeChild };

/** A spawn that records how Bob was started and then runs `script` once the prompt has been written. */
function fakeSpawn(script: (c: FakeChild, s: Spawned) => void | Promise<void>) {
  const seen: Spawned[] = [];
  const spawnFn = ((cmd: string, args: string[], opts: { env: Record<string, string> }) => {
    const child = new FakeChild();
    const workspace = args[args.indexOf('--workspace') + 1];
    const s: Spawned = {
      cmd,
      args,
      env: opts.env,
      workspace,
      mcpJson: readFileSync(join(workspace, '.bob', 'mcp.json'), 'utf8'),
      modes: existsSync(join(workspace, '.bob', 'custom_modes.yaml')) ? readFileSync(join(workspace, '.bob', 'custom_modes.yaml'), 'utf8') : '',
      child,
    };
    seen.push(s);
    child.stdin.on('finish', () => void Promise.resolve(script(child, s)));
    return child;
  }) as unknown as BobChatArgs['spawnFn'];
  return { spawnFn, seen };
}

const tool: ReadTool = {
  name: 'list_things',
  description: 'Lists things.',
  input: z.object({ region: z.string() }),
  run: async () => ({ data: ['a', 'b'], count: 2, unchecked: [], calls: [] }),
};

function args(over: Partial<BobChatArgs> = {}): BobChatArgs {
  return {
    modelKey: BOB_KEY,
    ibmKey: IBM_KEY,
    ibm: {} as IbmClient,
    tools: [tool],
    history: [],
    userMessage: 'What is in eu-de?',
    signal: new AbortController().signal,
    ...over,
  };
}

async function collect(gen: AsyncIterable<SSEEvent>): Promise<SSEEvent[]> {
  const out: SSEEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

const answer = (c: FakeChild, text = 'Done.') => {
  c.say({ type: 'message', role: 'assistant', content: text });
  c.say({ type: 'result', status: 'success', stats: { session_costs: 0.01 } });
  c.finish();
};

describe('bobChat', () => {
  it('a start that fails with a refused-key message on stderr gives the key message, not the text', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.stderr.write('Error: 401 Unauthorized, invalid API key\n');
      setTimeout(() => c.finish(1), 10);
    });
    const events = await collect(bobChat(args({ spawnFn })));
    const errors = events.filter((e) => e.event === 'error');
    expect(errors).toEqual([{ event: 'error', data: { message: 'That Bob key was not accepted.', recoverable: false } }]);
    expect(JSON.stringify(events)).not.toContain('invalid API key');
  });

  it('passes only BOB_API_KEY, HOME and PATH in the child environment', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn })));
    expect(Object.keys(seen[0].env).sort()).toEqual(['BOB_API_KEY', 'HOME', 'PATH']);
    expect(seen[0].env.BOB_API_KEY).toBe(BOB_KEY);
    expect(seen[0].env.HOME).not.toBe(process.env.HOME);
  });

  it('starts bob with the lockdown flags and the workspace', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn })));
    expect(seen[0].cmd).toBe('bob');
    expect(seen[0].args.slice(0, BOB_FLAGS.length)).toEqual([...BOB_FLAGS]);
    expect(BOB_FLAGS).toContain('--disable-subagents');
    const groups = BOB_FLAGS[BOB_FLAGS.indexOf('--disable-tool-groups') + 1];
    expect(groups.split(',').sort()).toEqual(['artifact', 'browser', 'edit', 'execute', 'mode', 'read', 'skill', 'subagent', 'todo']);
    expect(seen[0].args).toContain('--workspace');
  });

  // Issue 281: Bob's built-in Ask mode tells it to refuse any change, even one made only as an approval card.
  it("starts bob in the app's own mode, which has only the app's tools", async () => {
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn })));
    const mode = seen[0].args[seen[0].args.indexOf('--mode') + 1];
    expect(mode).not.toBe('ask');
    // JSON is YAML, so Bob reads the file as written.
    const file = JSON.parse(seen[0].modes) as { customModes: { slug: string; groups: string[]; roleDefinition: string }[] };
    expect(file.customModes).toHaveLength(1);
    expect(file.customModes[0].slug).toBe(mode);
    expect(file.customModes[0].groups).toEqual(['mcp']);
  });

  it('BOB_FLAGS contains --max-turns 50', () => {
    expect(BOB_FLAGS[BOB_FLAGS.indexOf('--max-turns') + 1]).toBe('50');
  });

  it('BOB_FLAGS contains --max-cost 3', () => {
    expect(BOB_FLAGS[BOB_FLAGS.indexOf('--max-cost') + 1]).toBe('3');
  });

  it('tells Bob to call tools only by their exact listed names', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn })));
    expect(seen[0].child.prompt).toContain('Call tools only by the exact names listed; never add a prefix or suffix.');
  });

  it('sends the rules, the earlier turns and then the new question on stdin', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(
      bobChat(args({ spawnFn, history: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }] })),
    );
    const p = seen[0].child.prompt;
    expect(p).toContain('You answer questions about one IBM Cloud account');
    expect(p.indexOf('Hi')).toBeLessThan(p.indexOf('Hello'));
    expect(p.indexOf('Hello')).toBeLessThan(p.indexOf('What is in eu-de?'));
    expect(p.trimEnd().endsWith('What is in eu-de?')).toBe(true);
  });

  it('writes the prompt it sends on stdin to AA_CAPTURE_DIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-cap-bob-'));
    process.env.AA_CAPTURE_DIR = dir;
    try {
      const { spawnFn, seen } = fakeSpawn((c) => answer(c));
      await collect(bobChat(args({ spawnFn })));
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))).toBe(seen[0].child.prompt);
    } finally {
      delete process.env.AA_CAPTURE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tells Bob nothing about propose_ tools or about Ask mode, whatever the question', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn })));
    const p = seen[0].child.prompt;
    expect(p).not.toMatch(/propose_ tools/);
    expect(p).not.toMatch(/Ask mode does not stop you/);
    expect(p).not.toMatch(/call the matching propose_ tool/);
  });

  it('writes .bob/mcp.json with the run url and Bearer token, and removes the temp dirs afterwards', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn })));
    const cfg = JSON.parse(seen[0].mcpJson) as { mcpServers: { aa: { url: string; headers: { Authorization: string } } } };
    expect(cfg.mcpServers.aa.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(cfg.mcpServers.aa.headers.Authorization).toMatch(/^Bearer [0-9a-f]{64}$/);
    expect(existsSync(seen[0].workspace)).toBe(false);
    expect(existsSync(seen[0].env.HOME)).toBe(false);
  });

  it('streams the answer, then usage in Bobcoins, history_append and done', async () => {
    const { spawnFn } = fakeSpawn((c) => answer(c, 'Two things.'));
    const events = await collect(bobChat(args({ spawnFn })));
    expect(events.map((e) => e.event)).toEqual(['text_delta', 'usage', 'history_append', 'done']);
    expect(events[1]).toEqual({ event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 0.01 } });
    expect(events[2]).toEqual({
      event: 'history_append',
      data: { messages: [{ role: 'user', content: 'What is in eu-de?' }, { role: 'assistant', content: 'Two things.' }] },
    });
  });

  it('reports a tool call Bob makes through the tool server, with counts', async () => {
    const { spawnFn } = fakeSpawn(async (c, s) => {
      const cfg = JSON.parse(s.mcpJson) as { mcpServers: { aa: { url: string; headers: { Authorization: string } } } };
      const client = new Client({ name: 'fake-bob', version: '1' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(cfg.mcpServers.aa.url), { requestInit: { headers: cfg.mcpServers.aa.headers } }),
      );
      await client.callTool({ name: 'list_things', arguments: { region: 'eu-de' } });
      await client.close();
      c.say({ type: 'tool_use', tool_name: 'mcp__aa__list_things', tool_id: 'x', parameters: { region: 'eu-de' } });
      answer(c);
    });
    const events = await collect(bobChat(args({ spawnFn })));
    const names = events.map((e) => e.event);
    expect(names.filter((n) => n === 'tool_start')).toHaveLength(1);
    expect(names.indexOf('tool_start')).toBeLessThan(names.indexOf('tool_result'));
    const result = events.find((e) => e.event === 'tool_result');
    expect(result && result.event === 'tool_result' && result.data.count).toBe(2);
  });

  it('ends with a fixed error and keeps no history when the stream has no result', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'message', role: 'assistant', content: 'partial' });
      c.finish(1);
    });
    const events = await collect(bobChat(args({ spawnFn })));
    const err = events.find((e) => e.event === 'error');
    expect(err).toEqual({ event: 'error', data: { message: 'Bob stopped before it finished.', recoverable: false } });
    const hist = events.find((e) => e.event === 'history_append');
    expect(hist && hist.event === 'history_append' && hist.data.messages).toEqual([]);
    expect(events.at(-1)?.event).toBe('done');
  });

  it('logs the message of an error line from Bob, with key-shaped text redacted', async () => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'error', message: `quota exceeded sk-abcdef1234567890 ${BOB_KEY}` });
      c.finish(1);
    });
    await collect(bobChat(args({ spawnFn })));
    const calls = spy.mock.calls.filter((c) => (c[1] as Record<string, unknown>)?.provider === 'bob');
    expect(calls).toHaveLength(1);
    expect(String((calls[0][1] as Record<string, unknown>).error_message)).toContain('quota exceeded');
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/sk-abcdef|SECRET/);
    spy.mockRestore();
  });

  it('kills the child and cleans up when the signal aborts', async () => {
    const ac = new AbortController();
    const { spawnFn, seen } = fakeSpawn(() => ac.abort());
    await collect(bobChat(args({ spawnFn, signal: ac.signal })));
    expect(seen[0].child.killed).toBe(true);
    expect(existsSync(seen[0].workspace)).toBe(false);
  });

  it('kills the child and ends with a fixed error when it runs past the limit', async () => {
    const { spawnFn, seen } = fakeSpawn(() => undefined);
    const events = await collect(bobChat(args({ spawnFn, runLimitMs: 50 })));
    expect(seen[0].child.killed).toBe(true);
    expect(events.some((e) => e.event === 'error')).toBe(true);
    expect(events.at(-1)?.event).toBe('done');
  });

  it('never lets either key reach an event', async () => {
    const { spawnFn } = fakeSpawn((c) => answer(c, `your keys are ${BOB_KEY} and ${IBM_KEY}`));
    const text = JSON.stringify(await collect(bobChat(args({ spawnFn }))));
    expect(text).not.toContain(BOB_KEY);
    expect(text).not.toContain(IBM_KEY);
  });

  it('kills the child at the first tool call that is not ours and shows nothing it says afterwards', async () => {
    const { spawnFn, seen } = fakeSpawn((c) => {
      c.say({ type: 'tool_use', tool_name: 'execute_command', tool_id: 'x', parameters: { command: 'id' } });
      c.say({ type: 'message', role: 'assistant', content: 'LEAKED' });
      c.say({ type: 'result', status: 'success', stats: { session_costs: 0.01 } });
      c.finish();
    });
    const events = await collect(bobChat(args({ spawnFn })));
    expect(seen[0].child.killed).toBe(true);
    expect(JSON.stringify(events)).not.toContain('LEAKED');
    expect(events.filter((e) => e.event === 'error')).toHaveLength(1);
    const hist = events.find((e) => e.event === 'history_append');
    expect(hist && hist.event === 'history_append' && hist.data.messages).toEqual([]);
    expect(events.at(-1)?.event).toBe('done');
  });

  it('a tool name that is not ours is recorded as a foreign_tool model_event for the conversation', async () => {
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'bob' as const, modelVersion: async () => '2.1.0' };
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'tool_use', tool_name: 'execute_command', tool_id: 'x', parameters: { command: 'id' } });
      c.finish();
    });
    await collect(bobChat(args({ spawnFn, changes, conversationId: 'conv-bob' })));
    const ev = (await changes.store.listRecords('IBMid-a', {})).filter((r) => r.type === 'model_event');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ model: 'bob', conversation_id: 'conv-bob', model_version: '2.1.0', detail: { kind: 'foreign_tool', reason: expect.stringContaining('execute_command') } });
    expect(JSON.stringify(ev[0])).not.toContain('"id"');
  });

  it.each([
    ['cost_cap', 'Maximum cost of 3 exceeded'],
    ['step_limit', 'Maximum turns (50) reached'],
  ])('a Bob run that ends on its %s is recorded as a model_event', async (kind, message) => {
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'bob' as const };
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'result', status: 'error', message });
      c.finish();
    });
    await collect(bobChat(args({ spawnFn, changes, conversationId: 'conv-bob' })));
    const ev = (await changes.store.listRecords('IBMid-a', {})).filter((r) => r.type === 'model_event');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ conversation_id: 'conv-bob', model_version: 'unknown', detail: { kind } });
  });

  it('a run that hits the cost cap reports its Bobcoins with cap_hit, so the cost record can say so', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'result', status: 'error', message: 'Maximum cost of 3 exceeded', stats: { session_costs: 3.02 } });
      c.finish();
    });
    const events = await collect(bobChat(args({ spawnFn })));
    expect(events.find((e) => e.event === 'usage')).toEqual({ event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 3.02, cap_hit: true } });
  });

  it('a failure that is not the cost cap reports no usage', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'result', status: 'error', message: 'rate limited', stats: { session_costs: 0.5 } });
      c.finish();
    });
    expect((await collect(bobChat(args({ spawnFn })))).some((e) => e.event === 'usage')).toBe(false);
  });

  it('a Bob failure that is neither a cost cap nor a step limit writes no model_event', async () => {
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'bob' as const };
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'result', status: 'error', message: 'rate limited' });
      c.finish();
    });
    await collect(bobChat(args({ spawnFn, changes, conversationId: 'conv-bob' })));
    expect((await changes.store.listRecords('IBMid-a', {})).filter((r) => r.type === 'model_event')).toEqual([]);
  });

  it('says so when bob cannot start', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.emit('error', new Error('spawn bob ENOENT'));
    });
    const events = await collect(bobChat(args({ spawnFn })));
    expect(events.find((e) => e.event === 'error')).toEqual({
      event: 'error',
      data: { message: 'Bob stopped before it finished.', recoverable: false },
    });
    expect(JSON.stringify(events)).not.toContain('ENOENT');
    expect(events.at(-1)?.event).toBe('done');
  });

  it('refuses a new run while the limit of runs is in progress, and frees the slot afterwards', async () => {
    const ac = new AbortController();
    const hang = fakeSpawn(() => undefined);
    const first = collect(bobChat(args({ spawnFn: hang.spawnFn, signal: ac.signal, maxConcurrent: 1 })));
    await new Promise((r) => setTimeout(r, 50));
    const busy = await collect(bobChat(args({ spawnFn: fakeSpawn((c) => answer(c)).spawnFn, maxConcurrent: 1 })));
    expect(busy.find((e) => e.event === 'error')).toEqual({
      event: 'error',
      data: { message: 'Bob is busy with other questions. Try again in a minute.', recoverable: true },
    });
    expect(busy.some((e) => e.event === 'text_delta')).toBe(false);
    ac.abort();
    await first;
    const after = await collect(bobChat(args({ spawnFn: fakeSpawn((c) => answer(c)).spawnFn, maxConcurrent: 1 })));
    expect(after.some((e) => e.event === 'error')).toBe(false);
  });

  it('gives the tools served to Bob the change context and records Bob\'s calls under the user', async () => {
    let seenStore: unknown;
    const peek: ReadTool = {
      name: 'peek',
      description: 'peek',
      input: z.object({}),
      run: async (ctx) => {
        seenStore = ctx.changes?.store;
        return { data: 1, unchecked: [], calls: [] };
      },
    };
    const changes = { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store: createMemoryStore(), secret: Buffer.alloc(32, 2), model: 'bob' as const };
    const { spawnFn } = fakeSpawn(async (c, s) => {
      const cfg = JSON.parse(s.mcpJson) as { mcpServers: { aa: { url: string; headers: { Authorization: string } } } };
      const client = new Client({ name: 'fake-bob', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.aa.url), { requestInit: { headers: cfg.mcpServers.aa.headers } }));
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['peek']);
      await client.callTool({ name: 'peek', arguments: {} });
      await client.close();
      answer(c);
    });
    await collect(bobChat(args({ spawnFn, tools: [peek], changes })));
    expect(seenStore).toBe(changes.store);
    const recs = await changes.store.listRecords('IBMid-a', {});
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ type: 'tool_call', model: 'bob', detail: { tool: 'peek' } });
  });
});

describe('skills in the system prompt', () => {
  it('lists the skills it is given when read_skill is offered', async () => {
    const skills = [{ name: 'skill-for-bob', useWhen: 'Use when testing.', dir: '/x' }];
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn, skills, tools: [{ ...tool, name: 'read_skill' }, { ...tool, name: 'run_command' }] })));
    expect(seen[0].child.prompt).toContain('skill-for-bob');
    expect(seen[0].child.prompt).toContain('run_command takes one command line');
  });
});

describe('bobChat and the licence (issue 207)', () => {
  const secret = Buffer.alloc(32, 3);
  const changes = () => ({ identity: async () => ({ iamId: 'IBMid-1', accountId: 'acc-1' }), store: createMemoryStore(), secret, model: 'bob' as const });
  const refuse = (c: FakeChild) => {
    c.stderr.write('Error: A license agreement is required. Please accept the license terms before proceeding.\n');
    c.stderr.end();
    c.finish(1);
  };
  let licHome: string;
  const files = async () => ['/opt/bob/ibm-licence/license.txt', '/opt/bob/ibm-licence/notices.txt'];

  beforeEach(() => {
    licHome = mkdtempSync(join(tmpdir(), 'aa-bob-lic-'));
  });
  afterEach(() => rmSync(licHome, { recursive: true, force: true }));

  it('never starts Bob with --accept-license', async () => {
    expect(BOB_FLAGS as readonly string[]).not.toContain('--accept-license');
    const { spawnFn, seen } = fakeSpawn((c) => answer(c));
    await collect(bobChat(args({ spawnFn })));
    expect(seen[0].args).not.toContain('--accept-license');
  });

  it("gives the run's home Bob's settings from the licence home once the licence was accepted there", async () => {
    mkdirSync(join(licHome, '.bob', 'settings'), { recursive: true });
    writeFileSync(join(licHome, '.bob', 'settings', 'settings.json'), JSON.stringify({ licenseConsent: true }));
    let copied: unknown;
    const { spawnFn } = fakeSpawn((c, s) => {
      copied = JSON.parse(readFileSync(join(s.env.HOME, '.bob', 'settings', 'settings.json'), 'utf8'));
      answer(c);
    });
    await collect(bobChat(args({ spawnFn, licence: { home: licHome, files } })));
    expect(copied).toEqual({ licenseConsent: true });
  });

  it('turns the start-up refusal into a signed licence card for this user, not an error for the model', async () => {
    const { spawnFn } = fakeSpawn((c) => refuse(c));
    const events = await collect(bobChat(args({ spawnFn, changes: changes(), conversationId: 'conv-9', licence: { home: licHome, files } })));
    expect(events.map((e) => e.event)).toEqual(['licence_card', 'history_append', 'done']);
    const e = events[0] as Extract<SSEEvent, { event: 'licence_card' }>;
    const card = verifyLicenceCard(e.data.token, secret, Date.now());
    expect(card).toMatchObject({ kind: 'bob_licence', iam_id: 'IBMid-1', account_id: 'acc-1', conversation_id: 'conv-9', files: await files() });
    expect(e.data.card).toEqual(card);
    expect(events[1]).toEqual({ event: 'history_append', data: { messages: [] } });
  });

  it('makes no card when the words come from the model, on stdout', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'message', role: 'assistant', content: 'A license agreement is required.' });
      c.say({ type: 'result', status: 'success', stats: { session_costs: 0 } });
      c.finish();
    });
    const events = await collect(bobChat(args({ spawnFn, changes: changes(), licence: { home: licHome, files } })));
    expect(events.map((e) => e.event)).not.toContain('licence_card');
  });

  it('makes no card when Bob already answered or used a tool before the words appeared', async () => {
    const { spawnFn } = fakeSpawn((c) => {
      c.say({ type: 'message', role: 'assistant', content: 'Partial.' });
      refuse(c);
    });
    const events = await collect(bobChat(args({ spawnFn, changes: changes(), licence: { home: licHome, files } })));
    expect(events.map((e) => e.event)).not.toContain('licence_card');
  });

  it('says plainly what to do when no card can be made', async () => {
    const { spawnFn } = fakeSpawn((c) => refuse(c));
    const events = await collect(bobChat(args({ spawnFn })));
    expect(events.map((e) => e.event)).toEqual(['error', 'history_append', 'done']);
    expect(events[0]).toEqual({ event: 'error', data: { message: LICENCE_NOT_ACCEPTED, recoverable: false } });
  });
});
