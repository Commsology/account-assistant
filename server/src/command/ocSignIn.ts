// Signs `oc` in for a conversation (issue 192).
//
// `ibmcloud oc cluster config` writes a kubeconfig with no user, so `oc` is system:anonymous. The app asks the
// cluster's own OAuth server for a token over HTTPS, in this process, with the IBM Cloud key as the Basic-auth
// password (the challenging-client flow `oc login` uses), and writes that token into the conversation's kubeconfig as
// the user. The key is never put in argv or env, and the token goes only into the 0600 kubeconfig and the output check.

import fs from 'node:fs';

const CHALLENGING_CLIENT = 'openshift-challenging-client';
const USER_NAME = 'apikey';
const TIMEOUT_MS = 30_000;
// IBM Cloud's own cluster host names, public (c<N>-e.<region>...) and private (c<N>.private.<region>...). A ROKS
// cluster's OAuth server answers on the same domain (checked against a live cluster).
const ALLOWED_HOST_SUFFIX = '.containers.cloud.ibm.com';
// OpenShift tokens are `sha256~` and url-safe base64. Strict charset, permissive length.
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

export class OcSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcSignInError';
  }
}

// The word-for-word text of a kubeconfig is small and regular, so the few things needed are read and written as
// text. (No YAML library is a dependency of the server.)
function items(text: string, section: string): string[] {
  const m = new RegExp(`^${section}:[ \\t]*\\n((?:[ \\t-].*\\n?|\\n)*)`, 'm').exec(text);
  if (!m) return [];
  return m[1].split(/^(?=- )/m).filter((b) => b.startsWith('- '));
}
const field = (block: string, name: string): string | undefined => {
  const m = new RegExp(`^[ \\t-]*${name}:[ \\t]*(.*)$`, 'm').exec(block);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : undefined;
};
const topLevel = (text: string, name: string): string | undefined => {
  const m = new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(text);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : undefined;
};

/** The API server URL of the current context's cluster, or of the only cluster, or undefined. */
export function kubeServer(text: string): string | undefined {
  const clusters = items(text, 'clusters');
  const contexts = items(text, 'contexts');
  const current = topLevel(text, 'current-context');
  const context = contexts.find((c) => field(c, 'name') === current);
  const wanted = context ? field(context, 'cluster') : undefined;
  const cluster = clusters.find((c) => field(c, 'name') === wanted) ?? (clusters.length === 1 ? clusters[0] : undefined);
  return cluster ? field(cluster, 'server') : undefined;
}

/** True when the kubeconfig has no users, so `oc` is anonymous. */
export function hasNoUser(text: string): boolean {
  return /^users:[ \t]*(null|\[\])?[ \t]*$/m.test(text) && items(text, 'users').length === 0;
}

// The key may only go to an https address on an IBM Cloud cluster host, with no credentials in it. A plain message,
// never the key, says what was wrong.
function checkIbmUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OcSignInError(`${what} is not a valid address`);
  }
  if (url.protocol !== 'https:') throw new OcSignInError(`${what} is not an https address, so the key was not sent`);
  const host = url.hostname.toLowerCase();
  if (url.username !== '' || url.password !== '' || !host.endsWith(ALLOWED_HOST_SUFFIX) || host.length === ALLOWED_HOST_SUFFIX.length) {
    throw new OcSignInError(`${what} is not an IBM Cloud cluster address (*${ALLOWED_HOST_SUFFIX}), so the key was not sent`);
  }
  return url;
}

/** The kubeconfig text with its users replaced by one user that holds the token, and every context pointing at it. */
export function withUserToken(text: string, token: string): string {
  const noUsers = text.replace(/^users:[ \t]*\n(?:[ \t-].*\n?|\n)*/m, '').replace(/^users:.*\n?/m, '');
  const pointed = noUsers
    .split('\n')
    .map((line) => (/^ {4}user:/.test(line) ? `    user: ${USER_NAME}` : line))
    .join('\n');
  const withUserLines = pointed.replace(/^(- context:\n(?: {4}.*\n)*?)( {2}name:)/gm, (all, body: string, name: string) =>
    /^ {4}user:/m.test(body) ? all : `${body}    user: ${USER_NAME}\n${name}`,
  );
  const tail = withUserLines.endsWith('\n') ? '' : '\n';
  return `${withUserLines}${tail}users:\n- name: ${USER_NAME}\n  user:\n    token: ${JSON.stringify(token)}\n`;
}

