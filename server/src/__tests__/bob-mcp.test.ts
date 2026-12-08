import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { startBobMcp } from '../bob/mcpServer.js';
import type { ToolCall, ToolOutcome } from '../model/toolResult.js';
import { localTools } from '../local/app.js';
import type { ChatDeps } from '../routes/chat.js';
import { createMemoryStore } from '../store/memory.js';
import { stubService } from './service-stub.js';
import { createConversationLocks } from '../command/conversationLock.js';
import { corpusTools } from '../tools/corpus.js';
import { readTools } from '../tools/registry.js';
import { runCommandTool } from '../tools/runCommand.js';
import type { ReadTool } from '../tools/types.js';

const tool: ReadTool = {
  name: 'list_things',
  description: 'Lists things.',
  input: z.object({ region: z.string() }),
  run: async () => ({ data: [], unchecked: [], calls: [] }),
};

type Started = Awaited<ReturnType<typeof startBobMcp>>;
const open: Started[] = [];

async function start(runTool: (c: ToolCall) => Promise<ToolOutcome> = async () => ({ content: 'ok', isError: false })) {
  const s = await startBobMcp({ tools: [tool], runTool });
  open.push(s);
  return s;
}

async function connect(s: Started, token = s.token): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

const initBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
});
const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

describe('Bob\'s tool list on the laptop', () => {
  const RETIRED = ['list_vpcs', 'list_subnets', 'list_floating_ips', 'list_volumes', 'list_clusters', 'find_resource', 'propose_tag', 'propose_untag', 'propose_stop_server', 'propose_start_server', 'propose_delete_floating_ip', 'propose_delete_volume', 'propose_tidy_up'];

  it('lists the same tools as the other models, none of them retired, and a retired name is unknown', async () => {
    const chat = { runAudit: vi.fn(), runTidy: vi.fn(), store: createMemoryStore() } as unknown as ChatDeps;
    const tools = localTools(chat, { conversationId: 'conv-bob-1234', history: [], message: 'hi' }, { session: vi.fn() as never, exact: [], iamToken: async () => 'fake', svc: stubService(), locks: createConversationLocks() });
    const s = await startBobMcp({ tools, runTool: async (c) => ({ content: `ran ${c.name}`, isError: false }) });
    open.push(s);
    const client = await connect(s);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect([...names].sort()).toEqual(tools.map((t) => t.name).sort());
    for (const n of RETIRED) expect(names).not.toContain(n);
    await client.close();
  });
});

describe('startBobMcp', () => {
  it('refuses a request with no token', async () => {
    const s = await start();
    const res = await fetch(s.url, { method: 'POST', headers, body: initBody });
    expect(res.status).toBe(401);
  });

  it('refuses a wrong token', async () => {
    const s = await start();
    const res = await fetch(s.url, { method: 'POST', headers: { ...headers, Authorization: 'Bearer nope' }, body: initBody });
    expect(res.status).toBe(401);
  });

  it('binds to 127.0.0.1 only', async () => {
    const s = await start();
    expect(new URL(s.url).hostname).toBe('127.0.0.1');
    expect(s.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lists the read tools with their JSON schemas', async () => {
    const s = await start();
    const client = await connect(s);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['list_things']);
    expect(tools[0].inputSchema.properties).toHaveProperty('region');
    await client.close();
  });

  it('lists the three corpus tools from the app tool list', async () => {
    const tools = [...readTools({ runTidy: vi.fn() as never, runAudit: (async () => ({})) as never }), ...corpusTools({} as never)];
    const s = await startBobMcp({ tools, runTool: async () => ({ content: 'ok', isError: false }) });
    open.push(s);
    const client = await connect(s);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['search_corpus', 'read_corpus_entry', 'search_ibm_docs']) expect(names).toContain(n);
    await client.close();
  });

  it('calling a tool returns the runTool content and isError', async () => {
    const calls: ToolCall[] = [];
    const s = await start(async (c) => {
      calls.push(c);
      return { content: '{"count":3}', isError: false };
    });
    const client = await connect(s);
    const res = await client.callTool({ name: 'list_things', arguments: { region: 'eu-de' } });
    expect(res.isError).toBeFalsy();
    expect(res.content).toEqual([{ type: 'text', text: '{"count":3}' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe('list_things');
    expect(calls[0].input).toEqual({ region: 'eu-de' });
    await client.close();
  });

  it("Bob's MCP lists run_command and a call goes through the same runner", async () => {
    const calls: ToolCall[] = [];
    const rc = runCommandTool({ session: () => ({}) as never, named: () => [], iamToken: async () => 'fake-iam-token', exact: [] });
    const s = await startBobMcp({
      tools: [rc],
      runTool: async (c) => {
        calls.push(c);
        return { content: '{"status":"ran"}', isError: false };
      },
    });
    open.push(s);
    const client = await connect(s);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['run_command']);
    expect(tools[0].inputSchema.properties).toHaveProperty('commands');
    const res = await client.callTool({ name: 'run_command', arguments: { commands: ['ibmcloud is vpcs'], why: 'list' } });
    expect(res.isError).toBeFalsy();
    expect(calls).toEqual([expect.objectContaining({ name: 'run_command', input: { commands: ['ibmcloud is vpcs'], why: 'list' } })]);
    await client.close();
  });

  it('passes an error outcome through as isError', async () => {
    const s = await start(async () => ({ content: 'bad input', isError: true }));
    const client = await connect(s);
    const res = await client.callTool({ name: 'list_things', arguments: {} });
    expect(res.isError).toBe(true);
    await client.close();
  });

  it('an unknown tool name returns an error result, not a crash', async () => {
    const s = await start();
    const client = await connect(s);
    const res = await client.callTool({ name: 'rm_rf', arguments: {} });
    expect(res.isError).toBe(true);
    expect((await client.listTools()).tools).toHaveLength(1);
    await client.close();
  });

  it('close() stops the listener', async () => {
    const s = await start();
    await s.close();
    open.pop();
    await expect(fetch(s.url, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${s.token}` }, body: initBody })).rejects.toThrow();
  });
});
