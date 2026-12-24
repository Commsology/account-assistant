import type { Entry } from '../corpus/types.js';
import type { Deployment } from '../deploy/types.js';

/** 'settings page' is kept only so that records stored before plan 8 still read; nothing writes it now. */
export type ModelName = 'claude' | 'openrouter' | 'bob' | 'ibm' | 'settings page';

/** How long a tidy-up delete took to check before and to read back after, in milliseconds. */
export type DeleteTimings = { recheck_ms: number; verify_ms: number };

export type RecordEvent = {
  time: string;
  iam_id: string;
  /** 'verify' and 'setting' are kept only so that records stored before plan 8 (kept 90 days) still read. */
  /** 'autonomy' is a move of one action up or down the autonomy ladder; only the service writes it, never the laptop. */
  type: 'tool_call' | 'command' | 'proposal' | 'decision' | 'apply' | 'readback' | 'model_event' | 'cost' | 'autonomy' | 'verify' | 'setting';
  /** Which model ran: claude, openrouter, bob or ibm. 'app' on a record the app wrote with no model (an autonomy move). */
  model: ModelName | 'app';
  /** The conversation the record belongs to, or "unknown". Absent only on a record stored before issue 225. */
  conversation_id?: string;
  /** The exact model id (Claude), the model slug (OpenRouter) or the Bob version, or "unknown". Absent only on a record stored before issue 225. */
  model_version?: string;
  detail: Record<string, unknown>;
  /** Set on the apply record of a tidy-up delete. */
  timings?: DeleteTimings;
};

/** The three refreshed parts of the corpus. Curated entries ship in the image and are not stored. */
/** Version 3: catalog entries carry flavors, each with its own locator, inputs and regions (version 2 added source.page_url). An older snapshot is ignored and every part is fetched fresh. */
export type Snapshot = {
  version: 3;
  parts: Record<'catalog' | 'refarch' | 'archcenter', { entries: Entry[]; refreshed_at: string } | undefined>;
};

/** An entry that was built for real: the date and the deployment that did it. */
export type EntryMark = { entry_id: string; date: string; deployment_id: string };

export interface Store {
  appendRecord(e: RecordEvent): Promise<void>;
  /**
   * Newest first. Only this user's events, whatever else the store holds. With `strict`, a listed record that cannot be
   * read (or is not this user's) fails the whole read as StoreUnavailable instead of being skipped, so the list holds
   * exactly the newest `limit` records there are. The autonomy ladder reads this way.
   */
  listRecords(iamId: string, opts: { day?: string; limit?: number; strict?: boolean }): Promise<RecordEvent[]>;
  /** True the first time a user claims a proposal id, false after. Stops an approval being used twice. */
  claimProposal(iamId: string, proposalId: string): Promise<boolean>;
  /** Undoes claimProposal, so a card whose approval failed on the store can be used again. */
  releaseProposal(iamId: string, proposalId: string): Promise<void>;
  getCorpusSnapshot(): Promise<Snapshot | null>;
  putCorpusSnapshot(s: Snapshot): Promise<void>;
  putDeployment(d: Deployment): Promise<void>;
  /** Undefined when there is no such deployment for this user, including one that belongs to someone else. */
  getDeployment(iamId: string, id: string): Promise<Deployment | undefined>;
  listDeployments(iamId: string): Promise<Deployment[]>;
  /** How many of this user's stored deployment records cannot be read or parsed. listDeployments skips them, so this is how a caller learns the list may be short. */
  unreadableDeployments(iamId: string): Promise<number>;
  /** Every user's deployments. Used only by the stepper. */
  listAllDeployments(): Promise<Deployment[]>;
  /** Only the first mark for an entry is kept; a later put is a no-op. */
  putEntryMark(m: EntryMark): Promise<void>;
  listEntryMarks(): Promise<EntryMark[]>;
  /** Cheapest bounded read, to tell whether the store answers. Rejects when it does not. */
  ping(signal?: AbortSignal): Promise<void>;
}

/** The store could not be reached. Callers must make no change without a record. */
export class StoreUnavailable extends Error {
  constructor() {
    super('The record store is unavailable.');
  }
}

/** The service answered that this record is not valid or is too large. Sending it again will not work. */
export class RecordRefused extends StoreUnavailable {}
