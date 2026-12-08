import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestLog } from '../middleware/requestLog.js';
import { logger } from '../logger.js';

afterEach(() => vi.restoreAllMocks());

function app(): express.Express {
  const a = express();
  a.use(requestLog());
  a.get('/health', (_q, r) => void r.json({}));
  a.get('/health/ready', (_q, r) => void r.json({}));
  a.get('/api/deployments/:id', (_q, r) => void r.status(404).json({}));
  a.post('/api/chat', (_q, r) => {
    r.setHeader('content-type', 'text/event-stream');
    r.flushHeaders();
    setTimeout(() => {
      r.write('data: hi\n\n');
      r.end();
    }, 20);
  });
  return a;
}

describe('requestLog', () => {
  it('writes one line with method, path, status and ms', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    await request(app()).get('/api/deployments/d-1234567?token=abc');
    expect(spy).toHaveBeenCalledTimes(1);
    const [msg, meta] = spy.mock.calls[0]!;
    expect(msg).toBe('request');
    expect(meta).toMatchObject({ method: 'GET', path: '/api/deployments/:id', status: 404 });
    expect(typeof meta!.ms).toBe('number');
    expect(meta).not.toHaveProperty('first_byte_ms');
  });

  it('replaces a long uuid segment with :id', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const a = express();
    a.use(requestLog());
    a.get('/api/x/:id', (_q, r) => void r.json({}));
    await request(a).get('/api/x/0b9f3c1e-aaaa-bbbb-cccc-123456789abc');
    expect(spy.mock.calls[0]![1]).toMatchObject({ path: '/api/x/:id' });
  });

  it('logs nothing for /health and /health/ready', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    await request(app()).get('/health');
    await request(app()).get('/health/ready');
    expect(spy).not.toHaveBeenCalled();
  });

  it('logs first_byte_ms for /api/chat, no later than ms', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const res = await request(app()).post('/api/chat');
    expect(res.text).toContain('data: hi');
    const meta = spy.mock.calls[0]![1]!;
    expect(meta).toMatchObject({ method: 'POST', path: '/api/chat', status: 200 });
    expect(typeof meta.first_byte_ms).toBe('number');
    expect(meta.first_byte_ms as number).toBeLessThanOrEqual(meta.ms as number);
  });
});

describe('requestLog first byte and outcome', () => {
  it('ignores an SSE comment when timing the first byte', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const a = express();
    a.use(requestLog());
    a.post('/api/chat', (_q, r) => {
      r.flushHeaders();
      r.write(': keepalive\n\n');
      setTimeout(() => {
        r.write('event: text\ndata: hi\n\n');
        r.end();
      }, 120);
    });
    await request(a).post('/api/chat');
    const meta = spy.mock.calls[0]![1]!;
    expect(meta.first_byte_ms as number).toBeGreaterThanOrEqual(100);
  });

  it('logs outcome ok for a normal request', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    await request(app()).post('/api/chat');
    expect(spy.mock.calls[0]![1]).toMatchObject({ outcome: 'ok' });
  });

  it('logs outcome error when the handler sets it, even with status 200', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const a = express();
    a.use(requestLog());
    a.post('/api/chat', (_q, r) => {
      r.locals.outcome = 'error';
      r.status(200).end('x');
    });
    await request(a).post('/api/chat');
    expect(spy.mock.calls[0]![1]).toMatchObject({ status: 200, outcome: 'error' });
  });

  it('logs outcome error for a 5xx status', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const a = express();
    a.use(requestLog());
    a.get('/api/x', (_q, r) => void r.status(503).json({}));
    await request(a).get('/api/x');
    expect(spy.mock.calls[0]![1]).toMatchObject({ status: 503, outcome: 'error' });
  });

  it('logs an aborted request when the connection closes before finish', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const a = express();
    a.use(requestLog());
    a.post('/api/chat', (_q, r) => {
      r.flushHeaders();
      r.write(': keepalive\n\n');
    });
    const server = a.listen(0);
    await new Promise((ok) => server.once('listening', ok));
    const port = (server.address() as { port: number }).port;
    const http = await import('node:http');
    await new Promise<void>((done) => {
      const req = http.request({ port, method: 'POST', path: '/api/chat' }, (res) => {
        res.once('data', () => {
          req.destroy();
          setTimeout(done, 100);
        });
      });
      req.on('error', () => {});
      req.end();
    });
    server.close();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![1]).toMatchObject({ path: '/api/chat', outcome: 'aborted' });
    expect(spy.mock.calls[0]![1]).not.toHaveProperty('first_byte_ms');
  });
});

describe('requestLog in the app', () => {
  it('logs a request the body parser rejects', async () => {
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { createApp } = await import('../app.js');
    const res = await request(createApp()).post('/api/chat').set('content-type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(spy.mock.calls.some(([m, meta]) => m === 'request' && meta?.status === 400)).toBe(true);
  });
});

describe('hosted default', () => {
  it('createApp logs each API request to stdout', async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => (out.push(String(c)), true));
    const { createApp } = await import('../app.js');
    const { createMemoryStore } = await import('../store/memory.js');
    await request(createApp({ store: createMemoryStore(), access: { users: [], accounts: [], appAccount: 'a' } as never })).get('/api/records');
    expect(out.join('')).toContain('"msg":"request"');
  });
});
