import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ToolCall, ToolOutcome } from '../model/toolResult.js';
import { inputSchema } from '../tools/registry.js';
import type { ReadTool } from '../tools/types.js';

export type BobMcp = { url: string; token: string; close(): Promise<void> };

function tokenMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from((header ?? '').replace(/^Bearer /, ''));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * The tool server Bob talks to for one run: the app's tools over MCP, on 127.0.0.1 only,
 * answering only requests that carry the run's token. Stateless, so a new MCP server serves each request.
 */
export async function startBobMcp(opts: {
  tools: ReadTool[];
  runTool: (call: ToolCall) => Promise<ToolOutcome>;
}): Promise<BobMcp> {
  const token = randomBytes(32).toString('hex');
  const names = new Set(opts.tools.map((t) => t.name));

  const buildServer = (): Server => {
    const server = new Server({ name: 'account-assistant', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: inputSchema(t) as { type: 'object'; [k: string]: unknown },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: input } = req.params;
      if (!names.has(name)) {
        return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
      }
      const outcome = await opts.runTool({ id: `bob-${randomBytes(6).toString('hex')}`, name, input });
      return { content: [{ type: 'text', text: outcome.content }], isError: outcome.isError };
    });
    return server;
  };

  const http: HttpServer = createServer(async (req, res) => {
    if (!tokenMatches(req.headers.authorization, token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Unauthorized"}');
      return;
    }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  const { port } = http.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}
