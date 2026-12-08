import { describe, expect, it } from 'vitest';
import { KINDS } from '../changes/kinds.js';
import { ProposalError, signProposal, verifyProposal, type Proposal } from '../changes/proposal.js';

const secret = Buffer.alloc(32, 7);
const now = 1_000_000;
const base: Proposal = {
  id: 'p-1',
  model: 'claude',
  kind: 'deploy_package',
  resource_id: 'r010-vol-1',
  resource_crn: 'crn:v1:bluemix:public:is:eu-de:a/acc::volume:r010-vol-1',
  resource_name: 'old-data',
  region: 'eu-de',
  account_id: 'acc',
  iam_id: 'IBMid-a',
  params: {},
  risk: 'high',
  summary: 'Deploy My app to eu-de',
  exp: now + 1000,
};

describe('proposal tokens', () => {
  it('round-trips a proposal', () => {
    expect(verifyProposal(signProposal(base, secret), secret, now)).toEqual(base);
  });

  it('rejects a token with one byte changed', () => {
    const t = signProposal(base, secret);
    const bad = t.slice(0, 10) + (t[10] === 'A' ? 'B' : 'A') + t.slice(11);
    expect(() => verifyProposal(bad, secret, now)).toThrowError(ProposalError);
    try {
      verifyProposal(bad, secret, now);
    } catch (e) {
      expect((e as ProposalError).code).toBe('bad_signature');
    }
  });

  it('rejects an edited resource id even when the signature part is kept', () => {
    const [body, mac] = signProposal(base, secret).split('.');
    const edited = Buffer.from(JSON.stringify({ ...base, resource_id: 'r010-vol-2' })).toString('base64url');
    expect(edited).not.toBe(body);
    expect(() => verifyProposal(`${edited}.${mac}`, secret, now)).toThrowError(/signature/);
  });

  it('rejects an expired token', () => {
    const t = signProposal(base, secret);
    expect(() => verifyProposal(t, secret, now + 1001)).toThrowError(ProposalError);
    try {
      verifyProposal(t, secret, now + 1001);
    } catch (e) {
      expect((e as ProposalError).code).toBe('expired');
    }
  });

  it('rejects a token signed with another secret', () => {
    const t = signProposal(base, Buffer.alloc(32, 9));
    expect(() => verifyProposal(t, secret, now)).toThrowError(/signature/);
  });

  it('rejects garbage', () => {
    for (const t of ['', 'abc', 'a.b', '....']) expect(() => verifyProposal(t, secret, now)).toThrowError(ProposalError);
  });

  it('takes the risk from the table: a proposal whose risk disagrees is refused', () => {
    const lie = { ...base, risk: 'low' as const };
    expect(() => verifyProposal(signProposal(lie, secret), secret, now)).toThrowError(/risk/);
  });
});

describe('change kinds', () => {
  it('the service signs only the build kinds: the group create and use cards at medium risk, deploy, remove and group delete at high', () => {
    expect(KINDS).toEqual({
      create_resource_group: { label: "Create a build's own resource group", risk: 'medium' },
      use_resource_group: { label: 'Allow a build to use an existing resource group', risk: 'medium' },
      deploy_package: { label: 'Deploy an IBM package', risk: 'high' },
      remove_deployment: { label: 'Remove a deployment and everything it created', risk: 'high' },
      delete_resource_group: { label: 'Delete a resource group a removed build created', risk: 'high' },
    });
  });

  it('a signed card of any other kind is refused as retired, whatever its risk', () => {
    for (const kind of ['tag_resource', 'untag_resource', 'stop_server', 'start_server', 'delete_volume', 'delete_vpc', 'constructor', '__proto__']) {
      const old = { ...base, kind, risk: 'high' } as never;
      expect(() => verifyProposal(signProposal(old, secret), secret, now)).toThrowError(/no longer makes/);
    }
  });
});
