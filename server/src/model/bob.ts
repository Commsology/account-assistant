import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { startBobMcp } from '../bob/mcpServer.js';
import { BOB_STOPPED, bobFailureOf, bobKeyRefusedIn, bobLimitOf, newStreamState, translateLine } from '../bob/stream.js';
import { BOB_KEY_REJECTED } from './keyMessages.js';
import { LICENCE_NOT_ACCEPTED, isLicenceRefusal, seedRunHome, showLicence } from '../bob/licence.js';
import { LICENCE_TTL_MS, signLicenceCard, type LicenceCard } from '../bob/licenceCard.js';
import { AbortedError } from '../ibm/errors.js';
import type { ToolContext } from '../tools/types.js';
import type { ClaudeChatArgs } from './claude.js';
import type { SSEEvent } from './sse-types.js';
import { captureModelInput } from './capture.js';
import { promptFor } from './systemPrompt.js';
import { modelEventSink } from '../changes/modelEvent.js';
import { BOB_CAP_BOBCOINS } from '../changes/costRecord.js';
import { lazyRecorder } from '../changes/recorder.js';
import { logModelFailure } from './failureLog.js';
import { Sources } from './sources.js';
import { EventChannel, guarded, redactor, toolRunner } from './toolResult.js';

/** The app's own Bob mode. */
export const BOB_MODE = 'account-assistant';

/**
 * The mode each run's workspace defines, as .bob/custom_modes.yaml (JSON is YAML). Only the `mcp` group, which carries
 * the app's tools. Bob's built-in Ask mode would refuse every change, even one the app only shows as a card for a person
 * to approve (issue 281). Bob refuses to start if the mode is missing.
 */
export const BOB_MODES = {
  customModes: [
    {
      slug: BOB_MODE,
      name: 'Account assistant',
      roleDefinition: "You answer questions about one IBM Cloud account using only the account assistant's tools. A change to the account is only ever shown to a person as an approval card.",
      groups: ['mcp'],
    },
  ],
};

/**
 * Every Bob run starts with these. Bob runs every tool it has without asking, so all its own tool
 * groups are off except `mcp`, which carries the app's tools (run_command and propose_deployment, which make a card for anything that changes, and the read tools). Checked live by
 * bob-lockdown.live.test.ts.
 */
export const BOB_FLAGS = [
  'run',
  '--format', 'stream-json',
  '--mode', BOB_MODE,
  '--disable-tool-groups', 'read,edit,execute,browser,skill,todo,artifact,subagent,mode',
  '--disable-subagents',
  '--max-turns', '50',
  // Bobcoins, not dollars. The turn cap above stops a real loop; this cost cap is only a backstop.
  '--max-cost', '3',
  '--trust',
  // No --accept-license: the licence is accepted only when the user clicks Accept on a licence card (issue 207).
] as const;

/** Added to the shared rules for Bob only: it has been seen calling our tools with a prefix or suffix on the name. */
const BOB_TOOL_NAMES_RULE = '- Call tools only by the exact names listed; never add a prefix or suffix.';

const DEFAULT_RUN_LIMIT_MS = 5 * 60_000;
/** Each run is a full Node process, so only a few at once per instance. */
const DEFAULT_MAX_CONCURRENT = 4;
const BUSY = 'Bob is busy with other questions. Try again in a minute.';
let activeRuns = 0;

/** One history message for Bob: plain text only, because each question is a new Bob run. */
export type BobMessage = { role: 'user' | 'assistant'; content: string };

export type BobChatArgs = Omit<ClaudeChatArgs, 'history' | 'makeClient'> & {
  /** The caller's Bob key is `modelKey`. */
  history: BobMessage[];
  spawnFn?: typeof nodeSpawn;
  runLimitMs?: number;
  maxConcurrent?: number;
  /**
   * Where Bob's licence consent is kept (bob/licence.ts). Each run's home gets Bob's settings from it once the user
   * accepted; a refusal at start becomes a licence card with the files from `files` (`bob --show-license` by default).
   */
  licence?: { home: string; files?: () => Promise<string[]> };
};

/** Most of Bob's stderr kept, only to recognise the licence refusal. It is never passed on. */
const STDERR_MAX = 16 * 1024;

