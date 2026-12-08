import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { ProposalError, verifyProposal, type Proposal } from '../changes/proposal.js';
import { createRecorder } from '../changes/recorder.js';
import { startCreateGroup, startDeleteGroup, startDeploy, startRemove, startUseGroup } from '../deploy/actions.js';
import type { DeployService } from '../deploy/service.js';
import type { IbmClient } from '../ibm/client.js';
import type { AccessLists } from '../access.js';
import { callerClient, callerRedact, requireCaller } from '../middleware/caller.js';
import type { CallerIdentity } from '../middleware/identity.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import type { ToolContext } from '../tools/types.js';

export interface ChangeDeps {
  store: Store;
  secret: Buffer;
  fetch: typeof fetch;
  /** Starts and removes deployments. Without it a deployment card cannot be approved. */
  deploy?: DeployService;
  /** Who may use the app. */
  access: AccessLists;
  /** Who is calling. The hosted service verifies the caller's IAM token; the laptop's own service gives its own. */
  caller?: RequestHandler;
}

const body = z.object({ token: z.string().min(1).max(8000), decision: z.enum(['approve', 'decline']) });
const DOWN = { error: 'Records are unavailable, so no change was made. Try again in a moment.' };

/** For a deploy card of a custom build: why the approver may no longer create it, or undefined. Other deployments are checked elsewhere. */
async function customRightsRefusal(deploy: DeployService, p: Proposal, me: CallerIdentity, client: IbmClient): Promise<string | undefined> {
  const id = typeof p.params.deployment_id === 'string' ? p.params.deployment_id : undefined;
  const d = id ? await deploy.get(me.iamId, id) : undefined;
  if (d?.engine !== 'custom') return undefined;
  const ctx = { client, changes: { identity: async () => ({ iamId: me.iamId, accountId: me.accountId }) } } as unknown as ToolContext;
  return deploy.createRefusal(ctx, d);
}

export function approveRouter(deps: ChangeDeps): Router {
  const router = Router();
  const inflight = new Set<string>();

  router.post('/approve', deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access }), async (req: Request, res: Response) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'The request is not in the expected shape.' });
      return;
    }
    const me = res.locals.identity as CallerIdentity;
    let p;
    try {
      p = verifyProposal(parsed.data.token, deps.secret, Date.now());
    } catch (e) {
      if (e instanceof ProposalError) {
        res.status(400).json({ error: e.message });
        return;
      }
      throw e;
    }
    const record = createRecorder({ store: deps.store, iamId: me.iamId, model: p.model, redact: callerRedact(res), conversationId: p.conversation_id, modelVersion: p.model_version });
    const claimKey = `${me.iamId}/${p.id}`;
    // Taken before anything is awaited: two requests in this process for the same card cannot both pass.
    if (inflight.has(claimKey)) {
      res.status(409).json({ error: 'That approval is already being used.' });
      return;
    }
    inflight.add(claimKey);
    let claimed = false;
    try {
      if (p.iam_id !== me.iamId) {
        await record('decision', { proposal_id: p.id, decision: 'refused', reason: 'not the user the proposal was made for' });
        res.status(403).json({ error: 'That approval was made for another user.' });
        return;
      }
      if (!p.account_id || p.account_id !== me.accountId) {
        await record('decision', { proposal_id: p.id, decision: 'refused', reason: 'not the account the proposal was made for' });
        res.status(403).json({ error: 'This card was made for a different account. Ask for a new card.' });
        return;
      }
      if (!(await deps.store.claimProposal(me.iamId, p.id))) {
        res.status(409).json({ error: 'That approval has already been used.' });
        return;
      }
      claimed = true;

      if (parsed.data.decision === 'decline') {
        await record('decision', { proposal_id: p.id, kind: p.kind, decision: 'decline' });
        res.json({ ok: true, declined: true, summary: p.summary });
        return;
      }
      if (!deps.deploy) {
        res.json({ ok: false, reason: 'Deployments are not set up on this server.', summary: p.summary, calls: [] });
        return;
      }
      // A custom build's rights are checked again now, with the approver's key.
      const refusal = p.kind === 'deploy_package' ? await customRightsRefusal(deps.deploy, p, me, callerClient(res, deps.fetch)) : undefined;
      if (refusal) {
        await record('decision', { proposal_id: p.id, kind: p.kind, decision: 'refused', reason: refusal });
        res.json({ ok: false, reason: refusal, summary: p.summary, calls: [] });
        return;
      }
      // The decision is recorded first, as for every change. The calls run with the user's own key, in the build's resource group.
      await record('decision', { proposal_id: p.id, kind: p.kind, decision: 'approve' });
      // Each kind has its own action; these are all there are (verifyProposal refuses any other).
      const start = p.kind === 'create_resource_group' ? startCreateGroup : p.kind === 'use_resource_group' ? startUseGroup : p.kind === 'delete_resource_group' ? startDeleteGroup : p.kind === 'deploy_package' ? startDeploy : startRemove;
      const r = await start(deps.deploy, p, record);
      res.json(r.ok ? { ok: true, started: true, deployment_id: r.deployment_id, ...(r.unrecorded ? { unrecorded: true } : {}), ...(r.note ? { note: r.note } : {}), summary: p.summary } : { ok: false, reason: r.reason, summary: p.summary, calls: [] });
      return;
    } catch (e) {
      if (e instanceof StoreUnavailable) {
        // The change was not made, so the card can be tried again.
        if (claimed) await deps.store.releaseProposal(me.iamId, p.id).catch(() => undefined);
        res.status(503).json(DOWN);
        return;
      }
      throw e;
    } finally {
      inflight.delete(claimKey);
    }
  });
  return router;
}
