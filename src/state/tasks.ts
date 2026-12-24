import type { ModelId, SSEEvent } from '../../server/src/model/sse-types';
import { LICENCE_STILL_REFUSED, REJECTED_KEY_PAGE } from '../../server/src/model/keyMessages';
import type { AuditResult, AuditSummary } from '../../server/src/audit/types';
import type { ApiCall } from '../../server/src/ibm/client';
import type { Proposal } from '../../server/src/changes/proposal';
import type { CommandCard } from '../../server/src/command/card';
import type { LineResult } from '../../server/src/local/approve';
import type { LicenceCard } from '../../server/src/bob/licenceCard';

export type HistoryMessage = Extract<SSEEvent, { event: 'history_append' }>['data']['messages'][number];

export type ToolItem = {
  kind: 'tool';
  callId: string;
  toolName: string;
  done: boolean;
  count?: number;
  unchecked: { scope: string; reason: string }[];
  calls: ApiCall[];
  isError: boolean;
  stopped?: boolean;
  /** The lines of a run_command call, exactly as the agent wrote them. */
  commands?: string[];
};

export type ProposalItem = {
  kind: 'proposal';
  token: string;
  proposal: Proposal;
  state: 'pending' | 'working' | 'applied' | 'declined' | 'refused' | 'unknown' | 'error';
  /** A deployment or removal was started; it runs on its own and is followed on the Deployments page. */
  started?: boolean;
  /** Started, but the app could not save it. */
  unrecorded?: boolean;
  /** The reason a change was refused, the error to show, or a note the app added to an approved change. */
  message?: string;
};

export type CommandItem = {
  kind: 'command';
  token: string;
  card: CommandCard;
  /** `working`: approved and running (up to 60 minutes). `lost`: the page lost contact; the lines may still be running. */
  state: 'pending' | 'deciding' | 'working' | 'done' | 'declined' | 'refused' | 'lost' | 'error';
  results?: LineResult[];
  /** The result could not be saved to the records. */
  unrecorded?: boolean;
  /** The write key the lines ran with, by name and IAM ID (issue 218). */
  ranAs?: string;
  message?: string;
};

/** Bob would not start because its licence is not accepted (issue 207). Only the user's click accepts it. */
export type LicenceItem = {
  kind: 'licence';
  token: string;
  card: LicenceCard;
  /** The question Bob refused, asked again once after Accept. */
  question: string;
  state: 'pending' | 'deciding' | 'accepted' | 'declined' | 'error';
  message?: string;
};

export type Item =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | ToolItem
  | ProposalItem
  | CommandItem
  | LicenceItem
  | { kind: 'document'; deploymentId: string; docKind: 'sdd' | 'as-built'; version: number; title: string }
  | { kind: 'local_document'; docKind: 'as-is' | 'design'; title: string; files: { html: string; docx: string; drawio: string } }
  | { kind: 'audit'; summary: AuditSummary; result: AuditResult }
  /** What one answer cost: dollars, or for Bob Bobcoins (never both). */
  | { kind: 'cost'; costUsd?: number; bobcoins?: number }
  | { kind: 'error'; message: string; recoverable: boolean };

export type Task = {
  id: string;
  /** The model this task started with. It never changes, and neither does the key it uses. */
  model: ModelId;
  /** For a Claude task: the Claude model it was started with. Also fixed for the life of the task. */
  claudeModel?: string;
  /** The model the server says answered, from the usage event. */
  answeredBy?: string;
  title: string;
  items: Item[];
  /** Exactly the messages the server sent in `history_append`, in order. */
  history: HistoryMessage[];
  costUsd: number;
  /** Bob reports its cost in Bobcoins, not dollars. */
  bobcoins: number;
  busy: boolean;
  progress: string;
};

export const NEW_TASK_TITLE = 'New task';

/** The id doubles as the conversation id the app records and checks, so it comes from `crypto.randomUUID()`. */
export function emptyTask(model: ModelId, id: string = crypto.randomUUID(), claudeModel?: string): Task {
  return { id, model, ...(claudeModel && { claudeModel }), title: NEW_TASK_TITLE, items: [], history: [], costUsd: 0, bobcoins: 0, busy: false, progress: '' };
}

export function addUserMessage(task: Task, text: string): Task {
  const first = task.items.length === 0;
  return {
    ...task,
    title: first ? text : task.title,
    items: [...task.items, { kind: 'user', text }],
    busy: true,
    progress: '',
  };
}

/** Ends the turn: any tool row still running becomes stopped. */
export function stopTask(task: Task): Task {
  return {
    ...task,
    busy: false,
    progress: '',
    items: task.items.map((i) => (i.kind === 'tool' && !i.done ? { ...i, stopped: true } : i)),
  };
}

export const CUT_OFF_MESSAGE = 'The answer was cut off. Please try again.';

const MODEL_NAME: Record<ModelId, string> = { claude: 'Claude', openrouter: 'OpenRouter', bob: 'IBM Bob', ibm: 'IBM Cloud inference' };
function plainModelError(model: ModelId, message: string): string {
  // The server's message when a model refuses the key; the fix names where to make a new one (issue 206).
  const k = REJECTED_KEY_PAGE[message];
  return k
    ? `Your ${MODEL_NAME[model]} key was not accepted. It may have expired or been deleted: make a new key at ${k.page}, run aa setup on your laptop to store it, and start aa again. Or choose another model.`
    : message;
}

export function addError(task: Task, message: string, recoverable = false): Task {
  return { ...task, items: [...task.items, { kind: 'error', message, recoverable }], busy: false };
}

