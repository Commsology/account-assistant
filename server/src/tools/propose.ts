import { randomBytes } from 'node:crypto';
import { KINDS, type ChangeKind } from '../changes/kinds.js';
import { signProposal, type Proposal } from '../changes/proposal.js';
import { UNKNOWN, createRecorder } from '../changes/recorder.js';
import { StoreUnavailable } from '../store/types.js';
import type { ToolContext, ToolResult } from './types.js';

const EXPIRES_MS = 30 * 60_000;

export type Target = { id: string; crn: string; name: string; region: string; params: Record<string, unknown>; summary?: string };

/**
 * Records the proposal, then signs it and sends the card. Nothing here applies a change: the click is /approve.
 * Only the deployment tools use it; every other change on the laptop is a command card (run_command).
 */
export async function issue(
  ctx: ToolContext,
  kind: ChangeKind,
  verb: string,
  target: Target,
  calls: ToolResult['calls'],
): Promise<ToolResult> {
  const cc = ctx.changes;
  if (!cc) throw new Error('Changes are not available in this session.');
  const me = await cc.identity();
  const done = (data: Record<string, unknown>): ToolResult => ({ data, unchecked: [], calls });

  const modelVersion = (await cc.modelVersion?.().catch(() => undefined)) || UNKNOWN;
  const risk = KINDS[kind].risk;
  const p: Proposal = {
    id: randomBytes(6).toString('hex'),
    model: cc.model,
    conversation_id: ctx.conversationId || UNKNOWN,
    model_version: modelVersion,
    kind,
    resource_id: target.id,
    resource_crn: target.crn,
    resource_name: target.name,
    region: target.region,
    account_id: me.accountId,
    iam_id: me.iamId,
    params: target.params,
    risk,
    summary: target.summary ?? `${verb} ${target.name} (${target.id})${target.region ? ` in ${target.region}` : ''}`,
    exp: Date.now() + EXPIRES_MS,
  };
  const record = createRecorder({ store: cc.store, iamId: me.iamId, model: cc.model, redact: cc.redact, conversationId: ctx.conversationId, modelVersion });
  try {
    // The proposal is recorded before anything else: no record, no card, no change.
    await record('proposal', { proposal_id: p.id, kind: p.kind, resource_id: p.resource_id, resource_name: p.resource_name, region: p.region, risk, summary: p.summary, params: p.params });
  } catch (e) {
    if (e instanceof StoreUnavailable) return done({ status: 'refused', reason: 'Records are unavailable, so no change can be proposed.' });
    throw e;
  }
  ctx.emit({ event: 'proposal', data: { token: signProposal(p, cc.secret), proposal: p } });
  return done({ status: 'awaiting_approval', proposal_id: p.id, summary: p.summary, risk });
}
