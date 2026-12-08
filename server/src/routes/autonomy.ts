import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { ACTION_PATTERN, LEVEL_TEXT, ladder, refusalFor, type ActionStatus, type Demotion, type Level } from '../changes/autonomy.js';
import { UNKNOWN } from '../changes/recorder.js';
import { logger } from '../logger.js';
import { requireCaller } from '../middleware/caller.js';
import type { CallerIdentity } from '../middleware/identity.js';
import { StoreUnavailable, type RecordEvent } from '../store/types.js';
import type { ChangeDeps } from './approve.js';

/**
 * How many of the caller's newest records are read to work out the ladder. When the read returns this many, older
 * records may be missing, so no move up is offered (a level is still read from the newest move, so it stays safe).
 */
export const RECORDS_READ = 1000;

const NOTE = 'Levels are recorded only. Nothing acts on them yet: every change still gets a card.';
const action = z.string().regex(ACTION_PATTERN);
// Only these fields: the level a move starts from, the cards counted and who confirmed always come from the service.
const promoteBody = z.object({ action, to_level: z.number().int().min(2).max(3), confirm: z.literal(true) }).strict();
const demoteBody = z.object({ action }).strict();

class Unavailable extends Error {}

/** The autonomy ladder of the caller's own actions, worked out from the caller's own records only. */
export function autonomyRouter(deps: ChangeDeps): Router {
  const router = Router();
  const caller = deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access });

  const write = (iamId: string, detail: Record<string, unknown>): Promise<void> =>
    deps.store.appendRecord({ time: new Date().toISOString(), iam_id: iamId, type: 'autonomy', model: 'app', conversation_id: UNKNOWN, model_version: UNKNOWN, detail });

  const demotionDetail = (d: Demotion): Record<string, unknown> => ({ ...d, kind: 'demote', automatic: true });

  /** The ladder from the caller's records, with each demotion the records call for written first. */
  async function current(iamId: string, demotionsMustBeWritten: boolean): Promise<ActionStatus[]> {
    let records: RecordEvent[];
    try {
      // One more than the limit, read strictly: every listed record or none, so more than RECORDS_READ means more exist.
      records = await deps.store.listRecords(iamId, { limit: RECORDS_READ + 1, strict: true });
    } catch (e) {
      if (e instanceof StoreUnavailable) throw new Unavailable();
      throw e;
    }
    const out = ladder(records.filter((r) => r.iam_id === iamId), { truncated: records.length > RECORDS_READ });
    for (const d of out.demotions) {
      try {
        await write(iamId, demotionDetail(d));
      } catch (e) {
        // The level shown is already the lower one; only the record of the move is missing.
        if (!(e instanceof StoreUnavailable)) throw e;
        logger.warn('autonomy_demotion_not_recorded', { action: d.action });
        if (demotionsMustBeWritten) throw new Unavailable();
      }
    }
    return out.actions;
  }

  /** Runs a handler, answering 503 when the store is down. */
  const guarded = (fn: (req: Request, res: Response, iamId: string) => Promise<void>) => async (req: Request, res: Response) => {
    try {
      await fn(req, res, (res.locals.identity as CallerIdentity).iamId);
    } catch (e) {
      if (e instanceof Unavailable || e instanceof StoreUnavailable) {
        res.status(503).json({ error: 'Records are unavailable right now.' });
        return;
      }
      throw e;
    }
  };

  router.get('/autonomy', caller, guarded(async (_req, res, iamId) => {
    res.json({ actions: await current(iamId, false), levels: LEVEL_TEXT, note: NOTE });
  }));

  // The app proposes, the user confirms. The service works out eligibility from the records itself.
  router.post('/autonomy/promote', caller, guarded(async (req, res, iamId) => {
    const parsed = promoteBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Send only the action, the level to move it to and confirm: true.' });
      return;
    }
    const { action: name, to_level } = parsed.data;
    const row = (await current(iamId, true)).find((a) => a.action === name);
    const level: Level = row?.level ?? 1;
    if (to_level !== level + 1) {
      res.status(403).json({ error: `"${name}" is at level ${level}. An action moves up one level at a time, to level ${Math.min(level + 1, 3)}.` });
      return;
    }
    if (!row || !row.eligible_for_next) {
      res.status(403).json({ error: row ? row.missing.join(' ') : (refusalFor(name) ?? `"${name}" has no approved uses yet.`) });
      return;
    }
    await write(iamId, {
      action: name,
      kind: 'promote',
      from_level: level,
      to_level,
      reason: `${row.uses} approved uses over ${row.days} days, each worked and was read back.`,
      evidence: row.evidence,
      confirmed_by: iamId,
    });
    res.json({ action: name, level: to_level, previous_level: level, note: NOTE });
  }));

  // A user complaint: down one level, at once.
  router.post('/autonomy/demote', caller, guarded(async (req, res, iamId) => {
    const parsed = demoteBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Send only the action, as "plugin verb".' });
      return;
    }
    const name = parsed.data.action;
    const level: Level = (await current(iamId, true)).find((a) => a.action === name)?.level ?? 1;
    if (level === 1) {
      res.status(409).json({ error: `"${name}" is already at level 1: every change gets a card.` });
      return;
    }
    const to = (level - 1) as Level;
    await write(iamId, { action: name, kind: 'demote', from_level: level, to_level: to, reason: 'You asked to move it down.', evidence: [], confirmed_by: iamId });
    res.json({ action: name, level: to, previous_level: level, note: NOTE });
  }));

  return router;
}
