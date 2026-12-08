import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ModelName } from '../store/types.js';
import { KINDS, type ChangeKind, type Risk } from './kinds.js';

export type Proposal = {
  /** Links the records of one proposal: proposal, decision, apply, verify. */
  id: string;
  /** The model that proposed it, for the record. */
  model: ModelName;
  /** The conversation and model version it was proposed in, for the records. Absent on a proposal made before issue 225. */
  conversation_id?: string;
  model_version?: string;
  kind: ChangeKind;
  resource_id: string;
  resource_crn: string;
  resource_name: string;
  region: string;
  account_id: string;
  iam_id: string;
  params: Record<string, unknown>;
  risk: Risk;
  summary: string;
  /** Milliseconds since the epoch. */
  exp: number;
};

export class ProposalError extends Error {
  constructor(public readonly code: 'bad_signature' | 'expired' | 'bad_risk' | 'retired_kind') {
    super(
      code === 'bad_signature' ? 'The approval is not valid (signature).' : code === 'retired_kind' ? 'That card is for a kind of change the app no longer makes. Ask for the change again to get a new card.' : code === 'expired' ? 'The approval has expired.' : 'The approval is not valid (risk).',
    );
  }
}

const mac = (body: string, secret: Buffer): string => createHmac('sha256', secret).update(body).digest('base64url');

/** A token is base64url(JSON) + "." + base64url(HMAC-SHA256 of the first part). */
export function signProposal(p: Proposal, secret: Buffer): string {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  return `${body}.${mac(body, secret)}`;
}

export function verifyProposal(token: string, secret: Buffer, now: number): Proposal {
  const [body, given, ...rest] = token.split('.');
  if (!body || !given || rest.length > 0) throw new ProposalError('bad_signature');
  const want = Buffer.from(mac(body, secret));
  const got = Buffer.from(given);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new ProposalError('bad_signature');
  let p: Proposal;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString()) as Proposal;
  } catch {
    throw new ProposalError('bad_signature');
  }
  if (!Object.hasOwn(KINDS, p.kind)) throw new ProposalError('retired_kind');
  if (KINDS[p.kind].risk !== p.risk) throw new ProposalError('bad_risk');
  if (now > p.exp) throw new ProposalError('expired');
  return p;
}
