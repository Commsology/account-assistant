// While an approved card is checked and run, the model must not change the conversation's work folder (issue 218,
// review H1). Approve takes the conversation's lock only when no model command is running in it, and the model's
// commands start only when no approval holds it.
//
// Shared by every app process on the same app home (issue 244): the web app and `aa ask` or `aa chat` can run at the
// same time on one home. With a home, each hold is also a marker file in <app home>/locks/<conversation>/:
//
// - One marker per holder, named for it: `approve-<pid>-<token>` for an approval, `read-<pid>-<token>` for the model
//   commands of one process (made when its first command starts, deleted when its last one ends). The token is 16
//   random bytes made for that hold. The marker is made with an exclusive create that does not follow links (O_EXCL,
//   O_NOFOLLOW, mode 0600) and holds { pid, startTime, host, boot, pidns, kind, conversation, created } (boot is the
//   Linux boot id, pidns the Linux pid namespace).
// - No time-of-check gap: a holder makes its own marker first and only then lists the folder. An approval that finds
//   another live approval or any live read marker deletes its own and gives way; a model command that finds a live
//   approval does the same. Whichever of two holders makes its marker second always sees the first, so two can never
//   both go ahead. Both may give way at once; then nothing runs, which is the safe side.
// - Release only by the owner: a process deletes only the marker names it made itself.
// - A marker whose process has ended is a leftover and is deleted by whoever finds it. Ended means the marker was made
//   on this machine and in this pid namespace, and the pid in its name does not exist, or exists with another start
//   time (from /proc on Linux, `/bin/ps -o lstart` in UTC elsewhere), so the pid was reused. Deleting a leftover is
//   safe because its name is unique to an owner that has ended and never makes that name again.
// - A live owner is never taken over. The check uses no age, because an approval holds the lock for all of a card's
//   lines, each up to 60 minutes, and a laptop can sleep in the middle. A marker that cannot be checked counts as held
//   and is never deleted: one made on another machine or in another pid namespace (an app home shared between hosts or
//   bind-mounted into a container), one whose content cannot be read, or one of a live pid whose start time cannot be
//   read. The refusal and a log line name its conversation, process and file, so the user can delete it if no app runs
//   as that process. A change of the machine's host name makes this machine's own old markers count as foreign.
// - Folders: <app home>/locks and each conversation's folder must be real folders (not links) owned by this user and
//   not writable by the group or others; the app home must be owned by this user and not writable by the group or
//   others either. Any check or file error refuses the hold.
// - Not in the conversation's session folder, though that is per conversation: the session folder is the HOME and
//   IBMCLOUD_HOME of the model's commands, so they must not find the lock there.
//
// Without a home (tests) the lock is in memory only, as before. In one process the behaviour is the same either way:
// reads count up, one approval at a time, each blocks the other.
//
// The write-session clean-up at start (writeSession.ts) does not use this lock: it still keeps a write session folder
// while its process ID runs and the folder was touched in the last 65 minutes.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LOCKS = 'locks';

export type ApproveLock = 'ok' | 'reading' | 'approving' | 'unavailable' | 'no-conversation';
/** Why a model command was refused: an approval holds the conversation, a marker cannot be checked, the lock could not be taken, or the id is not valid. */
export type ReadRefusal = 'approving' | 'stuck' | 'unavailable' | 'no-conversation';
/** A marker that counts as held only because it cannot be checked: unreadable, or made on another machine. */
export type StuckMarker = { pid: number; file: string };

export interface ConversationLocks {
  /** A model command starts. False when an approval holds the conversation, or the lock cannot be taken. */
  startRead(conversationId: string): boolean;
  /** Why the last startRead in that conversation was refused. */
  readRefusal(conversationId: string): ReadRefusal;
  /** The marker that could not be checked when the last start in that conversation looked, if one was in the way. */
  stuckMarker(conversationId: string): StuckMarker | undefined;
  endRead(conversationId: string): void;
  /** An approval starts: 'ok' when it holds the conversation, else why not ('unavailable': the lock could not be taken; 'no-conversation': the id is not valid). */
  startApprove(conversationId: string): ApproveLock;
  endApprove(conversationId: string): void;
}

// The same rule as a conversation's session folder (cliSession.ts), so no id can leave the lock folder.
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MARKER = /^(approve|read)-(\d+)-[0-9a-f]{32}$/;
const APPROVALS: ReadonlySet<string> = new Set(['approve']);
const ALL: ReadonlySet<string> = new Set(['approve', 'read']);

type Found = { approve: boolean; read: boolean; stuck?: StuckMarker };
type Machine = { host: string; boot?: string; pidns?: string };

// Absolute, so a different PATH in one app process cannot make a live owner's start time look different.
const PS = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';

let ownStart: string | undefined | null = null;
let ownMachine: Machine | undefined;

