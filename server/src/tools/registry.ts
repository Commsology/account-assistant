import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { AuditResult } from '../audit/types.js';
import type { ReadTool, ToolDeps } from './types.js';
import { auditTool } from './audit.js';
import { tidyTool } from './tidy.js';

/** Strict tool schemas reject these keywords, so none may reach the API. */
const UNSUPPORTED = new Set([
  '$schema',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

/** Maps whose keys are names the tool author chose, not schema keywords. */
const NAME_MAPS = new Set(['properties', '$defs', 'definitions']);

function strip(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strip);
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (UNSUPPORTED.has(k)) continue;
      if (NAME_MAPS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = Object.fromEntries(Object.entries(v).map(([name, child]) => [name, strip(child)]));
      } else {
        out[k] = strip(v);
      }
    }
    if (out.type === 'object') out.additionalProperties = false;
    return out;
  }
  return node;
}

/** A tool's input as a JSON schema both providers accept: a closed object with no unsupported keywords. */
export function inputSchema(t: ReadTool): Record<string, unknown> {
  const schema = strip(z.toJSONSchema(t.input)) as Record<string, unknown>;
  return { ...schema, type: 'object', additionalProperties: false };
}

/** Anthropic allows 20 strict tools per request. The corpus, deployment, run_command and read_skill tools are not strict: zod still validates their input before they run. */
const NON_STRICT = new Set(['search_corpus', 'read_corpus_entry', 'search_ibm_docs', 'plan_deployment', 'get_deployment', 'write_design', 'propose_deployment', 'run_command', 'read_skill', 'write_as_is_document', 'write_design_document', 'query_audit']);

export function toAnthropicTools(tools: ReadTool[]): Anthropic.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: inputSchema(t) as Anthropic.Tool.InputSchema,
    strict: !NON_STRICT.has(t.name),
    eager_input_streaming: true,
  }));
}

export type OpenAITool = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

/** The same tools in the OpenAI chat completions format, for OpenRouter. */
export function toOpenAITools(tools: ReadTool[]): OpenAITool[] {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: inputSchema(t) },
  }));
}

/** The read tools the laptop runs itself. The corpus and build tools run in the local service. */
export function readTools(deps: ToolDeps, audits?: Map<string, AuditResult>): ReadTool[] {
  return [auditTool(deps.runAudit, audits), tidyTool(deps.runTidy)];
}
