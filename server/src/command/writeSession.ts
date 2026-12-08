// The write session of one approved card (issue 218).
//
// The model's commands run in the conversation's read session, signed in with the read-only key. When the user
// approves a card, the approve route makes a write session for that card only: its own home folder under
// <app home>/write-sessions/ (0700, so its own .bluemix and kubeconfig), signed in with the user's write key at that
// moment. The app, not the model, points it at the place pinned on the card (account, region, resource group and, for
// oc lines, cluster) and reads it back before any line runs. The card's lines run in it, and then its folder is
// deleted, whatever happened. Folders left by an app that stopped half-way are deleted when an app starts; the folder
// name carries the app's process ID, so a second app on the same home never deletes one that is in use.
// This clean-up does not use the shared conversation lock (conversationLock.ts, issue 244): it still relies on the
// process ID and the 65-minute mark below, which is safe because every line touches the folder before it starts.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { spawn } from 'node:child_process';
import type { Boundary } from './boundary.js';
import { CliSession, CliSessionError } from './cliSession.js';
import { placeDifferences, type Place } from './target.js';

export const WRITE_SESSIONS = 'write-sessions';

export interface WriteSession {
  readonly session: CliSession;
  /**
   * Signs in with the write key and points the session at the card's place, then reads it back. Resolves to a plain
   * reason when the session is not exactly where the card says (nothing may run then), or undefined when it is.
   */
  prepare(place: Place | null, signal: AbortSignal): Promise<string | undefined>;
  /** Deletes the session's folder. Never throws; a failure is logged (without the path's content). */
  discard(): Promise<void>;
  /** Deletes the folder again after a delay, for a process that outlived a line's time limit. */
  discardAfter(ms: number): void;
  /** Marks the session as in use, before each line, so another app's sweep does not take it for a leftover. */
  touch(): void;
}

/**
 * A write session folder not touched for this long is a leftover, whatever process ID it names: every line is touched
 * before it starts, and a line runs at most 60 minutes plus a 30-second grace (local/approve.ts).
 */
export const WRITE_SESSION_STALE_MS = 65 * 60_000;

export type WriteSessionOptions = {
  home: string;
  conversationId: string;
  writeKey: string;
  userBluemixHome: string;
  spawnFn?: typeof spawn;
  fetchFn?: typeof fetch;
  // Only for tests: the session's keychain boundary (issue 275).
  boundary?: () => Boundary;
};

const NOTHING_RAN = 'Nothing ran, and the card can be approved again.';

export function openWriteSession(opts: WriteSessionOptions): WriteSession {
  const sessionHome = path.join(path.resolve(opts.home), WRITE_SESSIONS, `${opts.conversationId}-${process.pid}-${randomBytes(8).toString('hex')}`);
  const session = new CliSession({
    home: opts.home,
    conversationId: opts.conversationId,
    ibmKey: opts.writeKey,
    userBluemixHome: opts.userBluemixHome,
    kind: 'write',
    sessionHome,
    spawnFn: opts.spawnFn,
    fetchFn: opts.fetchFn,
    boundary: opts.boundary,
  });
  return {
    session,
    async prepare(place, signal) {
      // A card with no ibmcloud, oc, kubectl or virtctl line pins no place: terraform takes the key and curl the
      // token from the app when its line runs.
      if (place === null) return undefined;
      try {
        await session.ensureLoggedIn(signal);
        const to: { region?: string | null; resource_group?: Place['resource_group'] } = {};
        if (place.region !== undefined) to.region = place.region;
        if (place.resource_group !== undefined) to.resource_group = place.resource_group;
        await session.setTarget(to, signal);
        if (place.cluster !== undefined) await session.signInToCluster(place.cluster.id, signal);
        const now = await session.readTarget(signal);
        const diffs = placeDifferences(place, { ...now, cluster: session.pinnedCluster() });
        if (diffs.length > 0) {
          return `The app could not point the change session at the place on the card (${diffs.join('; ').replaceAll('in the conversation now', 'in the change session')}). ${NOTHING_RAN}`;
        }
        return undefined;
      } catch (e) {
        const why = e instanceof CliSessionError ? e.message : 'The app could not sign in with the write key.';
        return `${why} ${NOTHING_RAN}`;
      }
    },
    async discard() {
      try {
        await fsp.rm(sessionHome, { recursive: true, force: true });
      } catch (e) {
        console.error('write session folder could not be deleted:', (e as NodeJS.ErrnoException).code ?? 'error');
      }
    },
    discardAfter(ms) {
      setTimeout(() => void this.discard(), ms).unref();
    },
    touch() {
      try {
        const now = new Date();
        fs.utimesSync(sessionHome, now, now);
      } catch {
        // a missing folder is not in use
      }
    },
  };
}

/** True while the process runs (or cannot be signalled by us, so is not known to have ended). */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Deletes the write session folders whose app has ended or that were not touched for WRITE_SESSION_STALE_MS, and any
 * folder not named as a write session.
 */
export function sweepWriteSessions(home: string, now: number = Date.now()): void {
  const dir = path.join(path.resolve(home), WRITE_SESSIONS);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const pid = Number(/-(\d+)-[0-9a-f]{16}$/.exec(n)?.[1]);
    let fresh = false;
    try {
      fresh = now - fs.statSync(path.join(dir, n)).mtimeMs < WRITE_SESSION_STALE_MS;
    } catch {
      fresh = false;
    }
    if (fresh && Number.isInteger(pid) && pid > 0 && running(pid)) continue;
    fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  }
}