function readTrim(file: string, link = false): string | undefined {
  try {
    return (link ? fs.readlinkSync(file) : fs.readFileSync(file, 'utf8')).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Which machine and process namespace this process runs in: the host name, and on Linux the boot id and pid namespace. */
export function thisMachine(): Machine {
  if (ownMachine === undefined) {
    const m: Machine = { host: os.hostname() };
    if (process.platform === 'linux') {
      const boot = readTrim('/proc/sys/kernel/random/boot_id');
      const pidns = readTrim('/proc/self/ns/pid', true);
      if (boot !== undefined) m.boot = boot;
      if (pidns !== undefined) m.pidns = pidns;
    }
    ownMachine = m;
  }
  return ownMachine;
}

/**
 * When a process started, or undefined when it cannot be read. On Linux the start in clock ticks after boot (field 22
 * of /proc/<pid>/stat), which never changes for a process; elsewhere (macOS) `ps -o lstart` in UTC and the C locale,
 * so a change of the laptop's time zone or language does not change it.
 */
function startTimeOf(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const t = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return t !== undefined && /^\d+$/.test(t) ? t : undefined;
    } catch {
      return undefined;
    }
  }
  const r = spawnSync(PS, ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000, env: { TZ: 'UTC', LC_ALL: 'C' } });
  const t = r.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : '';
  return t === '' ? undefined : t;
}

function myStartTime(): string | undefined {
  if (ownStart === null) ownStart = startTimeOf(process.pid);
  return ownStart;
}

function code(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

/** A folder the lock may use: a real folder owned by this user that the group and others cannot write. */
function safeFolder(dir: string, follow = false): void {
  const st = follow ? fs.statSync(dir) : fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || uid === undefined || st.uid !== uid || (st.mode & 0o022) !== 0) {
    throw new Error('unsafe lock folder');
  }
}

function makeFolder(dir: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (code(e) !== 'EEXIST') throw e;
  }
  safeFolder(dir);
}

/** What a marker recorded, or undefined when it cannot be read. Throws ENOENT when the marker is gone. */
function recorded(file: string): ({ startTime?: unknown } & Partial<Machine>) | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e) {
    if (code(e) === 'ENOENT') throw e;
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.size > 4096) return undefined;
    const buf = Buffer.alloc(st.size);
    fs.readSync(fd, buf, 0, st.size, 0);
    const v = JSON.parse(buf.toString('utf8')) as unknown;
    return typeof v === 'object' && v !== null ? (v as { startTime?: unknown } & Partial<Machine>) : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 'ended' when the marker's process has certainly ended, 'live' when it runs, 'unchecked' when the marker cannot be
 * checked (unreadable, no start time, or made on another machine or in another pid namespace), which counts as held.
 */
function owner(file: string, pid: number): 'ended' | 'live' | 'unchecked' {
  const v = recorded(file);
  const me = thisMachine();
  if (v === undefined || v.host !== me.host || v.boot !== me.boot || v.pidns !== me.pidns) return 'unchecked';
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (code(e) === 'ESRCH') return 'ended';
  }
  if (typeof v.startTime !== 'string') return 'unchecked';
  const now = startTimeOf(pid);
  if (now === undefined) return 'unchecked';
  return now === v.startTime ? 'live' : 'ended';
}

function removeQuietly(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (e) {
    if (code(e) !== 'ENOENT') console.error('conversation lock marker could not be deleted:', code(e) ?? 'error');
  }
}

/** Makes a marker for one hold with an exclusive create, and returns its path. */
function mark(dir: string, kind: 'approve' | 'read', id: string): string {
  const file = path.join(dir, `${kind}-${process.pid}-${randomBytes(16).toString('hex')}`);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, startTime: myStartTime() ?? null, ...thisMachine(), kind, conversation: id, created: new Date().toISOString() }));
  } catch (e) {
    fs.closeSync(fd);
    removeQuietly(file);
    throw e;
  }
  fs.closeSync(fd);
  return file;
}

/** The other live holders of the kinds asked for; leftovers of ended processes are deleted on the way. */
function others(dir: string, mine: string, kinds: ReadonlySet<string>): Found {
  const found: Found = { approve: false, read: false };
  for (const n of fs.readdirSync(dir)) {
    const m = MARKER.exec(n);
    const file = path.join(dir, n);
    if (m === null || file === mine || !kinds.has(m[1]!)) continue;
    const pid = Number(m[2]);
    let state: ReturnType<typeof owner>;
    try {
      state = owner(file, pid);
    } catch (e) {
      if (code(e) === 'ENOENT') continue;
      throw e;
    }
    if (state === 'ended') {
      removeQuietly(file);
      continue;
    }
    if (state === 'unchecked') {
      found.stuck = { pid, file };
      console.error(`conversation lock: a lock file for conversation ${path.basename(dir)} from process ${pid} cannot be checked, so it counts as held: ${file}`);
    }
    if (m[1] === 'approve') found.approve = true;
    else found.read = true;
  }
  return found;
}

