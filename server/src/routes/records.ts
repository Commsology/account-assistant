import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { UNKNOWN } from '../changes/recorder.js';
import { approvalRows, conversationChain, costSummary } from '../changes/recordsView.js';
import { redactEntry } from '../keyGuard.js';
import { logger } from '../logger.js';
import { callerRedact, requireCaller } from '../middleware/caller.js';
import type { CallerIdentity } from '../middleware/identity.js';
import { StoreUnavailable, type RecordEvent } from '../store/types.js';
import type { ChangeDeps } from './approve.js';

const MAX_RECORD_BYTES = 64 * 1024;
// The laptop writes only these. 'verify' and 'setting' exist only in records stored before plan 8 (see store/types.ts).
const TYPES = ['tool_call', 'command', 'proposal', 'decision', 'apply', 'readback', 'model_event', 'cost'] as const satisfies readonly RecordEvent['type'][];
const postBody = z.object({
  type: z.enum(TYPES),
  model: z.enum(['claude', 'openrouter', 'bob', 'ibm']),
  detail: z.record(z.string(), z.unknown()),
  conversation_id: z.string().max(200).optional(),
  model_version: z.string().max(200).optional(),
  timings: z.object({ recheck_ms: z.number(), verify_ms: z.number() }).optional(),
});

/**
 * Drops repeats of a record the laptop sent again (issue 284): of the records with the same text `detail.record_id`,
 * only the oldest stays, so a later copy can hide only itself. Records without one are never merged. Newest first in
 * and out.
 */
export function dropRepeats(records: RecordEvent[]): RecordEvent[] {
  const seen = new Set<string>();
  const kept: RecordEvent[] = [];
  for (let i = records.length - 1; i >= 0; i--) {
    const id = records[i].detail?.record_id;
    if (typeof id === 'string') {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    kept.push(records[i]);
  }
  return kept.reverse();
}

/** A user's own record. The prefix comes from the verified IAM ID, never from the request. */
export function recordsRouter(deps: ChangeDeps): Router {
  const router = Router();
  /** The day and limit of a list request, or undefined after answering 400. */
  const listQuery = (req: Request, res: Response, defaultLimit: number): { day?: string; limit: number } | undefined => {
    const day = req.query.day === undefined ? undefined : String(req.query.day);
    const limit = req.query.limit === undefined ? defaultLimit : Number(req.query.limit);
    if ((day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      res.status(400).json({ error: 'The day or limit is not valid.' });
      return undefined;
    }
    return { day, limit };
  };
  /** Lists this user's records for a view, answering 503 when the store is down. */
  const list = async (res: Response, q: { day?: string; limit: number }): Promise<RecordEvent[] | undefined> => {
    try {
      return dropRepeats(await deps.store.listRecords((res.locals.identity as CallerIdentity).iamId, q));
    } catch (e) {
      if (e instanceof StoreUnavailable) {
        res.status(503).json({ error: 'Records are unavailable right now.' });
        return undefined;
      }
      throw e;
    }
  };
  // With `conversation`, the records of that conversation, oldest first. Only the newest `limit` records (or of `day`) are searched.
  router.get('/records', deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access }), async (req: Request, res: Response) => {
    const conversation = req.query.conversation === undefined ? undefined : String(req.query.conversation);
    const q = listQuery(req, res, conversation === undefined ? 200 : 500);
    if (!q) return;
    if (conversation !== undefined && !/^[\w.:-]{1,200}$/.test(conversation)) {
      res.status(400).json({ error: 'The conversation is not valid.' });
      return;
    }
    const records = await list(res, q);
    if (records) res.json({ records: conversation === undefined ? records : conversationChain(records, conversation) });
  });
  // One row per approval, newest first.
  router.get('/records/approvals', deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access }), async (req: Request, res: Response) => {
    const q = listQuery(req, res, 500);
    if (!q) return;
    const records = await list(res, q);
    if (records) res.json({ approvals: approvalRows(records) });
  });
  // Cost per question and per month and model, from the cost records.
  router.get('/records/costs', deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access }), async (req: Request, res: Response) => {
    const q = listQuery(req, res, 500);
    if (!q) return;
    const records = await list(res, q);
    if (records) res.json(costSummary(records));
  });
  // The laptop writes its records here. The user and the time are the service's, never the body's.
  router.post('/records', deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access }), async (req: Request, res: Response) => {
    if (Buffer.byteLength(JSON.stringify(req.body ?? null)) > MAX_RECORD_BYTES) {
      res.status(413).json({ error: 'The record is too large.' });
      return;
    }
    const parsed = postBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'The record is not in the expected shape.' });
      return;
    }
    const { type, model, timings } = parsed.data;
    const redactToken = callerRedact(res);
    const checked = redactEntry({
      detail: JSON.parse(redactToken(JSON.stringify(parsed.data.detail))) as unknown,
      conversation_id: redactToken(parsed.data.conversation_id || UNKNOWN),
      model_version: redactToken(parsed.data.model_version || UNKNOWN),
    });
    for (const rule of checked.rules) logger.warn('record_redacted', { rule });
    try {
      await deps.store.appendRecord({
        time: new Date().toISOString(),
        iam_id: (res.locals.identity as CallerIdentity).iamId,
        type,
        model,
        conversation_id: checked.entry.conversation_id as string,
        model_version: checked.entry.model_version as string,
        detail: checked.entry.detail as Record<string, unknown>,
        ...(timings ? { timings } : {}),
      });
    } catch (e) {
      if (e instanceof StoreUnavailable) {
        res.status(503).json({ error: 'Records are unavailable right now.' });
        return;
      }
      throw e;
    }
    res.status(204).end();
  });
  return router;
}
