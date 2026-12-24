import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';
import { stubService } from './service-stub.js';

const PORT = 47141;
const HOST = `127.0.0.1:${PORT}`;
const homes: string[] = [];
const servers: http.Server[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});

async function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-dproxy-'));
  homes.push(home);
  const forward = vi.fn(async (_req, res) => void res.status(200).json({ ok: true }));
  const app = createLocalApp({
    config: loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'fake-ant-key' }, { home }),
    fetch: (async () => { throw new Error('no network'); }) as never, staticDir: '/nonexistent',
    chatByModel: { claude: vi.fn() as never, openrouter: vi.fn() as never, bob: vi.fn() as never, ibm: vi.fn() as never },
    runAudit: vi.fn() as never, runTidy: vi.fn() as never, service: stubService({ forward }), secret: randomBytes(32), runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
  });
  app.locals.port = PORT;
  const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set({ Host: HOST });
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const token = (await request(app).post('/auth/token').set({ Host: HOST }).set('Cookie', cookie)).body.token as string;
  const server = http.createServer(app).listen(0);
  servers.push(server);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  // Raw HTTP: the path goes out exactly as written.
  const send = (method: string, rawPath: string, body?: string) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers: { Host: HOST, Cookie: cookie, 'X-AA-Session': token, 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(body);
    });
  return { forward, send };
}

describe('the deployments proxy', () => {
  it('forwards the paths the page uses, with the methods it needs', async () => {
    const { forward, send } = await setup();
    const get = ['/api/deployments', '/api/deployments/dep-1', '/api/deployments/dep_1/sdd/2', '/api/deployments/dep-1/sdd/2/comments', '/api/deployments/dep-1/sdd/2/diagram', '/api/deployments/dep-1/sdd/2/word',
      '/api/deployments/dep-1/as-built', '/api/deployments/dep-1/as-built/3', '/api/deployments/dep-1/as-built/3/diagram', '/api/deployments/dep-1/as-built/3/word', '/api/deployments?x=1'];
    for (const p of get) expect(await send('GET', p), p).toBe(200);
    expect(await send('POST', '/api/deployments/dep-1/sdd/2/comments', '{}')).toBe(200);
    expect(await send('POST', '/api/deployments/dep-1/as-built/regenerate', '{}')).toBe(200);
    expect(forward).toHaveBeenCalledTimes(get.length + 2);
  });

  it.each([
    ['POST', '/api/deployments/x/../../records'],
    ['POST', '/api/deployments/%2E%2E/approve'],
    ['POST', '/api/deployments/%2e%2e/%2e%2e/records'],
    ['POST', '/api/deployments/../tools/search_corpus'],
    ['GET', '/api/deployments/dep-1/%2e%2e/%2e%2e/records'],
    ['GET', '/api/deployments/dep-1%2Fsdd/1'],
    ['GET', '/api/deployments/dep-1/sdd/1/..%2f..%2frecords'],
    ['GET', '/api/deployments/dep-1\\..\\records'],
    ['GET', '/api/deployments//dep-1'],
    ['GET', '/api/deployments/dep-1/%00'],
    ['GET', '/api/deployments/de%70-1'],
    ['GET', '/api/deployments/dep-1/other'],
    ['GET', '/api/deployments/dep-1/sdd/0'],
    ['DELETE', '/api/deployments/dep-1'],
    ['PUT', '/api/deployments/dep-1'],
    ['PATCH', '/api/deployments/dep-1'],
    ['POST', '/api/deployments'],
    ['POST', '/api/deployments/dep-1'],
    ['POST', '/api/deployments/dep-1/sdd/2'],
  ])('%s %s is not forwarded', async (method, p) => {
    const { forward, send } = await setup();
    const status = await send(method, p, method === 'GET' ? undefined : '{}');
    expect(status).toBeGreaterThanOrEqual(400);
    expect(forward).not.toHaveBeenCalled();
  });
});
