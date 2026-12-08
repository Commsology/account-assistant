// Runs sorted command lines (plan 8, Task 10; spec 6.2). No shell, ever: each stage is spawned from its argv with
// shell: false, and the pipes between stages are joined here.
//
// runPipeline is the low-level part: spawn, pipes, redirects (applied in the order written), the time limit, abort,
// the 2 MB buffer cap per stream and UTF-8 decoding with the replacement character (P17). Each stage is its own
// process group, and the groups are killed when the time runs out, on abort, and once the last stage has ended, so
// nothing is left running.
//
// runClassified is the one entry point for a sorted line. It runs Classified.stages (never the line again), checks
// the realpath of every path the file rules checked, signs the CLI in, adds curl's token header file, gives terraform
// the key on an approved card only, replaces the cluster sign-in output and passes all output through the output
// check, so no raw output leaves this module.

import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { Boundary } from './boundary.js';
import type { Classified } from './classify.js';
import type { CliSession } from './cliSession.js';
import type { Stage } from './parse.js';
import { checkPath, readings, type PathContext, type PathOutcome } from './paths.js';
import * as T from './table.js';

export type RunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  // Set by runClassified: the field and rule names the output check removed (never values).
  removed?: string[];
};

export type PipelineOptions = {
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  // When set, a time-out first asks every group to stop (SIGINT, then SIGTERM half-way), so a program such as terraform
  // can save its state and release its lock, and sends SIGKILL only when this many milliseconds have passed.
  graceMs?: number;
  signal: AbortSignal;
  // Words added right after the program name of stage i (before any `--`, so they stay options).
  extraArgs?: (i: number) => string[];
  maxBytes?: number;
  // Extra environment for stage i only (the key of an approved terraform child).
  stageEnv?: (i: number) => Record<string, string> | undefined;
  // Issue 275: when set, each stage's program is found on the PATH first, then spawned through this boundary.
  wrap?: (argv: string[]) => string[];
  spawnFn?: typeof spawn;
};

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const REASON = {
  redirectOutside:
    'The command writes a file outside the work folder (after following symbolic links), so it did not run. Write into the work folder.',
  redirectTilde: 'A file to write must be given in full or inside the work folder (~ is not expanded), so it did not run.',
  link: 'A file in this command is a symbolic link that leads outside the work folder or to a file you did not name, so it did not run.',
  secretLink: 'A file in this command leads to a secret file, so it did not run.',
  unchecked: 'A file in this command could not be checked (a link loop or no access), so it did not run.',
  linkRace:
    'Another part of this line is not a read, so it may create or change links while the line runs; the files this part names cannot be checked. Run the commands as separate lines, or write output with > file.',
  sshNoCommand: 'ssh needs a remote command; an interactive session never ends on its own, so it did not run.',
  stopped: 'Stopped before it ran.',
  otherWorkDir: 'This line was sorted for another work folder, so it did not run.',
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Paths

const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : dir + '/');

// The realpath of p. For a path that does not exist yet, the realpath of its nearest existing folder plus the rest; a
// dangling symbolic link is followed to where it points. null when it cannot be worked out (a loop, no access).
export function resolveReal(p: string, depth = 0): string | null {
  if (depth > 40) return null;
  try {
    return fs.realpathSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
  }
  if (st?.isSymbolicLink()) {
    let target: string;
    try {
      target = fs.readlinkSync(p);
    } catch {
      return null;
    }
    return resolveReal(path.resolve(path.dirname(p), target), depth + 1);
  }
  if (st) return null;
  const parent = path.dirname(p);
  if (parent === p) return null;
  const real = resolveReal(parent, depth + 1);
  return real === null ? null : path.join(real, path.basename(p));
}

// The file a program opens for the absolute path p, resolved the way the kernel does: one part at a time, following
// each symbolic link before the next part, so `link/..` is the parent of the link's target, not the folder holding
// the link (review 1). Parts after the first missing one are kept as written; a `..` among them, or a part under a
// file, cannot be checked and gives null, as do link loops and parts that cannot be read.
export function physicalPath(p: string): string | null {
  return physicalPathInfo(p)?.path ?? null;
}

