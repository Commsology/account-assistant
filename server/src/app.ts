import { accessLists, type AccessLists } from './access.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { claudeModel } from './model/claude.js';
import { logger } from './logger.js';
import { createStoreFromEnv } from './store/index.js';
import { cachedReadiness } from './health.js';
import { requestLog } from './middleware/requestLog.js';
import type { Store } from './store/types.js';
import { createCorpus, type Corpus } from './corpus/service.js';
import { createDeployerAuth } from './deploy/credential.js';
import { createProjectsClient } from './deploy/projects.js';
import { createSearchClient } from './deploy/search.js';
import { createVpcClient } from './deploy/vpc.js';
import { DeployService } from './deploy/service.js';
import { createKsClient } from './deploy/cluster/ks.js';
import { createPlatform } from './deploy/cluster/platform.js';
import { readClusterPrice } from './deploy/cluster/pricing.js';
import { createSchematicsClient } from './deploy/custom/schematics.js';
import { createTgwClient } from './deploy/custom/tgw.js';
import { readTgwPrice } from './deploy/custom/pricing.js';
import { createFaults } from './deploy/custom/faults.js';
import { claudeCall, modelFixer, noFixer } from './deploy/custom/fix.js';
import { corpusRouter } from './routes/corpus.js';
import { deploymentsRouter } from './routes/deployments.js';
import { approveRouter } from './routes/approve.js';
import { recordsRouter } from './routes/records.js';
import { autonomyRouter } from './routes/autonomy.js';
import { serviceTools, toolsRouter } from './routes/tools.js';

export interface AppDeps {
  /** Directory holding the built front end. */
  staticDir: string;
  /** Used for every outbound call, so tests can stub it. */
  fetch: typeof fetch;
  /** Settings and records. Object Storage when configured, else memory. */
  store: Store;
  /** Signs approval cards. Random at start unless AA_PROPOSAL_SECRET (hex) is set. */
  secret: Buffer;
  /** Verified sources the model searches. A real one is made when none is given; it does no I/O until `ready()` is called. */
  corpus: Corpus;
  /** Deployments. Built from the environment when none is given. Without a deployer credential its tools refuse with "not set up". */
  deploy: DeployService;
  /** The user's own IBM Cloud key, which deployments run with. Only the laptop app gives one; with none, deployments are not set up. */
  deployKey?: string;
  /** Who may use the app. Read from AA_ALLOWED_USERS, AA_ALLOWED_ACCOUNTS and AA_APP_ACCOUNT unless given. */
  access: AccessLists;
  /** One log line per request. On unless the laptop app turns it off, so `aa` does not print a line for every call. */
  requestLogging: boolean;
  /** Who is calling. Left out, the caller must carry a verified IAM token (the hosted service). The laptop's own service gives its own. */
  caller?: RequestHandler;
}

/** Last handler: JSON for every unhandled error, never a stack or message text. */
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const e = err as { type?: string; status?: number; statusCode?: number } | null;
  // Class and type only: the message might hold the user's data.
  console.error('request failed:', err instanceof Error ? err.constructor.name : typeof err, e?.type ?? '');
  if (res.headersSent) {
    res.end();
    return;
  }
  const status = e?.status ?? e?.statusCode;
  if (status === 413 || e?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Request too large.' });
  } else if (e?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Malformed request.' });
  } else {
    res.status(500).json({ error: 'Something went wrong.' });
  }
};

const here = path.dirname(fileURLToPath(import.meta.url));
// server/src and server/dist both sit two levels below the repo root.
const root = path.resolve(here, '../..');
const curatedDir = path.join(root, 'corpus/curated');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf-8')) as {
  version: string;
};

export function createApp(deps: Partial<AppDeps> = {}): express.Express {
  const staticDir = deps.staticDir ?? path.join(root, 'dist');
  const fetchFn = deps.fetch ?? fetch;
  const access = deps.access ?? accessLists(process.env);
  const app = express();

  if (deps.requestLogging !== false) app.use(requestLog());

  app.use(express.json({ limit: '5mb' }));

  const store = deps.store ?? createStoreFromEnv(process.env, fetchFn);
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', version });
  });
  const checkReady = cachedReadiness({ store, fetch: fetchFn });
  app.get('/health/ready', async (_req, res) => {
    const { ready, checks } = await checkReady();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  // Every copy of the server must sign with the same secret, or a card made by one fails on another.
  if (!deps.secret && !process.env.AA_PROPOSAL_SECRET && process.env.NODE_ENV === 'production') {
    throw new Error('AA_PROPOSAL_SECRET must be set in production (32 bytes of hex).');
  }
  const secret =
    deps.secret ?? (process.env.AA_PROPOSAL_SECRET ? Buffer.from(process.env.AA_PROPOSAL_SECRET, 'hex') : randomBytes(32));
  if (secret.length < 32) throw new Error('AA_PROPOSAL_SECRET must be at least 32 bytes of hex.');
  // The plain fetch: corpus sources must never be given an IBM-authenticated client.
  const corpus =
    deps.corpus ??
    createCorpus({ store, fetchFn, curatedDir });
  app.locals.corpus = corpus;
  const deployAuth = createDeployerAuth({ apiKey: deps.deployKey, fetch: fetchFn, logger: { warn: (m) => logger.warn(m), error: (m) => logger.error(m) } });
  // The model that repairs a failed custom build is the server's own (ANTHROPIC_API_KEY, AA_CLAUDE_MODEL), whatever chat model a person uses.
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  const faults = createFaults(process.env);
  const fixer = faults.fixer(anthropicKey ? modelFixer(claudeCall(anthropicKey, claudeModel(), fetchFn)) : noFixer);
  // One search client: the leftover check of a removal and the Transit Gateway lookup by deployment tag.
  const deploySearch = createSearchClient(deployAuth, { fetch: fetchFn });
  const deploy =
    deps.deploy ??
    new DeployService({ projects: createProjectsClient(deployAuth, { fetch: fetchFn }), search: deploySearch, vpc: createVpcClient(deployAuth, { fetch: fetchFn }), ks: createKsClient(deployAuth, { fetch: fetchFn }), platform: createPlatform(deployAuth, { fetch: fetchFn }), price: (flavor, region, workers) => readClusterPrice(flavor, region, workers, { fetch: fetchFn }), schematics: createSchematicsClient(deployAuth, { fetch: fetchFn }), tgw: createTgwClient(deployAuth, { fetch: fetchFn, search: deploySearch }), tgwPrice: (routing, connections) => readTgwPrice(routing, connections, { fetch: fetchFn }), fetch: fetchFn, fixer, faults, auth: deployAuth, store, corpus, appAccount: access.appAccount });
  app.locals.deploy = deploy;
  app.locals.store = store;
  const changeDeps = { store, secret, fetch: fetchFn, deploy, access, caller: deps.caller };
  app.use('/api', approveRouter(changeDeps));
  app.use('/api', recordsRouter(changeDeps));
  app.use('/api', autonomyRouter(changeDeps));
  app.use('/api', toolsRouter({ fetch: fetchFn, access, store, secret, caller: deps.caller, tools: serviceTools({ corpus, deploy, store }) }));
  app.use('/api', corpusRouter(corpus));
  app.use('/api', deploymentsRouter({ access, caller: deps.caller, deploy, corpus, fetch: fetchFn, listEntryMarks: () => store.listEntryMarks() }));
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(express.static(staticDir));
  app.get('*', (_req, res, next) => {
    const index = path.join(staticDir, 'index.html');
    if (!existsSync(index)) {
      next();
      return;
    }
    res.sendFile(index);
  });

  app.use(errorHandler);

  return app;
}
