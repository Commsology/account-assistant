// Task 21 (plan 8): GET /api/work/:conversation/:file serves the documents the app wrote, and nothing else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalApp } from '../local/app.js';
import { loadLocalConfig } from '../local/config.js';
import type { SSEEvent } from '../model/sse-types.js';
import { renderHtml } from '../docs/html.js';
import { stubService } from './service-stub.js';

const PORT = 47131;
const HOST = { Host: `127.0.0.1:${PORT}` };
const CID = 'conv-1234-abcd';
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function laptop() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-docs-'));
  homes.push(home);
  const chat = vi.fn(async function* (): AsyncGenerator<SSEEvent> {
    yield { event: 'done', data: { turn_count: 1 } };
  });
  const app = createLocalApp({
    config: loadLocalConfig({ IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001', ANTHROPIC_API_KEY: 'fake-ant-key', OPENROUTER_API_KEY: 'fake-or-key', BOB_API_KEY: 'fake-bob-key' }, { home }),
    fetch: vi.fn() as never,
    staticDir: '/nonexistent',
    chatByModel: { claude: chat as never, openrouter: chat as never, bob: chat as never, ibm: vi.fn() as never },
    runAudit: vi.fn() as never,
    runTidy: vi.fn() as never,
    service: stubService(),
    secret: Buffer.alloc(32, 7),
    runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
  });
  app.locals.port = PORT;
  const work = (id = CID) => {
    const d = path.join(home, 'work', id);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  return { app, home, work };
}

async function login(app: ReturnType<typeof laptop>['app']) {
  const first = await request(app).get(`/auth?code=${app.locals.code as string}`).set(HOST);
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const token = (await request(app).post('/auth/token').set(HOST).set('Cookie', cookie)).body.token as string;
  return { get: (url: string) => request(app).get(url).set(HOST).set('Cookie', cookie).set('X-AA-Session', token), cookie };
}

describe('GET /api/work/:conversation/:file', () => {
  it('is behind the sign-in and the session header', async () => {
    const { app, work } = laptop();
    fs.writeFileSync(path.join(work(), 'as-is-vpc-x-v1.html'), '<p>x</p>');
    expect((await request(app).get(`/api/work/${CID}/as-is-vpc-x-v1.html`).set(HOST)).status).toBe(401);
    const { cookie } = await login(app);
    expect((await request(app).get(`/api/work/${CID}/as-is-vpc-x-v1.html`).set(HOST).set('Cookie', cookie)).status).toBe(401);
  });

  it.each([
    ['as-is-vpc-x-v1.html', 'text/html; charset=utf-8', 'inline'],
    ['design-x-v12.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'attachment'],
    ['as-is-cluster-c1-v3.drawio', 'application/vnd.jgraph.mxfile', 'attachment'],
  ])('serves %s with its type, nosniff and a disposition', async (file, type, disposition) => {
    const { app, work } = laptop();
    fs.writeFileSync(path.join(work(), file), 'BODY');
    const r = await (await login(app)).get(`/api/work/${CID}/${file}`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe(type);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-disposition']).toBe(`${disposition}; filename="${file}"`);
    expect(r.headers['content-security-policy']).toMatch(/sandbox/);
    expect(r.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(Buffer.from(r.body.length ? r.body : r.text).toString()).toBe('BODY');
  });

  it('refuses other names, other extensions and names that are not documents', async () => {
    const { app, work } = laptop();
    const d = work();
    const names = ['notes.html', 'as-is-vpc-x.html', 'as-is-vpc-x-v1.exe', 'as-is-vpc-x-v1.html.bak', 'As-is-vpc-x-v1.html', 'as-is-VPC-x-v1.html', 'other-vpc-x-v1.html', 'as-is--v1.html', 'as-is-x-v.html', 'design-x-v1.svg', '.hidden-v1.html'];
    for (const n of names) fs.writeFileSync(path.join(d, n), 'SECRET');
    const { get } = await login(app);
    for (const n of names) expect((await get(`/api/work/${CID}/${n}`)).status, n).toBe(404);
    expect((await get(`/api/work/${CID}/as-is-vpc-missing-v1.html`)).status).toBe(404);
  });

  it('refuses traversal: dot-dot, encoded, double encoded and backslash', async () => {
    const { app, home, work } = laptop();
    work();
    fs.writeFileSync(path.join(home, 'as-is-vpc-up-v1.html'), 'SECRET');
    fs.writeFileSync(path.join(home, 'work', 'as-is-vpc-up-v1.html'), 'SECRET');
    const { get } = await login(app);
    for (const url of [
      `/api/work/${CID}/..%2Fas-is-vpc-up-v1.html`,
      `/api/work/${CID}/%2e%2e%2fas-is-vpc-up-v1.html`,
      `/api/work/${CID}/%252e%252e%252fas-is-vpc-up-v1.html`,
      `/api/work/${CID}/..%5Cas-is-vpc-up-v1.html`,
      `/api/work/${CID}/..\\as-is-vpc-up-v1.html`,
      `/api/work/${CID}/../as-is-vpc-up-v1.html`,
      `/api/work/../as-is-vpc-up-v1.html`,
      `/api/work/..%2f/as-is-vpc-up-v1.html`,
      `/api/work/${CID}/as-is-vpc-up-v1.html%00.txt`,
    ]) {
      const r = await get(url);
      expect([400, 404], url).toContain(r.status);
      expect(r.text).not.toContain('SECRET');
    }
  });

  it('serves a conversation only from its own folder, and refuses path-like conversation ids', async () => {
    const { app, home, work } = laptop();
    fs.writeFileSync(path.join(work('conv-other-0001'), 'as-is-vpc-x-v1.html'), 'OTHERS');
    work();
    const { get } = await login(app);
    expect((await get(`/api/work/${CID}/as-is-vpc-x-v1.html`)).status).toBe(404);
    expect((await get('/api/work/conv-other-0001/as-is-vpc-x-v1.html')).status).toBe(200);
    // A folder outside work/ named by a path-like id.
    fs.mkdirSync(path.join(home, 'sessions', 'x'), { recursive: true });
    fs.writeFileSync(path.join(home, 'sessions', 'x', 'as-is-vpc-x-v1.html'), 'SECRET');
    for (const id of ['..%2Fsessions%2Fx', '..', '.', '%2e%2e', 'conv%2F..%2F..%2Fsessions%2Fx', '-lead', `${'a'.repeat(129)}`]) {
      const r = await get(`/api/work/${id}/as-is-vpc-x-v1.html`);
      expect([400, 404], id).toContain(r.status);
      expect(r.text).not.toContain('SECRET');
    }
  });

  it('refuses a link in the work folder, even one that points at a document-shaped file outside it', async () => {
    const { app, home, work } = laptop();
    const d = work();
    const outside = path.join(home, 'outside-v1.html');
    fs.writeFileSync(outside, 'SECRET');
    fs.symlinkSync(outside, path.join(d, 'as-is-vpc-link-v1.html'));
    fs.symlinkSync(path.join(home, 'sessions'), path.join(d, 'as-is-vpc-dir-v1.html'));
    const { get } = await login(app);
    for (const n of ['as-is-vpc-link-v1.html', 'as-is-vpc-dir-v1.html']) {
      const r = await get(`/api/work/${CID}/${n}`);
      expect(r.status, n).toBe(404);
      expect(r.text).not.toContain('SECRET');
    }
  });

  it('refuses when the conversation folder itself is a link to somewhere else', async () => {
    const { app, home } = laptop();
    const elsewhere = path.join(home, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'as-is-vpc-x-v1.html'), 'SECRET');
    fs.mkdirSync(path.join(home, 'work'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(home, 'work', CID));
    const r = await (await login(app)).get(`/api/work/${CID}/as-is-vpc-x-v1.html`);
    expect(r.status).toBe(404);
    expect(r.text).not.toContain('SECRET');
  });

  it('a script in a resource name does not run: the page carries it as text and the response sandboxes it', async () => {
    const { app, work } = laptop();
    const html = renderHtml({ title: 'T <script>alert(1)</script>', blocks: [{ t: 'p', text: '<script>alert(2)</script>' }, { t: 'ul', items: ['<img src=x onerror=alert(3)>'] }] });
    fs.writeFileSync(path.join(work(), 'as-is-vpc-x-v1.html'), html);
    const r = await (await login(app)).get(`/api/work/${CID}/as-is-vpc-x-v1.html`);
    expect(r.text).not.toMatch(/<script|<img /i);
    expect(r.headers['content-security-policy']).toMatch(/^sandbox;/);
  });
});
