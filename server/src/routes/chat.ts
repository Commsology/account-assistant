import { Router, type Response } from 'express';
import type { AuditResult, RunAudit, RunTidy } from '../audit/types.js';
import type { RequestKeys } from '../middleware/keys.js';
import { IbmClient } from '../ibm/client.js';
import type { claudeChat } from '../model/claude.js';
import type { bobChat } from '../model/bob.js';
import type { openrouterChat } from '../model/openrouter.js';
import type { HistoryMessage, ModelId, SSEEvent } from '../model/sse-types.js';
import { parseChatBody } from './chatBody.js';
import type { LocalKeys } from '../local/config.js';
import { readTools } from '../tools/registry.js';
import { getIdentity } from '../ibm/identity.js';
import { KeyRejectedError, UpstreamError } from '../ibm/errors.js';
import { isAllowed, NOT_LISTED, type AccessLists } from '../access.js';
import { exchangeToken } from '../ibm/token.js';
import type { Store } from '../store/types.js';
import type { ReadTool } from '../tools/types.js';
import type { SkillSummary } from '../skills/load.js';
import type { DoneGate } from '../command/doneGate.js';
import { modelEventSink } from '../changes/modelEvent.js';
import { costDetail } from '../changes/costRecord.js';
import { lazyRecorder } from '../changes/recorder.js';
import { redactor } from '../model/toolResult.js';
import { modelVersionOf } from '../model/version.js';
import { gatedChat } from './gatedChat.js';
import { markStopped } from './stopMark.js';
import type { LoopGuard } from '../command/loopGuard.js';

const KEEPALIVE_MS = 15_000;
const GENERIC_ERROR = 'Something went wrong. Please try again.';

export interface ChatDeps {
  store: Store;
  secret: Buffer;
  chatByModel: { claude: typeof claudeChat; openrouter: typeof openrouterChat; bob: typeof bobChat; ibm: typeof claudeChat };
  runAudit: RunAudit;
  runTidy: RunTidy;
  fetch: typeof fetch;
  /** Who may use the app. */
  access: AccessLists;
  /** The tools offered for one question. The laptop app adds run_command, which needs the conversation. */
  tools?: (req: ChatRequest) => ReadTool[];
  /** The skills listed in the system prompt (the laptop app). */
  skills?: SkillSummary[];
  /** What approved changes showed when read back; the answer after one is checked against it (the laptop app). */
  gate?: DoneGate;
  /** Marks an answer the app cut short to stop a loop (the laptop app). */
  guard?: LoopGuard;
  /** Where Bob's licence consent is kept (the laptop app, issue 207). */
  bobLicenceHome?: string;
}

export type ChatRequest = Pick<Extract<ReturnType<typeof parseChatBody>, { ok: true }>, 'conversationId' | 'history' | 'message'>;

/** The tools the laptop runs itself, whatever the model: the account audit and the tidy-up finder. */
export function sharedTools(deps: ChatDeps, audits?: Map<string, AuditResult>): ReadTool[] {
  return readTools({ runAudit: deps.runAudit, runTidy: deps.runTidy }, audits);
}

const KEY_ENV: Record<ModelId, { name: string; env: string }> = {
  claude: { name: 'Claude', env: 'ANTHROPIC_API_KEY' },
  openrouter: { name: 'OpenRouter', env: 'OPENROUTER_API_KEY' },
  bob: { name: 'Bob', env: 'BOB_API_KEY' },
  ibm: { name: 'IBM Cloud inference', env: 'AA_IBM_INFERENCE_KEY' },
};
const LOCAL_KEY: Record<ModelId, keyof LocalKeys> = { claude: 'anthropic', openrouter: 'openrouter', bob: 'bob', ibm: 'ibmInference' };

/** The laptop route takes both keys from the app's own configuration and ignores any key the caller sends. */
export function localChatRouter(deps: ChatDeps, keys: LocalKeys): Router {
  const router = Router();
  router.post('/chat', (req, res) => {
    // Issue 218 review L2: no fallback to the user's own key for the tools.
    if (!keys.ibmRead) throw new Error('The read-only key is missing from the configuration.');
    const exact = Object.values(keys).filter((v): v is string => typeof v === 'string');
    const parsed = parseChatBody(req.body, exact);
    if (!parsed.ok) {
      res.status(parsed.status).json({ error: parsed.error });
      return;
    }
    const modelKey = keys[LOCAL_KEY[parsed.model]];
    if (!modelKey) {
      const { name, env } = KEY_ENV[parsed.model];
      res.status(400).json({ error: `No key for ${name}: set ${env} and restart aa.` });
      return;
    }
    return runChat(deps, res, parsed, { ibm: keys.ibm, ibmRead: keys.ibmRead, model: modelKey });
  });
  return router;
}

