import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { verifyCard } from '../command/card.js';
import type { CliSession } from '../command/cliSession.js';
import { runClassified, type RunResult } from '../command/runner.js';
import type { IbmClient } from '../ibm/client.js';
import { localTools } from '../local/app.js';
import { claudeChat } from '../model/claude.js';
import { promptFor } from '../model/systemPrompt.js';
import { loadSkills } from '../skills/load.js';
import { stubService } from './service-stub.js';
import { createConversationLocks, LOCKS } from '../command/conversationLock.js';
import { secondProcess, stopSecondProcesses, TEST_MS } from './lock-holder.js';
import type { SSEEvent } from '../model/sse-types.js';
import { sharedTools, type ChatDeps } from '../routes/chat.js';
import { createMemoryStore } from '../store/memory.js';
import { createCorpusReads } from '../tools/remote.js';
import { createRanReads, runCommandTool } from '../tools/runCommand.js';
import type { ReadTool } from '../tools/types.js';
import { SEC_ITEMS } from '../deploy/design.js';

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);
const ok = (stdout: string): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false, removed: [] });
// readTarget and pinnedCluster: where the conversation is pointed, which a card pins (issue 219).
const session = {
  workDir: '/tmp/aa-wire/work', appHome: '/tmp/aa-wire', sessionHome: '/tmp/aa-wire/s',
  readTarget: async () => ({ account: { id: 'acc-1', name: 'Lab' }, region: 'eu-de', resource_group: null }),
  pinnedCluster: () => undefined,
} as unknown as CliSession;
const KEY = 'fake-user-key-0123456789';

beforeEach(() => run.mockReset());

describe('localTools', () => {
  it('puts run_command first and gives it the local session, the IAM token function and the keys', async () => {
    const sessionFor = vi.fn(() => session);
    const iamToken = async () => 'fake-iam-token';
    const chat = { runAudit: vi.fn(), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() } as unknown as ChatDeps;
    const tools = localTools(chat, { conversationId: 'conv-wire-1', history: [], message: 'list vpcs' }, { session: sessionFor, exact: [KEY], iamToken, svc: stubService(), locks: createConversationLocks() });
    expect(tools[0].name).toBe('run_command');
    expect(tools.length).toBeGreaterThan(1);
    run.mockResolvedValue(ok(`vpc-1 ${KEY}`));
    const ctx = { client: {}, apiKey: '', signal: new AbortController().signal, emit: () => {}, conversationId: 'conv-wire-1' } as never;
    const r = await tools[0].run(ctx, { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(sessionFor).toHaveBeenCalledWith('conv-wire-1');
    const [, s, opts] = run.mock.calls[0];
    expect(s).toBe(session);
    expect(opts.exact).toEqual([KEY]);
    expect(opts.iamToken).toBe(iamToken);
    expect(JSON.stringify(r.data)).not.toContain(KEY);
  });
});

describe('localTools named files', () => {
  it('only the user\'s own words name a file: a tool result and an approval note do not', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-wire-named-'));
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-wire-app-'));
    try {
      const file = path.join(outside, 'inventory.csv');
      fs.writeFileSync(file, 'a,b\n');
      const sess = { workDir: path.join(appHome, 'work', 'c'), appHome, sessionHome: path.join(appHome, 's') } as unknown as CliSession;
      const chat = { runAudit: vi.fn(), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() } as unknown as ChatDeps;
      const history = [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: file }] },
        { role: 'user', content: `Approval result from the app: wrote ${file}` },
      ];
      const cmd = { session: () => sess, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks() };
      const events: SSEEvent[] = [];
      const ctx = { client: {}, apiKey: '', signal: new AbortController().signal, emit: (e: SSEEvent) => events.push(e), conversationId: 'conv-wire-3',
        changes: { identity: async () => ({ iamId: 'IBMid-1', accountId: 'acc-1' }), store: createMemoryStore(), secret: randomBytes(32), model: 'claude' } } as never;
      const input = { commands: [`cat ${file}`], why: 'read it' };

      const unnamed = localTools(chat, { conversationId: 'conv-wire-3', history: history as never, message: 'show me the inventory' }, cmd);
      const r1 = await unnamed[0].run(ctx, input);
      expect(run).not.toHaveBeenCalled();
      expect((r1.data as { status?: string }).status).not.toBe(undefined);

      run.mockResolvedValue(ok('a,b'));
      const named = localTools(chat, { conversationId: 'conv-wire-3', history: history as never, message: `show me ${file}` }, cmd);
      const r2 = await named[0].run(ctx, input);
      expect(run).toHaveBeenCalledTimes(1);
      expect((r2.data as { results: { output: string }[] }).results[0].output).toBe('a,b');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(appHome, { recursive: true, force: true });
    }
  });
});

