import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { AccessLists } from '../access.js';
import type { Corpus } from '../corpus/service.js';
import type { DeployService } from '../deploy/service.js';
import { UNKNOWN } from '../changes/recorder.js';
import { IbmClient } from '../ibm/client.js';
import { callerRedact, requireCaller } from '../middleware/caller.js';
import type { CallerIdentity } from '../middleware/identity.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { Store } from '../store/types.js';
import { corpusTools } from '../tools/corpus.js';
import { deployTools, deploysWithFrom, inputTypesFrom, passwordInputsFrom, verificationFrom } from '../tools/deploy.js';
import type { ReadTool, ToolContext } from '../tools/types.js';

/** The tools the local service runs for the laptop app. Any other name is a 404. */
export const SERVICE_TOOLS = ['search_corpus', 'read_corpus_entry', 'search_ibm_docs', 'plan_deployment', 'get_deployment', 'write_design', 'propose_deployment'] as const;

/** A tool's input larger than this is turned away before it is read. */
const MAX_INPUT_BYTES = 1024 * 1024;

const body = z.object({ model: z.enum(['claude', 'openrouter', 'bob', 'ibm']), conversation_id: z.string().max(200).optional(), model_version: z.string().max(200).optional() }).passthrough();

/** The service's tools, built from its own corpus, deployments and store. */
export function serviceTools(deps: { corpus: Corpus; deploy: DeployService; store: Store }): ReadTool[] {
  const marks = () => deps.store.listEntryMarks();
  const all = [
    ...corpusTools(deps.corpus, marks),
    ...deployTools(deps.deploy, {
      passwordInputs: passwordInputsFrom(deps.corpus),
      inputTypes: inputTypesFrom(deps.corpus),
      deploysWith: deploysWithFrom(deps.corpus),
      verification: verificationFrom(deps.corpus, marks),
    }),
  ];
  return SERVICE_TOOLS.map((n) => all.find((t) => t.name === n)!);
}

export type ToolsDeps = {
  fetch: typeof fetch;
  access: AccessLists;
  store: Store;
  /** Signs approval cards. */
  secret: Buffer;
  tools: ReadTool[];
  /** Who is calling. The hosted service verifies the caller's IAM token; the laptop's own service gives its own. */
  caller?: RequestHandler;
};

/**
 * Runs one of the service's tools for a signed-in laptop. The caller is the holder of a listed user's IAM token; the
 * tool acts with that token and is never given a key. Nothing the tool throws is sent back except its class and status.
 */
export function toolsRouter(deps: ToolsDeps): Router {
  const router = Router();
  const byName = new Map(deps.tools.filter((t) => (SERVICE_TOOLS as readonly string[]).includes(t.name)).map((t) => [t.name, t]));

  // The tools take the user's token only: requireCaller answers 401 for anything else, and no key is exchanged.
  router.post('/tools/:name', deps.caller ?? requireCaller({ fetch: deps.fetch, access: deps.access }), async (req: Request, res: Response) => {
    const token = res.locals.token as string;
    const name = String(req.params.name);
    const tool = byName.get(name);
    if (!tool) {
      res.status(404).json({ error: 'No such tool.' });
      return;
    }
    const raw = (req.body ?? {}) as { input?: unknown };
    if (Buffer.byteLength(JSON.stringify(raw.input ?? null)) > MAX_INPUT_BYTES) {
      res.status(413).json({ error: 'The input is too large.' });
      return;
    }
    const parsedBody = body.safeParse(raw);
    const checked = tool.input.safeParse(raw.input);
    if (!parsedBody.success || raw.input === undefined || !checked.success) {
      res.status(400).json({ error: 'The input is not valid.' });
      return;
    }
    const model = parsedBody.data.model;
    const who = res.locals.identity as CallerIdentity;
    const events: SSEEvent[] = [];
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) ac.abort();
    });
    const ctx: ToolContext = {
      client: IbmClient.withToken(token, deps.fetch),
      apiKey: '',
      signal: ac.signal,
      emit: (e) => void events.push(e),
      // The laptop's own conversation id, kept only to name the conversation in the records. It picks no folder here.
      conversationId: parsedBody.data.conversation_id ?? '',
      changes: { identity: async () => ({ iamId: who.iamId, accountId: who.accountId }), store: deps.store, secret: deps.secret, model, modelVersion: async () => parsedBody.data.model_version ?? UNKNOWN, redact: callerRedact(res) },
    };
    try {
      const result = await tool.run(ctx, checked.data);
      // A last guard: the caller's token never goes back in an answer.
      res.json(JSON.parse(ctx.changes!.redact!(JSON.stringify({ result, events }))));
    } catch (e) {
      // Class and status only: the message might carry the token or the user's data.
      const cls = e instanceof Error ? e.constructor.name : typeof e;
      const status = (e as { status?: unknown } | null)?.status;
      console.error('tool failed:', name, cls);
      if (!res.headersSent) res.status(502).json({ error: `${name} failed: ${cls}${typeof status === 'number' ? ` ${status}` : ''}` });
    }
  });
  return router;
}
