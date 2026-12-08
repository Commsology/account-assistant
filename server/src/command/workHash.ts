// The work folder a card's lines run in, pinned on the card (issue 218, review H1).
//
// A card's lines can load files from the conversation's work folder: Terraform files, a script, a playbook, a YAML
// file for `oc apply`. The model can write those files with a read line, so it could change them after the user read
// the card. The app records one digest of the whole work folder (every path, its kind, its exec bit and the content of
// each file) inside the signed card, and Approve refuses the card when the folder no longer matches. A link is
// resolved: one that leaves the work folder, or leads nowhere, means no card (a file outside the folder could change
// without the digest seeing it); one inside is recorded with the path it resolves to and that file's content. A
// folder too large to read in reasonable time cannot be pinned either.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const WORK_MAX_FILES = 20_000;
export const WORK_MAX_BYTES = 2 * 1024 ** 3;

export class WorkFolderTooLarge extends Error {
  constructor() {
    super(`The conversation's work folder holds more than ${WORK_MAX_FILES} files or ${WORK_MAX_BYTES / 1024 ** 3} GiB, so the app cannot pin it on a card.`);
    this.name = 'WorkFolderTooLarge';
  }
}

export class WorkFolderLinkOutside extends Error {
  constructor(link: string) {
    super(`The link ${link} in the conversation's work folder leads outside it, or to nothing, so the app cannot pin what the card's lines would load. Remove the link, or copy the file into the work folder, then ask for the card again.`);
    this.name = 'WorkFolderLinkOutside';
  }
}

const hashFile = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });

/** One digest of the folder's tree. A missing folder has the digest of an empty one. Throws WorkFolderTooLarge or WorkFolderLinkOutside. */
export async function workFolderDigest(dir: string): Promise<string> {
  const entries: string[] = [];
  let root: string;
  try {
    root = await fsp.realpath(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') root = path.resolve(dir);
    else throw e;
  }
  const inside = (p: string) => p === root || p.startsWith(root + path.sep);
  let files = 0;
  let bytes = 0;
  const walk = async (rel: string): Promise<void> => {
    let names: string[];
    try {
      names = (await fsp.readdir(path.join(dir, rel))).sort();
    } catch (e) {
      if (rel === '' && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    for (const name of names) {
      const r = rel === '' ? name : `${rel}/${name}`;
      const full = path.join(dir, r);
      const st = await fsp.lstat(full);
      if (++files > WORK_MAX_FILES) throw new WorkFolderTooLarge();
      const exec = (st.mode & 0o111) !== 0 ? 'x' : '-';
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = await fsp.realpath(full);
        } catch {
          throw new WorkFolderLinkOutside(r);
        }
        if (!inside(target)) throw new WorkFolderLinkOutside(r);
        const t = await fsp.stat(target);
        const content = t.isFile() ? await hashFile(target) : 'dir';
        entries.push(`l ${JSON.stringify(r)} ${JSON.stringify(path.relative(root, target))} ${content}`);
      } else if (st.isDirectory()) {
        entries.push(`d ${JSON.stringify(r)}`);
        await walk(r);
      } else if (st.isFile()) {
        bytes += st.size;
        if (bytes > WORK_MAX_BYTES) throw new WorkFolderTooLarge();
        entries.push(`f ${JSON.stringify(r)} ${exec} ${await hashFile(full)}`);
      } else entries.push(`o ${JSON.stringify(r)}`);
    }
  };
  await walk('');
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

/** The plain message when the work folder changed after the card was made. */
export const WORK_CHANGED =
  "A file in the conversation's work folder was added, changed or removed after this card was made, so the lines might not do what the card showed. Nothing ran. Ask the agent for a new card.";