function commandsOf(toolName: string, input: unknown): { commands?: string[] } {
  if (toolName !== 'run_command') return {};
  const c = (input as { commands?: unknown } | null)?.commands;
  return Array.isArray(c) ? { commands: c.filter((x): x is string => typeof x === 'string') } : {};
}

/** `retry`: this turn asks again the question Bob refused for its licence; a second refusal is an error, not a second card. */
export function applyEvent(task: Task, e: SSEEvent, opts: { retry?: boolean } = {}): Task {
  switch (e.event) {
    case 'text_delta': {
      const last = task.items[task.items.length - 1];
      if (last?.kind === 'assistant') {
        const items = task.items.slice(0, -1);
        const kept = e.data.trim ? last.text.slice(0, Math.max(0, last.text.length - e.data.trim)) : last.text;
        return { ...task, items: [...items, { kind: 'assistant', text: kept + e.data.delta }] };
      }
      return { ...task, items: [...task.items, { kind: 'assistant', text: e.data.delta }] };
    }
    case 'tool_start':
      return {
        ...task,
        items: [
          ...task.items,
          {
            kind: 'tool',
            callId: e.data.call_id,
            toolName: e.data.tool_name,
            done: false,
            unchecked: [],
            calls: [],
            isError: false,
            ...commandsOf(e.data.tool_name, e.data.tool_input),
          },
        ],
      };
    case 'tool_result':
      return {
        ...task,
        items: task.items.map((i) =>
          i.kind === 'tool' && i.callId === e.data.call_id
            ? {
                ...i,
                done: true,
                count: e.data.count,
                unchecked: e.data.unchecked.map(({ scope, reason }) => ({ scope, reason })),
                calls: e.data.calls,
                isError: e.data.is_error,
              }
            : i,
        ),
      };
    case 'audit':
      return { ...task, items: [...task.items, { kind: 'audit', summary: e.data.summary, result: e.data.result }] };
    case 'document':
      return {
        ...task,
        items: [...task.items, { kind: 'document', deploymentId: e.data.deployment_id, docKind: e.data.kind, version: e.data.version, title: e.data.title }],
      };
    case 'local_document':
      // The page sends its session token to these addresses, so only the app's own document route is accepted.
      if (!localFilesOk(e.data.files, task.id)) return task;
      return { ...task, items: [...task.items, { kind: 'local_document', docKind: e.data.kind, title: e.data.title, files: e.data.files }] };
    case 'progress':
      return { ...task, progress: e.data.text };
    case 'usage':
      return {
        ...task,
        costUsd: task.costUsd + (e.data.cost_usd ?? 0),
        bobcoins: task.bobcoins + (e.data.bobcoins ?? 0),
        answeredBy: e.data.model ?? task.answeredBy,
        items: [...task.items, { kind: 'cost', ...(e.data.bobcoins !== undefined ? { bobcoins: e.data.bobcoins } : (e.data.cost_usd !== null ? { costUsd: e.data.cost_usd } : {})) }],
      };
    case 'history_append':
      return { ...task, history: [...task.history, ...e.data.messages] };
    case 'error':
      return addError(task, plainModelError(task.model, e.data.message), e.data.recoverable);
    case 'proposal':
      return {
        ...task,
        items: [...task.items, { kind: 'proposal', token: e.data.token, proposal: e.data.proposal, state: 'pending' }],
      };
    case 'command_card':
      return { ...task, items: [...task.items, { kind: 'command', token: e.data.token, card: e.data.card, state: 'pending' }] };
    case 'licence_card': {
      if (opts.retry) return addError(task, LICENCE_STILL_REFUSED);
      const question = [...task.items].reverse().find((i): i is { kind: 'user'; text: string } => i.kind === 'user')?.text ?? '';
      return { ...task, items: [...task.items, { kind: 'licence', token: e.data.token, card: e.data.card, question, state: 'pending' }] };
    }
    case 'done':
      return { ...task, busy: false, progress: '' };
  }
}

const LOCAL_FILE = /^(as-is|design)-[a-z0-9-]+-v\d+\.(html|docx|drawio)$/;
/** Only this conversation's own document links: the page sends its session token to them. */
function localFilesOk(files: unknown, conversationId: string): boolean {
  if (typeof files !== 'object' || files === null) return false;
  const f = files as Record<string, unknown>;
  return (['html', 'docx', 'drawio'] as const).every((k) => typeof f[k] === 'string' && (f[k] as string).startsWith(`/api/work/${conversationId}/`) && LOCAL_FILE.test((f[k] as string).slice(`/api/work/${conversationId}/`.length)) && (f[k] as string).endsWith(`.${k}`));
}

/** Changes one approval card, found by its proposal id. */
export function patchProposal(task: Task, proposalId: string, patch: Partial<ProposalItem>): Task {
  return {
    ...task,
    items: task.items.map((i) => (i.kind === 'proposal' && i.proposal.id === proposalId ? { ...i, ...patch } : i)),
  };
}

/** Changes one command card, found by its card id. */
export function patchCommandCard(task: Task, cardId: string, patch: Partial<CommandItem>): Task {
  return {
    ...task,
    items: task.items.map((i) => (i.kind === 'command' && i.card.id === cardId ? { ...i, ...patch } : i)),
  };
}

/** Changes one licence card, found by its card id. */
export function patchLicence(task: Task, cardId: string, patch: Partial<LicenceItem>): Task {
  return {
    ...task,
    items: task.items.map((i) => (i.kind === 'licence' && i.card.id === cardId ? { ...i, ...patch } : i)),
  };
}

/** Tells the model, on the next question, what the user decided. It travels as ordinary history. */
export function addAppNote(task: Task, text: string): Task {
  return { ...task, history: [...task.history, { role: 'user', content: `Approval result from the app: ${text}` }] };
}