// physicalPath, and whether some part of the path did not exist when it was checked.
export function physicalPathInfo(p: string): { path: string; missing: boolean } | null {
  let links = 0;
  let missing = false;
  const walk = (abs: string): string | null => {
    if (!abs.startsWith('/')) return null;
    let cur = '/';
    const parts = abs.split('/').filter((x) => x !== '' && x !== '.');
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k];
      if (part === '..') {
        cur = path.posix.dirname(cur);
        continue;
      }
      const next = cur === '/' ? `/${part}` : `${cur}/${part}`;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(next);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
        const rest = parts.slice(k + 1);
        if (rest.includes('..')) return null;
        missing = true;
        return [next, ...rest].join('/');
      }
      if (st.isSymbolicLink()) {
        if (++links > 40) return null;
        let target: string;
        try {
          target = fs.readlinkSync(next);
        } catch {
          return null;
        }
        const resolved = walk(target.startsWith('/') ? target : `${cur === '/' ? '' : cur}/${target}`);
        if (resolved === null) return null;
        cur = resolved;
        continue;
      }
      if (!st.isDirectory() && k < parts.length - 1) return null;
      cur = next;
    }
    return cur;
  };
  const out = walk(p);
  return out === null ? null : { path: out, missing };
}

// Every path a program may open for a word: as written, from the work folder, and for a `~` or `~/…` word also the
// user's home plus the rest, because the runner passes the expanded form for some positions and the written form
// for others (re-review S2). The text is joined, never normalised, so `..` is left for physicalPathInfo.
function wordPaths(word: string, workDir: string, home: string): string[] {
  const forms = [word.startsWith('/') ? word : `${workDir}/${word}`];
  if (word === '~' || word.startsWith('~/')) forms.push(home + word.slice(1));
  return forms;
}

// Programs that name the files they open in their words, so the file rules check those words: the table's tools and
// the usual file readers, copiers and archivers the table does not list. Any other program on an approved card runs
// whatever it was written to run and can open any file itself, so its own words add nothing to the check.
const FILE_PROGRAMS = new Set([
  ...Object.keys(T.TEXT_TOOLS),
  ...Object.keys(T.RECURSIVE_COPY),
  ...T.WRAPPERS,
  'ibmcloud', 'oc', 'kubectl', 'virtctl', 'curl', 'ssh',
  'od', 'strings', 'base64', 'xxd', 'hexdump', 'hd', 'tac', 'rev', 'less', 'more', 'iconv', 'openssl', 'shasum',
  'sha1sum', 'sha256sum', 'sha512sum', 'md5', 'md5sum', 'cksum', 'sum', 'cmp', 'split', 'csplit', 'dd', 'pr', 'expand',
  'unexpand', 'fmt', 'look', 'plutil', 'zcat', 'gzcat', 'bzcat', 'xzcat', 'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz',
  'unxz', 'unzip', 'cpio', 'mv', 'ln', 'install', 'link', 'touch', 'truncate', 'rm', 'rmdir', 'mkdir', 'chmod',
  'chown', 'realpath', 'readlink', 'xattr', 'git', 'patch', 'join', 'shuf', 'tsort', 'uuencode', 'uudecode',
]);

// True for a stage whose own words the file rules check (see FILE_PROGRAMS). terraform, ansible, python3 programs,
// a program given by its path and unknown programs run code of their own.
function namesItsFiles(argv: string[], kind: 'read' | 'card' | 'refused' | undefined): boolean {
  const prog = argv[0];
  if (prog.includes('/')) return false;
  if (prog === 'python3') return kind === 'read';
  return FILE_PROGRAMS.has(prog);
}

// ---------------------------------------------------------------------------------------------------------------
// runPipeline

// Keeps the first max bytes, plus `slack` bytes more that runClassified checks before it cuts, so a key that crosses
// the cut is still seen whole by the output check (review 5).
class Sink {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private seen = 0;

  constructor(
    private readonly max: number,
    private readonly slack = 0,
  ) {}

  get truncated(): boolean {
    return this.seen > this.max;
  }

  // True when bytes past max + slack were dropped, so the kept text ends at an artificial cut.
  get overflow(): boolean {
    return this.seen > this.max + this.slack;
  }

  push(chunk: Buffer): void {
    this.seen += chunk.length;
    const room = this.max + this.slack - this.bytes;
    if (room <= 0) return;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    this.chunks.push(part);
    this.bytes += part.length;
  }

  // One decode over all bytes, so a character split across chunks stays whole; invalid bytes become U+FFFD.
  text(): string {
    return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(this.chunks));
  }
}

