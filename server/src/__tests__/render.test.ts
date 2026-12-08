import { describe, expect, it } from 'vitest';
import { createTurn, jsonOutput } from '../cli/render.js';
import type { SSEEvent } from '../model/sse-types.js';

const sink = () => ({ text: '', write(s: string) { this.text += s; } });
const text = (delta: string): SSEEvent => ({ event: 'text_delta', data: { delta } });
const toolResult: SSEEvent = {
  event: 'tool_result',
  data: { call_id: 'c1', tool_name: 'list_vpcs', count: 1, unchecked: [], calls: [], is_error: false },
};
const done: SSEEvent = { event: 'done', data: { turn_count: 1 } };

function feed(events: SSEEvent[], json: boolean) {
  const stdout = sink();
  const t = createTurn({ json, stdout, stderr: sink() });
  for (const e of events) t.onEvent(e);
  t.finish();
  return { t, stdout };
}

describe('createTurn answer and transcript', () => {
  it('answer is only the text after the last tool result; transcript is everything', () => {
    const { t } = feed(
      [text('Let me check.'), toolResult, text('Checking again.'), toolResult, text('You have '), text('1 VPC.'), done],
      true,
    );
    expect(t.result.answer).toBe('You have 1 VPC.');
    expect(t.result.transcript).toBe('Let me check.Checking again.You have 1 VPC.');
    expect(JSON.parse(jsonOutput(t.result, false))).toMatchObject({
      answer: 'You have 1 VPC.',
      transcript: 'Let me check.Checking again.You have 1 VPC.',
    });
  });

  it('with no tool call, answer and transcript are the same', () => {
    const { t } = feed([text('Hello.'), done], true);
    expect(t.result.answer).toBe('Hello.');
    expect(t.result.transcript).toBe('Hello.');
  });

  it('answer falls back to the transcript when the model ended on a tool result', () => {
    const { t } = feed([text('Let me check.'), toolResult, done], true);
    expect(t.result.answer).toBe('Let me check.');
    expect(t.result.transcript).toBe('Let me check.');
  });

  it('human mode still prints the full stream', () => {
    const { stdout } = feed([text('Note. '), toolResult, text('Answer.'), done], false);
    expect(stdout.text).toBe('Note. Answer.\n');
  });
});

describe('createTurn trim', () => {
  it('a text_delta with trim drops that many characters from the end of the answer and transcript first', () => {
    const { t } = feed([text('Body.\n\nSources:\n- a'), { event: 'text_delta', data: { delta: '\n\nSources:\n- b', trim: 14 } }, done], true);
    expect(t.result.answer).toBe('Body.\n\nSources:\n- b');
    expect(t.result.transcript).toBe('Body.\n\nSources:\n- b');
  });
});
