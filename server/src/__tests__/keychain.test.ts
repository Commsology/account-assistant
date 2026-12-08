import { describe, expect, it } from 'vitest';
import { openKeychain, KeychainError, type KeyRun } from '../local/keychain.js';

const KEY = 'sentinel-keychain-key-9f3a';

/** A fake keychain: records every call; `security -i` and `secret-tool store` keep values in a map. */
function fakeRun(opts: { storeWorks?: boolean } = {}) {
  const stored = new Map<string, string>();
  const calls: { argv: string[]; input?: string }[] = [];
  const run: KeyRun = (argv, input) => {
    calls.push({ argv, input });
    if (argv[0] === 'security' && argv[1] === '-i') {
      // Fails silently, as the real `security -i` does: exit 0 and no output.
      if (opts.storeWorks === false) return { code: 0, stdout: '' };
      const m = /-a (\S+) .*-w "((?:[^"\\]|\\.)*)"/.exec(input ?? '');
      if (m) stored.set(m[1]!, m[2]!.replace(/\\(.)/g, '$1'));
      return { code: 0, stdout: '' };
    }
    if (argv[0] === 'security' && argv[1] === 'find-generic-password') {
      const name = argv[argv.indexOf('-a') + 1]!;
      return stored.has(name) ? { code: 0, stdout: `${stored.get(name)}\n` } : { code: 44, stdout: '' };
    }
    if (argv[0] === 'secret-tool' && argv[1] === 'store') {
      if (opts.storeWorks === false) return { code: 1, stdout: '' };
      stored.set(argv[argv.length - 1]!, input ?? '');
      return { code: 0, stdout: '' };
    }
    if (argv[0] === 'secret-tool' && argv[1] === 'lookup') {
      const name = argv[argv.length - 1]!;
      return stored.has(name) ? { code: 0, stdout: stored.get(name)! } : { code: 1, stdout: '' };
    }
    return { code: 127, stdout: '' };
  };
  return { run, calls, stored };
}

const mac = (run: KeyRun) => openKeychain({ platform: 'darwin', run, which: () => '/usr/bin/security' });

describe('keychain', () => {
  it('macOS: stores a key through stdin of security -i, never in the argument list, and reads it back', () => {
    const f = fakeRun();
    const kc = mac(f.run);
    if ('unavailable' in kc) throw new Error('expected a keychain');
    kc.set('IC_API_KEY', KEY);
    expect(kc.get('IC_API_KEY')).toBe(KEY);
    for (const c of f.calls) expect(c.argv.join(' ')).not.toContain(KEY);
    expect(f.calls[0]!.argv).toEqual(['security', '-i']);
    expect(f.calls[0]!.input).toContain(KEY);
  });

  it('accepts the characters real keys use', () => {
    const f = fakeRun();
    const kc = mac(f.run);
    if ('unavailable' in kc) throw new Error('expected a keychain');
    const key = 'sk-ant-api03-AbC_09.x~y+z/w=';
    kc.set('ANTHROPIC_API_KEY', key);
    expect(kc.get('ANTHROPIC_API_KEY')).toBe(key);
  });

  it.each(['a" -A "b', 'a b', 'a\\b', "a'b", 'a"b', 'a$b', 'a;b'])('refuses a key with unusual characters, before running anything: %s', (key) => {
    const f = fakeRun();
    const kc = mac(f.run);
    if ('unavailable' in kc) throw new Error('expected a keychain');
    expect(() => kc.set('IC_API_KEY', key)).toThrow(/unusual characters.*--env-file/);
    expect(f.calls).toEqual([]);
  });

  it('macOS: a store that silently did nothing is an error, found by reading the key back', () => {
    const f = fakeRun({ storeWorks: false });
    const kc = mac(f.run);
    if ('unavailable' in kc) throw new Error('expected a keychain');
    expect(() => kc.set('IC_API_KEY', KEY)).toThrow(KeychainError);
    try {
      kc.set('IC_API_KEY', KEY);
    } catch (e) {
      expect((e as Error).message).not.toContain(KEY);
    }
  });

  it('refuses a key with a line break or another control character, before running anything', () => {
    const f = fakeRun();
    const kc = mac(f.run);
    if ('unavailable' in kc) throw new Error('expected a keychain');
    expect(() => kc.set('IC_API_KEY', 'abc\nadd-generic-password -s x')).toThrow(KeychainError);
    expect(() => kc.set('IC_API_KEY', 'abc\u0007')).toThrow(KeychainError);
    expect(() => kc.set('IC_API_KEY', '')).toThrow(KeychainError);
    expect(f.calls).toEqual([]);
  });

  it('macOS: a key that is not stored reads as undefined', () => {
    const kc = mac(fakeRun().run);
    if ('unavailable' in kc) throw new Error('expected a keychain');
    expect(kc.get('BOB_API_KEY')).toBeUndefined();
  });

  it('Linux: uses secret-tool, with the key on stdin', () => {
    const f = fakeRun();
    const kc = openKeychain({ platform: 'linux', run: f.run, which: (c) => (c === 'secret-tool' ? '/usr/bin/secret-tool' : null) });
    if ('unavailable' in kc) throw new Error('expected a keychain');
    kc.set('IC_API_KEY_READ', KEY);
    expect(kc.get('IC_API_KEY_READ')).toBe(KEY);
    for (const c of f.calls) expect(c.argv.join(' ')).not.toContain(KEY);
    expect(f.calls[0]!.argv.slice(0, 2)).toEqual(['secret-tool', 'store']);
  });

  it('Linux without secret-tool: no keychain, and the reason says to use a .env file readable only by you', () => {
    const kc = openKeychain({ platform: 'linux', run: fakeRun().run, which: () => null });
    expect('unavailable' in kc && kc.unavailable).toMatch(/secret-tool/);
    expect('unavailable' in kc && kc.unavailable).toMatch(/chmod 600/);
  });

  it('Windows: not supported, and says so', () => {
    const kc = openKeychain({ platform: 'win32', run: fakeRun().run, which: () => null });
    expect('unavailable' in kc && kc.unavailable).toMatch(/Windows/);
  });
});
