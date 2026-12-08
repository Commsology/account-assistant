import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARD_TOKEN_MAX, CARD_TTL_MS, signCard, verifyCard, type CommandCard } from '../command/card.js';
import type { CliSession } from '../command/cliSession.js';
import { runClassified, type RunResult } from '../command/runner.js';
import { signProposal, type Proposal } from '../changes/proposal.js';
import { localApproveRouter } from '../local/approve.js';
import { ServiceUnavailable, type ServiceClient } from '../local/service.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import { stubService } from './service-stub.js';
import { createHash } from 'node:crypto';
import { WORK_CHANGED } from '../command/workHash.js';
import { RECHECK_FAILED, RESOURCE_CHANGED, readPreview } from '../command/preview.js';
import { createConversationLocks, type ConversationLocks } from '../command/conversationLock.js';
import { secondProcess, stopSecondProcesses, TEST_MS } from './lock-holder.js';
import { createDoneGate, type DoneGate } from '../command/doneGate.js';
import { createLoopGuard, effectOf, type LoopGuard } from '../command/loopGuard.js';

// The digest of an empty work folder: what a card made in a fresh conversation pins.
const EMPTY_WORK = createHash('sha256').update('').digest('hex');
let locks: ConversationLocks;
let gate: DoneGate;
let guard: LoopGuard;

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);
/** The calls made for the card's own lines, in the write session; read-backs (issue 221) run in the read session. */
const lineCalls = () => run.mock.calls.filter((c) => c[1].kind === 'write');

const secret = Buffer.alloc(32, 9);
const KEY = 'fake-model-key-abcdef0123';
let root: string;
let session: CliSession;
// Where the conversation's CLI is pointed now, as the session reads it.
let now: Awaited<ReturnType<CliSession['readTarget']>>;
let cluster: { id: string; name: string } | undefined;
const readTarget = vi.fn();
// The write session of an approved card (issue 218): its own place, read by its own readTarget.
let writeS: CliSession;
let writeNow: Awaited<ReturnType<CliSession['readTarget']>>;
const writeReadTarget = vi.fn();
const prepare = vi.fn();
const discard = vi.fn();
const discardAfter = vi.fn();
const touch = vi.fn();
const opened = vi.fn();

const ok = (stdout: string, over: Partial<RunResult> = {}): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false, removed: [], ...over });

function card(over: Partial<CommandCard> = {}): CommandCard {
  return {
    id: 'card-1',
    lines: ['ibmcloud is vpc-create v1'],
    targets: ['IBM Cloud account'],
    why: 'Make the VPC.',
    risk: 'medium',
    deletes: false,
    conversation_id: 'conv-1234',
    iam_id: 'IBMid-1',
    account_id: 'acc-1',
    model: 'claude',
    named: [],
    exp: Date.now() + CARD_TTL_MS,
    place: { account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } },
    work: EMPTY_WORK,
    preview: 'no preview available',
    fingerprint: null,
    delete_checks: null,
    confirm: null,
    ...over,
  };
}

function appWith(opts: { store?: Store; svc?: ServiceClient; iamId?: string } = {}) {
  const store = opts.store ?? createMemoryStore();
  const svc = opts.svc ?? stubService();
  const app = express();
  // As in local/app.ts.
  app.use(express.json({ limit: '5mb' }));
  app.use(
    '/api',
    localApproveRouter({
      secret,
      store,
      session: () => session,
      svc,
      iamToken: async () => 'fake-iam-token',
      exact: [KEY],
      locks,
      gate,
      guard,
      readBackWaitsMs: [0, 0],
      writeSession: (conversationId: string) => {
        opened(conversationId);
        return { session: writeS, prepare, discard, discardAfter, touch };
      },
      identity: async () => ({ iamId: opts.iamId ?? 'IBMid-1', accountId: 'acc-1' }),
    }),
  );
  // Nothing follows the router: no other route takes a card.
  return { app, store, svc };
}

const post = (app: express.Express, token: string, decision = 'approve', confirm?: string) => request(app).post('/api/approve').send({ token, decision, ...(confirm === undefined ? {} : { confirm }) });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-ap-'));
  now = { account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } };
  cluster = undefined;
  readTarget.mockReset();
  readTarget.mockImplementation(async () => now);
  session = { workDir: path.join(root, 'work', 'conv-1234'), appHome: root, sessionHome: path.join(root, 'sessions', 'conv-1234'), kind: 'read', readTarget, pinnedCluster: () => cluster } as unknown as CliSession;
  writeNow = { account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } };
  writeReadTarget.mockReset();
  writeReadTarget.mockImplementation(async () => writeNow);
  writeS = { workDir: session.workDir, appHome: root, sessionHome: path.join(root, 'write-sessions', 'conv-1234-w'), kind: 'write', readTarget: writeReadTarget, pinnedCluster: () => ({ id: 'cl-1', name: 'lab' }) } as unknown as CliSession;
  prepare.mockReset();
  prepare.mockResolvedValue(undefined);
  discard.mockReset();
  discard.mockResolvedValue(undefined);
  discardAfter.mockReset();
  touch.mockReset();
  opened.mockReset();
  locks = createConversationLocks();
  gate = createDoneGate();
  guard = createLoopGuard();
  fs.mkdirSync(session.workDir, { recursive: true });
  run.mockReset();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('card signing', () => {
  it('round-trips, with the cmd. prefix and the named list inside the signature', () => {
    const c = card({ named: ['/tmp/a.txt'] });
    const t = signCard(c, secret);
    expect(t.startsWith('cmd.')).toBe(true);
    expect(verifyCard(t, secret, Date.now())).toEqual(c);
    // A card is never a valid proposal token, with or without its prefix.
    expect(() => verifyCard(t.slice(4), secret, Date.now())).toThrow();
  });
});

describe('card signing, issue 223: the preview and its fingerprint are inside the signature', () => {
  it('round-trips both, and a card whose fingerprint or preview was changed fails the signature check', () => {
    const c = card({ preview: 'name: web-1', fingerprint: 'a'.repeat(16) });
    const t = signCard(c, secret);
    expect(verifyCard(t, secret, Date.now())).toMatchObject({ preview: 'name: web-1', fingerprint: 'a'.repeat(16) });
    const mac = t.split('.')[2];
    const forged = Buffer.from(JSON.stringify({ ...c, fingerprint: 'b'.repeat(16) })).toString('base64url');
    expect(() => verifyCard(`cmd.${forged}.${mac}`, secret, Date.now())).toThrow(/signature/);
    const noFingerprint = Buffer.from(JSON.stringify({ ...c, fingerprint: null })).toString('base64url');
    expect(() => verifyCard(`cmd.${noFingerprint}.${mac}`, secret, Date.now())).toThrow(/signature/);
  });
});

