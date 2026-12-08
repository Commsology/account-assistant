import { describe, expect, it } from 'vitest';
import { applyEvent, emptyTask } from '../state/tasks';

describe('applyEvent text_delta trim', () => {
  it('drops the trimmed characters from the end of the answer before adding the delta', () => {
    let t = emptyTask('claude', 't1');
    t = applyEvent(t, { event: 'text_delta', data: { delta: 'Body.\n\nSources:\n- a' } });
    t = applyEvent(t, { event: 'text_delta', data: { delta: '\n\nSources:\n- b', trim: 14 } });
    expect(t.items.at(-1)).toEqual({ kind: 'assistant', text: 'Body.\n\nSources:\n- b' });
  });
});

describe('command_card event', () => {
  it('adds a pending command item', () => {
    const card = { id: 'c', lines: ['ibmcloud target'], targets: [], why: 'w', risk: 'medium', deletes: false, conversation_id: 'x', iam_id: 'i', account_id: 'a', model: 'claude', named: [], exp: 1, place: null, work: '0'.repeat(64), preview: 'no preview available', fingerprint: null, delete_checks: null, confirm: null } as const;
    const t = applyEvent(emptyTask('claude', 'x'), { event: 'command_card', data: { token: 'cmd.t', card: { ...card, lines: [...card.lines], targets: [], named: [] } } });
    expect(t.items).toEqual([expect.objectContaining({ kind: 'command', token: 'cmd.t', state: 'pending' })]);
  });
});

describe('local_document event', () => {
  it('adds an item that holds the document links', () => {
    const files = { html: '/api/work/c/as-is-vpc-x-v1.html', docx: '/api/work/c/as-is-vpc-x-v1.docx', drawio: '/api/work/c/as-is-vpc-x-v1.drawio' };
    const t = applyEvent(emptyTask('claude', 'c'), { event: 'local_document', data: { kind: 'as-is', title: 'As-is record of VPC x', files } });
    expect(t.items).toEqual([{ kind: 'local_document', docKind: 'as-is', title: 'As-is record of VPC x', files }]);
  });
});

describe('local_document event from the wrong place', () => {
  const ok = { html: '/api/work/c/as-is-vpc-x-v1.html', docx: '/api/work/c/as-is-vpc-x-v1.docx', drawio: '/api/work/c/as-is-vpc-x-v1.drawio' };
  it.each([
    ['an external address', { ...ok, html: 'https://evil.example/x-v1.html' }],
    ['a scheme-relative address', { ...ok, docx: '//evil.example/as-is-x-v1.docx' }],
    ['a javascript: address', { ...ok, drawio: 'javascript:alert(1)' }],
    ['a path with dots', { ...ok, html: '/api/work/c/../../x/as-is-vpc-x-v1.html' }],
    ['another api path', { ...ok, html: '/api/records' }],
    ['no files', undefined],
    ['another conversation', { html: '/api/work/other/as-is-vpc-x-v1.html', docx: '/api/work/other/as-is-vpc-x-v1.docx', drawio: '/api/work/other/as-is-vpc-x-v1.drawio' }],
    ['a prefix of this conversation id', { html: '/api/work/cc/as-is-vpc-x-v1.html', docx: '/api/work/cc/as-is-vpc-x-v1.docx', drawio: '/api/work/cc/as-is-vpc-x-v1.drawio' }],
  ])('drops an event with %s', (_n, files) => {
    const t = applyEvent(emptyTask('claude', 'c'), { event: 'local_document', data: { kind: 'as-is', title: 'T', files } as never });
    expect(t.items).toEqual([]);
  });
});

describe('usage event', () => {
  it('adds the cost and keeps the model that answered', () => {
    let t = emptyTask('claude', 'u1');
    t = applyEvent(t, { event: 'usage', data: { input_tokens: 1, output_tokens: 1, cost_usd: 0.1, model: 'claude-opus-5-5' } });
    t = applyEvent(t, { event: 'usage', data: { input_tokens: 1, output_tokens: 1, cost_usd: 0.2, model: 'claude-opus-5-5' } });
    expect(t.costUsd).toBeCloseTo(0.3);
    expect(t.answeredBy).toBe('claude-opus-5-5');
  });

  it('leaves the model unset when the event names none', () => {
    const t = applyEvent(emptyTask('claude', 'u2'), { event: 'usage', data: { input_tokens: 1, output_tokens: 1, cost_usd: 0.1 } });
    expect(t.answeredBy).toBeUndefined();
  });
});

describe('cost under an answer', () => {
  it('a usage event adds a cost item in dollars', () => {
    const t = applyEvent(emptyTask('claude', 'u3'), { event: 'usage', data: { input_tokens: 1, output_tokens: 1, cost_usd: 0.1 } });
    expect(t.items.at(-1)).toEqual({ kind: 'cost', costUsd: 0.1 });
  });

  it('a Bob usage event adds a cost item in Bobcoins and no dollars', () => {
    const t = applyEvent(emptyTask('bob', 'u4'), { event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 0.37 } });
    expect(t.items.at(-1)).toEqual({ kind: 'cost', bobcoins: 0.37 });
  });
});

describe('emptyTask', () => {
  it('records the Claude model the task was started with', () => {
    expect(emptyTask('claude', 'e1', 'claude-opus-5-5').claudeModel).toBe('claude-opus-5-5');
  });
});
