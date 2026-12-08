import { Router, type NextFunction, type Request, type Response } from 'express';
import { KeyRejectedError, UpstreamError } from '../ibm/errors.js';
import { getAccountName, getIdentity, tokenIdentity, type Identity } from '../ibm/identity.js';
import { exchangeToken } from '../ibm/token.js';
import { claudeModel } from '../model/claude.js';
import { CLAUDE_MODELS } from '../model/claudeModels.js';
import { modelsWithKeys, type LocalConfig } from './config.js';
import type { ServiceClient } from './service.js';

/** The read identity, by name only: the key's variable name, and who IBM Cloud says the key is. Never the key. */
export type ReadIdentity = { key: 'IC_API_KEY_READ'; iam_id: string | null; name: string | null; service_id: boolean };

export const READ_KEY_REJECTED = 'IBM Cloud did not accept the read-only key (IC_API_KEY_READ). Run aa doctor.';

/**
 * `GET /api/session`: who the app's own IBM Cloud key belongs to, which identity the model's commands use (issue 218), and which models have keys, the Claude models a person may pick (and the default), and whether the local service answers. The identity is looked up
 * once and kept; a failed look-up is not kept. No key is ever returned.
 */
export function sessionRouter(deps: { config: LocalConfig; fetch: typeof fetch; service: ServiceClient }): Router {
  const router = Router();
  let known: { identity: Identity; accountName: string; read_identity: ReadIdentity } | undefined;
  router.get('/session', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      if (!known) {
        const key = deps.config.keys.ibm;
        const token = await exchangeToken(key, deps.fetch);
        const identity = await getIdentity(key, token, deps.fetch);
        const accountName = await getAccountName(identity.accountId, token, deps.fetch);
        let readToken: string;
        try {
          readToken = await exchangeToken(deps.config.keys.ibmRead, deps.fetch);
        } catch (e) {
          if (e instanceof KeyRejectedError) {
            res.status(401).json({ error: READ_KEY_REJECTED });
            return;
          }
          throw e;
        }
        const r = tokenIdentity(readToken);
        known = { identity, accountName, read_identity: { key: 'IC_API_KEY_READ', iam_id: r?.iamId ?? null, name: r?.name || null, service_id: r?.serviceId ?? false } };
      }
      res.json({ ...known, models: modelsWithKeys(deps.config.keys), claude: { default: claudeModel(), choices: CLAUDE_MODELS }, service: await deps.service.status() });
    } catch (err) {
      if (err instanceof KeyRejectedError) res.status(401).json({ error: err.message });
      else if (err instanceof UpstreamError) res.status(502).json({ error: err.message });
      else next(err);
    }
  });
  return router;
}