describe('stopping at the step limit', () => {
  it('a card issued at step 50 stays pending: it is sent, signed, and nothing runs', async () => {
    const secret = randomBytes(32);
    const store = createMemoryStore();
    const rc = runCommandTool({ session: () => session, named: () => [], iamToken: async () => 't', exact: [KEY] });
    const list: ReadTool = { name: 'list_vpcs', description: 'x', input: z.object({}), run: async () => ({ data: [], unchecked: [], calls: [] }) };
    const block = (i: number) =>
      i < 49
        ? { type: 'tool_use', id: `t${i}`, name: 'list_vpcs', input: {} }
        : { type: 'tool_use', id: `t${i}`, name: 'run_command', input: { commands: ['ibmcloud is vpc-delete vpc-1 -f'], why: 'remove it' } };
    let i = 0;
    const client = {
      beta: { messages: { stream: () => ({ on() { return this; }, finalMessage: async () => ({ id: 'm', type: 'message', role: 'assistant', model: 'x', content: [block(i++)], stop_reason: 'tool_use', usage: { input_tokens: 0, output_tokens: 0 } }) }) } },
    } as unknown as Anthropic;
    const events: SSEEvent[] = [];
    for await (const e of claudeChat({
      modelKey: 'fake-model-key', ibmKey: 'fake-ibm-key', ibm: {} as IbmClient, tools: [list, rc], history: [], userMessage: 'delete it',
      signal: new AbortController().signal, makeClient: () => client, conversationId: 'conv-wire-2',
      changes: { identity: async () => ({ iamId: 'IBMid-1', accountId: 'acc-1' }), store, secret, model: 'claude' },
    })) events.push(e);
    const cards = events.filter((e) => e.event === 'command_card');
    expect(cards).toHaveLength(1);
    const data = (cards[0] as Extract<SSEEvent, { event: 'command_card' }>).data;
    expect(verifyCard(data.token, secret, Date.now()).id).toBe(data.card.id);
    expect(events.find((e) => e.event === 'error')).toMatchObject({ data: { message: expect.stringMatching(/^Stopped after 50 steps/) } });
    // Only the card's preview ran (issue 223), as a read; the delete itself did not.
    expect(run.mock.calls.map((c) => [c[0].line, c[0].verdict.kind, c[2].approved])).toEqual([['ibmcloud is vpc vpc-1 --output json', 'read', false]]);
  });
});

describe('the prompt follows the real tool lists', () => {
  const chat = { runAudit: vi.fn(), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() } as unknown as ChatDeps;
  const shipped = loadSkills(path.resolve(__dirname, '../../../skills'));

  it('gives the laptop list the command rules and skills, and the service list neither', () => {
    expect(shipped.length).toBeGreaterThan(0);
    const laptop = promptFor({
      skills: shipped,
      tools: localTools(chat, { conversationId: 'c', history: [], message: 'x' }, { session: (() => session) as never, exact: [], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks() }),
    });
    expect(laptop).toContain('run_command takes one command line');
    expect(laptop).toContain(shipped[0].name);
    const service = promptFor({ skills: shipped, tools: sharedTools(chat) });
    expect(service).not.toContain('run_command takes one command line');
    expect(service).not.toContain(shipped[0].name);
  });
});

