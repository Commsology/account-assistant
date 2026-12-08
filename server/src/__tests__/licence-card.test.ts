import { describe, expect, it } from 'vitest';
import { LICENCE_TTL_MS, signLicenceCard, verifyLicenceCard, type LicenceCard } from '../bob/licenceCard.js';
import { CARD_TTL_MS, CardError, signCard, verifyCard, type CommandCard } from '../command/card.js';
import { ProposalError, signProposal, verifyProposal, type Proposal } from '../changes/proposal.js';

const secret = Buffer.alloc(32, 7);

const licence = (over: Partial<LicenceCard> = {}): LicenceCard => ({
  id: 'lic-1',
  kind: 'bob_licence',
  files: ['/opt/bob/ibm-licence/license.txt'],
  conversation_id: 'conv-1',
  iam_id: 'IBMid-1',
  account_id: 'acc-1',
  exp: Date.now() + LICENCE_TTL_MS,
  ...over,
});

const command = (): CommandCard => ({
  id: 'card-1',
  lines: ['ibmcloud is vpc-create v1'],
  targets: [],
  why: 'x',
  risk: 'medium',
  deletes: false,
  conversation_id: 'conv-1',
  iam_id: 'IBMid-1',
  account_id: 'acc-1',
  model: 'bob',
  named: [],
  exp: Date.now() + CARD_TTL_MS,
  place: null,
  work: '0'.repeat(64),
  preview: '',
  fingerprint: null,
  delete_checks: null,
  confirm: null,
});

describe('licence card', () => {
  it('round-trips and starts with its own prefix', () => {
    const token = signLicenceCard(licence(), secret);
    expect(token.startsWith('lic.')).toBe(true);
    expect(verifyLicenceCard(token, secret, Date.now())).toEqual(licence({ exp: verifyLicenceCard(token, secret, Date.now()).exp }));
  });

  it('is refused when changed, signed with another secret, or expired', () => {
    const token = signLicenceCard(licence(), secret);
    const [, body, mac] = token.split('.');
    const changed = Buffer.from(JSON.stringify({ ...licence(), iam_id: 'IBMid-2' })).toString('base64url');
    expect(() => verifyLicenceCard(`lic.${changed}.${mac}`, secret, Date.now())).toThrow(CardError);
    expect(() => verifyLicenceCard(signLicenceCard(licence(), Buffer.alloc(32, 8)), secret, Date.now())).toThrow(CardError);
    expect(() => verifyLicenceCard(token, secret, Date.now() + LICENCE_TTL_MS + 1000)).toThrow(/expired/);
    expect(body).toBeTruthy();
  });

  it('a licence card cannot pass as a command card, and a command card cannot pass as a licence card', () => {
    const lic = signLicenceCard(licence(), secret);
    const cmd = signCard(command(), secret);
    expect(() => verifyCard(lic, secret, Date.now())).toThrow(CardError);
    expect(() => verifyLicenceCard(cmd, secret, Date.now())).toThrow(CardError);
    // The same body under the other prefix: the prefix is inside the MAC.
    expect(() => verifyCard(`cmd.${lic.slice(4)}`, secret, Date.now())).toThrow(CardError);
    expect(() => verifyLicenceCard(`lic.${cmd.slice(4)}`, secret, Date.now())).toThrow(CardError);
  });

  it('a licence card cannot pass as a proposal, nor a proposal as a licence card', () => {
    const lic = signLicenceCard(licence(), secret);
    expect(() => verifyProposal(lic, secret, Date.now())).toThrow(ProposalError);
    expect(() => verifyProposal(lic.slice(4), secret, Date.now())).toThrow(ProposalError);
    const p = { id: 'p1', kind: 'deploy_package', params: {}, summary: 's', risk: 'high', iam_id: 'IBMid-1', account_id: 'acc-1', model: 'bob', conversation_id: 'c', exp: Date.now() + 60_000 } as unknown as Proposal;
    const ptoken = signProposal(p, secret);
    expect(() => verifyLicenceCard(ptoken, secret, Date.now())).toThrow(CardError);
    expect(() => verifyLicenceCard(`lic.${ptoken}`, secret, Date.now())).toThrow(CardError);
  });

  it('carries only the licence kind, and no lines', () => {
    const forged = Buffer.from(JSON.stringify({ ...licence(), kind: 'command', lines: ['ibmcloud is vpc-delete v1'] })).toString('base64url');
    expect(() => verifyLicenceCard(`lic.${forged}.x`, secret, Date.now())).toThrow(CardError);
  });
});
