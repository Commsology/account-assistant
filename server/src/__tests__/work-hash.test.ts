// Issue 218 review H1: the digest of the work folder a card pins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WORK_MAX_FILES, WorkFolderLinkOutside, WorkFolderTooLarge, workFolderDigest } from '../command/workHash.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-work-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('workFolderDigest', () => {
  it('changes when a file is added, changed, removed, renamed or made executable, also in a sub-folder', async () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'modules', 'vpc'), { recursive: true });
    fs.writeFileSync(path.join(d, 'main.tf'), 'a');
    fs.writeFileSync(path.join(d, 'modules', 'vpc', 'x.tf'), 'b');
    const seen = new Set([await workFolderDigest(d)]);
    const step = async (f: () => void) => {
      f();
      const h = await workFolderDigest(d);
      expect(seen.has(h)).toBe(false);
      seen.add(h);
    };
    await step(() => fs.writeFileSync(path.join(d, 'modules', 'vpc', 'x.tf'), 'c'));
    const beforePy = await workFolderDigest(d);
    await step(() => fs.writeFileSync(path.join(d, 'x.py'), 'print(1)'));
    await step(() => fs.chmodSync(path.join(d, 'x.py'), 0o755));
    await step(() => fs.renameSync(path.join(d, 'x.py'), path.join(d, 'y.py')));
    fs.rmSync(path.join(d, 'y.py'));
    expect(await workFolderDigest(d)).toBe(beforePy);
  });

  it('a missing folder is the same as an empty one', async () => {
    const d = tmp();
    expect(await workFolderDigest(path.join(d, 'none'))).toBe(await workFolderDigest(d));
  });

  it('a folder with too many files cannot be pinned', async () => {
    const d = tmp();
    for (let i = 0; i <= WORK_MAX_FILES; i++) fs.writeFileSync(path.join(d, `f${i}`), '');
    await expect(workFolderDigest(d)).rejects.toBeInstanceOf(WorkFolderTooLarge);
  }, 60_000);
});

describe('links in the work folder (security review)', () => {
  it('a link that leaves the work folder means no card can be made', async () => {
    const d = tmp();
    const outside = tmp();
    fs.writeFileSync(path.join(outside, 'main.tf'), 'x');
    fs.symlinkSync(path.join(outside, 'main.tf'), path.join(d, 'main.tf'));
    await expect(workFolderDigest(d)).rejects.toBeInstanceOf(WorkFolderLinkOutside);
    const e = await workFolderDigest(d).catch((x: Error) => x);
    expect((e as Error).message).toMatch(/main\.tf/);
  });

  it('a link through a folder link that leaves, and a broken link, are refused too', async () => {
    const d = tmp();
    fs.symlinkSync(tmp(), path.join(d, 'mods'));
    await expect(workFolderDigest(d)).rejects.toBeInstanceOf(WorkFolderLinkOutside);
    const e = tmp();
    fs.symlinkSync(path.join(e, 'missing.tf'), path.join(e, 'x.tf'));
    await expect(workFolderDigest(e)).rejects.toBeInstanceOf(WorkFolderLinkOutside);
  });

  it('a link inside the folder is pinned with its target: retargeting it or changing the target changes the digest', async () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'a.tf'), 'a');
    fs.writeFileSync(path.join(d, 'b.tf'), 'b');
    fs.symlinkSync('a.tf', path.join(d, 'main.tf'));
    const first = await workFolderDigest(d);
    fs.rmSync(path.join(d, 'main.tf'));
    fs.symlinkSync('b.tf', path.join(d, 'main.tf'));
    const second = await workFolderDigest(d);
    expect(second).not.toBe(first);
    fs.writeFileSync(path.join(d, 'b.tf'), 'changed');
    expect(await workFolderDigest(d)).not.toBe(second);
  });
});