type Fd = { kind: 'out' } | { kind: 'err' } | { kind: 'file'; fd: number };

const emptyResult = (stderr: string): RunResult => ({ exitCode: null, stdout: '', stderr, timedOut: false, truncated: false });

function openRedirects(stages: Stage[], cwd: string, opened: number[], writeOutside: boolean): Fd[][] | string {
  const realCwd = resolveReal(cwd);
  const tables: Fd[][] = [];
  for (const st of stages) {
    const table: Fd[] = [{ kind: 'out' }, { kind: 'out' }, { kind: 'err' }];
    for (const r of st.redirects) {
      if (r.op === 'merge') {
        table[2] = table[1];
        continue;
      }
      let fd: number;
      if (r.target === '/dev/null') {
        fd = fs.openSync('/dev/null', 'w');
      } else {
        if (r.target.startsWith('~')) return REASON.redirectTilde;
        if (realCwd === null) return REASON.redirectOutside;
        const real = physicalPath(r.target.startsWith('/') ? r.target : `${realCwd}/${r.target}`);
        if (real === null) return REASON.unchecked;
        // An approved card may write outside the work folder (owner ruling); runClassified has checked its realpath
        // for secrets. Everything else writes only inside the work folder.
        if (!writeOutside && (real === realCwd || !within(real, realCwd))) return REASON.redirectOutside;
        const { O_WRONLY, O_CREAT, O_APPEND, O_TRUNC, O_NOFOLLOW } = fs.constants;
        try {
          fd = fs.openSync(real, O_WRONLY | O_CREAT | O_NOFOLLOW | (r.op === '>>' ? O_APPEND : O_TRUNC), 0o644);
        } catch (e) {
          return `The file ${r.target} could not be opened for writing (${(e as NodeJS.ErrnoException).code ?? 'error'}), so the command did not run.`;
        }
      }
      opened.push(fd);
      table[r.fd] = { kind: 'file', fd };
    }
    tables.push(table);
  }
  return tables;
}

// On macOS a process being forked as the group is signalled is not reached by that signal, so a background program
// that is still starting children can leave one running, holding the line open to its time limit. A SIGKILL is
// therefore sent again until the group is empty. Only groups the runner started are signalled. A group's id is not
// given to a new process while any member is alive, and process ids are handed out in turn, so the 25 ms between a
// check that finds the group and the next signal is far too short for the id to reach an unrelated process.
const REKILL_MS = 25;
const REKILL_TRIES = 200;
const chasing = new Set<number>();

function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function killUntilGone(pgid: number, tries: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // ESRCH: the group has gone. EPERM: a member cannot be signalled yet; the next try asks again.
  }
  if (groupGone(pgid) || tries <= 0) {
    chasing.delete(pgid);
    return;
  }
  setTimeout(() => killUntilGone(pgid, tries - 1), REKILL_MS).unref();
}

function killGroup(child: ChildProcess, sig: NodeJS.Signals = 'SIGKILL'): void {
  const pgid = child.pid;
  if (pgid === undefined) return;
  if (sig !== 'SIGKILL') {
    try {
      process.kill(-pgid, sig);
    } catch {
      // ESRCH: the group has already gone.
    }
    return;
  }
  if (chasing.has(pgid)) return;
  chasing.add(pgid);
  killUntilGone(pgid, REKILL_TRIES);
}

export async function runPipeline(stages: Stage[], opts: PipelineOptions): Promise<RunResult> {
  const { [CUT_ENDS]: _ends, ...r } = await pipeline(stages, opts, 0, false);
  return r;
}

const SLACK_BYTES = 64 * 1024;

// Internal: which streams were cut at max + slack (runClassified trims their last token before the check).
const CUT_ENDS = Symbol('cutEnds');
type RawResult = RunResult & { [CUT_ENDS]?: { stdout: boolean; stderr: boolean } };

// Cuts text to at most max UTF-8 bytes, the unit the buffer cap counts, never inside a character (re-review S1).
function cutBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

