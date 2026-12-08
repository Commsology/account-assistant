import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { AuditResult, RunAudit, RunTidy } from '../audit/types.js';
import { errorHandler } from '../app.js';
import { localChatRouter, sharedTools, type ChatDeps, type ChatRequest } from '../routes/chat.js';
import type { ReadTool } from '../tools/types.js';
import { createRanReads, namedFromHistory, runCommandTool, type RanReads } from '../tools/runCommand.js';
import { loadSkills } from '../skills/load.js';
import { createCorpusReads, remoteTools, type CorpusReads } from '../tools/remote.js';
import { createAuditStore } from '../tools/audit.js';
import { queryAuditTool } from '../tools/queryAudit.js';
import { objectStorageBucketsTool } from '../tools/objectStorage.js';
import { writeAsIsTool } from '../tools/asIs.js';
import { writeDesignDocumentTool } from '../tools/designDoc.js';
import { createSkillReads, readSkillTool, type SkillReads } from '../tools/skills.js';
import { reportRouter } from '../routes/report.js';
import { CliSession } from '../command/cliSession.js';
import { openWriteSession } from '../command/writeSession.js';
import { addSecretRoot } from '../command/paths.js';
import { APPROVAL_RUNNING, createConversationLocks, NO_CONVERSATION, READ_LOCK_UNAVAILABLE, stuckReason, type ConversationLocks } from '../command/conversationLock.js';
import { createDoneGate, type DoneGate } from '../command/doneGate.js';
import { createLoopGuard, type LoopGuard } from '../command/loopGuard.js';
import { getIdentity } from '../ibm/identity.js';
import { exchangeToken } from '../ibm/token.js';
import type { CallerIdentity } from '../middleware/identity.js';
import { localApproveRouter } from './approve.js';
import { licenceRouter } from './licence.js';
import { acceptLicence, licenceHome } from '../bob/licence.js';
import { localAuth } from './auth.js';
import { deploymentsProxy } from './deploymentsProxy.js';
import { documentsRouter } from './documents.js';
import { createDiscountSource, discountRouter } from './discount.js';
import { localOpenAccess } from './openAccess.js';
import { remoteStore } from './remoteStore.js';
import { spooledStore } from './recordSpool.js';
import { iamTokenSource, type ServiceClient } from './service.js';
import { sessionRouter } from './session.js';
import type { LocalConfig } from './config.js';

