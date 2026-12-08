import { describe, expect, it } from 'vitest';
import { createDoneGate, type GateEntry } from '../command/doneGate.js';
import { readBackFor } from '../command/readBack.js';

const STOP = 'ibmcloud is instance-stop 0717-abc';
const entry = (over: Partial<GateEntry> = {}): GateEntry => ({ line: STOP, command: 'ibmcloud is instance 0717-abc --output json', status: 'shown', rb: readBackFor(STOP)!, ...over });

describe('the done gate', () => {
  it('has nothing to check when no change was applied', () => {
    expect(createDoneGate().check('c1', 'All good.', true)).toBe('ok');
  });

  it('passes a verified change whose answer names the read-back command', () => {
    const g = createDoneGate();
    g.record('c1', [entry()]);
    expect(g.check('c1', 'Stopped. I read it back with `ibmcloud is instance 0717-abc --output json`: stopped.', false)).toBe('ok');
  });

  it('asks for one retry when the answer does not name it, then marks it unverified', () => {
    const g = createDoneGate();
    g.record('c1', [entry()]);
    expect(g.check('c1', 'Done, it is stopped.', false)).toBe('retry');
    expect(g.check('c1', 'Done, it is stopped.', true)).toBe('unverified');
  });

  it('marks a change unverified at once when the read-back shows it unchanged, even if cited', () => {
    const g = createDoneGate();
    g.record('c1', [entry({ status: 'unchanged' })]);
    expect(g.check('c1', 'I ran `ibmcloud is instance 0717-abc --output json`.', false)).toBe('unverified');
  });

  it('marks a kind with no read-back unverified at once', () => {
    const g = createDoneGate();
    g.record('c1', [{ line: 'terraform apply', status: 'none' }]);
    expect(g.check('c1', 'Applied.', false)).toBe('unverified');
  });

  it('lets a later read by the model that shows the change turn unchanged into verified', () => {
    const g = createDoneGate();
    g.record('c1', [entry({ status: 'unchanged' })]);
    g.noteRead('c1', 'ibmcloud is instance 0717-abc --output json', 0, '{"status": "stopped"}');
    expect(g.check('c1', 'Now `ibmcloud is instance 0717-abc --output json` shows stopped.', false)).toBe('ok');
  });

  it('checks a change once: the next answer is not gated', () => {
    const g = createDoneGate();
    g.record('c1', [entry({ status: 'none' })]);
    expect(g.check('c1', 'x', false)).toBe('unverified');
    expect(g.check('c1', 'next question', false)).toBe('ok');
  });

  it('keeps conversations apart', () => {
    const g = createDoneGate();
    g.record('c1', [entry({ status: 'none' })]);
    expect(g.check('c2', 'x', false)).toBe('ok');
  });

  it('needs every line cited', () => {
    const g = createDoneGate();
    g.record('c1', [entry(), entry({ line: 'ibmcloud is instance-start 0717-def', command: 'ibmcloud is instance 0717-def --output json' })]);
    expect(g.check('c1', 'Read `ibmcloud is instance 0717-abc --output json` only.', false)).toBe('retry');
  });

  it('names the commands to read in the retry request', () => {
    const g = createDoneGate();
    g.record('c1', [entry()]);
    expect(g.readCommands('c1')).toEqual(['ibmcloud is instance 0717-abc --output json']);
  });

  it.each([
    'ibmcloud is instance 0717-abc --output json --extra',
    'ibmcloud is instance 0717-abc --output json | cat',
    'ibmcloud is instance 0717-abc --output json > out.json',
    'ibmcloud is instance 0717-abc --output json; echo x',
    'ibmcloud is instance 0717-abc --output json && true',
  ])('does not count %s as the read-back', (line) => {
    const g = createDoneGate();
    g.record('c1', [entry({ status: 'unchanged' })]);
    g.noteRead('c1', line, 0, '{"status": "stopped"}');
    expect(g.check('c1', `I ran \`${line}\`: stopped.`, false)).toBe('unverified');
  });

  it('counts the exact read-back line, with spacing differences', () => {
    const g = createDoneGate();
    g.record('c1', [entry({ status: 'unchanged' })]);
    g.noteRead('c1', ' ibmcloud  is instance 0717-abc --output json ', 0, '{"status": "stopped"}');
    expect(g.check('c1', 'ibmcloud is instance 0717-abc --output json shows stopped', false)).toBe('ok');
  });
});
