// Issue 218: aa doctor's identity check. It only reads (tokens, its own policies, its access groups); nothing writes.
import { describe, expect, it } from 'vitest';
import { checkIdentities, READ_ONLY_ROLES } from '../cli/identities.js';

const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const READ = 'fake-read-key-aaaa';
const WRITE = 'fake-write-key-bbbb';
const role = (r: string) => ({ role_id: `crn:v1:bluemix:public:iam::::${r}` });
const policy = (roles: string[], service?: string) => ({
  roles: roles.map(role),
  resources: [{ attributes: [{ name: 'accountId', value: 'acc1' }, ...(service ? [{ name: 'serviceName', value: service }] : [])] }],
});

function net(over: { policies?: unknown[]; groups?: { id: string; name: string }[]; groupPolicies?: Record<string, Response>; readRejected?: boolean } = {}) {
  const calls: { url: string; method: string; auth?: string; body?: string }[] = [];
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, auth: (init.headers as Record<string, string>)?.Authorization, body: init.body ? String(init.body) : undefined });
    if (url.includes('/identity/token')) {
      const key = new URLSearchParams(String(init.body)).get('apikey');
      if (key === READ && over.readRejected) return json(400, {});
      const claims = key === READ
        ? { iam_id: 'iam-ServiceId-r1', name: 'aa-reader', sub_type: 'ServiceId', account: { bss: 'acc1' } }
        : { iam_id: 'IBMid-w1', name: 'Pat Example', account: { bss: 'acc1' } };
      return json(200, { access_token: jwt(claims), expiration: 9999999999 });
    }
    if (url.includes('/v1/policies') && url.includes('access_group_id=')) {
      const id = new URL(url).searchParams.get('access_group_id')!;
      return over.groupPolicies?.[id] ?? json(200, { policies: [] });
    }
    if (url.includes('/v1/policies')) return json(200, { policies: over.policies ?? [policy(['role:Viewer']), policy(['serviceRole:Reader'], 'containers-kubernetes')] });
    if (url.includes('/v2/groups')) return json(200, { groups: over.groups ?? [{ id: 'AccessGroupId-PublicAccess', name: 'Public Access' }] });
    return json(404, {});
  }) as typeof fetch;
  return { f, calls };
}

describe('checkIdentities', () => {
  it('names both identities from their own tokens and finds a read-only read key', async () => {
    const n = net();
    const r = await checkIdentities({ read: READ, write: WRITE }, n.f);
    expect(r.read).toEqual({ name: 'aa-reader', iamId: 'iam-ServiceId-r1', serviceId: true });
    expect(r.write).toEqual({ name: 'Pat Example', iamId: 'IBMid-w1', serviceId: false });
    expect(r.rights).toMatchObject({ policies: 2, writeRoles: [], groups: ['Public Access'], unchecked: [] });
  });

  it('only reads: every call but the token exchange is a GET, and the policy reads use the read key only', async () => {
    const n = net();
    await checkIdentities({ read: READ, write: WRITE }, n.f);
    const others = n.calls.filter((c) => !c.url.includes('/identity/token'));
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((c) => c.method === 'GET')).toBe(true);
    const readToken = n.calls.findIndex((c) => c.body?.includes(READ));
    expect(readToken).toBeGreaterThanOrEqual(0);
    expect(others.every((c) => !JSON.stringify(c).includes(WRITE) && !JSON.stringify(c).includes(READ))).toBe(true);
  });

  it('a role that is not Viewer or Reader is a write role, named with its service', async () => {
    const n = net({ policies: [policy(['role:Viewer']), policy(['role:Editor'], 'is')] });
    const r = await checkIdentities({ read: READ, write: WRITE }, n.f);
    expect(r.rights).toMatchObject({ writeRoles: ['Editor (is)'] });
  });

  it("an access group's policies count, and a group whose policies cannot be read is named as not checked", async () => {
    const n = net({
      groups: [{ id: 'g1', name: 'ops-team' }, { id: 'g2', name: 'admins' }],
      groupPolicies: { g1: json(403, {}), g2: json(200, { policies: [policy(['role:Administrator'])] }) },
    });
    const r = await checkIdentities({ read: READ, write: WRITE }, n.f);
    expect(r.rights).toMatchObject({ unchecked: ['ops-team'], writeRoles: ['Administrator (all, through access group admins)'] });
  });

  it('a rejected read key is reported, and no policy is read', async () => {
    const n = net({ readRejected: true });
    const r = await checkIdentities({ read: READ, write: WRITE }, n.f);
    expect(r.read).toBe('rejected');
    expect(r.rights).toBeUndefined();
  });

  it('only the IAM Viewer and Reader roles count as read-only, by their whole ID', async () => {
    expect(READ_ONLY_ROLES).toEqual(['crn:v1:bluemix:public:iam::::role:Viewer', 'crn:v1:bluemix:public:iam::::serviceRole:Reader']);
    // A custom role whose name ends in Reader is not the IAM Reader role.
    const custom = { roles: [{ role_id: 'crn:v1:bluemix:public:is::::serviceRole:PowerReader' }, { role_id: 'crn:v1:bluemix:public:is::::serviceRole:Reader' }], resources: [{ attributes: [{ name: 'serviceName', value: 'is' }] }] };
    const r = await checkIdentities({ read: READ, write: WRITE }, net({ policies: [custom] }).f);
    expect(r.rights).toMatchObject({ writeRoles: ['PowerReader (is)', 'Reader (is)'] });
  });
});