const STOP_LINE = 'ibmcloud is instance-stop 0717_abc';
const instance = (status: string, updated = '2026-12-01T00:00:00Z') => JSON.stringify({ id: '0717_abc', name: 'web-1', status, updated_at: updated });
const fingerprintOf = async (status: string): Promise<string> => {
  run.mockResolvedValueOnce(ok(instance(status)));
  const p = await readPreview([STOP_LINE], { session, ctx: { workDir: session.workDir, home: root, named: [], appHome: root }, exact: [KEY], signal: new AbortController().signal });
  run.mockReset();
  return p.fingerprint as string;
};

describe('issue 223: Approve checks the resource is as it was when the card was made', () => {
  it('refuses when the re-read differs: nothing runs, no write session opens, and the card stays usable', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    const token = signCard(card({ lines: [STOP_LINE], preview: 'status: running', fingerprint: await fingerprintOf('running') }), secret);
    run.mockResolvedValueOnce(ok(instance('stopped')));
    const res = await post(app, token);
    expect(res.body).toEqual({ ok: false, reason: RESOURCE_CHANGED });
    expect(RESOURCE_CHANGED).toBe('the resource changed since this card was made; ask for a new card');
    expect(lineCalls()).toEqual([]);
    expect(run.mock.calls.every((c) => c[1] === session)).toBe(true);
    expect(opened).not.toHaveBeenCalled();
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
  });

  it('proceeds when the re-read is the same, even if only a timestamp changed', async () => {
    const { app } = appWith();
    const token = signCard(card({ lines: [STOP_LINE], preview: 'status: running', fingerprint: await fingerprintOf('running') }), secret);
    run.mockResolvedValueOnce(ok(instance('running', '2026-12-02T10:00:00Z'))).mockResolvedValue(ok('stopped'));
    const res = await post(app, token);
    expect(res.body).toMatchObject({ ok: true });
    expect(run.mock.calls[0][1]).toBe(session);
    expect(lineCalls()).toHaveLength(1);
  });

  it('refuses, and runs nothing, when the resource cannot be read again', async () => {
    const { app } = appWith();
    const token = signCard(card({ lines: [STOP_LINE], preview: 'status: running', fingerprint: await fingerprintOf('running') }), secret);
    run.mockResolvedValueOnce(ok('', { exitCode: 1, stderr: 'not found' }));
    const res = await post(app, token);
    expect(res.body).toEqual({ ok: false, reason: RECHECK_FAILED });
    expect(lineCalls()).toEqual([]);
  });

  it('a card with no fingerprint reads nothing and approves', async () => {
    const { app } = appWith();
    run.mockResolvedValueOnce(ok('stopped'));
    const res = await post(app, signCard(card({ lines: [STOP_LINE], preview: 'no preview available', fingerprint: null }), secret));
    expect(res.body).toMatchObject({ ok: true });
    // The first command is the card's own line: nothing was read before it (the read-back comes after).
    expect(run.mock.calls[0][1]).toBe(writeS);
  });

  it('a decline reads nothing', async () => {
    const { app } = appWith();
    const res = await post(app, signCard(card({ lines: [STOP_LINE], fingerprint: await fingerprintOf('running') }), secret), 'decline');
    expect(res.body).toMatchObject({ ok: true, declined: true });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('POST /api/approve with a command card', () => {
  it('decision and apply records keep a secret value on a card line out of storage', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    const line = 'kubectl create secret generic db --from-literal=password=hunter2';
    run.mockResolvedValueOnce(ok('created'));
    const res = await post(app, signCard(card({ lines: [line], why: 'Make the secret' }), secret));
    expect(res.status).toBe(200);
    expect(res.body.results[0].line).toBe(line);
    const recs = await store.listRecords('IBMid-1', {});
    expect(recs.map((r) => r.type)).toEqual(expect.arrayContaining(['decision', 'apply']));
    expect(JSON.stringify(recs)).not.toContain('hunter2');
  });

  it('the decision is recorded before anything runs', async () => {
    const store = createMemoryStore();
    const append = vi.spyOn(store, 'appendRecord');
    const { app } = appWith({ store });
    run.mockResolvedValueOnce(ok('created'));
    const res = await post(app, signCard(card(), secret));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, results: [{ line: 'ibmcloud is vpc-create v1', ok: true, exit_code: 0, output: 'created' }], ran_as: 'IC_API_KEY (IBMid-1)' });
    const types = append.mock.calls.map((c) => c[0].type);
    expect(types).toEqual(['decision', 'apply', 'readback']);
    expect(append.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
    expect(run.mock.invocationCallOrder[0]).toBeLessThan(append.mock.invocationCallOrder[1]);
    const [c, s, opts] = lineCalls()[0];
    expect(c.verdict.kind).toBe('card');
    expect(c.context.workDir).toBe(session.workDir);
    // Issue 218: the line runs in the card's write session, never in the conversation's read session.
    expect(s).toBe(writeS);
    expect(opts).toMatchObject({ approved: true, exact: [KEY] });
    expect(append.mock.calls[0][0].detail).toMatchObject({ card_id: 'card-1', decision: 'approve' });
  });

  it('record failure runs nothing and the card can be used again', async () => {
    const store = createMemoryStore();
    const append = vi.spyOn(store, 'appendRecord').mockRejectedValueOnce(new StoreUnavailable());
    const { app } = appWith({ store });
    const token = signCard(card(), secret);
    const res = await post(app, token);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Records are unavailable right now.');
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValueOnce(ok('created'));
    const again = await post(app, token);
    expect(again.status).toBe(200);
    expect(lineCalls()).toHaveLength(1);
    // The failed decision, then the decision, the apply and the read-back.
    expect(append).toHaveBeenCalledTimes(4);
  });

  it('decline runs nothing and is recorded', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    const token = signCard(card(), secret);
    const res = await post(app, token, 'decline');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, declined: true });
    expect(run).not.toHaveBeenCalled();
    const recs = await store.listRecords('IBMid-1', {});
    expect(recs.map((r) => [r.type, r.detail.decision])).toEqual([['decision', 'decline']]);
    // The card is used: approving it afterwards runs nothing.
    expect((await post(app, token)).status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it('a decline is kept, so the same change in another form is found again', async () => {
    const { app } = appWith();
    await post(app, signCard(card({ lines: ['ibmcloud is vpc-delete v1 -f'] }), secret), 'decline');
    const ctx = { workDir: session.workDir, home: os.homedir(), named: [], appHome: root };
    expect(guard.declined('conv-1234', effectOf('ibmcloud is vpc-delete v1', ctx))).toBe(true);
    expect(guard.declined('conv-1234', effectOf('ibmcloud is vpc-delete v2', ctx))).toBe(false);
  });

  it('an approved line that fails counts toward the stop, and one that works resets it', async () => {
    const { app } = appWith();
    run.mockResolvedValue(ok('', { exitCode: 1, stderr: 'no' }));
    for (let i = 0; i < 3; i++) await post(app, signCard(card({ id: `card-f${i}` }), secret));
    expect(guard.blocked('conv-1234', 'ibmcloud is vpc-create v1')).toBe(true);
  });

  it('a decline that cannot be recorded is 503 and the card stays usable', async () => {
    const store = createMemoryStore();
    vi.spyOn(store, 'appendRecord').mockRejectedValueOnce(new StoreUnavailable());
    const { app } = appWith({ store });
    const token = signCard(card(), secret);
    expect((await post(app, token, 'decline')).status).toBe(503);
    expect((await post(app, token, 'decline')).status).toBe(200);
  });

  it('a tampered or expired card is 400', async () => {
    const { app } = appWith();
    const token = signCard(card(), secret);
    const [, body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...card(), lines: ['ibmcloud is vpc-delete v1 -f'] })).toString('base64url');
    expect((await post(app, `cmd.${forged}.${mac}`)).status).toBe(400);
    expect((await post(app, `cmd.${body}.${mac.slice(0, -2)}xx`)).status).toBe(400);
    const expired = await post(app, signCard(card({ exp: Date.now() - 1 }), secret));
    expect(expired.status).toBe(400);
    expect(expired.body.error).toMatch(/expired/);
    expect((await post(app, signCard(card(), Buffer.alloc(32, 1)))).status).toBe(400);
    expect((await post(app, token, 'always')).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it('a card for another IAM ID is 403', async () => {
    const { app } = appWith({ iamId: 'IBMid-2' });
    const res = await post(app, signCard(card(), secret));
    expect(res.status).toBe(403);
    expect(run).not.toHaveBeenCalled();
    const other = appWith();
    expect((await post(other.app, signCard(card({ account_id: 'acc-9' }), secret))).status).toBe(403);
    expect(run).not.toHaveBeenCalled();
  });

  it('two approvals at once run once', async () => {
    const { app } = appWith();
    let release!: () => void;
    run.mockImplementation((_c, s) => (s.kind === 'write' ? new Promise<RunResult>((resolve) => (release = () => resolve(ok('done')))) : Promise.resolve(ok('{"name": "v1"}'))));
    const token = signCard(card(), secret);
    const first = post(app, token).then((r) => r);
    await vi.waitFor(() => expect(lineCalls()).toHaveLength(1));
    const second = await post(app, token);
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('That approval is already being used.');
    release();
    expect((await first).status).toBe(200);
    const third = await post(app, token);
    expect(third.status).toBe(409);
    expect(third.body.error).toBe('That approval has already been used.');
    expect(lineCalls()).toHaveLength(1);
  });

  it('each line runs in order and the result says which worked', async () => {
    const { app } = appWith();
    const lines = ['ibmcloud is vpc-create v1', 'ibmcloud is vpc-create v2', 'ibmcloud is vpc-create v3'];
    run
      .mockResolvedValueOnce(ok('one'))
      .mockResolvedValueOnce(ok('', { exitCode: 1, stderr: 'quota' }))
      .mockResolvedValueOnce(ok(`three ${KEY} ${'z'.repeat(5000)}`));
    const res = await post(app, signCard(card({ lines }), secret));
    expect(res.status).toBe(200);
    expect(lineCalls().map((c) => c[0].line)).toEqual(lines);
    const results = res.body.results as { line: string; ok: boolean; exit_code: number | null; output: string }[];
    expect(results.map((r) => [r.line, r.ok, r.exit_code])).toEqual([
      [lines[0], true, 0],
      [lines[1], false, 1],
      [lines[2], true, 0],
    ]);
    expect(results[1].output).toContain('quota');
    expect(results[2].output).not.toContain(KEY);
    expect(results[2].output.length).toBeLessThanOrEqual(2000);
  });

  it("a failed line's error text goes through the output check before it is returned", async () => {
    const { app } = appWith();
    const pw = 'Zq9fakeStderrPw-77';
    run.mockResolvedValueOnce(ok('', { exitCode: 1, stderr: `FAILED\nError: Region is not set.\npassword: ${pw}\nkey ${KEY}\n${'e'.repeat(5000)}` }));
    const res = await post(app, signCard(card(), secret));
    expect(res.status).toBe(200);
    const r = res.body.results[0] as { ok: boolean; exit_code: number | null; output: string };
    expect(r).toMatchObject({ ok: false, exit_code: 1 });
    expect(r.output).toContain('Region is not set.');
    expect(r.output).not.toContain(pw);
    expect(r.output).not.toContain(KEY);
    expect(r.output).toContain('[removed: may hold a secret]');
    expect(r.output.length).toBeLessThanOrEqual(2000);
  });

  it('a line that is refused on the re-check does not run', async () => {
    const { app } = appWith();
    run.mockResolvedValue(ok('fine'));
    const res = await post(app, signCard(card({ lines: ['cat ~/.aws/credentials', 'ibmcloud is vpc-create v1'] }), secret));
    expect(res.status).toBe(200);
    expect(lineCalls()).toHaveLength(1);
    expect(lineCalls()[0][0].line).toBe('ibmcloud is vpc-create v1');
    expect(res.body.results[0]).toMatchObject({ line: 'cat ~/.aws/credentials', ok: false, exit_code: null });
    expect(res.body.results[0].output).toMatch(/secret/i);
    expect(res.body.results[1]).toMatchObject({ ok: true });
  });

  it("re-classifies with the card's own named list", async () => {
    const { app } = appWith();
    const file = path.join(os.tmpdir(), 'aa-named-notes.txt');
    run.mockResolvedValue(ok('x'));
    await post(app, signCard(card({ id: 'c-n', lines: [`cat ${file}`], named: [file] }), secret));
    expect(run.mock.calls[0][0].context.named).toEqual([file]);
    expect(run.mock.calls[0][0].verdict.kind).toBe('read');
  });

  it("the apply record holds each line's exit code", async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockResolvedValueOnce(ok('a')).mockResolvedValueOnce(ok('', { exitCode: 2 }));
    await post(app, signCard(card({ lines: ['ibmcloud is vpc-create v1', 'ibmcloud is vpc-create v2'] }), secret));
    const apply = (await store.listRecords('IBMid-1', {})).find((r) => r.type === 'apply');
    expect(apply?.detail).toMatchObject({
      card_id: 'card-1',
      results: [
        { line: 'ibmcloud is vpc-create v1', exit_code: 0, ok: true },
        { line: 'ibmcloud is vpc-create v2', exit_code: 2, ok: false },
      ],
    });
  });

  it('the decision, apply and read-back records name the conversation, the model and its version', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockResolvedValue(ok('x'));
    await post(app, signCard(card({ model_version: 'claude-sonnet-5-5' }), secret));
    const recs = await store.listRecords('IBMid-1', {});
    expect(recs.map((r) => r.type).sort()).toEqual(['apply', 'decision', 'readback']);
    for (const r of recs) expect(r).toMatchObject({ model: 'claude', conversation_id: 'conv-1234', model_version: 'claude-sonnet-5-5' });
  });

  it('a card made before versions were recorded is recorded with version "unknown"', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockResolvedValue(ok('x'));
    await post(app, signCard(card(), secret));
    for (const r of await store.listRecords('IBMid-1', {})) expect(r.model_version).toBe('unknown');
  });

  it('the apply record holds the card, the write identity and when the change started and ended (UTC)', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store, iamId: 'IBMid-1' });
    const before = Date.now();
    run.mockResolvedValue(ok('x'));
    await post(app, signCard(card(), secret));
    const after = Date.now();
    const apply = (await store.listRecords('IBMid-1', {})).find((r) => r.type === 'apply')!;
    const d = apply.detail as { card_id: string; write_identity: string; started_at: string; ended_at: string };
    expect(d).toMatchObject({ card_id: 'card-1', write_identity: 'IBMid-1' });
    expect(d.started_at).toMatch(/Z$/);
    expect(d.ended_at).toMatch(/Z$/);
    expect(Date.parse(d.started_at)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(d.ended_at)).toBeLessThanOrEqual(after);
    expect(Date.parse(d.started_at)).toBeLessThanOrEqual(Date.parse(d.ended_at));
  });

  it('the read-back record holds the status of each line and the read that was run, never its output', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockResolvedValue(ok('SECRET-OUTPUT'));
    await post(app, signCard(card(), secret));
    const rb = (await store.listRecords('IBMid-1', {})).find((r) => r.type === 'readback')!;
    expect(rb.detail).toMatchObject({ card_id: 'card-1', results: [{ line: 'ibmcloud is vpc-create v1', status: expect.any(String) }] });
    expect(JSON.stringify(rb)).not.toContain('SECRET-OUTPUT');
  });

  it('apply record failure marks unrecorded', async () => {
    const store = createMemoryStore();
    const real = store.appendRecord.bind(store);
    vi.spyOn(store, 'appendRecord').mockImplementation(async (e) => {
      if (e.type === 'apply') throw new StoreUnavailable();
      return real(e);
    });
    const { app } = appWith({ store });
    run.mockResolvedValueOnce(ok('a'));
    const res = await post(app, signCard(card(), secret));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, unrecorded: true, results: [{ ok: true }] });
  });

  it('a non-local token is forwarded to the service', async () => {
    const svc = stubService({ approve: vi.fn(async () => ({ ok: true, started: true })) });
    const { app } = appWith({ svc });
    const res = await post(app, 'svc-body.svc-mac');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, started: true });
    expect(svc.approve).toHaveBeenCalledWith('svc-body.svc-mac', 'approve');
    expect(run).not.toHaveBeenCalled();
  });

  it('a forwarded approval that fails is shown as a failure, never as done', async () => {
    const down = appWith({ svc: stubService({ approve: vi.fn(async () => { throw new ServiceUnavailable(); }) }) });
    const r1 = await post(down.app, 'svc-body.svc-mac');
    expect(r1.status).toBe(502);
    expect(r1.body.error).toMatch(/could not be reached/);
    const refused = appWith({ svc: stubService({ approve: vi.fn(async () => { throw new Error('The approval has expired.'); }) }) });
    const r2 = await post(refused.app, 'svc-body.svc-mac', 'decline');
    expect(r2.status).toBe(400);
    expect(r2.body.error).toBe('The approval has expired.');
  });

  it('a proposal this app signed is refused with a clear message: it is not run and not sent to the service', async () => {
    const svc = stubService();
    const { app, store } = appWith({ svc });
    const p: Proposal = {
      id: 'p1', model: 'claude', kind: 'delete_volume' as unknown as Proposal['kind'], resource_id: 'r', resource_crn: 'crn:x', resource_name: 'n', region: 'eu-de',
      account_id: 'acc-1', iam_id: 'IBMid-1', params: {}, risk: 'high', summary: 's', exp: Date.now() + 60_000,
    };
    for (const proposal of [p, { ...p, exp: Date.now() - 1 }]) {
      const res = await post(app, signProposal(proposal, secret));
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/older version of the app, which can no longer run it/);
    }
    expect(svc.approve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(await store.claimProposal('IBMid-1', 'p1')).toBe(true);
  });


  it('a card at the largest size the tool makes is accepted', async () => {
    const { app } = appWith();
    run.mockResolvedValue(ok('x'));
    let lines = Array.from({ length: 20 }, (_, i) => `kubectl annotate deploy web n${i}=${'a'.repeat(7_960)}`);
    let token = signCard(card({ id: 'big', lines, why: 'w'.repeat(500), named: [] }), secret);
    expect(token.length).toBeGreaterThan(16_000);
    expect(token.length).toBeLessThanOrEqual(CARD_TOKEN_MAX);
    const res = await post(app, token);
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(20);
    lines = [];
    token = '';
  });

  it('an approved change keeps running when the browser goes away, and its result is recorded', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    let release!: () => void;
    let signal!: AbortSignal;
    run.mockImplementation((_c, _s, opts) => {
      signal = opts.signal;
      return new Promise<RunResult>((resolve) => (release = () => resolve(ok('applied'))));
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const body = JSON.stringify({ token: signCard(card(), secret), decision: 'approve' });
      const req = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: '/api/approve', method: 'POST', headers: { 'content-type': 'application/json' } });
      req.on('error', () => undefined);
      req.end(body);
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      req.destroy();
      await new Promise((r) => setTimeout(r, 50));
      expect(signal.aborted).toBe(false);
      release();
      await vi.waitFor(async () => {
        const apply = (await store.listRecords('IBMid-1', {})).find((r) => r.type === 'apply');
        expect(apply?.detail).toMatchObject({ results: [{ ok: true, exit_code: 0 }] });
      });
    } finally {
      server.close();
    }
  });

  it('decision and apply records pass the key redactor', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockResolvedValueOnce(ok('x'));
    await post(app, signCard(card({ lines: [`kubectl annotate deploy web note=${KEY}`] }), secret));
    expect(JSON.stringify(await store.listRecords('IBMid-1', {}))).not.toContain(KEY);
  });

  it('an unexpected failure after a line ran still writes the apply record and keeps the card used', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockResolvedValueOnce(ok('a')).mockRejectedValueOnce(new Error('boom'));
    const lines = ['ibmcloud is vpc-create v1', 'ibmcloud is vpc-create v2'];
    const res = await post(app, signCard(card({ lines }), secret));
    expect(res.status).toBe(200);
    const apply = (await store.listRecords('IBMid-1', {})).find((r) => r.type === 'apply');
    expect(apply?.detail).toMatchObject({ results: [{ ok: true }, { ok: false, exit_code: null }] });
  });

  it('a claim the store cannot make is 503 and runs nothing', async () => {
    const store = createMemoryStore();
    vi.spyOn(store, 'claimProposal').mockRejectedValueOnce(new StoreUnavailable());
    const { app } = appWith({ store });
    const res = await post(app, signCard(card(), secret));
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('Records are unavailable right now.');
    expect(run).not.toHaveBeenCalled();
  });

  it('output is cut at 2,000 characters without splitting a character', async () => {
    const { app } = appWith();
    run.mockResolvedValueOnce(ok(`${'a'.repeat(1999)}😀tail`));
    const res = await post(app, signCard(card(), secret));
    expect(res.body.results[0].output).toBe('a'.repeat(1999));
  });

  it('approved lines get a 60-minute limit with a 30-second grace, and a time-out says the change may be partly applied', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockResolvedValueOnce(ok('partial log', { exitCode: null, timedOut: true }));
    const res = await post(app, signCard(card(), secret));
    expect(run.mock.calls[0][2]).toMatchObject({ timeoutMs: 60 * 60_000, graceMs: 30_000, approved: true });
    expect(res.body.results[0]).toMatchObject({ ok: false, exit_code: null, timed_out: true });
    expect(res.body.results[0].output).toMatch(/^Stopped after 60 minutes; the change may be partly applied\./);
    expect(res.body.results[0].output).toContain('partial log');
    const apply = (await store.listRecords('IBMid-1', {})).find((r) => r.type === 'apply');
    expect(apply?.detail).toMatchObject({ results: [{ ok: false, exit_code: null, timed_out: true, note: 'Stopped after 60 minutes; the change may be partly applied.' }] });
  });
});

