// A licence card (issue 207): shown when Bob refuses to start because its licence has not been accepted. It is signed
// like a command card, bound to the user, the account and an expiry, and used once. Its own prefix is inside the MAC,
// so it can never approve a command, and a command card can never accept a licence. It carries no lines.

import { z } from 'zod';
import { CardError, openWithPrefix, signWithPrefix } from '../command/card.js';

export type LicenceCard = {
  id: string;
  kind: 'bob_licence';
  /** The licence file paths `bob --show-license` printed. */
  files: string[];
  conversation_id: string;
  iam_id: string;
  account_id: string;
  /** Milliseconds since the epoch. */
  exp: number;
};

export const LICENCE_TTL_MS = 30 * 60_000;
export const LICENCE_PREFIX = 'lic.';

const shape = z
  .object({
    id: z.string().min(1),
    kind: z.literal('bob_licence'),
    files: z.array(z.string().max(500)).max(10),
    conversation_id: z.string(),
    iam_id: z.string(),
    account_id: z.string(),
    exp: z.number(),
  })
  .strict();

export function signLicenceCard(c: LicenceCard, secret: Buffer): string {
  return signWithPrefix(LICENCE_PREFIX, c, secret);
}

export function verifyLicenceCard(token: string, secret: Buffer, now: number): LicenceCard {
  const c = shape.safeParse(openWithPrefix(LICENCE_PREFIX, token, secret));
  if (!c.success) throw new CardError('bad_signature');
  if (now > c.data.exp) throw new CardError('expired');
  return c.data;
}
