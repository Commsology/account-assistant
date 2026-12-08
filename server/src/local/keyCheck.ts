// Issue 218, review M1: the two IBM Cloud keys must be two identities. At start the app exchanges both keys for IAM
// tokens (no write) and reads who each is from the token's own claims. It refuses to start when the read key and the
// write key are the same identity, when the read key is not a service ID, or when they are in different accounts.

import { KeyRejectedError } from '../ibm/errors.js';
import { tokenIdentity } from '../ibm/identity.js';
import { exchangeToken } from '../ibm/token.js';
import type { LocalConfig } from './config.js';

const DOCTOR = 'Run aa doctor.';

async function who(key: string, name: string, fetchFn: typeof fetch): Promise<{ iamId: string; serviceId: boolean; account: string } | string> {
  let token: string;
  try {
    token = await exchangeToken(key, fetchFn);
  } catch (e) {
    return e instanceof KeyRejectedError
      ? `IBM Cloud did not accept ${name}. It may have expired or been deleted: make a new one (aa help keys shows how), then run aa setup to store it. ${DOCTOR}`
      : `The app could not check ${name} with IBM Cloud, so it did not start. Check the network and try again.`;
  }
  const id = tokenIdentity(token);
  let account: string | undefined;
  try {
    account = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8')) as { account?: { bss?: unknown } }).account?.bss as string | undefined;
  } catch {
    account = undefined;
  }
  if (!id || typeof account !== 'string' || account === '') return `The app could not check ${name} with IBM Cloud, so it did not start. ${DOCTOR}`;
  return { iamId: id.iamId, serviceId: id.serviceId, account };
}

export type KeyOwner = { iamId: string; account: string };

/**
 * One exchange of each key. Either a plain reason the app must not start, or the owner of the write key: the IAM ID and
 * account the local service lets in.
 */
export async function inspectKeys(config: LocalConfig, fetchFn: typeof fetch = fetch): Promise<{ refused: string } | { owner: KeyOwner }> {
  const [read, write] = await Promise.all([who(config.keys.ibmRead, 'IC_API_KEY_READ', fetchFn), who(config.keys.ibm, 'IC_API_KEY', fetchFn)]);
  if (typeof read === 'string') return { refused: read };
  if (typeof write === 'string') return { refused: write };
  if (read.iamId === write.iamId) return { refused: `IC_API_KEY_READ and IC_API_KEY are the same identity. The read key must belong to a separate read-only service ID. ${DOCTOR}` };
  if (!read.serviceId) return { refused: `IC_API_KEY_READ is not a service ID. The read key must belong to a read-only service ID. ${DOCTOR}` };
  if (read.account !== write.account) return { refused: `IC_API_KEY_READ and IC_API_KEY are in different accounts. Make the read-only service ID in the account your own key is for. ${DOCTOR}` };
  return { owner: { iamId: write.iamId, account: write.account } };
}

/** A plain reason the app must not start, or undefined when the read key and the write key are fit for their jobs. */
export async function checkKeyPair(config: LocalConfig, fetchFn: typeof fetch = fetch): Promise<string | undefined> {
  const r = await inspectKeys(config, fetchFn);
  return 'refused' in r ? r.refused : undefined;
}