export interface LocalAppDeps {
  config: LocalConfig;
  fetch: typeof fetch;
  staticDir: string;
  chatByModel: ChatDeps['chatByModel'];
  runAudit: RunAudit;
  runTidy: RunTidy;
  /** The local service. The app's records go there; with no record there is no change. */
  service: ServiceClient;
  secret: Buffer;
  runToken: string;
  /** Makes a one-time code: 32 bytes of hex. */
  newCode(): string;
  /** Runs Bob's fixed licence accept command; acceptLicence unless a test sets it. Only the licence route calls it. */
  acceptBobLicence?: (home: string, key: string) => Promise<boolean>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
// server/src/local and server/dist/local both sit three levels below the repo root.
const root = path.resolve(here, '../../..');
const skills = loadSkills(path.join(root, 'skills'));
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf-8')) as { version: string };

const OPEN_ACCESS = localOpenAccess();

/**
 * One CLI session per conversation, made when the conversation first needs it, so `ibmcloud target` or `oc project` in
 * one conversation never reaches another. It is signed in with the read-only key (issue 218): run_command uses it, and
 * Approve reads where it is pointed, but an approved card's lines run in a write session of their own.
 */
export function cliSessions(config: LocalConfig): (conversationId: string) => CliSession {
  const sessions = new Map<string, CliSession>();
  // The user's own IBM Cloud CLI folder is secret to the model wherever IBMCLOUD_HOME puts it (review L5).
  if (process.env.IBMCLOUD_HOME) addSecretRoot(path.join(process.env.IBMCLOUD_HOME, '.bluemix'));
  return (conversationId) => {
    let s = sessions.get(conversationId);
    if (!s) {
      s = new CliSession({
        home: config.home,
        conversationId,
        ibmKey: config.keys.ibmRead,
        userBluemixHome: process.env.IBMCLOUD_HOME || os.homedir(),
      });
      sessions.set(conversationId, s);
    }
    return s;
  };
}

/** The IAM token the model's curl lines get: the read-only key's (issue 218). */
export function readIamToken(config: LocalConfig, fetchFn: typeof fetch): () => Promise<string> {
  return iamTokenSource(config.keys.ibmRead, fetchFn);
}

/** The tools the laptop app offers every model: run_command first, then read_skill, write_as_is_document, the audit and tidy-up tools it runs itself, then the corpus and build tools that run in the local service. */
export function localTools(
  chat: ChatDeps,
  req: ChatRequest,
  cmd: { session: (conversationId: string) => CliSession; exact: string[]; iamToken: () => Promise<string>; svc: ServiceClient; locks: ConversationLocks; gate?: DoneGate; guard?: LoopGuard; reads?: CorpusReads; skillReads?: SkillReads; ran?: RanReads; audits?: Map<string, AuditResult> },
): ReadTool[] {
  // Only the user's own words name files; tool results and approval notes do not.
  const named = (): string[] => namedFromHistory(req.history, req.message, os.homedir(), cmd.session(req.conversationId).appHome);
  // The design tool checks its costs and corpus entries against what this conversation read; the same stores feed it.
  const ran = cmd.ran ?? createRanReads();
  const reads = cmd.reads ?? createCorpusReads();
  // The skills read in this conversation: a card marks which of its linked skills the model read.
  const skillReads = cmd.skillReads ?? createSkillReads();
  // run_account_audit keeps its result here and query_audit reads it back, per conversation.
  const audits = cmd.audits ?? createAuditStore();
  const tools = [
    runCommandTool({ session: cmd.session, named, iamToken: cmd.iamToken, exact: cmd.exact, ran, gate: cmd.gate, guard: cmd.guard, skillReads, corpusReads: reads }),
    readSkillTool(skills, cmd.exact, skillReads),
    writeAsIsTool({ session: cmd.session, named, iamToken: cmd.iamToken, exact: cmd.exact }),
    writeDesignDocumentTool({ session: cmd.session, ran, reads }),
    ...sharedTools(chat, audits),
    queryAuditTool(audits, cmd.exact),
    objectStorageBucketsTool(),
    ...remoteTools(cmd.svc, { reads, exact: cmd.exact }),
  ];
  // Review H1: no tool the model calls runs in a conversation while one of its cards is checked and run, so nothing
  // the model does can change the work folder between the check and the lines.
  return tools.map((t) => ({
    ...t,
    async run(ctx, raw) {
      const id = ctx.conversationId;
      if (!cmd.locks.startRead(id)) {
        const why = cmd.locks.readRefusal(id);
        const stuck = cmd.locks.stuckMarker(id);
        const reason = why === 'unavailable' ? READ_LOCK_UNAVAILABLE : why === 'no-conversation' ? NO_CONVERSATION : why === 'stuck' && stuck !== undefined ? stuckReason(id, stuck) : APPROVAL_RUNNING;
        return { data: { status: 'refused', refused: [], reason }, unchecked: [], calls: [] };
      }
      try {
        return await t.run(ctx, raw);
      } finally {
        cmd.locks.endRead(id);
      }
    },
  }));
}

/**
 * Who the user's own (write) key belongs to: looked up once, and again only after a failed look-up. Cards carry it, and
 * Approve checks it, so a card is approved by the user it was made for.
 */
function ownIdentity(config: LocalConfig, fetchFn: typeof fetch): () => Promise<CallerIdentity> {
  let known: CallerIdentity | undefined;
  return async () => {
    if (!known) {
      const key = config.keys.ibm;
      const i = await getIdentity(key, await exchangeToken(key, fetchFn), fetchFn);
      known = { iamId: i.iamId, accountId: i.accountId };
    }
    return known;
  };
}

/**
 * The app that runs on the laptop. The browser and the CLI never hold a key: the app reads them from its own
 * configuration, and no route takes one from a request. Set `app.locals.port` once it listens.
 */
export function createLocalApp(deps: LocalAppDeps): express.Express {
  const { config } = deps;
  const app = express();
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  app.disable('x-powered-by');
  app.locals.port = 0;
  app.locals.code = deps.newCode();

  const auth = localAuth({ port: () => app.locals.port as number, code: () => app.locals.code as string, runToken: deps.runToken });
  app.locals.newCode = (): string => {
    app.locals.code = deps.newCode();
    auth.issued();
    return app.locals.code as string;
  };
  app.locals.authSize = auth.size;
  app.use(auth);

  app.use((req, res, next) =>
    ['/api/report.xlsx', '/api/report-diagram.docx', '/api/report-diagram.drawio'].includes(req.path)
      ? next()
      : express.json({ limit: '5mb' })(req, res, next),
  );

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', version });
  });

  app.use('/api', sessionRouter({ config, fetch: deps.fetch, service: deps.service }));

  const exact = Object.values(config.keys).filter((v): v is string => typeof v === 'string' && v !== '');
  const identity = ownIdentity(config, deps.fetch);
  // Records, the corpus and the builds are the local service's. A background record the service cannot take is kept
  // under the app home and sent later (issue 284); a proposal or decision is not.
  const store = spooledStore(remoteStore(deps.service), { home: config.home, exact, identity });
  app.locals.recordStore = store;
  const reads = createCorpusReads();
  const skillReads = createSkillReads();
  app.locals.corpusReads = reads;
  const ran = createRanReads();
  app.locals.ranReads = ran;
  const audits = createAuditStore();
  app.get('/api/records', (req, res) => deps.service.forward(req, res));
  app.get('/api/records/approvals', (req, res) => deps.service.forward(req, res));
  app.get('/api/records/costs', (req, res) => deps.service.forward(req, res));
  // The autonomy ladder is the local service's: it works it out from the records there.
  app.get('/api/autonomy', (req, res) => deps.service.forward(req, res));
  app.post('/api/autonomy/promote', (req, res) => deps.service.forward(req, res));
  app.post('/api/autonomy/demote', (req, res) => deps.service.forward(req, res));
  // The deployments pages and their documents are the service's; the sign-in guard above applies to them.
  app.use('/api/deployments', deploymentsProxy(deps.service));
  const sessionFor = cliSessions(config);
  // Shared with every other app process on this home (issue 244).
  const locks = createConversationLocks(config.home);
  // What each approved change's read-back showed: Approve writes it, the chat route checks the next answer against it.
  const gate = createDoneGate();
  // Failing lines and declined changes, by conversation: Approve and run_command both read and write it.
  const guard = createLoopGuard();
  const readToken = readIamToken(config, deps.fetch);
  // Bob's licence is accepted only here, on the user's click on a licence card (issue 207).
  const bobHome = licenceHome(config.home);
  app.use(
    '/api',
    licenceRouter({
      secret: deps.secret,
      store,
      identity,
      home: bobHome,
      bobKey: config.keys.bob,
      accept: deps.acceptBobLicence ?? ((home, key) => acceptLicence({ home, key })),
    }),
  );
  // Command cards run here; a proposal this app signed is refused; any other card is the local service's. An
  // approved card's lines run in a write session made for that card, with the write key (issue 218).
  app.use(
    '/api',
    localApproveRouter({
      secret: deps.secret,
      store,
      session: sessionFor,
      locks,
      gate,
      guard,
      writeSession: (conversationId) =>
        openWriteSession({ home: config.home, conversationId, writeKey: config.keys.ibm, userBluemixHome: process.env.IBMCLOUD_HOME || os.homedir() }),
      svc: deps.service,
      // The service client holds the write key; this token goes only to curl lines on an approved card.
      iamToken: () => deps.service.token(),
      exact,
      identity,
    }),
  );
  app.use('/api', reportRouter());
  // The documents the app wrote into a conversation's work folder.
  app.use('/api', documentsRouter(config.home));
  // The account's discount, read by this app with the user's own key (the service client's), never the read key (issue 290).
  const discounts = createDiscountSource({ home: config.home, token: () => deps.service.token(), identity, fetch: deps.fetch });
  app.use('/api', discountRouter({ discounts, deployment: (id) => deps.service.deployment(id) }));
  const chatDeps: ChatDeps = {
    access: OPEN_ACCESS,
    chatByModel: deps.chatByModel,
    runAudit: deps.runAudit,
    runTidy: deps.runTidy,
    fetch: deps.fetch,
    store,
    secret: deps.secret,
    skills,
    gate,
    guard,
    bobLicenceHome: bobHome,
    // run_command shares the CLI session of Approve, so a card runs in the folder the question used.
    // The model's curl lines get the read key's token, never the service client's (issue 218).
    tools: (req) => localTools(chatDeps, req, { session: sessionFor, exact, iamToken: readToken, svc: deps.service, locks, gate, guard, reads, skillReads, ran, audits }),
  };
  app.use('/api', localChatRouter(chatDeps, config.keys));
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(express.static(deps.staticDir));
  app.get('*', (_req, res, next) => {
    const index = path.join(deps.staticDir, 'index.html');
    if (!existsSync(index)) {
      next();
      return;
    }
    res.sendFile(index);
  });
  app.use(errorHandler);
  return app;
}
