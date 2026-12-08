import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliSession } from '../command/cliSession.js';
import { NO_PREVIEW, PREVIEW_MAX, PREVIEW_UNAVAILABLE, readPreview } from '../command/preview.js';
import { runClassified, type RunResult } from '../command/runner.js';

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);

const KEY = 'fake-model-key-0123456789';
const ok = (stdout: string, over: Partial<RunResult> = {}): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false, removed: [], ...over });
let root: string;
const read = { kind: 'read', workDir: '', appHome: '', sessionHome: '' } as unknown as CliSession;
const preview = (lines: string[], session: CliSession = read) =>
  readPreview(lines, { session, ctx: { workDir: path.join(root, 'work'), home: path.join(root, 'home'), named: [], appHome: path.join(root, 'app') }, exact: [KEY], signal: new AbortController().signal });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-pv-'));
  run.mockReset();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const instance = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ id: '0717_abc', name: 'web-1', status: 'running', created_at: '2026-01-02T03:04:05Z', updated_at: '2026-12-01T00:00:00Z', volume_attachments: [{ name: 'data-1' }, { name: 'boot-1' }], ...over });

describe('card preview', () => {
  it('shows an instance stop line as the instance it names, read with the read session', async () => {
    run.mockResolvedValueOnce(ok(instance()));
    const p = await preview(['ibmcloud is instance-stop 0717_abc --force']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].line).toBe('ibmcloud is instance 0717_abc --output json');
    expect(run.mock.calls[0][0].verdict.kind).toBe('read');
    expect(run.mock.calls[0][1]).toBe(read);
    expect(run.mock.calls[0][2].approved).toBe(false);
    expect(p.text).toMatch(/web-1/);
    expect(p.text).toMatch(/0717_abc/);
    expect(p.text).toMatch(/running/);
    expect(p.text).toMatch(/2026-01-02/);
    expect(p.text).toMatch(/data-1, boot-1/);
    expect(p.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('shows a tag line as the tags the resource has now', async () => {
    run.mockResolvedValueOnce(ok(JSON.stringify({ items: [{ crn: 'crn:v1:x', tags: ['env:dev'] }] })));
    const p = await preview(['ibmcloud resource tag-attach --tag-names owner:neil --resource-id crn:v1:x']);
    expect(run.mock.calls[0][0].line).toContain("ibmcloud resource search");
    expect(p.text).toMatch(/env:dev/);
    expect(p.fingerprint).not.toBeNull();
  });

  it('never fingerprints a timestamp that changes by itself', async () => {
    run.mockResolvedValueOnce(ok(instance()));
    const a = await preview(['ibmcloud is instance-stop 0717_abc']);
    run.mockResolvedValueOnce(ok(instance({ updated_at: '2026-12-02T09:09:09Z' })));
    const b = await preview(['ibmcloud is instance-stop 0717_abc']);
    run.mockResolvedValueOnce(ok(instance({ status: 'stopped' })));
    const c = await preview(['ibmcloud is instance-stop 0717_abc']);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });

  it('says no preview available, with no fingerprint and no read, for terraform, creates and unknown lines', async () => {
    for (const l of ['terraform apply -auto-approve', 'ibmcloud is vpc-create demo', 'ibmcloud foo bar baz']) {
      const p = await preview([l]);
      expect(p).toEqual({ text: NO_PREVIEW, fingerprint: null });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('previews an oc delete by reading the object, since a dry run is not a read', async () => {
    run.mockResolvedValueOnce(ok('pod/web-1'));
    const p = await preview(['oc delete pod web-1 -n demo']);
    expect(run.mock.calls[0][0].line).toBe('oc get pod web-1 -n demo -o name');
    expect(p.text).toMatch(/pod\/web-1/);
    expect(p.fingerprint).not.toBeNull();
  });

  it('numbers the lines of a card and fingerprints only the ones it could read', async () => {
    run.mockResolvedValueOnce(ok(instance()));
    const p = await preview(['terraform apply', 'ibmcloud is instance-stop 0717_abc']);
    expect(p.text).toMatch(/Line 1: no preview available/);
    expect(p.text).toMatch(/Line 2: .*web-1/s);
    expect(p.fingerprint).not.toBeNull();
  });

  it('says preview unavailable, with no fingerprint, when a read fails, times out or throws', async () => {
    run.mockResolvedValueOnce(ok('', { exitCode: 1, stderr: 'not found' }));
    expect(await preview(['ibmcloud is instance-stop 0717_abc'])).toEqual({ text: PREVIEW_UNAVAILABLE, fingerprint: null });
    run.mockResolvedValueOnce(ok('', { exitCode: null, timedOut: true }));
    expect(await preview(['ibmcloud is instance-stop 0717_abc'])).toEqual({ text: PREVIEW_UNAVAILABLE, fingerprint: null });
    run.mockRejectedValueOnce(new Error('boom'));
    expect(await preview(['ibmcloud is instance-stop 0717_abc'])).toEqual({ text: PREVIEW_UNAVAILABLE, fingerprint: null });
  });

  it('removes secrets and keeps the text within its limit', async () => {
    run.mockResolvedValueOnce(ok(JSON.stringify({ name: `n-${KEY}`, password: 'hunter22', status: 'running', notes: 'x'.repeat(5000) })));
    const p = await preview(['ibmcloud is instance-stop 0717_abc']);
    expect(p.text).not.toContain(KEY);
    expect(p.text).not.toContain('hunter22');
    expect(p.text.length).toBeLessThanOrEqual(PREVIEW_MAX);
  });
});
