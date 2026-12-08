import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { buildWorkbook } from '../audit/workbook.js';
import { accountDocModel, accountScenes } from '../audit/diagram.js';
import { renderDocx } from '../docs/docx.js';
import { scenesToMxfile } from '../docs/diagram/mxfile.js';
import { defaultIcons } from '../docs/icons.js';

const str = z.string();
const auditSchema = z.object({
  account_id: str,
  generated_at: str,
  inventory: z.array(
    z.object({
      account: str, type: str, service: str, name: str, resource_group: str, region: str,
      created_by: str, owner: str, project: str, flags: str, created_at: str, crn: str,
      iam_id: str, tags: z.array(str),
      created_by_source: z.enum([
        'resource-controller', 'classic-order', 'activity-tracker', 'not-recorded-by-ibm', 'unknown',
      ]),
    }),
  ),
  relationships: z.array(z.object({ src: str, rel: str, dst: str, note: str })),
  dangling: z.array(
    z.object({ src: str, rel: str, dst: str, verdict: z.enum(['DELETED', 'unverified']), why: str }),
  ),
  unchecked: z.array(z.object({ scope: str, reason: str })),
});

/** Turns an audit result into a workbook or a diagram. It calls nothing and holds no key: the laptop's session guard decides who may ask. The service does not mount it. */
export function reportRouter(): Router {
  const router = Router();
  router.post(
    '/report.xlsx',
    express.json({ limit: '25mb' }),
    async (req: Request, res: Response, next) => {
      const parsed = auditSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'The audit result is not in the expected shape.' });
        return;
      }
      try {
        const buf = await buildWorkbook(parsed.data);
        const id = parsed.data.account_id.replace(/[^A-Za-z0-9-]/g, '') || 'unknown';
        const date = new Date().toISOString().slice(0, 10);
        res.set({
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="account-${id}-${date}.xlsx"`,
        });
        res.send(buf);
      } catch (err) {
        next(err);
      }
    },
  );

  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const diagramRoute = (path: string, ext: 'docx' | 'drawio') =>
    router.post(path, express.json({ limit: '25mb' }), async (req: Request, res: Response, next) => {
      const parsed = auditSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'The audit result is not in the expected shape.' });
        return;
      }
      try {
        const id = parsed.data.account_id.replace(/[^A-Za-z0-9-]/g, '') || 'unknown';
        const date = new Date().toISOString().slice(0, 10);
        const out = ext === 'docx' ? await renderDocx(accountDocModel(parsed.data)) : scenesToMxfile(accountScenes(parsed.data), defaultIcons());
        res.set({
          'Content-Type': ext === 'docx' ? DOCX : 'application/vnd.jgraph.mxfile',
          'Content-Disposition': `attachment; filename="account-${id}-${date}-diagram.${ext}"`,
          'X-Content-Type-Options': 'nosniff',
        });
        res.send(out);
      } catch (err) {
        next(err);
      }
    });
  diagramRoute('/report-diagram.docx', 'docx');
  diagramRoute('/report-diagram.drawio', 'drawio');
  return router;
}
