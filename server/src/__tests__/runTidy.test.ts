import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runTidy, DEFAULT_TIDY_SCRIPT } from '../audit/runTidy.js';
import { AbortedError } from '../ibm/errors.js';

const fx = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const KEY = 'SENTINEL-KEY-9b1c';
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('runTidy', () => {
  it('parses stdout JSON and forwards PROGRESS lines', async () => {
    const progress: string[] = [];
    const out = await runTidy(KEY, { signal: new AbortController().signal, onProgress: (t) => progress.push(t), script: fx('tidy_ok.py') });
    expect(out.account_id).toBe('acc1');
    expect(progress).toEqual(['minting a token', 'verifying 1 candidates']);
  });

  it('turns exit 2 into a plain unchecked entry without the key', async () => {
    const out = await runTidy(KEY, { signal: new AbortController().signal, onProgress: () => {}, script: fx('tidy_exit2.py') });
    expect(out.account_id).toBe('');
    expect(out.findings).toEqual([]);
    expect(out.unchecked).toEqual([{ scope: 'account', reason: 'The API key could not be used, so nothing was checked.' }]);
  });

  it('kills the child on abort', async () => {
    const ac = new AbortController();
    let pid = 0;
    const p = runTidy(KEY, {
      signal: ac.signal,
      script: fx('audit_sleep.py'),
      onProgress: (t) => {
        pid = Number(t.split(' ')[1]);
        ac.abort();
      },
    });
    await expect(p).rejects.toBeInstanceOf(AbortedError);
    expect(alive(pid)).toBe(false);
  });

  it('kills the child on timeout', async () => {
    let pid = 0;
    const p = runTidy(KEY, {
      signal: new AbortController().signal,
      script: fx('audit_sleep.py'),
      timeoutMs: 1500,
      onProgress: (t) => {
        pid = Number(t.split(' ')[1]);
      },
    });
    await expect(p).rejects.toThrow(/timed out/);
    expect(alive(pid)).toBe(false);
  });

  it('reports other failures with the stderr tail and no key', async () => {
    const err = await runTidy(KEY, { signal: new AbortController().signal, onProgress: () => {}, script: fx('audit_fail.py') }).then(
      () => new Error('expected a rejection'),
      (e: Error) => e,
    );
    expect(err.message).toMatch(/exit code 3/);
    expect(err.message).not.toContain(KEY);
  });

  it('rejects when stdout is not JSON', async () => {
    await expect(runTidy(KEY, { signal: new AbortController().signal, onProgress: () => {}, script: fx('audit_badjson.py') })).rejects.toThrow(/not valid JSON/);
  });

  it('defaults to the tidy script in the repo', () => {
    expect(DEFAULT_TIDY_SCRIPT.endsWith('/audit/run_tidy.py')).toBe(true);
    expect(existsSync(DEFAULT_TIDY_SCRIPT)).toBe(true);
  });
});
