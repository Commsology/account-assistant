// Issue 244: the conversation lock is shared by every app process on the same app home. The cross-process cases run a
// real second process (fixtures/lock-holder.mjs) and talk to it over IPC.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createConversationLocks, LOCKS, thisMachine } from '../command/conversationLock.js';
import { exited, secondProcess, stopSecondProcesses, TEST_MS } from './lock-holder.js';

const ID = 'conv-shared-1';

const homes: string[] = [];
afterEach(() => {
  stopSecondProcesses();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function newHome(): string {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-locks-'));
  homes.push(h);
  return h;
}

async function second(home: string) {
  const p = await secondProcess(home);
  return { child: p.child, ask: (op: Parameters<typeof p.ask>[0], id = ID) => p.ask(op, id) };
}

describe('issue 244: the conversation lock between two processes on one app home', () => {
  it('while another process runs a card, this process cannot run a model tool in that conversation', async () => {
    const home = newHome();
    const other = await second(home);
    const locks = createConversationLocks(home);
    expect(await other.ask('startApprove')).toBe('ok');
    expect(locks.startRead(ID)).toBe(false);
    // Another conversation is not held.
    expect(locks.startRead('conv-shared-2')).toBe(true);
    locks.endRead('conv-shared-2');
    await other.ask('endApprove');
    expect(locks.startRead(ID)).toBe(true);
    locks.endRead(ID);
  }, TEST_MS);

  it('while this process runs a card, a second process cannot run a model tool in that conversation', async () => {
    const home = newHome();
    const other = await second(home);
    const locks = createConversationLocks(home);
    expect(locks.startApprove(ID)).toBe('ok');
    expect(await other.ask('startRead')).toBe(false);
    expect(await other.ask('startApprove')).toBe('approving');
    locks.endApprove(ID);
    expect(await other.ask('startRead')).toBe(true);
  }, TEST_MS);

  it('an approval waits while another process runs a model tool, and goes ahead after', async () => {
    const home = newHome();
    const other = await second(home);
    const locks = createConversationLocks(home);
    expect(await other.ask('startRead')).toBe(true);
    expect(await other.ask('startRead')).toBe(true);
    expect(locks.startApprove(ID)).toBe('reading');
    await other.ask('endRead');
    expect(locks.startApprove(ID)).toBe('reading');
    await other.ask('endRead');
    expect(locks.startApprove(ID)).toBe('ok');
    locks.endApprove(ID);
  }, TEST_MS);

  it('model tools in two processes run side by side, and one ending does not free the other', async () => {
    const home = newHome();
    const other = await second(home);
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(true);
    expect(await other.ask('startRead')).toBe(true);
    locks.endRead(ID);
    // This process let go of its own hold only: the other process still runs a model tool.
    expect(locks.startApprove(ID)).toBe('reading');
    await other.ask('endRead');
    expect(locks.startApprove(ID)).toBe('ok');
    locks.endApprove(ID);
  }, TEST_MS);

  it('a live holder whose PATH finds another ps keeps its lock', async () => {
    const home = newHome();
    const fake = newHome();
    fs.writeFileSync(path.join(fake, 'ps'), '#!/bin/sh\necho "Thu Jan  1 00:00:00 1970"\n', { mode: 0o700 });
    const p = await secondProcess(home, { PATH: `${fake}:${process.env.PATH ?? ''}` });
    expect(await p.ask('startApprove', ID)).toBe('ok');
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(false);
    expect(fs.readdirSync(path.join(home, LOCKS, ID))).toHaveLength(1);
  }, TEST_MS);

  it('a lock left by a process that was killed is not held', async () => {
    const home = newHome();
    const other = await second(home);
    expect(await other.ask('startApprove')).toBe('ok');
    other.child.kill('SIGKILL');
    await exited(other.child);
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(true);
    locks.endRead(ID);
    expect(fs.readdirSync(path.join(home, LOCKS, ID))).toEqual([]);
  }, TEST_MS);
});

describe('issue 244: the shared lock in one process', () => {
  it('keeps the in-memory behaviour: reads count up, one approval at a time, each blocks the other', () => {
    const locks = createConversationLocks(newHome());
    expect(locks.startRead(ID)).toBe(true);
    expect(locks.startRead(ID)).toBe(true);
    expect(locks.startApprove(ID)).toBe('reading');
    locks.endRead(ID);
    expect(locks.startApprove(ID)).toBe('reading');
    locks.endRead(ID);
    expect(locks.startApprove(ID)).toBe('ok');
    expect(locks.startApprove(ID)).toBe('approving');
    expect(locks.startRead(ID)).toBe(false);
    locks.endApprove(ID);
    expect(locks.startRead(ID)).toBe(true);
    locks.endRead(ID);
  });

  it('two lock sets on one home in one process also exclude each other', () => {
    const home = newHome();
    const a = createConversationLocks(home);
    const b = createConversationLocks(home);
    expect(a.startApprove(ID)).toBe('ok');
    expect(b.startRead(ID)).toBe(false);
    expect(b.startApprove(ID)).toBe('approving');
    a.endApprove(ID);
    expect(b.startRead(ID)).toBe(true);
    expect(a.startApprove(ID)).toBe('reading');
    b.endRead(ID);
  });

  it('a lock of a live process whose start time does not match is a leftover from an ended process (pid reuse)', () => {
    const home = newHome();
    const dir = path.join(home, LOCKS, ID);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(home, LOCKS), 0o700);
    fs.writeFileSync(path.join(dir, `approve-${process.pid}-${'a'.repeat(32)}`), JSON.stringify({ pid: process.pid, startTime: 'Thu  1 Jan 00:00:00 1970', ...thisMachine() }), { mode: 0o600 });
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(true);
    locks.endRead(ID);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('a lock of a live process with an unreadable start time is held (fails closed)', () => {
    const home = newHome();
    const dir = path.join(home, LOCKS, ID);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `approve-${process.pid}-${'b'.repeat(32)}`), '', { mode: 0o600 });
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(false);
    expect(locks.startApprove(ID)).toBe('approving');
  });

  it('a marker made on another machine or in another process namespace is held, never deleted', async () => {
    const home = newHome();
    const dir = path.join(home, LOCKS, ID);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const gone = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => gone.once('exit', r));
    const file = path.join(dir, `approve-${gone.pid}-${'c'.repeat(32)}`);
    fs.writeFileSync(file, JSON.stringify({ pid: gone.pid, startTime: 'x', host: 'other' }), { mode: 0o600 });
    const locks = createConversationLocks(home);
    expect(locks.startApprove(ID)).toBe('approving');
    expect(locks.startRead(ID)).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
    expect(locks.stuckMarker(ID)).toMatchObject({ pid: gone.pid, file });
  });

  it('an empty marker of a live unrelated process is held, and is named as the marker in the way', () => {
    const home = newHome();
    const dir = path.join(home, LOCKS, ID);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const other: ChildProcess = spawn('sleep', ['30']);
    try {
      const file = path.join(dir, `approve-${other.pid}-${'d'.repeat(32)}`);
      fs.writeFileSync(file, '', { mode: 0o600 });
      const locks = createConversationLocks(home);
      expect(locks.startRead(ID)).toBe(false);
      expect(locks.readRefusal(ID)).toBe('stuck');
      expect(locks.stuckMarker(ID)).toMatchObject({ pid: other.pid, file });
      expect(locks.startApprove(ID)).toBe('approving');
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      other.kill('SIGKILL');
    }
  });

  it('a conversation id that is not valid is refused as such, not as a folder problem', () => {
    const locks = createConversationLocks(newHome());
    expect(locks.startRead('')).toBe(false);
    expect(locks.readRefusal('')).toBe('no-conversation');
    expect(locks.startApprove('')).toBe('no-conversation');
  });

  it('refuses when the lock folder is a link', () => {
    const home = newHome();
    const elsewhere = newHome();
    fs.symlinkSync(elsewhere, path.join(home, LOCKS));
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(false);
    expect(locks.startApprove(ID)).toBe('unavailable');
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses when a conversation's lock folder is a link", () => {
    const home = newHome();
    const elsewhere = newHome();
    fs.mkdirSync(path.join(home, LOCKS), { mode: 0o700 });
    fs.symlinkSync(elsewhere, path.join(home, LOCKS, ID));
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(false);
    expect(locks.startApprove(ID)).toBe('unavailable');
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses when the lock folder can be written by the group or others', () => {
    const home = newHome();
    fs.mkdirSync(path.join(home, LOCKS), { mode: 0o700 });
    fs.chmodSync(path.join(home, LOCKS), 0o770);
    const locks = createConversationLocks(home);
    expect(locks.startRead(ID)).toBe(false);
    expect(locks.startApprove(ID)).toBe('unavailable');
  });

  it('refuses a conversation id that could leave the lock folder', () => {
    const home = newHome();
    const locks = createConversationLocks(home);
    expect(locks.startRead('../x')).toBe(false);
    expect(locks.startApprove('../x')).toBe('no-conversation');
  });

  it('refuses a conversation id that is not a string', () => {
    const locks = createConversationLocks(newHome());
    expect(locks.startRead(undefined as unknown as string)).toBe(false);
    expect(fs.existsSync(path.join(homes[0]!, LOCKS, 'undefined'))).toBe(false);
  });

  it('records its start time in UTC, so a change of time zone does not make a live owner look ended', () => {
    const home = newHome();
    const locks = createConversationLocks(home);
    expect(locks.startApprove(ID)).toBe('ok');
    const [name] = fs.readdirSync(path.join(home, LOCKS, ID));
    const marker = JSON.parse(fs.readFileSync(path.join(home, LOCKS, ID, name!), 'utf8')) as { startTime: string };
    const expected = process.platform === 'linux'
      ? fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8').slice(fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8').lastIndexOf(')') + 2).split(' ')[19]
      : spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { PATH: process.env.PATH, TZ: 'UTC', LC_ALL: 'C' } }).stdout.trim();
    expect(marker.startTime).toBe(expected);
    locks.endApprove(ID);
  });

  it('a marker only its owner made is let go only by that owner', () => {
    const home = newHome();
    const a = createConversationLocks(home);
    const b = createConversationLocks(home);
    expect(a.startApprove(ID)).toBe('ok');
    // b holds nothing: its endApprove must not free a's hold.
    b.endApprove(ID);
    expect(b.startRead(ID)).toBe(false);
    a.endApprove(ID);
  });
});
