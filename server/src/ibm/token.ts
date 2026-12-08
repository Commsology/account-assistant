import { readFile } from 'node:fs/promises';
import { KeyRejectedError, UpstreamError } from './errors.js';
import { USER_AGENT } from './userAgent.js';

export const IAM_TOKEN_URL = 'https://iam.cloud.ibm.com/identity/token';

/** The one place an IBM Cloud API key is exchanged for an IAM access token. */
export async function exchangeToken(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  return (await exchangeTokenWithExpiry(apiKey, fetchFn)).token;
}

/** Where Code Engine puts the compute resource token when trusted profiles are enabled. */
export const CR_TOKEN_FILE = '/var/run/secrets/codeengine.cloud.ibm.com/compute-resource-token/token';

/**
 * An IAM access token for a trusted profile, from the app's own compute resource token. No key is
 * involved. The file is read every time, because Code Engine rotates it.
 */
export async function exchangeCrToken(
  profileName: string,
  tokenFile: string = CR_TOKEN_FILE,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  return (await exchangeCrTokenWithExpiry(profileName, tokenFile, fetchFn)).token;
}

/** Like exchangeCrToken, but also returns when the token expires (ms since epoch; 0 if IAM gave no expiry), for callers that cache it. */
export async function exchangeCrTokenWithExpiry(
  profileName: string,
  tokenFile: string = CR_TOKEN_FILE,
  fetchFn: typeof fetch = fetch,
): Promise<{ token: string; expiresAt: number }> {
  let crToken: string;
  try {
    crToken = (await readFile(tokenFile, 'utf-8')).trim();
  } catch {
    throw new Error('No compute resource token: trusted profiles are not enabled for this app.');
  }
  const res = await fetchFn(IAM_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: new URLSearchParams({
      grant_type: 'urn:ibm:params:oauth:grant-type:cr-token',
      cr_token: crToken,
      profile_name: profileName,
    }).toString(),
  });
  if (res.status === 400 || res.status === 401) throw new KeyRejectedError();
  if (!res.ok) throw new UpstreamError(res.status);
  let body: { access_token?: string; expiration?: number };
  try {
    body = (await res.json()) as { access_token?: string; expiration?: number };
  } catch {
    throw new UpstreamError(res.status);
  }
  if (!body.access_token) throw new UpstreamError(res.status);
  return { token: body.access_token, expiresAt: typeof body.expiration === 'number' ? body.expiration * 1000 : 0 };
}

/** Like exchangeToken, but also returns when the token expires (ms since epoch), for callers that cache it. */
export async function exchangeTokenWithExpiry(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ token: string; expiresAt: number; refreshToken?: string }> {
  const res = await fetchFn(IAM_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: new URLSearchParams({
      grant_type: 'urn:ibm:params:oauth:grant-type:apikey',
      apikey: apiKey,
    }).toString(),
  });
  if (res.status === 400 || res.status === 401) throw new KeyRejectedError();
  if (!res.ok) throw new UpstreamError(res.status);
  let body: { access_token?: string; expiration?: number; refresh_token?: string };
  try {
    body = (await res.json()) as { access_token?: string; expiration?: number; refresh_token?: string };
  } catch {
    throw new UpstreamError(res.status);
  }
  if (!body.access_token) throw new UpstreamError(res.status);
  // No expiry in the answer: treat the token as already stale, so a caller that caches it refreshes.
  return {
    token: body.access_token,
    expiresAt: typeof body.expiration === 'number' ? body.expiration * 1000 : 0,
    ...(typeof body.refresh_token === 'string' && body.refresh_token !== '' ? { refreshToken: body.refresh_token } : {}),
  };
}