export function createConversationLocks(home?: string): ConversationLocks {
  const reading = new Map<string, number>();
  const approving = new Set<string>();
  // The marker files this lock set made, by conversation.
  const readMarkers = new Map<string, string>();
  const approveMarkers = new Map<string, string>();
  const refusals = new Map<string, ReadRefusal>();
  const stuck = new Map<string, StuckMarker>();
  const root = home === undefined ? undefined : path.join(path.resolve(home), LOCKS);
  if (root !== undefined) {
    try {
      fs.mkdirSync(root, { mode: 0o700 });
    } catch {
      // checked again on every hold
    }
  }

  /** Makes this holder's marker, then looks for the others. Undefined when the folder or files could not be used. */
  function take(id: string, kind: 'approve' | 'read', kinds: ReadonlySet<string>): { file: string; found: Found } | 'no-conversation' | undefined {
    if (typeof id !== 'string' || !CONVERSATION_ID.test(id)) return 'no-conversation';
    let dir: string;
    let file: string;
    try {
      if (root === undefined) return undefined;
      safeFolder(path.dirname(root), true);
      makeFolder(root);
      dir = path.join(root, id);
      makeFolder(dir);
      file = mark(dir, kind, id);
    } catch {
      return undefined;
    }
    try {
      const found = others(dir, file, kinds);
      if (found.stuck !== undefined) stuck.set(id, found.stuck);
      else stuck.delete(id);
      return { file, found };
    } catch {
      removeQuietly(file);
      return undefined;
    }
  }

  return {
    startRead(id) {
      const refuse = (why: ReadRefusal) => {
        refusals.set(id, why);
        return false;
      };
      if (approving.has(id)) return refuse('approving');
      const n = reading.get(id) ?? 0;
      if (n > 0 || root === undefined) {
        reading.set(id, n + 1);
        return true;
      }
      const t = take(id, 'read', APPROVALS);
      if (t === undefined) return refuse('unavailable');
      if (t === 'no-conversation') return refuse('no-conversation');
      if (t.found.approve) {
        removeQuietly(t.file);
        return refuse(t.found.stuck !== undefined ? 'stuck' : 'approving');
      }
      readMarkers.set(id, t.file);
      reading.set(id, 1);
      return true;
    },
    readRefusal(id) {
      const why = refusals.get(id) ?? 'approving';
      refusals.delete(id);
      return why;
    },
    stuckMarker(id) {
      return stuck.get(id);
    },
    endRead(id) {
      const n = (reading.get(id) ?? 0) - 1;
      if (n > 0) {
        reading.set(id, n);
        return;
      }
      reading.delete(id);
      const file = readMarkers.get(id);
      readMarkers.delete(id);
      if (file !== undefined) removeQuietly(file);
    },
    startApprove(id) {
      if (approving.has(id)) return 'approving';
      if ((reading.get(id) ?? 0) > 0) return 'reading';
      if (root !== undefined) {
        const t = take(id, 'approve', ALL);
        if (t === undefined || t === 'no-conversation') return t ?? 'unavailable';
        if (t.found.approve || t.found.read) {
          removeQuietly(t.file);
          return t.found.approve ? 'approving' : 'reading';
        }
        approveMarkers.set(id, t.file);
      }
      approving.add(id);
      return 'ok';
    },
    endApprove(id) {
      approving.delete(id);
      const file = approveMarkers.get(id);
      approveMarkers.delete(id);
      if (file !== undefined) removeQuietly(file);
    },
  };
}

export const APPROVAL_RUNNING = 'An approved card is running in this conversation, so the agent cannot run commands until it finishes. Nothing ran.';
export const MODEL_RUNNING = 'The agent is still running a command in this conversation. Nothing ran. Wait for it to finish, then approve the card again.';
export const READ_LOCK_UNAVAILABLE = "The app could not lock this conversation, so the agent cannot run commands in it. Nothing ran. Check that the app's folder belongs to you and only you can write to it.";
export const NO_CONVERSATION = 'This question has no valid conversation, so the agent cannot run commands in it. Nothing ran. Start a new conversation.';

/** The refusal when a lock file that cannot be checked is in the way: names the conversation, the process and the file. */
export function stuckReason(conversationId: string, m: StuckMarker): string {
  return `A lock file in conversation ${conversationId} from process ${m.pid} cannot be checked, so nothing ran. If no aa app is running as process ${m.pid}, delete ${m.file} and try again.`;
}

export const LOCK_UNAVAILABLE = "The app could not lock this conversation against the agent's commands, so nothing ran. Check that the app's folder belongs to you and only you can write to it, then approve the card again.";
