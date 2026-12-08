import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Entry } from '../corpus/types.js';
import { asBuiltModel, renderAsBuilt } from '../deploy/asbuilt.js';
import { renderSdd, sddModel } from '../deploy/sdd.js';
import { renderDocx } from '../docs/docx.js';
import type { DocModel } from '../docs/model.js';
import { asBuiltScene, plannedScene } from '../deploy/scenes.js';
import { sceneToSvg } from '../docs/diagram/svg.js';
import { defaultIcons } from '../docs/icons.js';
import { sectionsOf } from '../docs/model.js';
import { DeployRefusal, HIDDEN_INPUT, isSecretInput, type DeployService } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';
import { flavorOf } from '../corpus/types.js';
import type { AccessLists } from '../access.js';
import { requireCaller } from '../middleware/caller.js';
import type { CallerIdentity } from '../middleware/identity.js';
import { StoreUnavailable, type EntryMark } from '../store/types.js';

export type DeploymentsDeps = {
  access: AccessLists;
  deploy: DeployService;
  corpus: { ready(): Promise<void>; get(id: string): Entry | undefined };
  fetch: typeof fetch;
  listEntryMarks?: () => Promise<EntryMark[]>;
  /** Who is calling. The hosted service verifies the caller's IAM token; the laptop's own service gives its own. */
  caller?: RequestHandler;
};

/** A user's own deployments. Another user's deployment is never found. */
/** The pages carry no script; the only non-text resource they may hold is an inline data: diagram image. */
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