/** Asks the cluster's OAuth server for a token for the key's user. Throws OcSignInError with a plain message. */
export async function fetchOcToken(server: string, key: string, signal: AbortSignal, fetchFn: typeof fetch = fetch): Promise<string> {
  const api = checkIbmUrl(server, "the cluster's API server address");
  const stop = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const get = (url: string, headers: Record<string, string> = {}) => fetchFn(url, { headers, redirect: 'manual', signal: stop });
  try {
    const meta = await get(`${api.origin}/.well-known/oauth-authorization-server`);
    if (!meta.ok) throw new OcSignInError(`the cluster's sign-in service answered ${meta.status}`);
    const endpoint = ((await meta.json()) as { authorization_endpoint?: unknown }).authorization_endpoint;
    if (typeof endpoint !== 'string') throw new OcSignInError("the cluster's sign-in service did not name its authorize address");
    const url = `${checkIbmUrl(endpoint, "the cluster's authorize address").href}?client_id=${CHALLENGING_CLIENT}&response_type=token`;
    const basic = Buffer.from(`${USER_NAME}:${key}`).toString('base64');
    const r = await get(url, { Authorization: `Basic ${basic}`, 'X-CSRF-Token': '1' });
    const location = r.headers.get('location') ?? '';
    const token = /[#&?]access_token=([^&]+)/.exec(location)?.[1];
    if (r.status < 300 || r.status >= 400 || token === undefined) {
      throw new OcSignInError(`the cluster did not give a token (it answered ${r.status})`);
    }
    const value = decodeURIComponent(token);
    if (!TOKEN_SHAPE.test(value)) throw new OcSignInError('the cluster gave a token in an unexpected form, so it was not used');
    return value;
  } catch (e) {
    if (e instanceof OcSignInError) throw e;
    throw new OcSignInError(`the cluster's sign-in service could not be reached (${(e as { name?: string }).name ?? 'error'})`);
  }
}

const RUN_CONFIG = 'run `ibmcloud oc cluster config -c <cluster>` first';

/**
 * The API server addresses (scheme and host, lower case) that `ibmcloud oc cluster get --output json` names for a
 * cluster: the master URL and the public and private service endpoints. The app runs that command itself, so this
 * is never read from the kubeconfig a program could have edited.
 */
export function clusterAddresses(json: string): string[] {
  let data: { masterURL?: unknown; serviceEndpoints?: { publicServiceEndpointURL?: unknown; privateServiceEndpointURL?: unknown } };
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  const raw = [data.masterURL, data.serviceEndpoints?.publicServiceEndpointURL, data.serviceEndpoints?.privateServiceEndpointURL];
  const out: string[] = [];
  for (const r of raw) {
    if (typeof r !== 'string') continue;
    try {
      out.push(new URL(r).origin.toLowerCase());
    } catch {
      // not an address
    }
  }
  return out;
}

/** The cluster's ID and name from `ibmcloud oc cluster get --output json`, which the app ran itself; undefined without an ID. */
export function clusterIdentity(json: string): { id: string; name: string } | undefined {
  let data: { id?: unknown; name?: unknown };
  try {
    data = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof data?.id !== 'string' || data.id === '') return undefined;
  return { id: data.id, name: typeof data.name === 'string' && data.name !== '' ? data.name : data.id };
}

/** Reads, rewrites and saves the kubeconfig at `file`. Returns the new token, or undefined when there is nothing to sign in to. `pinned` is the addresses the app got itself; the key goes to no other. */
export async function signOcIn(file: string, key: string, signal: AbortSignal, opts: { force: boolean; pinned: readonly string[]; fetchFn?: typeof fetch }): Promise<string | undefined> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  if (!opts.force && !hasNoUser(text)) return undefined;
  const server = kubeServer(text);
  if (server === undefined) return undefined;
  let origin: string | undefined;
  try {
    origin = new URL(server).origin.toLowerCase();
  } catch {
    // checkIbmUrl gives the plain error below
  }
  if (opts.pinned.length === 0) throw new OcSignInError(`the app has not run cluster config in this conversation, so it does not know which cluster to sign in to; ${RUN_CONFIG}`);
  if (origin !== undefined && !opts.pinned.includes(origin)) {
    throw new OcSignInError(`the kubeconfig's server address ${origin} is not the address the app got from ibmcloud oc cluster config in this conversation, so the key was not sent; ${RUN_CONFIG}`);
  }
  const token = await fetchOcToken(server, key, signal, opts.fetchFn);
  const out = withUserToken(text, token);
  fs.writeFileSync(file, out, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return token;
}