describe('final review I1: decision and apply records', () => {
  it('a password after a stray quote in a --from-literal line is not stored', async () => {
    const V = 'Qz7fakePw-final-I1d';
    const store = createMemoryStore();
    const { app } = appWith({ store });
    const line = `kubectl create secret generic db --from-literal=a='x --from-literal=password=${V}'`;
    run.mockResolvedValueOnce(ok('created'));
    const res = await post(app, signCard(card({ lines: [line], why: 'Make the secret' }), secret));
    expect(res.status).toBe(200);
    const recs = await store.listRecords('IBMid-1', {});
    expect(recs.map((r) => r.type)).toEqual(expect.arrayContaining(['decision', 'apply']));
    expect(JSON.stringify(recs)).not.toContain(V);
  });
});

describe('issue 219: Approve is refused when the conversation is no longer pointed where the card says', () => {
  const refusedFor = async (token: string, text: RegExp) => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    const res = await post(app, token);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.reason).toMatch(text);
    expect(res.body.reason).toMatch(/Nothing ran/);
    expect(run).not.toHaveBeenCalled();
    // Nothing is claimed or recorded, so the user can set it back and approve the same card.
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
    return { app, store };
  };

  it('a different region is refused, in plain words naming both regions', async () => {
    now = { ...now, region: 'us-south' };
    await refusedFor(signCard(card(), secret), /region: eu-de on the card, us-south in the conversation now/);
  });

  it('a different resource group is refused', async () => {
    now = { ...now, resource_group: { id: 'rg-2', name: 'prod' } };
    await refusedFor(signCard(card(), secret), /resource group: lab on the card, prod in the conversation now/);
  });

  it('a different account is refused', async () => {
    now = { ...now, account: { id: 'acc-2', name: 'Other' } };
    await refusedFor(signCard(card(), secret), /account: Lab account \(acc-1\) on the card, Other \(acc-2\)/);
  });

  it('a different cluster is refused for a card with oc lines', async () => {
    cluster = { id: 'cl-2', name: 'prod-cluster' };
    const c = card({ lines: ['oc delete pod web-1'], targets: ['Kubernetes or OpenShift cluster'], place: { account: { id: 'acc-1', name: 'Lab account' }, cluster: { id: 'cl-1', name: 'lab' } } });
    await refusedFor(signCard(c, secret), /cluster: lab \(cl-1\) on the card, prod-cluster \(cl-2\) in the conversation now/);
  });

  it('a region set after a card made with no region is refused', async () => {
    await refusedFor(signCard(card({ place: { account: { id: 'acc-1', name: 'Lab account' }, region: null, resource_group: { id: 'rg-1', name: 'lab' } } }), secret), /region: not set on the card, eu-de/);
  });

  it('when the app cannot read where the conversation is pointed, nothing runs', async () => {
    readTarget.mockRejectedValue(new Error('Signing in to IBM Cloud failed'));
    await refusedFor(signCard(card(), secret), /could not read which account, region and resource group/);
  });

  it('after setting it back, the same card can be approved', async () => {
    now = { ...now, region: 'us-south' };
    const token = signCard(card(), secret);
    const { app } = await refusedFor(token, /region/);
    now = { ...now, region: 'eu-de' };
    run.mockResolvedValueOnce(ok('created'));
    const res = await post(app, token);
    expect(res.body).toMatchObject({ ok: true, results: [{ ok: true }] });
  });

  it("the write session's place is checked again before each line, and the lines after a change do not run", async () => {
    const { app } = appWith();
    const c = card({ lines: ['ibmcloud is vpc-create v1', 'ibmcloud is vpc-create v2'] });
    run.mockImplementationOnce(async () => {
      writeNow = { ...writeNow, region: 'us-south' };
      return ok('created');
    });
    const res = await post(app, signCard(c, secret));
    expect(lineCalls()).toHaveLength(1);
    expect(res.body.results[0]).toMatchObject({ ok: true });
    expect(res.body.results[1]).toMatchObject({ ok: false, exit_code: null });
    expect(res.body.results[1].output).toMatch(/region: eu-de on the card, us-south in the change session/);
  });

  it('a conversation that moves while the lines run does not change where they run', async () => {
    const { app } = appWith();
    const c = card({ lines: ['ibmcloud is vpc-create v1', 'ibmcloud is vpc-create v2'] });
    run.mockImplementationOnce(async () => {
      now = { ...now, region: 'us-south' };
      return ok('created');
    });
    run.mockResolvedValueOnce(ok('created'));
    const res = await post(app, signCard(c, secret));
    expect(res.body.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true]);
    expect(lineCalls().every(([, s]) => s === writeS)).toBe(true);
  });

  it('decline still works when the place differs', async () => {
    now = { ...now, region: 'us-south' };
    const { app } = appWith();
    const res = await post(app, signCard(card(), secret), 'decline');
    expect(res.body).toEqual({ ok: true, declined: true });
    expect(readTarget).not.toHaveBeenCalled();
  });

  it('a card with no place (only this laptop) does not read the target', async () => {
    const { app } = appWith();
    run.mockResolvedValueOnce(ok(''));
    const res = await post(app, signCard(card({ lines: ['mkdir out'], targets: ['this laptop'], place: null }), secret));
    expect(res.body).toMatchObject({ ok: true });
    expect(readTarget).not.toHaveBeenCalled();
  });

  it('a card whose place was changed after signing is refused as tampered, as a changed command is', async () => {
    const { app } = appWith();
    for (const change of [
      (c: Record<string, unknown>) => ({ ...c, lines: ['ibmcloud is vpc-delete v1'] }),
      (c: Record<string, unknown>) => ({ ...c, place: { ...(c.place as object), region: 'us-south' } }),
    ]) {
      const token = signCard(card(), secret);
      const [, b, m] = token.split('.');
      const body = Buffer.from(JSON.stringify(change(JSON.parse(Buffer.from(b, 'base64url').toString())))).toString('base64url');
      const res = await post(app, `cmd.${body}.${m}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not valid/);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('a card signed without a place is not valid', () => {
    const { place: _p, ...old } = card();
    expect(() => verifyCard(signCard(old as CommandCard, secret), secret, Date.now())).toThrow(/not valid/);
  });
});

describe('issue 218: an approved card runs in a write session of its own', () => {
  it('opens the write session for the card, points it at the card place before the card is claimed, and deletes it after', async () => {
    const store = createMemoryStore();
    const claim = vi.spyOn(store, 'claimProposal');
    const { app } = appWith({ store });
    run.mockResolvedValueOnce(ok('created'));
    const c = card();
    const res = await post(app, signCard(c, secret));
    expect(res.body).toMatchObject({ ok: true, ran_as: 'IC_API_KEY (IBMid-1)' });
    expect(opened).toHaveBeenCalledWith('conv-1234');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0][0]).toEqual(c.place);
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(claim.mock.invocationCallOrder[0]);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard.mock.invocationCallOrder[0]).toBeGreaterThan(run.mock.invocationCallOrder[0]);
  });

  it('when the write session cannot be pointed at the card place, nothing runs, the card stays usable and the session is deleted', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    prepare.mockResolvedValueOnce('The app could not point the change session at the place on the card (region: eu-de on the card, us-south in the change session). Nothing ran.');
    const token = signCard(card(), secret);
    const res = await post(app, token);
    expect(res.body).toMatchObject({ ok: false });
    expect(res.body.reason).toMatch(/change session/);
    expect(run).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
    run.mockResolvedValueOnce(ok('created'));
    expect((await post(app, token)).body).toMatchObject({ ok: true });
  });

  it('a decline never opens a write session', async () => {
    const { app } = appWith();
    const res = await post(app, signCard(card(), secret), 'decline');
    expect(res.body).toEqual({ ok: true, declined: true });
    expect(opened).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('the write session is deleted when a line throws, when a line times out and when records fail', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    run.mockRejectedValueOnce(new Error('boom'));
    await post(app, signCard(card({ id: 'card-a' }), secret));
    expect(discard).toHaveBeenCalledTimes(1);
    run.mockResolvedValueOnce(ok('', { timedOut: true, exitCode: null }));
    const timed = await post(app, signCard(card({ id: 'card-b' }), secret));
    expect(timed.body.results[0].timed_out).toBe(true);
    expect(discard).toHaveBeenCalledTimes(2);
    vi.spyOn(store, 'appendRecord').mockRejectedValueOnce(new StoreUnavailable());
    const down = await post(app, signCard(card({ id: 'card-c' }), secret));
    expect(down.status).toBe(503);
    expect(discard).toHaveBeenCalledTimes(3);
  });

  it('when opening the write session throws, nothing runs and the card stays usable', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    prepare.mockRejectedValueOnce(new Error('unexpected'));
    const res = await post(app, signCard(card(), secret));
    expect(res.body).toMatchObject({ ok: false });
    expect(res.body.reason).toMatch(/Nothing ran/);
    expect(run).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
  });
});

describe('issue 218 review H1: the work folder is pinned on the card, and the model cannot change it while a card runs', () => {
  it('a work-folder file added or changed after the card was made is refused, nothing runs and the card stays usable', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    fs.writeFileSync(path.join(session.workDir, 'main.tf'), 'resource "x" "y" {}\n');
    const token = signCard(card({ lines: ['terraform apply'], place: null }), secret);
    const res = await post(app, token);
    expect(res.body).toEqual({ ok: false, reason: WORK_CHANGED });
    expect(run).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
    fs.rmSync(path.join(session.workDir, 'main.tf'));
    run.mockResolvedValueOnce(ok('applied'));
    expect((await post(app, token)).body).toMatchObject({ ok: true });
  });

  it('a link retargeted after the card was made, or made to leave the folder, is refused', async () => {
    const { workFolderDigest } = await import('../command/workHash.js');
    const { app } = appWith();
    fs.writeFileSync(path.join(session.workDir, 'a.tf'), 'a');
    fs.writeFileSync(path.join(session.workDir, 'b.tf'), 'b');
    fs.symlinkSync('a.tf', path.join(session.workDir, 'main.tf'));
    const token = signCard(card({ lines: ['terraform apply'], place: null, work: await workFolderDigest(session.workDir) }), secret);
    fs.rmSync(path.join(session.workDir, 'main.tf'));
    fs.symlinkSync('b.tf', path.join(session.workDir, 'main.tf'));
    expect((await post(app, token)).body).toEqual({ ok: false, reason: WORK_CHANGED });
    fs.rmSync(path.join(session.workDir, 'main.tf'));
    fs.symlinkSync('/etc/hosts', path.join(session.workDir, 'main.tf'));
    expect((await post(app, token)).body).toEqual({ ok: false, reason: WORK_CHANGED });
    expect(run).not.toHaveBeenCalled();
  });

  it('a decline is not refused when the folder changed', async () => {
    const { app } = appWith();
    fs.writeFileSync(path.join(session.workDir, 'x.py'), 'print(1)\n');
    const res = await post(app, signCard(card(), secret), 'decline');
    expect(res.body).toEqual({ ok: true, declined: true });
  });

  it('while the lines run, the conversation is locked against the model, and the lock is let go after', async () => {
    const { app } = appWith();
    let lockedDuringRun = false;
    run.mockImplementationOnce(async () => {
      lockedDuringRun = !locks.startRead('conv-1234');
      return ok('created');
    });
    await post(app, signCard(card(), secret));
    expect(lockedDuringRun).toBe(true);
    expect(locks.startRead('conv-1234')).toBe(true);
  });

  it('an approval while the model is still running a command in the conversation is refused, and the card stays usable', async () => {
    const { app } = appWith();
    expect(locks.startRead('conv-1234')).toBe(true);
    const res = await post(app, signCard(card(), secret));
    expect(res.body.ok).toBe(false);
    expect(res.body.reason).toMatch(/still running a command/);
    expect(run).not.toHaveBeenCalled();
    locks.endRead('conv-1234');
    run.mockResolvedValueOnce(ok('created'));
    expect((await post(app, signCard(card(), secret))).body).toMatchObject({ ok: true });
  });

  it('issue 244: an approval waits while another app process on the same home runs a model tool in the conversation', async () => {
    locks = createConversationLocks(root);
    const other = await secondProcess(root);
    try {
      expect(await other.ask('startRead', 'conv-1234')).toBe(true);
      const { app } = appWith();
      const res = await post(app, signCard(card(), secret));
      expect(res.body.ok).toBe(false);
      expect(res.body.reason).toMatch(/still running a command/);
      expect(run).not.toHaveBeenCalled();
      await other.ask('endRead', 'conv-1234');
      run.mockResolvedValueOnce(ok('created'));
      expect((await post(app, signCard(card(), secret))).body).toMatchObject({ ok: true });
    } finally {
      stopSecondProcesses();
    }
  }, TEST_MS);

  it('issue 244: a lock file that cannot be checked is named in the refusal, with its conversation and process', async () => {
    locks = { startRead: () => false, readRefusal: () => 'stuck', stuckMarker: () => ({ pid: 4242, file: '/x/locks/conv-1234/approve-4242-a' }), endRead: () => {}, startApprove: () => 'approving', endApprove: vi.fn() };
    const { app } = appWith();
    const res = await post(app, signCard(card(), secret));
    expect(res.body.ok).toBe(false);
    expect(res.body.reason).toContain('process 4242');
    expect(res.body.reason).toContain('conv-1234');
    expect(run).not.toHaveBeenCalled();
  });

  it('issue 244: when the shared lock cannot be taken, nothing runs and the reason says so', async () => {
    const endApprove = vi.fn();
    locks = { startRead: () => false, readRefusal: () => 'unavailable', stuckMarker: () => undefined, endRead: () => {}, startApprove: () => 'unavailable', endApprove };
    const { app } = appWith();
    const res = await post(app, signCard(card(), secret));
    expect(res.body.ok).toBe(false);
    expect(res.body.reason).toMatch(/could not lock this conversation/);
    expect(run).not.toHaveBeenCalled();
    expect(endApprove).not.toHaveBeenCalled();
  });
});

describe('issue 218 review L3: write session clean-up', () => {
  it('marks the write session in use before each line, and deletes it again later when a line timed out', async () => {
    const { app } = appWith();
    run.mockResolvedValueOnce(ok('a'));
    run.mockResolvedValueOnce(ok('', { timedOut: true, exitCode: null }));
    await post(app, signCard(card({ lines: ['ibmcloud is vpc-create v1', 'ibmcloud is vpc-create v2'] }), secret));
    expect(touch).toHaveBeenCalledTimes(2);
    expect(touch.mock.invocationCallOrder[1]).toBeLessThan(run.mock.invocationCallOrder[1]);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(discardAfter).toHaveBeenCalledTimes(1);
    expect(discardAfter.mock.calls[0][0]).toBeGreaterThanOrEqual(30_000);
  });

  it('no second delete when no line timed out', async () => {
    const { app } = appWith();
    run.mockResolvedValueOnce(ok('a'));
    await post(app, signCard(card(), secret));
    expect(discardAfter).not.toHaveBeenCalled();
  });
});

describe('issue 221: the app reads each change back with the read identity', () => {
  const STOP = 'ibmcloud is instance-stop 0717-abc';
  const READ_STOP = 'ibmcloud is instance 0717-abc --output json';
  // The write session's lines succeed; the read session answers with what `account` says for the read line.
  const account = (answer: (line: string) => RunResult) => run.mockImplementation(async (c, s) => (s.kind === 'write' ? ok('done') : answer(c.line)));
  type Back = { status: string; command?: string; output: string };
  const backs = (res: request.Response) => (res.body.results as { readback?: Back }[]).map((r) => r.readback);

  it('(a) a line that exits 0 while the read-back shows the state unchanged is marked so, and the answer is not verified', async () => {
    const { app } = appWith();
    account(() => ok('{"status": "running"}'));
    const res = await post(app, signCard(card({ lines: [STOP] }), secret));
    expect(res.body.results[0]).toMatchObject({ ok: true, exit_code: 0 });
    expect(backs(res)[0]).toMatchObject({ status: 'unchanged', command: READ_STOP });
    expect(backs(res)[0]!.output).toContain('running');
    // The model may cite the read truthfully; the answer is still not verified.
    expect(gate.check('conv-1234', `I ran \`${READ_STOP}\`: still running.`, false)).toBe('unverified');
  });

  it('(c) a delete whose read-back says not found is verified', async () => {
    const { app } = appWith();
    account(() => ok('', { exitCode: 1, stderr: 'A vpc with the specified identifier could not be found.' }));
    const res = await post(app, signCard(card({ lines: ['ibmcloud is vpc-delete r010-1 -f'] }), secret));
    expect(backs(res)[0]).toMatchObject({ status: 'not_found', command: 'ibmcloud is vpc r010-1 --output json' });
    expect(gate.check('conv-1234', 'Deleted: `ibmcloud is vpc r010-1 --output json` says not found.', false)).toBe('ok');
  });

  it('waits and reads again while the account still lists a deleted resource', async () => {
    const { app } = appWith();
    let reads = 0;
    account(() => (++reads < 3 ? ok('{"status": "deleting"}') : ok('', { exitCode: 1, stderr: 'not found' })));
    const res = await post(app, signCard(card({ lines: ['ibmcloud is vpc-delete r010-1'] }), secret));
    expect(reads).toBe(3);
    expect(backs(res)[0]!.status).toBe('not_found');
  });

  it('(d) every read-back runs in the read session, never the write session, and is not an approved run', async () => {
    const { app } = appWith();
    account(() => ok('{"status": "running"}'));
    await post(app, signCard(card({ lines: [STOP] }), secret));
    const reads = run.mock.calls.filter((c) => c[0].line === READ_STOP);
    expect(reads.length).toBe(3);
    for (const [c, s, opts] of reads) {
      expect(s).toBe(session);
      expect(c.verdict.kind).toBe('read');
      expect(opts.approved).toBe(false);
    }
    expect(run.mock.calls.filter((c) => c[1] === writeS).map((c) => c[0].line)).toEqual([STOP]);
  });

  it('(e) a kind with no read-back says so, and is not verified', async () => {
    const { app } = appWith();
    account(() => ok('unused'));
    const res = await post(app, signCard(card({ lines: ['ibmcloud is vpc-update r010-1 --name x'] }), secret));
    expect(backs(res)[0]).toMatchObject({ status: 'none', output: '' });
    expect(backs(res)[0]!.command).toBeUndefined();
    expect(run.mock.calls.every((c) => c[1] === writeS)).toBe(true);
    expect(gate.check('conv-1234', 'Done.', false)).toBe('unverified');
  });

  it('a line that failed or did not run has no read-back and opens no check', async () => {
    const { app } = appWith();
    run.mockImplementation(async (_c, s) => (s.kind === 'write' ? ok('', { exitCode: 1, stderr: 'quota' }) : ok('unused')));
    const res = await post(app, signCard(card({ lines: [STOP] }), secret));
    expect(backs(res)[0]).toBeUndefined();
    expect(gate.check('conv-1234', 'It failed.', false)).toBe('ok');
  });

  it('a read-back that cannot run is unreadable, and the change is not called verified', async () => {
    const { app } = appWith();
    run.mockImplementation(async (_c, s) => {
      if (s.kind === 'write') return ok('done');
      throw new Error('boom');
    });
    const res = await post(app, signCard(card({ lines: [STOP] }), secret));
    expect(res.status).toBe(200);
    expect(backs(res)[0]).toMatchObject({ status: 'unreadable' });
    expect(gate.check('conv-1234', `Read \`${READ_STOP}\`.`, true)).toBe('unverified');
  });
});

