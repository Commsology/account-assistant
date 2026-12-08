import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../logger.js';
import { captureModelInput } from '../model/capture.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aa-capture-'));
});
afterEach(() => {
  delete process.env.AA_CAPTURE_DIR;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('captureModelInput', () => {
  it('writes nothing unless AA_CAPTURE_DIR is set', () => {
    delete process.env.AA_CAPTURE_DIR;
    captureModelInput({ messages: [{ role: 'user', content: 'hello' }] });
    expect(readdirSync(root)).toEqual([]);
  });

  it('writes the exact body sent to the model, mode 0600, in a 0700 directory it creates', () => {
    const dir = join(root, 'cap');
    process.env.AA_CAPTURE_DIR = dir;
    const body = { model: 'm', messages: [{ role: 'user', content: 'list the VMs on example-prod-eude' }] };
    captureModelInput(body);
    captureModelInput('plain prompt text');
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    for (const f of files) {
      expect(f).toMatch(/^\d+-\d+\.json$/);
      expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
    }
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const parsed = files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown);
    expect(parsed).toContainEqual(body);
    expect(parsed).toContainEqual('plain prompt text');
  });

  it('never throws into the chat path and logs one line without content', () => {
    const blocked = join(root, 'file');
    writeFileSync(blocked, 'x');
    process.env.AA_CAPTURE_DIR = join(blocked, 'sub');
    const spy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(() => captureModelInput({ secret: 'SENTINEL-CONTENT' })).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(spy.mock.calls)).not.toContain('SENTINEL-CONTENT');
  });

  it('does not serialise a body that cannot be turned into JSON, and leaves no directory behind', () => {
    const dir = join(root, 'cap');
    process.env.AA_CAPTURE_DIR = dir;
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(() => captureModelInput(loop)).not.toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it.each(['', '   ', '\t\n'])('treats a blank AA_CAPTURE_DIR (%j) as unset', (blank) => {
    process.env.AA_CAPTURE_DIR = blank;
    const spy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    captureModelInput({ a: 1 });
    expect(existsSync(join(process.cwd(), blank))).toBe(blank === '');
    expect(spy).not.toHaveBeenCalled();
  });
});
