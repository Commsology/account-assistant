// A command card (plan 8, Task 11): the lines the agent wants to run that are not all reads. The app signs it; the
// page shows it; Approve runs exactly these lines, once. The named files are fixed inside the signature when the card
// is made, so re-sorting on Approve uses the same list.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ModelName } from '../store/types.js';
import type { DeleteTarget } from './deleteChecks.js';
import { MAX_LINKS, type ReadFirst } from './links.js';
import type { Place } from './target.js';

export type CommandCard = {
  id: string;
  lines: string[];
  targets: string[];
  why: string;
  risk: 'medium' | 'high' | 'unrecognised';
  deletes: boolean;
  conversation_id: string;
  iam_id: string;
  account_id: string;
  model: ModelName;
  /** The model id, model slug or Bob version that made the card; "unknown" when it could not be read. Absent on a card made before issue 225. */
  model_version?: string;
  named: string[];
  /** Milliseconds since the epoch. */
  exp: number;
  /** Where the lines will run, read by the app (issue 219); null when no line takes its place from the session. */
  place: Place | null;
  /** The digest of the conversation's work folder when the card was made (workHash.ts); Approve refuses on a change. */
  work: string;
  /** What the app read of the resource the lines name, in plain words, when the card was made (preview.ts). */
  preview: string;
  /** A short hash of the stable part of that state; Approve reads it again and refuses on a difference. Null when nothing was read. */
  fingerprint: string | null;
  /** What the app found about each resource a delete line names (deleteChecks.ts); null when the card deletes nothing. */
  delete_checks: DeleteTarget[] | null;
  /** The names the user must type to approve a delete card; null when the card deletes nothing. */
  confirm: string | null;
  /** The skills and corpus entries that explain these lines, with whether the model had read each when the card was made (links.ts). At most three; absent on a card made before issue 228. */
  read_first?: ReadFirst[];
};

export const CARD_TTL_MS = 30 * 60_000;
/** The largest token the approve route takes. The tool's largest plain input (20 lines of 8,000 characters) fits. */
export const CARD_TOKEN_MAX = 300_000;
const PREFIX = 'cmd.';

export class CardError extends Error {
  constructor(readonly code: 'bad_signature' | 'expired') {
    super(code === 'expired' ? 'The approval has expired.' : 'The approval is not valid (signature).');
    this.name = 'CardError';
  }
}

const named = z.object({ id: z.string(), name: z.string() }).strict();
const shape = z.object({
  id: z.string().min(1),
  lines: z.array(z.string()).min(1),
  targets: z.array(z.string()),
  why: z.string(),
  risk: z.enum(['medium', 'high', 'unrecognised']),
  deletes: z.boolean(),
  conversation_id: z.string(),
  iam_id: z.string(),
  account_id: z.string(),
  model: z.enum(['claude', 'openrouter', 'bob', 'ibm']),
  model_version: z.string().optional(),
  named: z.array(z.string()),
  exp: z.number(),
  // Required: a card signed before places were pinned is not valid, so it cannot skip the check.
  place: z
    .object({
      account: named,
      region: z.string().nullable().optional(),
      resource_group: named.nullable().optional(),
      cluster: named.optional(),
    })
    .strict()
    .nullable(),
  // Required: a card without the work folder pinned could run files changed after the user read it.
  work: z.string().regex(/^[0-9a-f]{64}$/),
  // Required: a card without its preview and fingerprint inside the signature could not be checked at Approve.
  preview: z.string(),
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/).nullable(),
  // Required: a delete card signed without its checks and the name to type could skip both at Approve.
  delete_checks: z
    .array(
      z
        .object({
          line: z.string(),
          kind: z.enum(['subnet', 'volume', 'floating-ip', 'bucket', 'cluster', 'other']),
          name: z.string(),
          checked: z.boolean(),
          checks: z.array(z.object({ class: z.enum(['hard_stop', 'warning', 'information']), text: z.string() }).strict()),
        })
        .strict(),
    )
    .nullable(),
  confirm: z.string().min(1).nullable(),
  read_first: z.array(z.object({ kind: z.enum(['skill', 'corpus']), id: z.string(), read: z.boolean() }).strict()).max(MAX_LINKS).optional(),
});

// The prefix is inside the MAC, so a card can never pass as a proposal token (which signs the body alone), nor as a
// card of another kind (another prefix).
const mac = (prefix: string, body: string, secret: Buffer): string => createHmac('sha256', secret).update(prefix + body).digest('base64url');

/** `<prefix>` + base64url(JSON) + `.` + base64url(HMAC-SHA256 of the prefix + the body). Shared by every card kind the laptop signs. */
export function signWithPrefix(prefix: string, value: unknown, secret: Buffer): string {
  const body = Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${prefix}${body}.${mac(prefix, body, secret)}`;
}

/** The JSON inside a token signed by signWithPrefix with this prefix; CardError('bad_signature') for anything else. */
export function openWithPrefix(prefix: string, token: string, secret: Buffer): unknown {
  if (!token.startsWith(prefix)) throw new CardError('bad_signature');
  const [body, given, ...rest] = token.slice(prefix.length).split('.');
  if (!body || !given || rest.length > 0) throw new CardError('bad_signature');
  const want = Buffer.from(mac(prefix, body, secret));
  const got = Buffer.from(given);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new CardError('bad_signature');
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString());
  } catch {
    throw new CardError('bad_signature');
  }
}

/** `cmd.` + base64url(JSON) + `.` + base64url(HMAC-SHA256 of `cmd.` + the body). */
export function signCard(c: CommandCard, secret: Buffer): string {
  return signWithPrefix(PREFIX, c, secret);
}

export function verifyCard(token: string, secret: Buffer, now: number): CommandCard {
  const c = shape.safeParse(openWithPrefix(PREFIX, token, secret));
  if (!c.success) throw new CardError('bad_signature');
  // A delete card always carries its checks and the name to type.
  if (c.data.deletes && (c.data.confirm === null || c.data.delete_checks === null)) throw new CardError('bad_signature');
  if (now > c.data.exp) throw new CardError('expired');
  return c.data;
}