export function deploymentsRouter(deps: DeploymentsDeps): Router {
  const router = Router();
  const auth = [deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access })];
  const iamOf = (res: Response) => (res.locals.identity as CallerIdentity).iamId;
  const versionOf = (req: Request) => (/^[1-9]\d{0,5}$/.test(String(req.params.version)) ? Number(req.params.version) : 0);
  const notFound = (res: Response, what = 'deployment') => res.status(404).json({ error: `No such ${what}.` });

  async function hideSecrets(d: Deployment): Promise<Deployment> {
    await deps.corpus.ready();
    const entry = deps.corpus.get(d.entry_id);
    const secret = new Set((entry ? (flavorOf(entry, d.flavor)?.inputs ?? []) : []).filter((i) => i.type === 'password').map((i) => i.name));
    return { ...d, inputs: Object.fromEntries(Object.entries(d.inputs).map(([k, v]) => [k, secret.has(k) || isSecretInput(k) ? HIDDEN_INPUT : v])) };
  }

  const marksOf = async (): Promise<EntryMark[]> => {
    try {
      return deps.listEntryMarks ? await deps.listEntryMarks() : [];
    } catch {
      return [];
    }
  };

  const unavailable = (e: unknown, res: Response): boolean => {
    if (!(e instanceof StoreUnavailable)) return false;
    res.status(503).json({ error: 'Deployments are unavailable right now.' });
    return true;
  };

  router.get('/deployments', ...auth, async (_req: Request, res: Response) => {
    try {
      const all = await deps.deploy.listLive(iamOf(res));
      res.json({ deployments: all.map((d) => ({ id: d.id, name: d.name, state: d.state, created: d.created, model: d.model, entry_id: d.entry_id, region: d.region })) });
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.get('/deployments/:id', ...auth, async (req: Request, res: Response) => {
    const iamId = iamOf(res);
    const id = String(req.params.id);
    try {
      let d: Deployment | undefined;
      try {
        d = await deps.deploy.refresh(iamId, id);
      } catch (e) {
        if (e instanceof DeployRefusal) return void notFound(res);
        d = await deps.deploy.get(iamId, id);
      }
      if (!d) return void notFound(res);
      res.json(await hideSecrets(d));
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.get('/deployments/:id/sdd/:version', ...auth, async (req: Request, res: Response) => {
    const version = versionOf(req);
    try {
      const d = await deps.deploy.get(iamOf(res), String(req.params.id));
      if (!d || !d.sdd?.some((s) => s.version === version)) return void notFound(res, 'design');
      await deps.corpus.ready();
      const entry = deps.corpus.get(d.entry_id);
      if (!entry) return void notFound(res, 'design');
      res.set({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': PAGE_CSP,
        'X-Content-Type-Options': 'nosniff',
      });
      res.send(renderSdd(d, version, entry, await marksOf()));
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.get('/deployments/:id/sdd/:version/comments', ...auth, async (req: Request, res: Response) => {
    const version = versionOf(req);
    try {
      const d = await deps.deploy.get(iamOf(res), String(req.params.id));
      if (!d || !d.sdd?.some((s) => s.version === version)) return void notFound(res, 'design');
      await deps.corpus.ready();
      const entry = deps.corpus.get(d.entry_id);
      if (!entry) return void notFound(res, 'design');
      res.json({ sections: sectionsOf(sddModel(d, version, entry, await marksOf())), comments: d.comments ?? [], state: d.state });
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.post('/deployments/:id/sdd/:version/comments', ...auth, async (req: Request, res: Response) => {
    const version = versionOf(req);
    const iamId = iamOf(res);
    const body = (req.body ?? {}) as { section?: unknown; text?: unknown };
    try {
      const d = await deps.deploy.get(iamId, String(req.params.id));
      if (!d || !d.sdd?.some((s) => s.version === version)) return void notFound(res, 'design');
      await deps.corpus.ready();
      const entry = deps.corpus.get(d.entry_id);
      if (!entry) return void notFound(res, 'design');
      if (typeof body.section !== 'string' || typeof body.text !== 'string') return void res.status(400).json({ error: 'Send a section and the text of the comment.' });
      try {
        const c = await deps.deploy.addComment(iamId, d.id, { sdd_version: version, section: body.section, text: body.text }, sectionsOf(sddModel(d, version, entry, await marksOf())));
        res.status(201).json(c);
      } catch (e) {
        if (!(e instanceof DeployRefusal)) throw e;
        const status = e.code === 'busy' || e.code === 'state' ? 409 : e.code === 'not_found' ? 404 : 400;
        res.status(status).json({ error: e.message });
      }
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  const fileBase = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'deployment';
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const sendWord = async (res: Response, name: string, suffix: string, model: () => DocModel) => {
    let buf: Buffer;
    try {
      buf = await renderDocx(model());
    } catch {
      return void res.status(500).json({ error: 'The Word file could not be built.' });
    }
    res.set({
      'Content-Type': DOCX,
      'Content-Disposition': `attachment; filename="${fileBase(name)}-${suffix}.docx"`,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  };

  const sendDiagram = (res: Response, name: string, suffix: string, draw: () => string) => {
    let svg: string;
    try {
      svg = draw();
    } catch {
      return void res.status(500).json({ error: 'The diagram could not be drawn.' });
    }
    res.set({
      'Content-Type': 'image/svg+xml',
      'Content-Disposition': `attachment; filename="${fileBase(name)}-${suffix}.drawio.svg"`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(Buffer.from(svg, 'utf8'));
  };

  router.get('/deployments/:id/sdd/:version/diagram', ...auth, async (req: Request, res: Response) => {
    const version = versionOf(req);
    try {
      const d = await deps.deploy.get(iamOf(res), String(req.params.id));
      if (!d || !d.sdd?.some((s) => s.version === version)) return void notFound(res, 'design');
      sendDiagram(res, d.name, 'planned', () => sceneToSvg(plannedScene(d, version), defaultIcons(), { source: true }));
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.get('/deployments/:id/as-built/:version/diagram', ...auth, async (req: Request, res: Response) => {
    const version = versionOf(req);
    try {
      const d = await deps.deploy.get(iamOf(res), String(req.params.id));
      const a = version ? d?.as_built?.[version - 1] : undefined;
      if (!d || !a) return void notFound(res, 'as-built document');
      sendDiagram(res, d.name, `as-built-v${version}`, () => sceneToSvg(asBuiltScene(d, a), defaultIcons(), { source: true }));
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.get('/deployments/:id/sdd/:version/word', ...auth, async (req: Request, res: Response) => {
    const version = versionOf(req);
    try {
      const d = await deps.deploy.get(iamOf(res), String(req.params.id));
      if (!d || !d.sdd?.some((s) => s.version === version)) return void notFound(res, 'design');
      await deps.corpus.ready();
      const entry = deps.corpus.get(d.entry_id);
      if (!entry) return void notFound(res, 'design');
      const marks = await marksOf();
      await sendWord(res, d.name, `design-v${version}`, () => sddModel(d, version, entry, marks));
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.get('/deployments/:id/as-built/:version/word', ...auth, async (req: Request, res: Response) => {
    const version = versionOf(req);
    try {
      const d = await deps.deploy.get(iamOf(res), String(req.params.id));
      if (!d || !version || !d.as_built?.[version - 1]) return void notFound(res, 'as-built document');
      await deps.corpus.ready();
      const entry = deps.corpus.get(d.entry_id);
      if (!entry) return void notFound(res, 'as-built document');
      await sendWord(res, d.name, `as-built-v${version}`, () => asBuiltModel(d, entry, version));
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  });

  router.post('/deployments/:id/as-built/regenerate', ...auth, async (req: Request, res: Response) => {
    try {
      const d = await deps.deploy.regenerateAsBuilt(iamOf(res), String(req.params.id));
      const last = d.as_built![d.as_built!.length - 1];
      res.json({ version: d.as_built!.length, changes: last.changes?.length ?? 0, ...(d.reused ? { reused: true } : {}) });
    } catch (e) {
      if (e instanceof DeployRefusal) {
        const status = e.code === 'not_found' ? 404 : e.code === 'unavailable' ? 502 : e.code === 'busy' || e.code === 'state' ? 409 : 400;
        return void res.status(status).json({ error: e.message });
      }
      if (!unavailable(e, res)) throw e;
    }
  });

  const asBuiltPage = async (req: Request, res: Response, version: number | undefined) => {
    try {
      const d = await deps.deploy.get(iamOf(res), String(req.params.id));
      if (!d?.as_built?.length || (version !== undefined && !d.as_built[version - 1])) return void notFound(res, 'as-built document');
      await deps.corpus.ready();
      const entry = deps.corpus.get(d.entry_id);
      if (!entry) return void notFound(res, 'as-built document');
      res.set({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': PAGE_CSP,
        'X-Content-Type-Options': 'nosniff',
      });
      res.send(renderAsBuilt(d, entry, version));
    } catch (e) {
      if (!unavailable(e, res)) throw e;
    }
  };

  router.get('/deployments/:id/as-built', ...auth, (req: Request, res: Response) => asBuiltPage(req, res, undefined));

  router.get('/deployments/:id/as-built/:version', ...auth, (req: Request, res: Response) => {
    const version = versionOf(req);
    return version ? asBuiltPage(req, res, version) : void notFound(res, 'as-built document');
  });

  return router;
}
