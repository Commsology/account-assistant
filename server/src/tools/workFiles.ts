// Shared by the document tools (plan 8, Tasks 21 and 22): the file-name slug, the version number and the three files
// written into a conversation's work folder. Written once here so both tools name and number files the same way.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_SLUG = 40;

/** A file-name part from a resource name: lower-case a-z, 0-9 and single dashes, at most 40 characters, never empty. */
export function docSlug(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const cut = base.slice(0, MAX_SLUG).replace(/-+$/g, '');
  return cut === '' ? 'unnamed' : cut;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The next version for this name in this folder: one more than the highest file already there. */
export function nextVersion(dir: string, stem: string): number {
  const re = new RegExp(`^${escapeRe(stem)}-v(\\d+)\\.(html|docx|drawio)$`);
  let max = 0;
  for (const f of fs.readdirSync(dir)) {
    const m = re.exec(f);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

// Which resource owns which file-name stem. Two resources whose names make the same slug must not share a stem, or the
// second would look like a new version of the first. The file is not a document (the route never serves it).
const INDEX = 'as-is-index.json';
export function claimStem(dir: string, stem: string, identity: string): string {
  const file = path.join(dir, INDEX);
  // Only a plain file is read or replaced. A link (or anything else) at this name is left alone: no index is used and
  // nothing is written through it, so the name falls back to the plain stem and the version comes from the files present.
  let kind: 'none' | 'file' | 'other' = 'none';
  try {
    kind = fs.lstatSync(file).isFile() ? 'file' : 'other';
  } catch {
    kind = 'none';
  }
  if (kind === 'other') return stem;
  let index: Record<string, string> = {};
  if (kind === 'file') {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) index = parsed as Record<string, string>;
    } catch {
      // unreadable: start again
    }
  }
  let use = stem;
  if (Object.hasOwn(index, use) && index[use] !== identity) use = `${stem}-${createHash('sha256').update(identity).digest('hex').slice(0, 8)}`;
  if (index[use] !== identity) {
    index[use] = identity;
    // Atomic: a new file (never overwrites, never follows a link) in the same folder, then renamed over the index.
    const tmp = path.join(dir, `.${INDEX}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(index), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }
  return use;
}


/**
 * Writes `<stem>-v<N>.html|docx|drawio` into `dir` and returns the base name and N. The stem is claimed for `identity`
 * (a different identity with the same slug gets a hash suffix). 'wx': never overwrites, never follows a link; if the
 * name is taken the next version is tried.
 */
export function writeDocumentFiles(dir: string, stem: string, identity: string, bodies: { html: string; docx: Buffer | string; drawio: string }): { base: string; v: number } {
  fs.mkdirSync(dir, { recursive: true });
  const used = claimStem(dir, stem, identity);
  let v = nextVersion(dir, used);
  for (let tries = 0; ; tries++) {
    try {
      fs.writeFileSync(path.join(dir, `${used}-v${v}.html`), bodies.html, { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 50) throw new Error('The document could not be saved in the work folder.');
      v += 1;
    }
  }
  const base = `${used}-v${v}`;
  for (const ext of ['docx', 'drawio'] as const) fs.writeFileSync(path.join(dir, `${base}.${ext}`), bodies[ext], { flag: 'wx', mode: 0o600 });
  return { base, v };
}
