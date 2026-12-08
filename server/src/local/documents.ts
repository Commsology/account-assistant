// GET /api/work/:conversation/:file (plan 8, Task 21): the documents the app wrote into a conversation's work folder.
// Only names the app itself makes are served, only from that conversation's folder, and never through a link. The
// route sits behind the sign-in cookie and the session header like every other /api route.

import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

const FILE = /^(as-is|design)-[a-z0-9-]+-v\d+\.(html|docx|drawio)$/;
// The same shape the CLI session accepts for a conversation id.
const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const TYPES = {
  html: 'text/html; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  drawio: 'application/vnd.jgraph.mxfile',
} as const;

const inside = (child: string, parent: string): boolean => child.startsWith(parent + path.sep);

/** The file's contents when it is a plain file inside this conversation's own folder under <home>/work, else undefined. */
function readDocument(home: string, conversation: string, file: string): Buffer | undefined {
  try {
    const base = fs.realpathSync(path.join(path.resolve(home), 'work'));
    const dir = path.join(base, conversation);
    // A conversation folder that is a link to somewhere else is not served from.
    if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) return undefined;
    const target = path.join(dir, file);
    // lstat does not follow a link: a link at this name is refused, whatever it points at.
    if (!fs.lstatSync(target).isFile()) return undefined;
    const real = fs.realpathSync(target);
    if (!inside(real, dir)) return undefined;
    return fs.readFileSync(real);
  } catch {
    return undefined;
  }
}

export function documentsRouter(home: string): express.Router {
  const router = express.Router();
  router.get('/work/:conversation/:file', (req, res) => {
    const { conversation, file } = req.params;
    const m = FILE.exec(file);
    const body = m && CONVERSATION.test(conversation) ? readDocument(home, conversation, file) : undefined;
    if (!m || body === undefined) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const ext = m[2] as keyof typeof TYPES;
    res.set({
      'Content-Type': TYPES[ext],
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${ext === 'html' ? 'inline' : 'attachment'}; filename="${file}"`,
      // The page is a sandboxed document with no script and no outside resource, even if it is opened on its own.
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
      'Cache-Control': 'no-store',
    });
    res.send(body);
  });
  return router;
}
