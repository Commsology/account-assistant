import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalConfig } from '../local/config.js';
import { createLocalApp } from '../local/app.js';
import { stubService } from './service-stub.js';
import { CARD_TTL_MS, signCard, type CommandCard } from '../command/card.js';
import { LICENCE_TTL_MS, signLicenceCard, type LicenceCard } from '../bob/licenceCard.js';
import type { ServiceClient } from '../local/service.js';
import type { SSEEvent } from '../model/sse-types.js';
import { approvalRows } from '../changes/recordsView.js';
import { StoreUnavailable, type RecordEvent } from '../store/types.js';

const PORT = 47125;
const HOST = { Host: `127.0.0.1:${PORT}` };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ibmFetch = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('/v1/apikeys/details')) return json(200, { iam_id: 'iam-u1', account_id: 'acc1', name: 'mykey' });
  if (url.includes('/identity/token')) return json(200, { access_token: 'tok' });
  throw new Error(`unexpected ${url}`);
});

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const secret = Buffer.alloc(32, 5);
const BOB_KEY = 'fake-bob-key-0001';
const ENV = { IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001', BOB_API_KEY: BOB_KEY };

function setup(opts: { service?: ServiceClient; env?: Record<string, string>; accepted?: boolean } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-lic-'));
  homes.push(home);
  const config = loadLocalConfig(opts.env ?? ENV, { home });
  const bob = vi.fn(async function* (_a: unknown): AsyncGenerator<SSEEvent> {
    yield { event: 'done', data: { turn_count: 1 } };
  });
  const order: string[] = [];
  const service = opts.service ?? stubService({ appendRecord: vi.fn(async () => void order.push('record')) });
  const acceptBobLicence = vi.fn(async (_home: string, _key: string) => {
    order.push('accept');
    return opts.accepted ?? true;
  });
  const app = createLocalApp({
    config,
    fetch: ibmFetch as never,
    staticDir: '/nonexistent',
    chatByModel: { claude: vi.fn() as never, openrouter: vi.fn() as never, bob: bob as never, ibm: vi.fn() as never },
    runAudit: vi.fn() as never,
    runTidy: vi.fn() as never,
    service,
    secret,
    runToken: 'fake-run-token-0000',
    newCode: () => randomBytes(32).toString('hex'),
    acceptBobLicence,
  });
  app.locals.port = PORT;
  return { app, config, bob, service, acceptBobLicence, order, home };
}

const cli = (r: request.Test) => r.set(HOST).set('Authorization', 'Bearer fake-run-token-0000');

const licence = (over: Partial<LicenceCard> = {}): LicenceCard => ({
  id: 'lic-1',
  kind: 'bob_licence',
  files: ['/opt/bob/ibm-licence/license.txt'],
  conversation_id: 'conv-1',
  iam_id: 'iam-u1',
  account_id: 'acc1',
  exp: Date.now() + LICENCE_TTL_MS,
  ...over,
});

const command = (): CommandCard => ({
  id: 'card-1',
  lines: ['ibmcloud is vpc-create v1'],
  targets: [],
  why: 'x',
  risk: 'medium',
  deletes: false,
  conversation_id: 'conv-1',
  iam_id: 'iam-u1',
  account_id: 'acc1',
  model: 'bob',
  named: [],
  exp: Date.now() + CARD_TTL_MS,
  place: null,
  work: '0'.repeat(64),
  preview: '',
  fingerprint: null,
  delete_checks: null,
  confirm: null,
});

const records = (svc: ServiceClient) => (svc.appendRecord as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as { type: string; model: string; detail: Record<string, unknown>; conversation_id?: string });

describe('Bob questions on the laptop (issue 207)', () => {
  it("passes the licence home under the app's folder to Bob", async () => {
    const { app, bob, home } = setup();
    await cli(request(app).post('/api/chat')).send({ history: [], message: 'hi', model: 'bob', conversation_id: 'conv-1234-abcd' });
    expect(bob).toHaveBeenCalledTimes(1);
    expect((bob.mock.calls[0][0] as { licence?: { home: string } }).licence?.home).toBe(path.join(home, 'bob'));
  });
});

describe('POST /api/bob/licence', () => {
  it('needs the signed-in user: no session, no accept', async () => {
    const { app, acceptBobLicence } = setup();
    const r = await request(app).post('/api/bob/licence').set(HOST).send({ token: signLicenceCard(licence(), secret), decision: 'accept' });
    expect(r.status).toBe(401);
    expect(acceptBobLicence).not.toHaveBeenCalled();
  });

  it('accepts only after recording the decision, then says so; the card works once', async () => {
    const { app, acceptBobLicence, order, service, home } = setup();
    const token = signLicenceCard(licence(), secret);
    const r = await cli(request(app).post('/api/bob/licence')).send({ token, decision: 'accept' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, accepted: true });
    expect(order).toEqual(['record', 'accept']);
    expect(acceptBobLicence).toHaveBeenCalledWith(path.join(home, 'bob'), BOB_KEY);
    const rec = records(service)[0];
    expect(rec).toMatchObject({ type: 'decision', model: 'bob', conversation_id: 'conv-1', detail: { kind: 'bob_licence', licence_card_id: 'lic-1', decision: 'accept' } });
    expect(rec.detail).not.toHaveProperty('card_id');
    expect(rec.detail).not.toHaveProperty('proposal_id');
    const again = await cli(request(app).post('/api/bob/licence')).send({ token, decision: 'accept' });
    expect(again.status).toBe(409);
    expect(acceptBobLicence).toHaveBeenCalledTimes(1);
  });

  it('decline records the decision, runs nothing and says so plainly', async () => {
    const { app, acceptBobLicence, service } = setup();
    const r = await cli(request(app).post('/api/bob/licence')).send({ token: signLicenceCard(licence(), secret), decision: 'decline' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.declined).toBe(true);
    expect(r.body.message).toMatch(/not accepted/i);
    expect(acceptBobLicence).not.toHaveBeenCalled();
    expect(records(service)[0].detail).toMatchObject({ kind: 'bob_licence', decision: 'decline' });
  });

  it('a licence decision is not a command approval in the approvals view', () => {
    const rec: RecordEvent = { time: '2026-12-04T10:00:00Z', iam_id: 'iam-u1', type: 'decision', model: 'bob', detail: { kind: 'bob_licence', licence_card_id: 'lic-1', decision: 'accept' } };
    expect(approvalRows([rec])).toEqual([]);
  });

  it('runs nothing when the decision cannot be recorded, and the card can be used again', async () => {
    let down = true;
    const service = stubService({
      appendRecord: vi.fn(async () => {
        if (down) throw new StoreUnavailable();
      }),
    });
    const { app, acceptBobLicence } = setup({ service });
    const token = signLicenceCard(licence(), secret);
    const r = await cli(request(app).post('/api/bob/licence')).send({ token, decision: 'accept' });
    expect(r.status).toBe(503);
    expect(acceptBobLicence).not.toHaveBeenCalled();
    down = false;
    const again = await cli(request(app).post('/api/bob/licence')).send({ token, decision: 'accept' });
    expect(again.status).toBe(200);
    expect(acceptBobLicence).toHaveBeenCalledTimes(1);
  });

  it('refuses a command card, a forged or expired licence card, and a card for another user or account', async () => {
    const { app, acceptBobLicence } = setup();
    const post = (token: string) => cli(request(app).post('/api/bob/licence')).send({ token, decision: 'accept' });
    expect((await post(signCard(command(), secret))).status).toBe(400);
    expect((await post(signLicenceCard(licence(), Buffer.alloc(32, 6)))).status).toBe(400);
    expect((await post(signLicenceCard(licence({ exp: Date.now() - 1 }), secret))).status).toBe(400);
    expect((await post(signLicenceCard(licence({ id: 'l2', iam_id: 'iam-other' }), secret))).status).toBe(403);
    expect((await post(signLicenceCard(licence({ id: 'l3', account_id: 'acc-other' }), secret))).status).toBe(403);
    expect(acceptBobLicence).not.toHaveBeenCalled();
  });

  it('takes only accept or decline', async () => {
    const { app, acceptBobLicence } = setup();
    const r = await cli(request(app).post('/api/bob/licence')).send({ token: signLicenceCard(licence(), secret), decision: 'approve' });
    expect(r.status).toBe(400);
    expect(acceptBobLicence).not.toHaveBeenCalled();
  });

  it("says so when Bob's settings do not show the licence as accepted afterwards", async () => {
    const { app } = setup({ accepted: false });
    const r = await cli(request(app).post('/api/bob/licence')).send({ token: signLicenceCard(licence(), secret), decision: 'accept' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.reason).toMatch(/licence/i);
  });

  it('refuses when there is no Bob key', async () => {
    const { app, acceptBobLicence } = setup({ env: { IC_API_KEY: 'fake-ibm-key', IC_API_KEY_READ: 'fake-read-key-0001' } });
    const r = await cli(request(app).post('/api/bob/licence')).send({ token: signLicenceCard(licence(), secret), decision: 'accept' });
    expect(r.status).toBe(400);
    expect(acceptBobLicence).not.toHaveBeenCalled();
  });
});

describe('POST /api/approve with a licence card', () => {
  it('is refused on the laptop and never sent to the shared service', async () => {
    const { app, service, acceptBobLicence } = setup();
    const r = await cli(request(app).post('/api/approve')).send({ token: signLicenceCard(licence(), secret), decision: 'approve' });
    expect(r.status).toBe(400);
    expect(service.approve).not.toHaveBeenCalled();
    expect(acceptBobLicence).not.toHaveBeenCalled();
  });
});