function prompt(system: string, history: BobMessage[], question: string): string {
  const earlier = history.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n');
  return [
    system,
    ...(earlier ? ['Earlier in this conversation:', earlier] : []),
    "The user's new question:",
    question,
  ].join('\n\n');
}

/**
 * One question, answered by IBM Bob using only the app's tools. Same events and order rules as
 * claudeChat. Each call starts one `bob run`; the earlier turns travel as text in the prompt.
 */
export async function* bobChat(args: BobChatArgs): AsyncGenerator<SSEEvent> {
  const { modelKey, ibmKey, ibm, tools, history, userMessage, signal } = args;
  const sysPrompt = `${promptFor({ skills: args.skills, tools })}\n${BOB_TOOL_NAMES_RULE}`;
  const spawnFn = args.spawnFn ?? nodeSpawn;
  const redact = redactor([modelKey, ibmKey, ...(args.secrets ?? [])]);
  const safe = (e: SSEEvent): SSEEvent => JSON.parse(redact(JSON.stringify(e))) as SSEEvent;
  const isAbort = (err: unknown): boolean => err instanceof AbortedError || signal.aborted;

  const channel = new EventChannel();
  const ctx: ToolContext = {
    client: ibm,
    apiKey: ibmKey,
    signal,
    emit: channel.push,
    conversationId: args.conversationId ?? '',
    changes: args.changes && { ...args.changes, redact },
  };
  const modelEvent = modelEventSink(ctx.changes, ctx.conversationId, redact);
  // Events are written while Bob's lines are read; they are all settled before the answer ends.
  const eventWrites: Promise<void>[] = [];
  const sources = new Sources();
  const runCall = toolRunner({ tools, ctx, push: channel.push, redact, isAbort, record: ctx.changes && lazyRecorder(ctx.changes, redact, ctx.conversationId), sources });

  let capHit = false;
  let stderr = '';
  // Bob's licence refusal comes before it writes any line; once it has written one, it started.
  let sawLine = false;
  const state = newStreamState(tools.map((t) => t.name));
  let failed = false;
  const push = (e: SSEEvent): void => {
    if (e.event === 'error') failed = true;
    channel.push(e);
  };

  if (activeRuns >= (args.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)) {
    yield { event: 'error', data: { message: BUSY, recoverable: true } };
    yield { event: 'history_append', data: { messages: [] } };
    yield { event: 'done', data: { turn_count: 1 } };
    return;
  }
  activeRuns++;

  const mcp = await startBobMcp({ tools, runTool: runCall });
  const workspace = mkdtempSync(join(tmpdir(), 'aa-bob-ws-'));
  const home = mkdtempSync(join(tmpdir(), 'aa-bob-home-'));
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    if (args.licence) seedRunHome(args.licence.home, home);
    mkdirSync(join(workspace, '.bob'));
    writeFileSync(
      join(workspace, '.bob', 'mcp.json'),
      JSON.stringify({ mcpServers: { aa: { url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } } } }),
      { mode: 0o600 },
    );
    writeFileSync(join(workspace, '.bob', 'custom_modes.yaml'), JSON.stringify(BOB_MODES));

    const run = new Promise<void>((resolve) => {
      // Nothing from this process's environment goes to Bob except the PATH it needs to start.
      const c = spawnFn('bob', [...BOB_FLAGS, '--workspace', workspace], {
        env: { BOB_API_KEY: modelKey, HOME: home, PATH: process.env.PATH ?? '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child = c;
      let lines = false;
      let closed = false;
      const done = (): void => {
        if (lines && closed) resolve();
      };
      c.on('error', (err: Error) => {
        // Class only: the message could hold a path or the environment.
        console.error('bob failed to start:', err.constructor.name);
        push({ event: 'error', data: { message: BOB_STOPPED, recoverable: false } });
        lines = closed = true;
        done();
      });
      c.on('close', () => {
        closed = true;
        done();
      });
      c.stderr?.on('data', (d: Buffer) => {
        if (stderr.length < STDERR_MAX) stderr += d.toString();
      });
      const rl = createInterface({ input: c.stdout as NodeJS.ReadableStream });
      rl.on('line', (line) => {
        sawLine = true;
        // Bob runs every tool without asking, so the first one that is not ours ends the run.
        if (state.foreign) return;
        const failure = bobFailureOf(line);
        if (failure) {
          logModelFailure({ provider: 'bob', ...failure }, redact);
          const limit = bobLimitOf(failure.message);
          if (limit) eventWrites.push(modelEvent(limit.kind, limit.reason));
          if (limit?.kind === 'cost_cap') capHit = true;
        }
        for (const e of translateLine(line, state)) push(e);
        if (state.foreign) {
          logModelFailure({ provider: 'bob', type: 'foreign_tool', message: `tool name: ${String(state.foreignTool)}` }, redact);
          eventWrites.push(modelEvent('foreign_tool', `tool name: ${String(state.foreignTool)}`));
          c.kill('SIGKILL');
        }
      });
      rl.on('close', () => {
        lines = true;
        done();
      });
      timer = setTimeout(() => c.kill('SIGKILL'), args.runLimitMs ?? DEFAULT_RUN_LIMIT_MS);
      // `bob run` waits for the end of stdin, so the prompt is written and the pipe closed.
      const text = prompt(sysPrompt, history, userMessage);
      captureModelInput(text);
      c.stdin?.end(text);
    });

    try {
      yield* guarded(channel.until(run, signal), safe);
    } catch (err) {
      if (isAbort(err)) return;
      throw err;
    }

    await Promise.all(eventWrites);
    // Bob would not start because its licence is not accepted: the user is asked, never the model (issue 207).
    if (!sawLine && !failed && isLicenceRefusal(stderr)) {
      logModelFailure({ provider: 'bob', type: 'licence_required', message: 'Bob refused to start: licence not accepted.' }, redact);
      yield* licenceRefusal(args);
      return;
    }
    // Bob's own words are used only to tell a refused key from any other stop; they are never passed on.
    if (!state.finished && !failed) push({ event: 'error', data: { message: bobKeyRefusedIn(stderr) ? BOB_KEY_REJECTED : BOB_STOPPED, recoverable: false } });
    const answered = state.finished && !failed && state.text !== '';
    // The buffered events (tool results, the error) are flushed through the same key guard.
    yield* guarded(channel.until(Promise.resolve(), signal), safe);
    // A run stopped at its cost cap still spent Bobcoins: say so, at least the cap if Bob gave no figure.
    if (capHit) yield { event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: state.coins ?? BOB_CAP_BOBCOINS, cap_hit: true } };
    // The app, not the model, lists the sources. It goes out as the end of the answer text.
    const list = answered ? sources.event(state.text) : null;
    if (list) yield safe(list);
    yield safe({
      event: 'history_append',
      data: {
        messages: answered
          ? [{ role: 'user', content: userMessage }, { role: 'assistant', content: state.text }]
          : [],
      },
    });
    yield { event: 'done', data: { turn_count: 1 } };
  } finally {
    if (timer) clearTimeout(timer);
    child?.kill('SIGKILL');
    activeRuns--;
    await mcp.close();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

/** A licence card for the user when the app can sign one, else the plain message; then the end of the turn, with no history. */
async function* licenceRefusal(args: BobChatArgs): AsyncGenerator<SSEEvent> {
  const card = await licenceCard(args).catch(() => undefined);
  yield card ?? { event: 'error', data: { message: LICENCE_NOT_ACCEPTED, recoverable: false } };
  yield { event: 'history_append', data: { messages: [] } };
  yield { event: 'done', data: { turn_count: 1 } };
}

/** The licence card event for this user, or undefined when the app has no licence home or cannot sign cards here. */
async function licenceCard(args: BobChatArgs): Promise<SSEEvent | undefined> {
  const { changes, licence } = args;
  if (!licence || !changes) return undefined;
  const who = await changes.identity();
  const card: LicenceCard = {
    id: randomUUID(),
    kind: 'bob_licence',
    files: await (licence.files ? licence.files() : showLicence()),
    conversation_id: args.conversationId ?? '',
    iam_id: who.iamId,
    account_id: who.accountId,
    exp: Date.now() + LICENCE_TTL_MS,
  };
  return { event: 'licence_card', data: { token: signLicenceCard(card, changes.secret), card } };
}