describe('the design tool and the reads of earlier questions (Task 22)', () => {
  it('a read run in one question grounds a cost in a later question of the same conversation, and not in another', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-wire-design-'));
    try {
      const sess = (id: string) => ({ workDir: path.join(root, 'work', id), appHome: root, sessionHome: path.join(root, 's', id) }) as unknown as CliSession;
      const chat = { runAudit: vi.fn(), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() } as unknown as ChatDeps;
      const stores = { ran: createRanReads(), reads: createCorpusReads() };
      const build = (id: string) => localTools(chat, { conversationId: id, history: [], message: 'q' }, { session: sess, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks(), ...stores });
      const ctx = (id: string) => ({ client: {}, apiKey: '', signal: new AbortController().signal, emit: () => {}, conversationId: id }) as never;
      run.mockResolvedValue(ok('[{"price":3.5}]'));
      const LINE = 'ibmcloud is vpcs --output json';
      await build('conv-aaaa').find((t) => t.name === 'run_command')!.run(ctx('conv-aaaa'), { commands: [LINE], why: 'cost' });
      const design = {
        intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'],
        security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'added', note: 'n', adr: 'ADR-1' })),
      };
      const adrs = [{ number: 'ADR-1', title: 'A VPC', parts: ['a'], chosen: 'One VPC', why: 'Simple', alternatives: [{ option: 'Two VPCs', reason: 'Costs more' }], trade_off: 'One failure domain', risks: [], basis: "the assistant's judgement", status: 'proposed' }];
      const sizing = [{ assumption: 'One VPC', part: 'a', value: '1', basis: 'assumption, not measured', why: 'Enough', adr: 'ADR-1' }];
      const input = { title: 'T', design, adrs, sizing, parts: [{ name: 'a', kind: 'vpc', count: 1, role: 'The network.' }], costs: [{ item: 'a', part: 'a', unit_price_usd: 3.5, price_field: 'price', period: 'month', command: LINE }], caveats: [], tested: [] };
      const mine = await build('conv-aaaa').find((t) => t.name === 'write_design_document')!.run(ctx('conv-aaaa'), input);
      expect((mine.data as { status: string }).status).toBe('written');
      const other = await build('conv-bbbb').find((t) => t.name === 'write_design_document')!.run(ctx('conv-bbbb'), input);
      expect((other.data as { status: string }).status).toBe('refused');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('query_audit and the audit of earlier questions (Task 23)', () => {
  it('an audit run in one question is queried in a later question of the same conversation, and not in another', async () => {
    const result = { account_id: 'acc1', generated_at: '', inventory: [{ name: 'vpc-a', resource_group: 'prod' }], relationships: [], dangling: [], unchecked: [] };
    const chat = { runAudit: vi.fn(async () => result), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() } as unknown as ChatDeps;
    const audits = new Map();
    const build = (id: string) => localTools(chat, { conversationId: id, history: [], message: 'q' }, { session: (() => session) as never, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks(), audits });
    const ctx = (id: string) => ({ client: {}, apiKey: '', signal: new AbortController().signal, emit: () => {}, conversationId: id }) as never;
    await build('conv-aaaa').find((t) => t.name === 'run_account_audit')!.run(ctx('conv-aaaa'), {}).catch(() => undefined);
    const q = (id: string) => build(id).find((t) => t.name === 'query_audit')!.run(ctx(id), { section: 'inventory', filters: [{ field: 'resource_group', op: 'eq', value: 'prod' }] });
    expect((await q('conv-aaaa')).count).toBe(1);
    expect((await q('conv-bbbb')).count).toBe(0);
    expect(JSON.stringify((await q('conv-bbbb')).data)).toContain('run_account_audit');
  });
});

describe('issue 244: model tools and a card in another app process on the same home', () => {
  const homes: string[] = [];
  afterEach(() => {
    stopSecondProcesses();
    for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
  });
  const newHome = () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-wire-locks-'));
    homes.push(h);
    return h;
  };
  const chat = () => ({ runAudit: vi.fn(), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() }) as unknown as ChatDeps;
  const ctx = (id: string) => ({ client: {}, apiKey: '', signal: new AbortController().signal, emit: () => {}, conversationId: id }) as never;

  it('while another process runs a card in the conversation, run_command is refused and nothing runs', async () => {
    const home = newHome();
    const other = await secondProcess(home);
    expect(await other.ask('startApprove', 'conv-x-1')).toBe('ok');
    const tools = localTools(chat(), { conversationId: 'conv-x-1', history: [], message: 'q' }, { session: () => session, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks(home) });
    const r = await tools[0].run(ctx('conv-x-1'), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(r.data)).toMatch(/approved card is running/);
    await other.ask('endApprove', 'conv-x-1');
    run.mockResolvedValue(ok('vpc-1'));
    await tools[0].run(ctx('conv-x-1'), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(run).toHaveBeenCalledTimes(1);
  }, TEST_MS);

  it('when the lock folder is unsafe, run_command is refused with a reason that names the lock, not a card', async () => {
    const home = newHome();
    fs.symlinkSync(newHome(), path.join(home, LOCKS));
    const tools = localTools(chat(), { conversationId: 'conv-x-2', history: [], message: 'q' }, { session: () => session, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks(home) });
    const r = await tools[0].run(ctx('conv-x-2'), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(r.data)).toMatch(/could not lock this conversation/);
    expect(JSON.stringify(r.data)).not.toMatch(/approved card/);
  });

  it('a question with no valid conversation is refused as such, not as a folder problem', async () => {
    const tools = localTools(chat(), { conversationId: '', history: [], message: 'q' }, { session: () => session, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks(newHome()) });
    const r = await tools[0].run(ctx(''), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(r.data)).toMatch(/no valid conversation/);
    expect(JSON.stringify(r.data)).not.toMatch(/folder belongs/);
  });

  it('a lock file that cannot be checked is named, with its conversation and process, in the refusal', async () => {
    const home = newHome();
    const dir = path.join(home, LOCKS, 'conv-x-3');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `approve-${process.pid}-${'e'.repeat(32)}`), '', { mode: 0o600 });
    const tools = localTools(chat(), { conversationId: 'conv-x-3', history: [], message: 'q' }, { session: () => session, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks(home) });
    const r = await tools[0].run(ctx('conv-x-3'), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(r.data)).toContain(`process ${process.pid}`);
    expect(JSON.stringify(r.data)).toContain('conv-x-3');
  });
});

