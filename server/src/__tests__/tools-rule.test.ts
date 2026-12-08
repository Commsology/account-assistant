import { describe, expect, it, vi } from 'vitest';
import { localTools } from '../local/app.js';
import type { ChatDeps } from '../routes/chat.js';
import { createConversationLocks } from '../command/conversationLock.js';
import { createMemoryStore } from '../store/memory.js';
import { TOOL_REGISTER } from '../tools/register.js';
import { checkToolRule, LIMITS, SOFT_LIMIT, type RegisterEntry } from '../tools/rule.js';
import { stubService } from './service-stub.js';

const entry = (over: Partial<RegisterEntry> = {}): RegisterEntry => ({
  name: 'a_tool',
  kind: 'reads',
  changes_account: false,
  justification: 'tested',
  test_id: 'test 10',
  skill_rule: 'list every bucket',
  justified_by: 'models added counts by eye',
  ...over,
});
const limits = { offeredAtOnce: 20 };


describe('checkToolRule', () => {
  it('passes a tool with a complete entry', () => {
    expect(checkToolRule(['a_tool'], [entry()], limits)).toEqual({ failures: [], unrecorded: [] });
  });

  it('fails a tool that has no register entry', () => {
    const r = checkToolRule(['a_tool', 'extra_tool'], [entry()], limits);
    expect(r.failures).toEqual([expect.stringContaining('extra_tool has no register entry')]);
  });

  it('fails a register entry that has no tool', () => {
    const r = checkToolRule(['a_tool'], [entry(), entry({ name: 'gone_tool' })], limits);
    expect(r.failures).toEqual([expect.stringContaining('gone_tool is in the register but not offered')]);
  });

  it('fails a kind other than reads, counts or proposes', () => {
    const r = checkToolRule(['a_tool'], [entry({ kind: 'deletes' as never })], limits);
    expect(r.failures).toEqual([expect.stringContaining('a_tool has kind deletes')]);
  });

  it('fails a tool that changes the account but is not a proposes tool', () => {
    const r = checkToolRule(['a_tool'], [entry({ changes_account: true })], limits);
    expect(r.failures).toEqual([expect.stringContaining('a_tool changes the account but is not kind proposes')]);
  });

  it('passes a proposes tool that changes the account', () => {
    expect(checkToolRule(['a_tool'], [entry({ kind: 'proposes', changes_account: true })], limits).failures).toEqual([]);
  });

  it('fails when more tools are offered at once than the limit', () => {
    const names = Array.from({ length: 21 }, (_, i) => `t${i}`);
    const r = checkToolRule(names, names.map((name) => entry({ name })), limits);
    expect(r.failures).toEqual([expect.stringContaining('21 tools are offered at once; the limit is 20')]);
  });

  it('allows exactly the limit', () => {
    const names = Array.from({ length: 20 }, (_, i) => `t${i}`);
    expect(checkToolRule(names, names.map((name) => entry({ name })), limits).failures).toEqual([]);
  });

  it('fails a tested entry with no test id or no skill rule', () => {
    expect(checkToolRule(['a_tool'], [entry({ test_id: '' })], limits).failures).toEqual([expect.stringContaining('a_tool has no test id')]);
    expect(checkToolRule(['a_tool'], [entry({ skill_rule: undefined })], limits).failures).toEqual([expect.stringContaining('a_tool has no skill rule')]);
  });

  it('fails an entry with no justified_by text', () => {
    expect(checkToolRule(['a_tool'], [entry({ justified_by: ' ' })], limits).failures).toEqual([expect.stringContaining('a_tool has no justified_by')]);
  });

  it('lists unrecorded entries without failing', () => {
    const r = checkToolRule(['a_tool'], [entry({ justification: 'unrecorded', test_id: undefined, skill_rule: undefined })], limits);
    expect(r.failures).toEqual([]);
    expect(r.unrecorded).toEqual(['a_tool']);
  });

  it('allows a core entry with a reason', () => {
    expect(checkToolRule(['a_tool'], [entry({ justification: 'core', test_id: undefined, skill_rule: undefined })], limits).failures).toEqual([]);
  });
});

describe('the tools the models are offered', () => {
  const offered = (): string[] => {
    const chat = { runAudit: vi.fn(), runTidy: vi.fn(), store: createMemoryStore() } as unknown as ChatDeps;
    return localTools(chat, { conversationId: 'conv-rule-1234', history: [], message: 'hi' }, { session: vi.fn() as never, exact: [], iamToken: async () => 'fake', svc: stubService(), locks: createConversationLocks() }).map((t) => t.name);
  };

  it('keep to the rule in docs/typed-tools.md', () => {
    const r = checkToolRule(offered(), TOOL_REGISTER, LIMITS);
    if (r.unrecorded.length) console.warn(`Tools with no recorded test id (fix over time): ${r.unrecorded.join(', ')}`);
    if (offered().length > SOFT_LIMIT) console.warn(`${offered().length} tools are offered; the soft limit is ${SOFT_LIMIT}: load tools on demand before adding more`);
    expect(r.failures).toEqual([]);
  });

  it('fail the check when a tool is added without a register entry', () => {
    const r = checkToolRule([...offered(), 'brand_new_tool'], TOOL_REGISTER, LIMITS);
    expect(r.failures).toEqual(['brand_new_tool has no register entry']);
  });
});
