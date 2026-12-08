// aa doctor's identity check (issue 218). It names who each key is, from the key's own IAM token, and reads the read
// key's own access policies, and those of its access groups, with the read key itself. It never tries a write.

import { KeyRejectedError } from '../ibm/errors.js';
import { tokenIdentity, type TokenIdentity } from '../ibm/identity.js';
import { exchangeToken } from '../ibm/token.js';
import { USER_AGENT } from '../ibm/userAgent.js';

/** The only roles counted as read-only, by their whole ID. Any other role, a custom one with the same name included, may write. */
export const READ_ONLY_ROLES = ['crn:v1:bluemix:public:iam::::role:Viewer', 'crn:v1:bluemix:public:iam::::serviceRole:Reader'];

const IAM = 'https://iam.cloud.ibm.com';

export type Who = TokenIdentity | 'rejected' | 'unreachable';
export type Rights = { policies: number; roles: string[]; writeRoles: string[]; groups: string[]; unchecked: string[] };
export type IdentityReport = { read?: Who; write?: Who; rights?: Rights | 'unreadable' };

type Policy = { roles?: { role_id?: unknown }[]; resources?: { attributes?: { name?: unknown; value?: unknown }[] }[] };

async function who(key: string, fetchFn: typeof fetch): Promise<{ who: Who; token?: string; account?: string }> {
  let token: string;
  try {
    token = await exchangeToken(key, fetchFn);
  } catch (e) {
    return { who: e instanceof KeyRejectedError ? 'rejected' : 'unreachable' };
  }
  const id = tokenIdentity(token);
  if (!id) return { who: 'unreachable' };
  let account: string | undefined;
  try {
    account = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8')) as { account?: { bss?: string } }).account?.bss;
  } catch {
    account = undefined;
  }
  return { who: id, token, account };
}

async function getJson(url: string, token: string, fetchFn: typeof fetch): Promise<unknown | undefined> {
  try {
    const r = await fetchFn(url, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT } });
    return r.ok ? await r.json() : undefined;
  } catch {
    return undefined;
  }
}

/** Each role of each policy, as "Role (service)", and whether it is read-only. */
function rolesOf(policies: Policy[], via?: string): { id: string; role: string; label: string }[] {
  return policies.flatMap((p) => {
    const attrs = (p.resources ?? []).flatMap((r) => r.attributes ?? []);
    const service = attrs.find((a) => a.name === 'serviceName')?.value;
    const where = `${typeof service === 'string' ? service : 'all'}${via ? `, through access group ${via}` : ''}`;
    return (p.roles ?? []).map((r) => {
      const id = String(r.role_id ?? '');
      const role = id.split(':').pop() ?? '';
      return { id, role, label: `${role} (${where})` };
    });
  });
}

export async function checkIdentities(keys: { read?: string; write?: string }, fetchFn: typeof fetch = fetch): Promise<IdentityReport> {
  const out: IdentityReport = {};
  if (keys.write) out.write = (await who(keys.write, fetchFn)).who;
  if (!keys.read) return out;
  const read = await who(keys.read, fetchFn);
  out.read = read.who;
  if (typeof read.who !== 'object' || read.token === undefined || read.account === undefined) return out;
  const account = encodeURIComponent(read.account);
  const iamId = encodeURIComponent(read.who.iamId);
  const own = (await getJson(`${IAM}/v1/policies?account_id=${account}&iam_id=${iamId}&type=access`, read.token, fetchFn)) as { policies?: Policy[] } | undefined;
  if (own?.policies === undefined) {
    out.rights = 'unreadable';
    return out;
  }
  const found = rolesOf(own.policies);
  let policies = own.policies.length;
  const groups: string[] = [];
  const unchecked: string[] = [];
  const g = (await getJson(`${IAM}/v2/groups?account_id=${account}&iam_id=${iamId}`, read.token, fetchFn)) as { groups?: { id?: unknown; name?: unknown }[] } | undefined;
  if (g?.groups === undefined) unchecked.push('(the list of access groups)');
  for (const group of g?.groups ?? []) {
    const name = typeof group.name === 'string' ? group.name : String(group.id);
    groups.push(name);
    const gp = (await getJson(`${IAM}/v1/policies?account_id=${account}&access_group_id=${encodeURIComponent(String(group.id))}&type=access`, read.token, fetchFn)) as { policies?: Policy[] } | undefined;
    if (gp?.policies === undefined) {
      unchecked.push(name);
      continue;
    }
    policies += gp.policies.length;
    found.push(...rolesOf(gp.policies, name));
  }
  out.rights = {
    policies,
    roles: [...new Set(found.map((f) => f.role))],
    writeRoles: found.filter((f) => !READ_ONLY_ROLES.includes(f.id)).map((f) => f.label),
    groups,
    unchecked,
  };
  return out;
}
