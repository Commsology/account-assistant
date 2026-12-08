import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

it('npm pack contains server/dist/cli/aa.js, dist/index.html, skills/ibm-cloud-vpc/SKILL.md and audit/run_audit.py, and no .env or __tests__', () => {
  for (const f of ['server/dist/cli/aa.js', 'dist/index.html']) {
    if (!fs.existsSync(path.join(ROOT, f))) throw new Error(`Run npm run build first: ${f} is missing.`);
  }
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf-8' });
  const files: string[] = JSON.parse(raw)[0].files.map((f: { path: string }) => f.path);
  for (const want of [
    'server/dist/cli/aa.js',
    'dist/index.html',
    'skills/ibm-cloud-vpc/SKILL.md',
    'skills/rovs-openshift-virtualization/SKILL.md',
    'audit/run_audit.py',
    'package.json',
  ]) {
    expect(files, want).toContain(want);
  }
  const bad = files.filter(
    (f) =>
      /(^|\/)\.env/.test(f) ||
      f.includes('__tests__') ||
      f.includes('.superpowers') ||
      /\.live\.test\./.test(f) ||
      /__pycache__|\.pyc$|\.DS_Store$/.test(f) ||
      /(^|\/)audit\/tests\//.test(f) ||
      /\.(pem|key|p12|pfx)$/i.test(f) ||
      (!f.startsWith('server/dist/') && /(credential|secret|id_rsa)/i.test(f)) ||
      /(^|\/)\.npmrc$/.test(f),
  );
  expect(bad).toEqual([]);
  expect(files.filter((f) => f.endsWith('.map') || f.endsWith('SOURCES.md'))).toEqual([]);
  const withPath = files.filter((f) => {
    const buf = fs.readFileSync(path.join(ROOT, f));
    return !buf.includes(0) && buf.toString('utf-8').includes('/Users/');
  });
  expect(withPath).toEqual([]);
}, 120_000);

it('the pack carries what aa reads while it runs, so an install needs no clone, no npm ci and no build (issue 206)', () => {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf-8' });
  const files: string[] = JSON.parse(raw)[0].files.map((f: { path: string }) => f.path);
  for (const prefix of ['dist/assets/', 'server/dist/docs/fonts/', 'corpus/curated/', 'audit/vendor/', 'skills/']) {
    expect(files.some((f) => f.startsWith(prefix)), prefix).toBe(true);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as { bin: { aa: string }; dependencies: Record<string, string> };
  expect(files).toContain(pkg.bin.aa);
  expect(fs.existsSync(path.join(ROOT, 'scripts/check-pack.sh'))).toBe(true);
}, 120_000);

it('the packed README.md is docs/public-readme.md, and the repository README.md is left as it was', () => {
  const before = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf-8');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-pack-'));
  try {
    const raw = execFileSync('npm', ['pack', '--json', '--pack-destination', out], { cwd: ROOT, encoding: 'utf-8' });
    const tgz = path.join(out, JSON.parse(raw)[0].filename);
    const packed = execFileSync('tar', ['-xOf', tgz, 'package/README.md'], { encoding: 'utf-8' });
    expect(packed).toBe(fs.readFileSync(path.join(ROOT, 'docs/public-readme.md'), 'utf-8'));
    expect(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf-8')).toBe(before);
    expect(fs.existsSync(path.join(ROOT, 'README.md.private'))).toBe(false);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}, 120_000);
