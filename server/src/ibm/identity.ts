import { KeyRejectedError, UpstreamError } from './errors.js';
import { USER_AGENT } from './userAgent.js';

export interface Identity {
  iamId: string;
  accountId: string;
  keyName: string;
}

export const API_KEY_DETAILS_URL = 'https://iam.cloud.ibm.com/v1/apikeys/details';

export async function getIdentity(
  apiKey: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<Identity> {
  const res = await fetchFn(API_KEY_DETAILS_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      'IAM-Apikey': apiKey,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
  });
  if (res.status === 400 || res.status === 401) throw new KeyRejectedError();
  // A service ID is not allowed to read its own key's details. IBM Cloud has just issued this token for
  // the key, so the IAM ID and account in it are the same answer, with no key name.
  if (res.status === 403) return identityFromToken(token, res.status);
  if (!res.ok) throw new UpstreamError(res.status);
  const body = (await res.json()) as {
    iam_id?: string;
    account_id?: string;
    name?: string;
  };
  if (!body.iam_id || !body.account_id) throw new UpstreamError(res.status);
  return {
    iamId: body.iam_id,
    accountId: body.account_id,
    keyName: body.name ?? '',
  };
}

export async function getAccountName(
  accountId: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchFn(
    `https://accounts.cloud.ibm.com/coe/v2/accounts/${encodeURIComponent(accountId)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    },
  );
  if (!res.ok) throw new UpstreamError(res.status);
  const body = (await res.json()) as { entity?: { name?: string } };
  return body.entity?.name ?? accountId;
}

function identityFromToken(token: string, status: number): Identity {
  let claims: { iam_id?: string; account?: { bss?: string } } = {};
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'));
  } catch {
    // not a readable token
  }
  if (!claims.iam_id || !claims.account?.bss) throw new UpstreamError(status);
  return { iamId: claims.iam_id, accountId: claims.account.bss, keyName: '' };
}

/** Who an IAM token is for, from its own claims: the IAM ID, the display name and whether it is a service ID. */
export type TokenIdentity = { iamId: string; name: string; serviceId: boolean };

export function tokenIdentity(token: string): TokenIdentity | undefined {
  let claims: { iam_id?: unknown; name?: unknown; sub_type?: unknown } = {};
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'));
  } catch {
    return undefined;
  }
  if (typeof claims?.iam_id !== 'string' || claims.iam_id === '') return undefined;
  return { iamId: claims.iam_id, name: typeof claims.name === 'string' ? claims.name : '', serviceId: claims.sub_type === 'ServiceId' };
}