// A stream cut at max + slack may end inside a secret. Its last run of non-blank, non-quote characters (at most 4,096,
// longer than any key or token) is dropped before the check, so no part of a key can survive at the artificial end.
const TRIM_MAX = 4096;
function trimCutEnd(text: string): string {
  let end = text.length;
  const stop = Math.max(0, text.length - TRIM_MAX);
  while (end > stop && !/[\s"'`]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}

function pipeline(stages: Stage[], opts: PipelineOptions, slack: number, writeOutside: boolean): Promise<RawResult> {
  if (opts.signal.aborted) return Promise.resolve(emptyResult(REASON.stopped));
  if (stages.length === 0) return Promise.resolve(emptyResult('Nothing to run.'));
  const spawnFn = opts.spawnFn ?? spawn;
  const max = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const opened: number[] = [];
  const tables = openRedirects(stages, opts.cwd, opened, writeOutside);
  if (typeof tables === 'string') {
    for (const fd of opened) fs.closeSync(fd);
    return Promise.resolve(emptyResult(tables));
  }

  // Behind a boundary the program is found here, so a missing one is still "command not found" and nothing starts.
  const programs: string[] = [];
  for (const st of stages) {
    const found = opts.wrap ? findProgram(st.argv[0], opts.env.PATH ?? '') : st.argv[0];
    if (found === null) {
      for (const fd of opened) fs.closeSync(fd);
      return Promise.resolve({ ...emptyResult(`${st.argv[0]}: command not found`), exitCode: 127 });
    }
    programs.push(found);
  }

  const stdout = new Sink(max, slack);
  const stderr = new Sink(max, slack);
  const last = stages.length - 1;
  const children: ChildProcess[] = [];
  const done: Promise<void>[] = [];
  let lastCode: number | null = null;
  let timedOut = false;
  let lastClosed = false;
  const exited: boolean[] = [];
  const killAll = () => children.forEach((c) => killGroup(c));

  for (let i = 0; i <= last; i++) {
    const st = stages[i];
    const table = tables[i];
    const argv = [st.argv[0], ...(opts.extraArgs?.(i) ?? []), ...st.argv.slice(1)];
    const stdio: StdioOptions = [
      i === 0 ? 'ignore' : 'pipe',
      table[1].kind === 'file' ? table[1].fd : 'pipe',
      table[2].kind === 'file' ? table[2].fd : 'pipe',
    ];
    const env = { ...opts.env, ...(opts.stageEnv?.(i) ?? {}) };
    const cmd = opts.wrap ? opts.wrap([programs[i], ...argv.slice(1)]) : argv;
    let child: ChildProcess;
    try {
      child = spawnFn(cmd[0], cmd.slice(1), { cwd: opts.cwd, env, shell: false, detached: true, stdio });
    } catch (e) {
      // A synchronous failure (for example a NUL in a word): stop what has started and run nothing more.
      killAll();
      for (const fd of opened) fs.closeSync(fd);
      return Promise.resolve(emptyResult(`${argv[0]}: could not start (${(e as NodeJS.ErrnoException).code ?? 'error'})`));
    }
    children.push(child);
    child.stdin?.on('error', () => {});
    done.push(
      new Promise<void>((resolve) => {
        let settled = false;
        const settle = (code: number | null) => {
          if (settled) return;
          settled = true;
          exited[i] = true;
          if (i === last) {
            lastCode = code;
            // Anything the last stage left running in its group goes now. Earlier stages are not killed: a change
            // must be allowed to finish; they get SIGPIPE on their next write, as in a shell (see feed).
            killGroup(child);
          } else if (lastClosed) {
            // The line is over; a background child this stage left holding its pipe would keep it open (review 6).
            killGroup(child);
          }
        };
        child.once('error', (e: NodeJS.ErrnoException) => {
          stderr.push(Buffer.from(e.code === 'ENOENT' ? `${argv[0]}: command not found\n` : `${argv[0]}: could not start (${e.code ?? 'error'})\n`));
          settle(e.code === 'ENOENT' ? 127 : 126);
          resolve();
        });
        child.once('exit', (code) => settle(code));
        child.once('close', () => {
          if (i === last) {
            lastClosed = true;
            children.forEach((c, k) => {
              if (exited[k]) killGroup(c);
            });
          }
          resolve();
        });
      }),
    );
  }
  for (const fd of opened) fs.closeSync(fd);

  // Wire each stage's outputs: its "out" goes to the next stage's stdin (or the result), "err" to the result.
  for (let i = 0; i <= last; i++) {
    const child = children[i];
    const table = tables[i];
    const next = i < last ? children[i + 1].stdin : null;
    const sources: { stream: Readable; to: 'out' | 'err' }[] = [];
    if (child.stdout) sources.push({ stream: child.stdout, to: 'out' });
    if (child.stderr) sources.push({ stream: child.stderr, to: table[2].kind === 'out' ? 'out' : 'err' });
    const toNext = sources.filter((s) => s.to === 'out' && next !== null);
    if (next && toNext.length === 0) next.end();
    let open = toNext.length;
    for (const { stream, to } of sources) {
      if (to === 'err') stream.on('data', (c: Buffer) => stderr.push(c));
      else if (next === null) stream.on('data', (c: Buffer) => stdout.push(c));
      else {
        feed(stream, next);
        stream.once('close', () => {
          if (--open === 0) next.end();
        });
      }
    }
  }

  const graceTimers: NodeJS.Timeout[] = [];
  const timer = setTimeout(() => {
    timedOut = true;
    const grace = opts.graceMs ?? 0;
    if (grace <= 0) {
      killAll();
      return;
    }
    children.forEach((c) => killGroup(c, 'SIGINT'));
    graceTimers.push(setTimeout(() => children.forEach((c) => killGroup(c, 'SIGTERM')), grace / 2));
    graceTimers.push(setTimeout(killAll, grace));
  }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onAbort = () => killAll();
  opts.signal.addEventListener('abort', onAbort, { once: true });

  return Promise.all(done).then(() => {
    clearTimeout(timer);
    graceTimers.forEach(clearTimeout);
    opts.signal.removeEventListener('abort', onAbort);
    killAll();
    const aborted = opts.signal.aborted;
    return {
      exitCode: timedOut || aborted ? null : lastCode,
      stdout: stdout.text(),
      stderr: stderr.text(),
      timedOut,
      truncated: stdout.truncated || stderr.truncated,
      [CUT_ENDS]: { stdout: stdout.overflow, stderr: stderr.overflow },
    };
  });
}

// The file a program name runs, as execvp finds it: the first executable file of that name on the PATH. A name with
// a slash is used as written. null when there is none.
function findProgram(name: string, pathList: string): string | null {
  if (name.includes('/')) return name;
  for (const dir of pathList.split(':')) {
    if (!dir.startsWith('/')) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // not here
    }
  }
  return null;
}

// Copies a stage's output into the next stage's stdin with back-pressure. Once the next stage stops reading, the
// pipe from this stage is closed, so its next write fails with SIGPIPE, as it would in a shell.
function feed(from: Readable, to: Writable): void {
  let broken = false;
  const drop = () => {
    broken = true;
    from.destroy();
  };
  to.once('error', drop);
  to.once('close', drop);
  from.on('data', (chunk: Buffer) => {
    if (broken || to.destroyed) return;
    if (!to.write(chunk)) {
      from.pause();
      to.once('drain', () => from.resume());
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// runClassified

export type RunClassifiedOptions = {
  signal: AbortSignal;
  iamToken: () => Promise<string>;
  approved: boolean;
  // Extra exact values for the output check (the session's own key is always one).
  exact?: string[];
  timeoutMs?: number;
  // See PipelineOptions.graceMs. Approve sets it for approved card lines.
  graceMs?: number;
  // Issue 275: the boundary an approved line runs in. Only tests set it; the default is keychainBoundary.
  boundary?: () => Boundary;
};

const EXPIRED = /session.*expired|not logged in|token is expired/i;
// oc's own words when it has no sign-in (anonymous) or an old one.
const OC_SIGNED_OUT = /system:anonymous|\bUnauthorized\b|You must be logged in/;
const OC_PROGRAMS = ['oc', 'kubectl', 'virtctl'];
const RANK: Record<PathOutcome, number> = { ok: 0, card: 1, refused: 2 };

// While the line runs, any stage that is not a read may create or change links (ln, mv, cp, tar, oc image extract,
// kubectl cp, a script …), so a path another stage names, whether it exists now or not, cannot be checked (re-reviews
// 1 and 2, findings A and B). Two exceptions: redirect files are opened before any stage starts, and the own words
// of a program that runs code of its own (it could open any file itself, so checking its words adds nothing).
function linkRisk(c: Classified, check: Classified['checks'][number]): boolean {
  if (c.stages.length < 2) return false;
  const own = c.stages[check.stage];
  if (own === undefined || !namesItsFiles(own.argv, c.stageKinds[check.stage])) return false;
  const onlyRedirect = !own.argv.includes(check.raw) && own.redirects.some((r) => r.op !== 'merge' && r.target === check.raw);
  if (onlyRedirect) return false;
  return c.stages.some((_, i) => i !== check.stage && c.stageKinds[i] !== 'read');
}

/** The reason the runner will stop this line before it starts because of the rule above, or null. Pure: no I/O. */
export function linkRaceReason(c: Classified): string | null {
  return c.checks.some((check) => linkRisk(c, check)) ? REASON.linkRace : null;
}

// Every reading of every path the file rules checked is checked again on the file the program will open, against the
// realpaths of the work folder, home, app home and named files. The reading is resolved from the raw word the way the
// kernel resolves it (physicalPath), never from the lexically normalised path, so `link/../x` is checked as the file
// it really is (review 1). A symbolic link may never make the outcome kinder than the one the line was sorted with,
// and a secret never runs, even on an approved card.
function recheckPaths(c: Classified, s: CliSession): string | null {
  if (path.resolve(c.context.workDir) !== path.resolve(s.workDir)) return REASON.otherWorkDir;
  const real = (p: string) => resolveReal(p) ?? p;
  const ctx: PathContext = {
    workDir: real(s.workDir),
    home: real(c.context.home),
    appHome: real(c.context.appHome ?? s.appHome),
    named: c.context.named.map(real),
  };
  const judge = (rp: string | null, check: Classified['checks'][number]): string | null => {
    if (rp === null) return REASON.unchecked;
    const again = checkPath(rp, ctx, check.mode);
    if (again.outcome === 'refused') return REASON.secretLink;
    if (RANK[again.outcome] > RANK[check.outcome]) return REASON.link;
    return null;
  };
  for (const check of c.checks) {
    if (linkRisk(c, check)) return REASON.linkRace;
    for (const r of readings(check.raw) ?? [check.raw]) {
      for (const form of wordPaths(r, ctx.workDir, ctx.home)) {
        const problem = judge(physicalPath(form), check);
        if (problem) return problem;
      }
    }
    for (const p of check.paths) {
      const problem = judge(resolveReal(p), check);
      if (problem) return problem;
    }
  }
  return null;
}

// The stages to spawn. An ssh stage is rebuilt from what the sorter prepared: its options, `--`, the destination and
// the remote command as one quoted `sh -c` string. A `~` word is expanded only where the file rules checked it as a
// file to read, and in a redirect target (always checked); anywhere else it is passed as written. The expansion joins
// text (home + rest) and never normalises it, so the program opens exactly what recheckPaths checked.
function buildStages(c: Classified, home: string): Stage[] | string {
  const out: Stage[] = [];
  for (let i = 0; i < c.stages.length; i++) {
    const st = c.stages[i];
    const run = c.ssh.find((x) => x.stage === i);
    if (run) {
      if (run.remote === undefined) return REASON.sshNoCommand;
      out.push({
        argv: ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', ...run.options, '--', run.destination, run.remote],
        redirects: [...st.redirects],
      });
      continue;
    }
    const tildeReads = new Set(
      c.checks.filter((k) => k.stage === i && k.mode === 'read' && (k.raw === '~' || k.raw.startsWith('~/'))).map((k) => k.raw),
    );
    const expand = (w: string) => home + w.slice(1);
    const argv = st.argv.map((w, k) => (k > 0 && tildeReads.has(w) ? expand(w) : w));
    const redirects = st.redirects.map((r) =>
      r.op !== 'merge' && (r.target === '~' || r.target.startsWith('~/')) ? { ...r, target: expand(r.target) } : r,
    );
    out.push({ argv, redirects });
  }
  return out;
}

/** The programs that need the session's own CLI or oc sign-in. Every other approved program runs without it. */
const CLI_PROGRAMS = ['ibmcloud', 'oc', 'kubectl', 'virtctl'];

export async function runClassified(c: Classified, s: CliSession, opts: RunClassifiedOptions): Promise<RunResult> {
  if (c.verdict.kind === 'refused') throw new Error('A refused line never runs.');
  if (c.verdict.kind === 'card' && !opts.approved) throw new Error('This line needs approval before it runs.');
  // Issue 218: the conversation's session holds the read-only key. An approved line runs only in a write session.
  if (opts.approved && s.kind !== 'write') throw new Error('An approved line runs only in a write session.');

  const max = DEFAULT_MAX_BYTES;
  const tokens: string[] = [];
  // The check sees the bytes past the cut too (review 5), then the checked text is cut. The user's IAM token is an
  // exact value whenever it was handed to curl (review 9).
  const finish = (raw: RawResult): RunResult => {
    const { [CUT_ENDS]: ends, ...r } = raw;
    const exact = [...(opts.exact ?? []), ...tokens];
    const out = s.check(ends?.stdout ? trimCutEnd(r.stdout) : r.stdout, exact);
    const err = s.check(ends?.stderr ? trimCutEnd(r.stderr) : r.stderr, exact);
    return { ...r, stdout: cutBytes(out.text, max), stderr: cutBytes(err.text, max), removed: [...new Set([...out.removed, ...err.removed])] };
  };
  if (opts.signal.aborted) return finish(emptyResult(REASON.stopped));

  const problem = recheckPaths(c, s);
  if (problem) return finish(emptyResult(problem));
  const stages = buildStages(c, c.context.home);
  if (typeof stages === 'string') return finish(emptyResult(stages));
  // Issue 275: an approved line runs only inside the keychain boundary; when it cannot be set up, nothing runs.
  let wrap: PipelineOptions['wrap'];
  if (opts.approved) {
    const b = opts.boundary ? opts.boundary() : s.boundary();
    if ('refused' in b) return finish(emptyResult(b.refused));
    wrap = b.wrap;
  }
  // An approved line gets no ssh-agent socket: the boundary denies sockets outside its session home anyway.
  const { SSH_AUTH_SOCK: _agent, ...noAgent } = s.env();
  const lineEnv = opts.approved ? noAgent : s.env();
  const usesCli = stages.some((st) => st.argv[0] === 'ibmcloud');
  const usesOc = stages.some((st) => OC_PROGRAMS.includes(st.argv[0]));
  // Only a card the user approved gets the terraform key or writes outside the work folder (review 2 and 3).
  const approvedCard = c.verdict.kind === 'card' && opts.approved;

  const once = async (): Promise<RunResult> => {
    let auth: Awaited<ReturnType<CliSession['withCurlAuth']>> | undefined;
    if (c.curlAuth) {
      const token = await opts.iamToken();
      tokens.push(token);
      auth = await s.withCurlAuth(token);
    }
    try {
      return await pipeline(stages, {
        cwd: s.workDir,
        env: lineEnv,
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        graceMs: opts.graceMs,
        extraArgs: (i) => (auth && stages[i].argv[0] === 'curl' ? auth.args : []),
        wrap,
        stageEnv: (i) => {
          if (!approvedCard || CLI_PROGRAMS.includes(stages[i].argv[0])) return undefined;
          return { ...s.codeEnv(), ...(stages[i].argv[0] === 'terraform' ? s.terraformEnv() : {}) };
        },
      }, SLACK_BYTES, approvedCard);
    } finally {
      await auth?.cleanup();
    }
  };

  try {
    if (usesCli) await s.ensureLoggedIn(opts.signal);
    if (usesOc) await s.ensureOcSignedIn(opts.signal);
    let r = await once();
    // Only a read is ever run twice: a change could otherwise happen twice.
    if (c.verdict.kind === 'read' && usesCli && !opts.signal.aborted && EXPIRED.test(`${r.stdout}\n${r.stderr}`)) {
      let signedIn = true;
      try {
        await s.ensureLoggedIn(opts.signal, true);
      } catch {
        signedIn = false;
      }
      if (signedIn) r = await once();
    }
    // The same for oc: its token may be missing or old. One new sign-in, then one more run of a read.
    if (c.verdict.kind === 'read' && usesOc && !opts.signal.aborted && r.exitCode !== 0 && OC_SIGNED_OUT.test(`${r.stdout}\n${r.stderr}`)) {
      let signedIn = true;
      try {
        await s.ensureOcSignedIn(opts.signal, true);
      } catch {
        signedIn = false;
      }
      if (signedIn) r = await once();
    }
    if (c.signInCluster !== undefined && r.exitCode === 0) {
      let said = `Signed in to cluster ${c.signInCluster}.`;
      try {
        await s.pinCluster(c.signInCluster, opts.signal);
        await s.ensureOcSignedIn(opts.signal, true);
      } catch (e) {
        said = `${said}\n${(e as Error).message}`;
      }
      r = { ...r, stdout: said, stderr: '' };
    }
    return finish(r);
  } catch (e) {
    return finish(emptyResult((e as Error).message));
  }
}
