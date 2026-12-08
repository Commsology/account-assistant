import { describe, expect, it } from 'vitest';
import { newStreamState, translateLine } from '../bob/stream.js';

const line = (o: unknown): string => JSON.stringify(o);

describe('translateLine', () => {
  it('turns an assistant message into a text_delta and remembers the text', () => {
    const s = newStreamState();
    const out = translateLine(line({ type: 'message', role: 'assistant', content: 'Hello ' }), s);
    translateLine(line({ type: 'message', role: 'assistant', content: 'there' }), s);
    expect(out).toEqual([{ event: 'text_delta', data: { delta: 'Hello ' } }]);
    expect(s.text).toBe('Hello there');
  });

  it('drops reasoning messages', () => {
    const s = newStreamState();
    expect(translateLine(line({ type: 'message', role: 'assistant', content: 'hmm', isReasoning: true }), s)).toEqual([]);
    expect(s.text).toBe('');
  });

  it('drops the echoed user message', () => {
    expect(translateLine(line({ type: 'message', role: 'user', content: 'q' }), newStreamState())).toEqual([]);
  });

  it('emits nothing for our own tool calls: the tool server already reported them', () => {
    const s = newStreamState();
    const use = { type: 'tool_use', tool_name: 'mcp__aa__list_things', tool_id: 't1', parameters: { region: 'eu-de' } };
    expect(translateLine(line(use), s)).toEqual([]);
    expect(translateLine(line({ type: 'tool_result', tool_id: 't1', status: 'success', output: '{}' }), s)).toEqual([]);
  });

  it('turns a tool call that is not ours into a fixed error', () => {
    const out = translateLine(line({ type: 'tool_use', tool_name: 'execute_command', tool_id: 't2', parameters: { command: 'id' } }), newStreamState());
    expect(out).toEqual([{ event: 'error', data: { message: 'Bob tried to use a tool this app does not offer.', recoverable: false } }]);
  });

  it('marks the stream when Bob calls a tool that is not ours', () => {
    const s = newStreamState();
    translateLine(line({ type: 'tool_use', tool_name: 'execute_command', tool_id: 't2', parameters: {} }), s);
    expect(s.foreign).toBe(true);
    const ours = newStreamState();
    translateLine(line({ type: 'tool_use', tool_name: 'mcp__aa__list_things', tool_id: 't3', parameters: {} }), ours);
    expect(ours.foreign).toBe(false);
  });

  describe('tool names', () => {
    const offered = ['run_command', 'audit'];
    const use = (tool_name: string, state = newStreamState(offered)) => ({
      out: translateLine(line({ type: 'tool_use', tool_name, tool_id: 't', parameters: { why: 'secret' } }), state),
      state,
    });

    it('accepts the prefixed name of an offered tool', () => {
      const r = use('mcp__aa__run_command');
      expect(r.out).toEqual([]);
      expect(r.state.foreign).toBe(false);
    });

    it('accepts the bare name of an offered tool', () => {
      const r = use('run_command');
      expect(r.out).toEqual([]);
      expect(r.state.foreign).toBe(false);
    });

    it('treats a bare name that is not offered as foreign and records only the name', () => {
      const r = use('execute_command');
      expect(r.state.foreign).toBe(true);
      expect(r.state.foreignTool).toBe('execute_command');
      expect(JSON.stringify(r.state)).not.toContain('secret');
    });

    it('treats a name with a different prefix as foreign even when the rest is offered', () => {
      const r = use('mcp__other__run_command');
      expect(r.state.foreign).toBe(true);
      expect(r.state.foreignTool).toBe('mcp__other__run_command');
    });
  });

  it.each(['401 Unauthorized', 'Invalid API key', 'Authentication failed: API key expired'])('an error event that says the key was refused (%s) becomes the key message', (m) => {
    const out = translateLine(line({ type: 'error', severity: 'fatal', message: m }), newStreamState());
    expect(out).toEqual([{ event: 'error', data: { message: 'That Bob key was not accepted.', recoverable: false } }]);
  });

  it('turns an error event into a fixed error without the upstream text', () => {
    const out = translateLine(line({ type: 'error', severity: 'fatal', message: 'secret detail' }), newStreamState());
    expect(out).toEqual([{ event: 'error', data: { message: 'Bob stopped before it finished.', recoverable: false } }]);
  });

  it('turns a successful result into usage in Bobcoins and marks the stream finished', () => {
    const s = newStreamState();
    const out = translateLine(line({ type: 'result', status: 'success', stats: { session_costs: 0.0123, tool_calls: 1 } }), s);
    expect(out).toEqual([{ event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 0.0123 } }]);
    expect(s.finished).toBe(true);
  });

  it('uses token counts when the result carries them', () => {
    const out = translateLine(line({ type: 'result', status: 'success', stats: { input_tokens: 10, output_tokens: 4, session_costs: 0.5 } }), newStreamState());
    expect(out[0]).toEqual({ event: 'usage', data: { input_tokens: 10, output_tokens: 4, cost_usd: 0, bobcoins: 0.5 } });
  });

  it('turns an error result into a fixed error, never the upstream text', () => {
    const s = newStreamState();
    const out = translateLine(line({ type: 'result', status: 'error', last_message: 'secret detail' }), s);
    expect(out).toEqual([{ event: 'error', data: { message: 'Bob stopped before it finished.', recoverable: false } }]);
    expect(s.finished).toBe(true);
  });

  it('ignores a line that is not JSON', () => {
    expect(translateLine('[MCP] McpHub initialized', newStreamState())).toEqual([]);
  });

  it('ignores an unknown event type', () => {
    expect(translateLine(line({ type: 'cost', costs: {} }), newStreamState())).toEqual([]);
  });
});
