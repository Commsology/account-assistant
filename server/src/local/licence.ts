// POST /api/bob/licence on the laptop (issue 207): the user's Accept or Decline on a licence card. This is the only
// place the app accepts Bob's licence. It is not a tool, so the model cannot call it; it takes only a licence card this
// app signed for the signed-in user; and it runs only the fixed accept command, with no text from the request.

import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { CardError } from '../command/card.js';
import { verifyLicenceCard } from '../bob/licenceCard.js';
import { createRecorder } from '../changes/recorder.js';
import type { CallerIdentity } from '../middleware/identity.js';
import { StoreUnavailable, type Store } from '../store/types.js';

export type LicenceDeps = {
  secret: Buffer;
  store: Store;
  /** Who the user's own key belongs to; the card must have been made for them. */
  identity: () => Promise<CallerIdentity>;
  /** Where Bob's consent is kept. */
  home: string;
  /** The Bob key, or undefined when none is set. */
  bobKey: string | undefined;
  /** Runs Bob's fixed accept command in `home`; true when Bob's settings then show the licence as accepted. */
  accept: (home: string, key: string) => Promise<boolean>;
};

const body = z.object({ token: z.string().min(1).max(8000), decision: z.enum(['accept', 'decline']) });
export const LICENCE_DECLINED = "Bob's licence was not accepted, so Bob cannot answer questions. Choose another model, or ask Bob again to see the licence card.";
const NOT_SAVED = "Bob did not save the licence as accepted, so Bob still cannot answer. Ask Bob again to get a new licence card, or choose another model.";
const DOWN = 'Records are unavailable right now, so the licence was not accepted. Try again in a moment.';

export function licenceRouter(deps: LicenceDeps): Router {
  const router = Router();
  const inflight = new Set<string>();

  router.post('/bob/licence', async (req: Request, res: Response, next: NextFunction) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'A licence card can only be accepted or declined.' });
      return;
    }
    if (!deps.bobKey) {
      res.status(400).json({ error: 'No Bob key: set BOB_API_KEY and restart aa.' });
      return;
    }
    let card;
    try {
      card = verifyLicenceCard(parsed.data.token, deps.secret, Date.now());
    } catch (e) {
      if (e instanceof CardError) {
        res.status(400).json({ error: e.code === 'expired' ? 'The licence card has expired. Ask Bob again for a new one.' : 'That is not a valid licence card.' });
        return;
      }
      next(e);
      return;
    }
    const key = `${card.iam_id}/${card.id}`;
    if (inflight.has(key)) {
      res.status(409).json({ error: 'That licence card is already being used.' });
      return;
    }
    inflight.add(key);
    try {
      const me = await deps.identity();
      if (card.iam_id !== me.iamId || card.account_id !== me.accountId) {
        res.status(403).json({ error: 'That licence card was made for another user or account.' });
        return;
      }
      if (!(await deps.store.claimProposal(me.iamId, card.id))) {
        res.status(409).json({ error: 'That licence card has already been used.' });
        return;
      }
      const decision = parsed.data.decision;
      // No record, no acceptance. Not a command approval: no card_id or proposal_id, so it is never an approval row.
      const record = createRecorder({ store: deps.store, iamId: me.iamId, model: 'bob', conversationId: card.conversation_id });
      try {
        await record('decision', { kind: 'bob_licence', licence_card_id: card.id, decision, files: card.files });
      } catch (e) {
        await deps.store.releaseProposal(me.iamId, card.id).catch(() => undefined);
        if (!(e instanceof StoreUnavailable)) throw e;
        res.status(503).json({ error: DOWN });
        return;
      }
      if (decision === 'decline') {
        res.json({ ok: true, declined: true, message: LICENCE_DECLINED });
        return;
      }
      const accepted = await deps.accept(deps.home, deps.bobKey);
      res.json(accepted ? { ok: true, accepted: true } : { ok: false, reason: NOT_SAVED });
    } catch (e) {
      next(e);
    } finally {
      inflight.delete(key);
    }
  });
  return router;
}
