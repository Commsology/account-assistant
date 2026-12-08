import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runAudit, DEFAULT_SCRIPT } from '../audit/runAudit.js';
import { AbortedError } from '../ibm/errors.js';

const fx = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const KEY = 'SENTINEL-KEY-9b1c';
const opts = (script: string, extra: Partial<Parameters<typeof runAudit>[1]> = {}) => {
  const progress: string[] = [];
  return {
    progress,
    o: {
      signal: new AbortController().signal,
      onProgress: (t: string) => progress.push(t),
      script,
      ...extra,
    },
  };
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('runAudit', () => {
  it('runAudit parses stdout JSON and forwards PROGRESS lines', async () => {
    const { o, progress } = opts(fx('audit_ok.py'));
    const out = await runAudit(KEY, o);
    expect(out.account_id).toBe('acc1');
    expect(out.inventory).toEqual([]);
    expect(progress).toEqual(['reading global search', 'mapping relationships']);
  });

  it('runAudit passes the key only through IC_API_KEY_AA', async () => {
    const { o } = opts(fx('audit_env.py'));
    process.env.AA_PARENT_ONLY = 'must-not-leak';
    const out = await runAudit(KEY, o).finally(() => delete process.env.AA_PARENT_ONLY);
    const env = JSON.parse(out.unchecked[0].reason);
    // macOS's /usr/bin/python3 is an Xcode shim that adds these itself; they are not ours.
    const shim = new Set(['CPATH', 'LIBRARY_PATH', 'MANPATH', 'SDKROOT']);
    const names = (env.names as string[]).filter((n) => !shim.has(n));
    expect(names).toEqual(['HOME', 'IC_API_KEY_AA', 'PATH', 'PYTHONDONTWRITEBYTECODE']);
    expect(env.key).toBe(KEY);
    expect(env.path).toBe('/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin');
    expect(env.nobytecode).toBe('1');
    expect(env.argv0_isolated).toBe(1);
    expect(env.home_exists).toBe(true);
    expect(existsSync(env.home)).toBe(false); // the temp HOME is removed afterwards
  });

  it('runAudit runs the interpreter named in AA_PYTHON', async () => {
    process.env.AA_PYTHON = fx('fake_python.sh');
    try {
      const out = await runAudit(KEY, opts(fx('audit_ok.py')).o);
      expect(out.account_id).toBe('fake-python');
    } finally {
      delete process.env.AA_PYTHON;
    }
  });

  it('runAudit kills the child on abort', async () => {
    const ac = new AbortController();
    let pid = 0;
    const p = runAudit(KEY, {
      signal: ac.signal,
      script: fx('audit_sleep.py'),
      onProgress: (t) => {
        pid = Number(t.split(' ')[1]);
        ac.abort();
      },
    });
    await expect(p).rejects.toBeInstanceOf(AbortedError);
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
  });

  it('runAudit rejects at once when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const { o } = opts(fx('audit_ok.py'), { signal: ac.signal });
    await expect(runAudit(KEY, o)).rejects.toBeInstanceOf(AbortedError);
  });

  it('runAudit kills the child on timeout', async () => {
    let pid = 0;
    const p = runAudit(KEY, {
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

  it('runAudit rejects with stderr tail on non-zero exit, without the key', async () => {
    const { o } = opts(fx('audit_fail.py'));
    const err = await runAudit(KEY, o).then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: Error) => e,
    );
    expect(err.message).toMatch(/exit code 3/);
    expect(err.message).toMatch(/Traceback: boom/);
    expect(err.message).not.toMatch(/noise line 0\b/);
    expect(err.message).not.toContain(KEY);
  });

  it('runAudit rejects when stdout is not JSON', async () => {
    const { o } = opts(fx('audit_badjson.py'));
    await expect(runAudit(KEY, o)).rejects.toThrow(/not valid JSON/);
  });

  it('defaults to the adapter script in the repo', () => {
    expect(DEFAULT_SCRIPT.endsWith('/audit/run_audit.py')).toBe(true);
    expect(existsSync(DEFAULT_SCRIPT)).toBe(true);
  });
});
