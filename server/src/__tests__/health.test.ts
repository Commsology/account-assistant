import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';

const pkg = createRequire(import.meta.url)('../../../package.json') as { version: string };

function tempDist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aa-dist-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>shell</title>');
  return dir;
}

describe('app skeleton', () => {
  it('GET /health returns ok and the package version', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', version: pkg.version });
  });

  it('serves the built front end at /', async () => {
    const res = await request(createApp({ staticDir: tempDist() })).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('shell');
  });

  it('falls back to index.html for client-side routes', async () => {
    const res = await request(createApp({ staticDir: tempDist() })).get('/some/route');
    expect(res.status).toBe(200);
    expect(res.text).toContain('shell');
  });
});
