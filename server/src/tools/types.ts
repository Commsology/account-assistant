import type { z } from 'zod';
import type { ApiCall, IbmClient } from '../ibm/client.js';
import type { SSEEvent } from '../model/sse-types.js';
import type { RunAudit, RunTidy } from '../audit/types.js';
import type { ModelName, Store } from '../store/types.js';

/** What a propose tool needs to sign, record and (when the user allows it) apply a change. */
export type ChangeContext = {
  /** Looked up on first use and then kept: a question that only reads never calls IBM Cloud for it. */
  identity: () => Promise<{ iamId: string; accountId: string }>;
  store: Store;
  /** Signs proposals. Never leaves the server. */
  secret: Buffer;
  model: ModelName;
  /** The model's version for the records (model/version.ts). Looked up on first use; "unknown" when it cannot be read. */
  modelVersion?: () => Promise<string>;
  redact?: (s: string) => string;
};

export type ToolResult<T = unknown> = {
  data: T;
  /** Computed in code, never by the model. */
  count?: number;
  /** Anything that could not be checked, e.g. { scope: 'region ca-mon', reason: '503' }. */
  unchecked: { scope: string; reason: string; call?: ApiCall }[];
  calls: ApiCall[];
  /** CLI lines the tool ran on the laptop, for the tool_call record (they are not IBM Cloud API calls). */
  commands?: { command: string; exit_code: number | null }[];
};

export type ToolContext = {
  client: IbmClient;
  /** For the audit child process only; never returned to the model. */
  apiKey: string;
  signal: AbortSignal;
  emit(e: SSEEvent): void;
  /** The conversation this question belongs to: it picks the CLI home and work folder. Empty on the local service. */
  conversationId: string;
  /** Present when changes are possible. Read tools never use it. */
  changes?: ChangeContext;
};

/** A tool's name, description and input: what the model sees. The laptop lists the local service's tools from these. */
export type ToolDef = { name: string; description: string; input: z.ZodType };

export type ReadTool = {
  name: string;
  description: string;
  input: z.ZodType;
  run(ctx: ToolContext, input: unknown): Promise<ToolResult>;
};

export type ToolDeps = { runAudit: RunAudit; runTidy: RunTidy };