async function runChat(
  deps: ChatDeps,
  res: Response,
  parsed: Extract<ReturnType<typeof parseChatBody>, { ok: true }>,
  keys: RequestKeys,
): Promise<void> {
  const model = parsed.model;
  const chat = deps.chatByModel[model] as (args: unknown) => AsyncIterable<SSEEvent>;
  // Who is asking is looked up before anything runs; an unlisted caller gets the refusal and nothing else.
  let who: { iamId: string; accountId: string };
  try {
    const i = await getIdentity(keys.ibm, await exchangeToken(keys.ibm, deps.fetch), deps.fetch);
    who = { iamId: i.iamId, accountId: i.accountId };
  } catch (err) {
    if (err instanceof KeyRejectedError) res.status(401).json({ error: err.message });
    else if (err instanceof UpstreamError) res.status(502).json({ error: err.message });
    else res.status(500).json({ error: 'Something went wrong.' });
    return;
  }
  if (!isAllowed(who, deps.access)) {
    res.status(403).json({ error: NOT_LISTED, code: 'not_listed' });
    return;
  }
  const identity = async () => who;
  const ac = new AbortController();
  // `res`, not `req`: on newer Node `req` closes as soon as the body is read.
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });

  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const write = (chunk: string): void => {
    if (!res.writableEnded && !res.destroyed) res.write(chunk);
  };
  const keepalive = setInterval(() => write(': keepalive\n\n'), KEEPALIVE_MS);

  // The tools (audit, tidy, buckets) act with the read-only key (issue 218); the user's own key only names the user.
  const toolKey = keys.ibmRead;
  const changes = { identity, store: deps.store, secret: deps.secret, model, modelVersion: () => modelVersionOf(model, parsed.claudeModel) };
  const redact = redactor([keys.ibm, keys.model as string, keys.ibmRead]);
  const modelEvent = modelEventSink(changes, parsed.conversationId, redact);
  try {
    const run = (history: HistoryMessage[], userMessage: string) =>
      chat({
        modelKey: keys.model as string,
        ibmKey: toolKey,
        secrets: [keys.ibm],
        ibm: new IbmClient(toolKey, deps.fetch),
        tools: deps.tools ? deps.tools(parsed) : sharedTools(deps),
        changes,
        conversationId: parsed.conversationId,
        history,
        userMessage,
        signal: ac.signal,
        skills: deps.skills,
        ...(parsed.claudeModel && { claudeModel: parsed.claudeModel }),
        ...(model === 'bob' && deps.bobLicenceHome && { licence: { home: deps.bobLicenceHome } }),
      }) as AsyncIterable<SSEEvent>;
    const answered = deps.gate ? gatedChat({ gate: deps.gate, conversationId: parsed.conversationId, history: parsed.history as HistoryMessage[], message: parsed.message, run, onNotVerified: () => modelEvent('not_verified', 'The answer did not name a read-back that ran after the change.') }) : run(parsed.history as HistoryMessage[], parsed.message);
    const events = deps.guard ? markStopped(deps.guard, parsed.conversationId, answered, () => modelEvent('loop_stop', 'A command failed three times, so the app refused to run it again.')) : answered;
    let usage: Extract<SSEEvent, { event: 'usage' }>['data'] | undefined;
    for await (const e of events) {
      if (e.event === 'usage') usage = e.data;
      write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
    }
    if (usage) {
      try {
        await lazyRecorder(changes, redact, parsed.conversationId)('cost', costDetail(model, usage, parsed));
      } catch (err) {
        // Class only: the message might hold the user's data.
        console.error('record failed:', err instanceof Error ? err.constructor.name : typeof err);
      }
    }
  } catch (err) {
    // Class only: the message might hold the user's data.
    console.error('chat failed:', err instanceof Error ? err.constructor.name : typeof err);
    write(
      `event: error\ndata: ${JSON.stringify({ message: GENERIC_ERROR, recoverable: false })}\n\n`,
    );
  } finally {
    clearInterval(keepalive);
    if (!res.writableEnded) res.end();
  }
}