describe('issue 218 review H1: model tools wait while a card runs', () => {
  it('every local tool is refused in a conversation whose card is being checked or run, and runs again after', async () => {
    const locks = createConversationLocks();
    const chat = { runAudit: vi.fn(), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() } as unknown as ChatDeps;
    const tools = localTools(chat, { conversationId: 'conv-lock-1', history: [], message: 'q' }, { session: () => session, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks });
    const ctx = { client: {}, apiKey: '', signal: new AbortController().signal, emit: () => {}, conversationId: 'conv-lock-1' } as never;
    expect(locks.startApprove('conv-lock-1')).toBe('ok');
    const r = await tools[0].run(ctx, { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(r.data)).toMatch(/approved card is running/);
    locks.endApprove('conv-lock-1');
    run.mockResolvedValue(ok('vpc-1'));
    await tools[0].run(ctx, { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(run).toHaveBeenCalledTimes(1);
    // While a tool runs, an approval in that conversation waits.
    run.mockImplementationOnce(async () => {
      expect(locks.startApprove('conv-lock-1')).toBe('reading');
      return ok('x');
    });
    await tools[0].run(ctx, { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(locks.startApprove('conv-lock-1')).toBe('ok');
  });
});

describe('issue 228: localTools marks which linked skills and entries the conversation read', () => {
  it('a card made after read_skill and read_corpus_entry marks those links read, and the rest unread', async () => {
    const appHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-wire-links-'));
    try {
      const sess = { workDir: path.join(appHome, 'work', 'c'), appHome, sessionHome: path.join(appHome, 's'), readTarget: session.readTarget, pinnedCluster: () => undefined } as unknown as CliSession;
      fs.mkdirSync(sess.workDir, { recursive: true });
      const reads = createCorpusReads();
      const chat = { runAudit: vi.fn(), runTidy: vi.fn(), corpus: {}, store: createMemoryStore() } as unknown as ChatDeps;
      const tools = localTools(chat, { conversationId: 'conv-links', history: [], message: 'make a vpc' }, { session: () => sess, exact: [KEY], iamToken: async () => 't', svc: stubService(), locks: createConversationLocks(), reads });
      const events: SSEEvent[] = [];
      const ctx = { client: {}, apiKey: '', signal: new AbortController().signal, emit: (e: SSEEvent) => events.push(e), conversationId: 'conv-links',
        changes: { identity: async () => ({ iamId: 'IBMid-1', accountId: 'acc-1' }), store: createMemoryStore(), secret: randomBytes(32), model: 'claude' } } as never;
      await tools.find((t) => t.name === 'read_skill')!.run(ctx, { name: 'ibm-cloud-vpc' });
      reads.note('conv-links', 'kb:vpc-network:vpc-cli-catches');
      await tools[0].run(ctx, { commands: ['ibmcloud is vpc-create v1'], why: 'x' });
      const card = (events.find((e) => e.event === 'command_card') as Extract<SSEEvent, { event: 'command_card' }>).data.card;
      expect(card.read_first!.map((l) => [l.id, l.read])).toEqual([
        ['ibm-cloud-vpc', true],
        ['kb:vpc-network:vpc-design-basics', false],
        ['kb:vpc-network:vpc-cli-catches', true],
      ]);
    } finally {
      fs.rmSync(appHome, { recursive: true, force: true });
    }
  });
});
