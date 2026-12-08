import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startLocalService } from '../local/localService.js';
import { createServiceClient } from '../local/service.js';
import { KINDS } from '../changes/kinds.js';
import { signProposal } from '../changes/proposal.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import { makeKey, mintToken } from './iam-token-helper.js';

// The folder store the service builds, wrapped so a test can make writing a record fail.
const failing = { records: false };
vi.mock('../store/file.js', async () => {
  const real = await vi.importActual<typeof import('../store/file.js')>('../store/file.js');
  return {
    ...real,
    createFileStore: (dir: string): Store => {
      const inner = real.createFileStore(dir);
      return {
        ...inner,
        appendRecord: async (e) => {
          if (failing.records) throw new StoreUnavailable();
          return inner.appendRecord(e);
        },
      };
    },
  };
});

const realFetch = globalThis.fetch;
const key = makeKey('local-approvals');
const ACCOUNT = 'acct-1';
const OWNER = { iamId: 'IBMid-u', account: ACCOUNT };

function iam(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
    if (url === 'https://iam.cloud.ibm.com/identity/keys') return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
    if (url.includes('/identity/token')) {
      const claims = { iam_id: 'IBMid-u', account: { bss: ACCOUNT } };
      return new Response(JSON.stringify({ access_token: mintToken(key, { claims }), expiration: 9999999999 }), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
}

const homes: string[] = [];
afterEach(() => {
  failing.records = false;
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const secret = randomBytes(32);
async function start() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-appr-'));
  homes.push(h);
  const calls: string[] = [];
  const f = iam(calls);
  const svc = await startLocalService({ home: h, owner: OWNER, secret, key: 'test-key', fetch: f });
  const client = createServiceClient({ baseUrl: svc.url, ibmKey: 'fake-ibm-key', serviceToken: svc.token, fetch: f });
  return { svc, client, calls, home: h };
}
const card = (id: string, signWith: Buffer = secret): string =>
  signProposal(
    { id, model: 'claude', kind: 'deploy_package', resource_id: 'd-1', resource_crn: '', resource_name: 'App', region: 'eu-de', account_id: ACCOUNT, iam_id: 'IBMid-u', params: { deployment_id: 'd-1' }, risk: KINDS.deploy_package.risk, summary: 's', exp: Date.now() + 60_000 },
    signWith,
  );
/** Outbound calls other than the laptop's own, IAM, and the corpus refresh that runs in the background. Any other call would be a change being made. */
const changeCalls = (calls: string[]): string[] =>
  calls.filter((u) => !u.startsWith('http://127.0.0.1:') && !u.includes('iam.cloud.ibm.com') && !/globalcatalog\.cloud\.ibm\.com|cloud\.ibm\.com\/docs\/api\/search|ibm\.com\/content\/sitemap/.test(u));
const decisions = (home: string): string[] => {
  const dir = path.join(home, 'service', 'records');
  return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf-8')) : [];
};

// A card signed in an earlier run and refused after a restart is covered in local-service-start.test.ts.
describe('the laptop running its own service keeps the approval rules', () => {
  it('refuses a card that is not signed by this service, and a missing one', async () => {
    const { svc, client, calls } = await start();
    try {
      await expect(client.approve(card('p-1', randomBytes(32)), 'approve')).rejects.toThrow(/signature/);
      const bad = await realFetch(`${svc.url}/api/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${svc.token}` }, body: JSON.stringify({ decision: 'approve' }) });
      expect(bad.status).toBe(400);
      expect(changeCalls(calls)).toEqual([]);
    } finally {
      await svc.close();
    }
  });

  it('refuses an approval when no decision record can be written, runs nothing, and keeps the card usable', async () => {
    const { svc, client, calls, home: h } = await start();
    try {
      failing.records = true;
      await expect(client.approve(card('p-2'), 'approve')).rejects.toThrow(/Records are unavailable, so no change was made/);
      expect(changeCalls(calls)).toEqual([]);
      expect(fs.existsSync(path.join(h, 'service', 'deployments'))).toBe(false);
      failing.records = false;
      expect(await client.approve(card('p-2'), 'decline')).toMatchObject({ declined: true });
      expect(decisions(h).join('')).toMatch(/"decision":"decline"/);
    } finally {
      await svc.close();
    }
  });

  it('refuses a card the second time it is used', async () => {
    const { svc, client } = await start();
    try {
      expect(await client.approve(card('p-3'), 'decline')).toMatchObject({ declined: true });
      await expect(client.approve(card('p-3'), 'decline')).rejects.toThrow(/already been used/);
      await expect(client.approve(card('p-3'), 'approve')).rejects.toThrow(/already been used/);
    } finally {
      await svc.close();
    }
  });

  it('runs the build check for the owner\'s account and passes it', async () => {
    const { svc, client } = await start();
    try {
      // Only a plan that got past the build check can say the entry is unknown. With the check removed or failing, the answer would differ.
      const own = await client.callTool('plan_deployment', { entry_id: 'no-such-entry', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] }, 'claude');
      expect(own.result.data).toEqual({ refused: true, reason: 'No corpus entry has the id no-such-entry.' });
      // The service's app account is always the owner's account, and only the app that holds this run's token can call the service, so a caller
      // that fails the build check cannot reach it here: BUILDS_NOT_AVAILABLE is covered in access.test.ts and routes-approve-deploy.test.ts.
    } finally {
      await svc.close();
    }
  });

  it('the gate refuses an IAM token of another account in plain words', async () => {
    const { svc } = await start();
    try {
      const other = await realFetch(`${svc.url}/api/tools/plan_deployment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mintToken(key, { claims: { iam_id: 'IBMid-u', account: { bss: 'another-account' } } })}` },
        body: JSON.stringify({ model: 'claude', input: { entry_id: 'e', flavor: 'f', name: 'n', region: 'eu-de', inputs: [] } }),
      });
      expect(other.status).toBe(401);
      expect(((await other.json()) as { error: string }).error).toMatch(/answers only to the app that started it/);
    } finally {
      await svc.close();
    }
  });
});
