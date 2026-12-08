import { checkOutput } from '../command/output.js';
import { redactor } from '../model/toolResult.js';
import type { SSEEvent } from '../model/sse-types.js';
import { ServiceUnavailable, type ServiceClient } from '../local/service.js';
import { CORPUS_TOOL_DEFS } from './corpus.js';
import { DEPLOY_TOOL_DEFS } from './deploy.js';
import { RemoteFailed, RemoteUnavailable } from './remoteErrors.js';
import type { ReadTool, ToolContext } from './types.js';

export { RemoteFailed, RemoteUnavailable };

/**
 * The corpus entries each conversation has read. It outlives a question (each question builds its tools afresh), so a
 * design written three turns later can still cite what was read in the first.
 */
export interface CorpusReads {
  note(conversationId: string, entryId: string): void;
  entries(conversationId: string): string[];
}

/** The newest conversations kept; older ones are forgotten, so the map cannot grow for the life of the process. */
const MAX_CONVERSATIONS = 200;

export function createCorpusReads(): CorpusReads {
  const byConversation = new Map<string, Set<string>>();
  return {
    note(conversationId, entryId) {
      let s = byConversation.get(conversationId);
      if (!s) {
        s = new Set();
        if (byConversation.size >= MAX_CONVERSATIONS) byConversation.delete(byConversation.keys().next().value as string);
      } else {
        byConversation.delete(conversationId);
      }
      byConversation.set(conversationId, s);
      s.add(entryId);
    },
    entries: (conversationId) => [...(byConversation.get(conversationId) ?? [])],
  };
}

/** The entry id a read_corpus_entry result is about, or undefined when the entry was not found. */
function entryRead(data: unknown): string | undefined {
  const id = (data as { entry?: { id?: unknown } | null } | null)?.entry?.id;
  return typeof id === 'string' ? id : undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const MAX_EVENT_BYTES = 100_000;
const MAX_EVENTS = 50;
const MAX_EVENTS_BYTES = 200_000;
/** The characters the deployments proxy allows in a deployment id. */
const DEPLOYMENT_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** Every string in a value, deep, run through `redact`. */
function scrub<T>(v: T, redact: (s: string) => string): T {
  if (typeof v === 'string') return redact(v) as T;
  if (Array.isArray(v)) return v.map((x) => scrub(x, redact)) as T;
  if (v && typeof v === 'object') {
    // Keys are cleaned too. Two keys that clean to the same text both stay: the later one gets a number.
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      let key = redact(k);
      for (let n = 2; key in out; n++) key = `${redact(k)}#${n}`;
      out[key] = scrub(x, redact);
    }
    return out as T;
  }
  return v;
}

/**
 * The display events the service's tools emit: an approval card (`proposal`), a document button (`document`) and a
 * progress line. Anything else, or anything of the wrong shape or size, is dropped: the service may not write the
 * conversation, the answer, a change result or a command card.
 */
export function displayEvent(e: unknown): SSEEvent | undefined {
  if (!isObject(e) || typeof e.event !== 'string' || !isObject(e.data)) return undefined;
  const d = e.data;
  let ok = false;
  const text = (v: unknown, max: number): boolean => typeof v === 'string' && v.length > 0 && v.length <= max;
  // A card the laptop made starts with `cmd.`; the service may not send one.
  if (e.event === 'proposal') ok = text(d.token, 20_000) && !(d.token as string).startsWith('cmd.') && isObject(d.proposal) && text(d.proposal.id, 100) && text(d.proposal.kind, 100) && text(d.proposal.summary, 2000) && text(d.proposal.risk, 20);
  else if (e.event === 'document') ok = typeof d.deployment_id === 'string' && DEPLOYMENT_ID.test(d.deployment_id) && (d.kind === 'sdd' || d.kind === 'as-built') && Number.isInteger(d.version) && (d.version as number) >= 1 && (d.version as number) <= 999_999 && typeof d.title === 'string' && d.title.length <= 300;
  else if (e.event === 'progress') ok = typeof d.text === 'string' && d.text.length <= 2000;
  if (!ok || JSON.stringify(e).length > MAX_EVENT_BYTES) return undefined;
  return e as unknown as SSEEvent;
}

/**
 * The local service's tools as the laptop offers them: same name, description and schema, each call sent to the
 * service with the user's token. Events the tool emitted there are emitted here, in order. A service that cannot be
 * reached, or that answers with a failure, makes the call fail: it is never taken as done.
 */
export function remoteTools(svc: ServiceClient, opts: { /** Replaces the cleaner; only tests use it, to prove the last check catches what a cleaner misses. */ cleaner?: (secrets: string[]) => (s: string) => string; reads?: CorpusReads; /** Values that must never reach the model: the user's keys. */ exact?: string[] } = {}): ReadTool[] {
  const { reads, exact = [] } = opts;
  const cleaner = opts.cleaner ?? redactor;
  return [...CORPUS_TOOL_DEFS, ...DEPLOY_TOOL_DEFS].map((def) => ({
    ...def,
    async run(ctx: ToolContext, input: unknown) {
      // These tools act with the user's own (write) identity's token: see LocalKeys in local/config.ts for why.
      // The user's token and keys must never come back from the service, in an answer, an event or an error.
      const secrets = async (): Promise<string[]> => [...exact, await svc.token().catch(() => '')].filter((x) => x !== '');
      let out: Awaited<ReturnType<ServiceClient['callTool']>>;
      try {
        out = await svc.callTool(def.name, input, ctx.changes?.model ?? 'claude', { conversation_id: ctx.conversationId, model_version: await ctx.changes?.modelVersion?.().catch(() => undefined) });
      } catch (e) {
        if (e instanceof ServiceUnavailable) throw new RemoteUnavailable();
        const known = await secrets();
        throw new RemoteFailed(checkOutput(redactor(known)(e instanceof Error && e.message ? e.message : `${def.name} failed`), known).text);
      }
      const known = await secrets();
      const redact = cleaner(known);
      // The last check: after cleaning, nothing sent on may still hold a secret. If it does, the call fails and says nothing of it.
      const leaks = (v: unknown): boolean => {
        const text = JSON.stringify(v);
        return known.some((k) => text.includes(k));
      };
      const failLeak = (): never => {
        throw new RemoteFailed(`${def.name} failed: the answer held a secret and was not used`);
      };
      const result = scrub(out.result, redact);
      if (leaks(result)) failLeak();
      const toEmit: SSEEvent[] = [];
      let bytes = 0;
      for (const e of out.events) {
        if (toEmit.length >= MAX_EVENTS) break;
        const shown = displayEvent(e);
        if (!shown) continue;
        bytes += JSON.stringify(shown).length;
        if (bytes > MAX_EVENTS_BYTES) break;
        const clean = scrub(shown, redact);
        if (leaks(clean)) failLeak();
        toEmit.push(clean);
      }
      for (const e of toEmit) ctx.emit(e);
      out = { ...out, result };
      if (def.name === 'read_corpus_entry') {
        const id = entryRead(out.result.data);
        if (id) reads?.note(ctx.conversationId, id);
      }
      return out.result;
    },
  }));
}
