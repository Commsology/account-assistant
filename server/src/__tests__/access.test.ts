import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { accessLists, isAllowed, NOT_LISTED, BUILDS_NOT_AVAILABLE, type AccessLists } from '../access.js';
import { createApp } from '../app.js';
import { DeployService } from '../deploy/service.js';
import { createMemoryStore } from '../store/memory.js';
import type { Entry } from '../corpus/types.js';
import type { ToolContext } from '../tools/types.js';
import { KEYS_URL, jwksFetch, makeKey, mintToken } from './iam-token-helper.js';

const L = (over: Partial<AccessLists> = {}): AccessLists => ({ users: [], accounts: [], appAccount: 'app', ...over });

describe('accessLists', () => {
  it('splits on commas, trims, drops empties and lower-cases', () => {
    expect(accessLists({ AA_ALLOWED_USERS: ' IBMid-A , ,ibmid-b,', AA_ALLOWED_ACCOUNTS: 'X1', AA_APP_ACCOUNT: ' App ' })).toEqual({ users: ['ibmid-a', 'ibmid-b'], accounts: ['x1'], appAccount: 'app' });
  });
  it('has no app account when unset', () => {
    expect(accessLists({}).appAccount).toBeUndefined();
  });
});

describe('isAllowed', () => {
  it('matches the users list ignoring case and spaces', () => {
    expect(isAllowed({ iamId: ' IBMID-A ', accountId: 'other' }, L({ users: ['ibmid-a'] }))).toBe(true);
  });
  it('matches the accounts list', () => {
    expect(isAllowed({ iamId: 'u', accountId: 'Acc1' }, L({ accounts: ['acc1'] }))).toBe(true);
    expect(isAllowed({ iamId: 'u', accountId: 'acc2' }, L({ accounts: ['acc1'] }))).toBe(false);
  });
  it('with both lists empty allows the app account and refuses another', () => {
    expect(isAllowed({ iamId: 'u', accountId: 'app' }, L())).toBe(true);
    expect(isAllowed({ iamId: 'u', accountId: 'other' }, L())).toBe(false);
  });
  it('with no app account and empty lists refuses everyone', () => {
    expect(isAllowed({ iamId: 'u', accountId: 'app' }, L({ appAccount: undefined }))).toBe(false);
  });
  it('a service ID is not let in by its account (listed, or the app account): only by its own IAM ID (issue 243)', () => {
    const sid = 'iam-ServiceId-1234abcd-0000-4000-8000-000000000001';
    expect(isAllowed({ iamId: sid, accountId: 'acc1' }, L({ accounts: ['acc1'] }))).toBe(false);
    expect(isAllowed({ iamId: sid, accountId: 'app' }, L())).toBe(false);
    expect(isAllowed({ iamId: sid, accountId: 'acc1' }, L({ users: [sid.toLowerCase()] }))).toBe(true);
  });
  it('a trusted profile is treated like a service ID', () => {
    const p = 'iam-Profile-1234abcd-0000-4000-8000-000000000001';
    expect(isAllowed({ iamId: p, accountId: 'acc1' }, L({ accounts: ['acc1'] }))).toBe(false);
    expect(isAllowed({ iamId: p, accountId: 'acc1' }, L({ users: [p.toLowerCase()] }))).toBe(true);
  });
  it('refuses an empty account id', () => {
    expect(isAllowed({ iamId: 'u1', accountId: '' }, L({ users: ['u1'], accounts: [''], appAccount: '' }))).toBe(false);
  });
});

const key = makeKey('k1');
const jwks = jwksFetch(() => [key]);
// The service looks nothing up with a key: a Bearer token is checked against IBM's published keys and nothing else.
const net = vi.fn(async (input: string | URL | Request) => {
  const url = String(input);
  if (url === KEYS_URL) return jwks.fetch(url);
  throw new Error(`unexpected ${url}`);
});
const appWith = (access: AccessLists) => createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, access });
const bearer = () => `Bearer ${mintToken(key)}`;

it('the refusal names the account owner by role', () => {
  expect(NOT_LISTED).toBe('You are not on the list for this app; ask the account owner.');
});

describe('routes refuse unlisted callers', () => {
  const unlisted = L({ appAccount: 'someone-else' });
  it('a route behind requireCaller gives 403 not_listed', async () => {
    const r = await request(appWith(unlisted)).get('/api/deployments').set('Authorization', bearer());
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: NOT_LISTED, code: 'not_listed' });
  });
  it('so does the records route', async () => {
    const r = await request(appWith(unlisted)).get('/api/records').set('Authorization', bearer());
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: NOT_LISTED, code: 'not_listed' });
  });
  it('a listed caller passes', async () => {
    const a = appWith(L({ users: ['ibmid-a'] }));
    expect((await request(a).get('/api/records').set('Authorization', bearer())).status).toBe(200);
    expect((await request(a).get('/api/deployments').set('Authorization', bearer())).status).toBe(200);
  });
});

describe('builds stay in the app account', () => {
  const entry = { id: 'cat-1', type: 'deployable', deploys_with: 'projects', title: 'T', flavors: [{ name: 'standard', label: 'S', version: '1', version_locator: 'l', inputs: [] }] } as unknown as Entry;
  const setup = (appAccount: string | undefined) => {
    const store = createMemoryStore();
    const projects = { createProject: vi.fn(), createConfig: vi.fn(), validate: vi.fn() };
    const svc = new DeployService({ projects: projects as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus: { ready: async () => undefined, get: () => entry }, appAccount });
    const ctx = { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: () => undefined, changes: { identity: async () => ({ iamId: 'u1', accountId: 'acc' }), store, secret: Buffer.alloc(1), model: 'claude' } } as unknown as ToolContext;
    return { svc, store, projects, ctx };
  };
  const input = { entry_id: 'cat-1', flavor: 'standard', name: 'n', region: 'eu-de', inputs: {} };
  it('refuses a plan from another account and stores nothing', async () => {
    const { svc, store, projects, ctx } = setup('app');
    await expect(svc.plan(ctx, input)).rejects.toThrow(BUILDS_NOT_AVAILABLE);
    expect(projects.createConfig).not.toHaveBeenCalled();
    expect(await store.listDeployments('u1')).toEqual([]);
  });
  it('refuses everyone when no app account is set', async () => {
    const { svc, ctx } = setup(undefined);
    await expect(svc.plan(ctx, input)).rejects.toThrow(BUILDS_NOT_AVAILABLE);
  });
});
