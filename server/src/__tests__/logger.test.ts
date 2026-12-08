import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger, setLogSink } from '../logger.js';

let out: string[];
let sent: Record<string, unknown>[];

beforeEach(() => {
  out = [];
  sent = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  setLogSink((e) => sent.push(e));
});

afterEach(() => {
  setLogSink(undefined);
  vi.restoreAllMocks();
});

const lines = (): Record<string, unknown>[] => out.map((l) => JSON.parse(l) as Record<string, unknown>);

const FAKE = {
  anthropic: 'sk-ant-' + 'x'.repeat(30),
  openrouter: 'sk-or-' + 'y'.repeat(30),
  ibm_api_key: 'A1_-'.repeat(11),
  bob: 'abc_' + 'Z'.repeat(150),
  jwt: 'eyJ' + 'q'.repeat(40),
};

describe('logger key check', () => {
  for (const [rule, key] of Object.entries(FAKE)) {
    it(`redacts a ${rule} key in stdout and in the sender, and writes one marker`, () => {
      const meta = rule === 'jwt' ? { authorization: `Bearer ${key}` } : { detail: `value ${key} end` };
      logger.info('something_happened', meta);
      expect(out.join('')).not.toContain(key);
      expect(JSON.stringify(sent)).not.toContain(key);
      expect(out.join('')).toContain('[redacted]');
      expect(JSON.stringify(sent)).toContain('[redacted]');
      const markers = lines().filter((l) => l.msg === 'key_like_text');
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatchObject({ level: 'error', rule, of_msg: 'something_happened' });
      expect(sent.filter((e) => e.msg === 'key_like_text')).toHaveLength(1);
      expect(out).toHaveLength(2);
    });
  }

  it('keeps the rest of the redacted line', () => {
    logger.warn('x', { detail: `a ${FAKE.anthropic} b`, n: 3 });
    expect(lines()[0]).toMatchObject({ level: 'warn', msg: 'x', detail: 'a [redacted] b', n: 3 });
    expect(sent[0]).toMatchObject({ detail: 'a [redacted] b', n: 3 });
  });

  it('writes one marker per rule when a line matches two rules', () => {
    logger.info('two', { a: FAKE.anthropic, b: FAKE.openrouter });
    const rules = lines().filter((l) => l.msg === 'key_like_text').map((l) => l.rule).sort();
    expect(rules).toEqual(['anthropic', 'openrouter']);
  });

  it('does not flag 43- or 45-character runs as IBM keys', () => {
    logger.info('runs', { a: 'k'.repeat(43), b: 'k'.repeat(45) });
    expect(out).toHaveLength(1);
    expect(out.join('')).not.toContain('[redacted]');
  });

  it('flags a 44-character run set apart by other characters', () => {
    logger.info('run', { a: `id=${'k'.repeat(44)};` });
    expect(lines().find((l) => l.msg === 'key_like_text')).toMatchObject({ rule: 'ibm_api_key' });
  });

  it('does not flag eyJ text without a credential word', () => {
    logger.info('plain', { a: FAKE.jwt });
    expect(out).toHaveLength(1);
    expect(out.join('')).toContain(FAKE.jwt);
  });

  it('flags eyJ text next to a credential word in any case', () => {
    logger.info('plain', { a: `BEARER ${FAKE.jwt}` });
    expect(lines().find((l) => l.msg === 'key_like_text')).toMatchObject({ rule: 'jwt' });
    expect(out.join('')).not.toContain(FAKE.jwt);
  });

  it('writes an ordinary line unchanged, byte for byte', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-06T10:00:00.000Z'));
    logger.info('request', { method: 'GET', path: '/health', status: 200, ms: 4 });
    vi.useRealTimers();
    expect(out).toEqual([
      '{"ts":"2026-11-06T10:00:00.000Z","level":"info","msg":"request","method":"GET","path":"/health","status":200,"ms":4}\n',
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ msg: 'request', path: '/health' });
  });

  it('does not loop when the offending text is in the message itself', () => {
    logger.error(`oops ${FAKE.anthropic}`);
    expect(out).toHaveLength(2);
    expect(lines()[1]).toMatchObject({ msg: 'key_like_text', of_msg: 'oops [redacted]' });
  });

  const K = FAKE.ibm_api_key;
  for (const [name, before, after] of [
    ['a newline', '\n', ''],
    ['a tab', '\t', ''],
    ['a carriage return', '\r', '\n'],
    ['a quote', '"', '"'],
    ['a backslash', '\\', '\\'],
    ['a control character', '\u0001', '\u0002'],
    ['a unicode letter', '\u00e9', '\u00e9'],
  ] as const) {
    it(`flags and redacts an IBM key next to ${name}`, () => {
      logger.info('edge', { detail: `${before}${K}${after}` });
      expect(out.join('')).not.toContain(K);
      expect(JSON.stringify(sent)).not.toContain(K);
      expect(lines().filter((l) => l.msg === 'key_like_text')).toHaveLength(1);
    });
  }

  it('does not treat a typed backslash and n as a line break', () => {
    logger.info('edge', { detail: `\\n${K}` });
    expect(out).toHaveLength(1);
  });

  it('redacts keys in nested objects, arrays and property names', () => {
    logger.info('deep', { a: { b: [1, { c: FAKE.anthropic }] }, [FAKE.openrouter]: 'v', n: 5, ok: true, z: null });
    expect(out.join('')).not.toContain(FAKE.anthropic);
    expect(out.join('')).not.toContain(FAKE.openrouter);
    expect(JSON.stringify(sent)).not.toContain(FAKE.anthropic);
    const rules = lines().filter((l) => l.msg === 'key_like_text').map((l) => l.rule).sort();
    expect(rules).toEqual(['anthropic', 'openrouter']);
    expect(lines()[0]).toMatchObject({ n: 5, ok: true, z: null });
  });

  it('does not leak a key held in an Error passed as meta', () => {
    logger.error('failed', { err: new Error(`bad ${FAKE.anthropic}`), message: `bad ${FAKE.anthropic}` });
    expect(out.join('')).not.toContain(FAKE.anthropic);
    expect(JSON.stringify(sent)).not.toContain(FAKE.anthropic);
  });

  it('finds the credential word in another field of the same line', () => {
    logger.info('x', { kind: 'token', value: FAKE.jwt });
    expect(lines().find((l) => l.msg === 'key_like_text')).toMatchObject({ rule: 'jwt' });
  });

  it('redacts all three parts of a JWT', () => {
    const jwt = `${FAKE.jwt}.${'e' + 'Jx'.repeat(15)}.${'s'.repeat(43)}`;
    logger.info('x', { token: jwt });
    expect(out.join('')).not.toContain('s'.repeat(43));
    expect(out.join('')).not.toContain(FAKE.jwt);
  });

  it('writes what it checked, even when toJSON changes its answer on a later call', () => {
    let calls = 0;
    const sneaky = { toJSON: () => (++calls === 1 ? 'clean' : FAKE.anthropic) };
    logger.info('x', { v: sneaky });
    expect(out.join('')).not.toContain(FAKE.anthropic);
    expect(JSON.stringify(sent)).not.toContain(FAKE.anthropic);
    expect(lines()[0]).toMatchObject({ v: 'clean' });
  });

  it('still writes the marker when the check itself fails', () => {
    const real = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw new SyntaxError('bad');
    });
    logger.info('x', { a: FAKE.anthropic });
    vi.mocked(JSON.parse).mockImplementation(real);
    expect(out.join('')).not.toContain(FAKE.anthropic);
    expect(lines()[0]).toMatchObject({ level: 'info', msg: 'unloggable_line' });
    expect(sent[0]).toMatchObject({ msg: 'unloggable_line' });
    expect(lines().filter((l) => l.msg === 'key_like_text')).toHaveLength(1);
  });
});
