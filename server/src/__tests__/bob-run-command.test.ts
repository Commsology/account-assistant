import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it, vi } from 'vitest';
import type { CliSession } from '../command/cliSession.js';
import { runClassified, type RunResult } from '../command/runner.js';
import type { IbmClient } from '../ibm/client.js';
import { bobChat, type BobChatArgs } from '../model/bob.js';
import type { SSEEvent } from '../model/sse-types.js';
import { runCommandTool } from '../tools/runCommand.js';

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);

const USER_KEY = 'fake-user-key-0123456789';
const CONV = 'conv-bob-1234';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  kill(): boolean {
    this.stdout.end();
    this.emit('close', null);
    return true;
  }
}

describe("Bob's run_command", () => {
  it('runs through the tool with the conversation, its session, the exact keys and the IAM token function', async () => {
    const session = { workDir: '/tmp/aa-bob-rc/work', appHome: '/tmp/aa-bob-rc', sessionHome: '/tmp/aa-bob-rc/s' } as unknown as CliSession;
    const sessionFor = vi.fn(() => session);
    const iamToken = async () => 'fake-iam-token';
    run.mockResolvedValue({ exitCode: 0, stdout: `vpc-1 ${USER_KEY}`, stderr: '', timedOut: false, truncated: false, removed: [] } satisfies RunResult);
    let mcpText = '';
    const spawnFn = ((_cmd: string, a: string[]) => {
      const child = new FakeChild();
      const workspace = a[a.indexOf('--workspace') + 1];
      const cfg = JSON.parse(readFileSync(join(workspace, '.bob', 'mcp.json'), 'utf8')) as { mcpServers: { aa: { url: string; headers: Record<string, string> } } };
      child.stdin.on('finish', () => {
        void (async () => {
          const client = new Client({ name: 'fake-bob', version: '1' });
          await client.connect(new StreamableHTTPClientTransport(new URL(cfg.mcpServers.aa.url), { requestInit: { headers: cfg.mcpServers.aa.headers } }));
          const res = await client.callTool({ name: 'run_command', arguments: { commands: ['ibmcloud is vpcs'], why: 'list' } });
          mcpText = JSON.stringify(res.content);
          await client.close();
          child.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', content: 'ok' }) + '\n');
          child.stdout.write(JSON.stringify({ type: 'result', status: 'success', stats: { session_costs: 0 } }) + '\n');
          child.stdout.end();
          child.emit('close', 0);
        })();
      });
      return child;
    }) as unknown as BobChatArgs['spawnFn'];

    const events: SSEEvent[] = [];
    for await (const e of bobChat({
      modelKey: 'fake-bob-key',
      ibmKey: 'fake-ibm-key',
      ibm: {} as IbmClient,
      tools: [runCommandTool({ session: sessionFor, named: () => [], iamToken, exact: [USER_KEY] })],
      history: [],
      userMessage: 'list vpcs',
      signal: new AbortController().signal,
      conversationId: CONV,
      spawnFn,
    })) events.push(e);

    expect(sessionFor).toHaveBeenCalledWith(CONV);
    expect(run).toHaveBeenCalledTimes(1);
    const [, s, opts] = run.mock.calls[0];
    expect(s).toBe(session);
    expect(opts.exact).toEqual([USER_KEY]);
    expect(opts.iamToken).toBe(iamToken);
    expect(mcpText).toContain('vpc-1');
    expect(mcpText).not.toContain(USER_KEY);
    expect(JSON.stringify(events)).not.toContain(USER_KEY);
  });
});