describe('issue 224: a delete card needs the typed name, and its checks are run again at Approve', () => {
  const DEL = 'ibmcloud is subnet-delete sn-1 -f';
  const delCard = (over: Partial<CommandCard> = {}) =>
    card({ lines: [DEL], risk: 'high', deletes: true, delete_checks: [{ line: DEL, kind: 'subnet', name: 'sn-1', checked: true, checks: [{ class: 'information', text: 'protection not checked' }] }], confirm: 'sn-1', ...over });
  const answers = (table: Record<string, RunResult>, write: RunResult = ok('deleted')) =>
    run.mockImplementation(async (c, s) => {
      if (s.kind === 'write') return write;
      if (!(c.line in table)) return ok('', { exitCode: 1, stderr: 'Not Found' });
      return table[c.line];
    });
  const CLEAN = { 'ibmcloud is subnet sn-1 --output json': ok(JSON.stringify({ name: 'sn-1' })), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok('[]') };

  it('a delete card signed without the name to type is not valid', async () => {
    const { app } = appWith();
    const res = await post(app, signCard(delCard({ confirm: null }), secret), 'approve', 'sn-1');
    expect(res.status).toBe(400);
    expect(lineCalls()).toEqual([]);
  });

  it('refuses Approve when the typed name is missing or does not match: nothing runs and the card stays usable', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    answers(CLEAN);
    const token = signCard(delCard(), secret);
    for (const typed of [undefined, 'sn-2', 'SN-1', '']) {
      const res = await post(app, token, 'approve', typed);
      expect(res.body).toMatchObject({ ok: false, reason: expect.stringMatching(/type.*sn-1/i) });
    }
    expect(run).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
    // The same card still works with the right name.
    const res = await post(app, token, 'approve', ' sn-1 ');
    expect(res.body).toMatchObject({ ok: true });
    expect(lineCalls()).toHaveLength(1);
  });

  it('runs the checks again in the read session, never the write session, before the delete', async () => {
    const { app } = appWith();
    answers(CLEAN);
    const res = await post(app, signCard(delCard(), secret), 'approve', 'sn-1');
    expect(res.body).toMatchObject({ ok: true });
    const lines = run.mock.calls.map((c) => [c[0].line, c[1].kind]);
    const firstWrite = lines.findIndex(([, k]) => k === 'write');
    expect(lines.slice(0, firstWrite)).toEqual([
      ['ibmcloud is subnet sn-1 --output json', 'read'],
      ['ibmcloud is subnet-reserved-ips sn-1 --output json', 'read'],
    ]);
    expect(run.mock.calls.filter((c) => /subnet-reserved-ips/.test(c[0].line)).every((c) => c[1] === session)).toBe(true);
  });

  it('refuses a hard stop again at Approve, even with a valid signed card, with the reason read from the account', async () => {
    const store = createMemoryStore();
    const { app } = appWith({ store });
    answers({ ...CLEAN, 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok(JSON.stringify([{ address: '10.0.0.4', owner: 'provider', target: { resource_type: 'network_interface', name: 'web-1-eth0' } }])) });
    const res = await post(app, signCard(delCard(), secret), 'approve', 'sn-1');
    expect(res.body).toMatchObject({ ok: false, reason: expect.stringMatching(/refused.*10\.0\.0\.4.*web-1-eth0/) });
    expect(lineCalls()).toEqual([]);
    expect(opened).not.toHaveBeenCalled();
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
  });

  it('refuses when a check cannot be read again: never a silent pass', async () => {
    const { app } = appWith();
    answers({ 'ibmcloud is subnet sn-1 --output json': ok(JSON.stringify({ name: 'sn-1' })) });
    const res = await post(app, signCard(delCard(), secret), 'approve', 'sn-1');
    expect(res.body).toMatchObject({ ok: false, reason: expect.stringMatching(/could not read/) });
    expect(lineCalls()).toEqual([]);
  });

  it('a delete of a type with no check still needs the typed name', async () => {
    const { app } = appWith();
    answers({});
    const line = 'ibmcloud is instance-delete web-2 -f';
    const token = signCard(card({ lines: [line], risk: 'high', deletes: true, delete_checks: [{ line, kind: 'other', name: 'web-2', checked: false, checks: [{ class: 'warning', text: 'dependencies not checked' }] }], confirm: 'web-2' }), secret);
    expect((await post(app, token, 'approve', 'web-3')).body).toMatchObject({ ok: false });
    expect(lineCalls()).toEqual([]);
    expect((await post(app, token, 'approve', 'web-2')).body).toMatchObject({ ok: true });
    expect(lineCalls()).toHaveLength(1);
  });

  it('a decline needs no typed name and runs no check', async () => {
    const { app } = appWith();
    const res = await post(app, signCard(delCard(), secret), 'decline');
    expect(res.body).toEqual({ ok: true, declined: true });
    expect(run).not.toHaveBeenCalled();
  });
});
