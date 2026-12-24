import type Anthropic from '@anthropic-ai/sdk';
import type { ApiCall } from '../ibm/client.js';
import type { ToolResult } from '../tools/types.js';
import type { AuditResult, AuditSummary } from '../audit/types.js';
import type { Proposal } from '../changes/proposal.js';
import type { CommandCard } from '../command/card.js';
import type { LicenceCard } from '../bob/licenceCard.js';
import type { OpenAIMessage } from './openrouter.js';

/** The model a conversation runs on. */
export type ModelId = 'claude' | 'openrouter' | 'bob' | 'ibm';

/** One history message: Anthropic format for Claude, OpenAI format for OpenRouter. */
export type HistoryMessage = Anthropic.Beta.BetaMessageParam | OpenAIMessage;

export type SSEEvent =
  | { event: 'tool_start'; data: { call_id: string; tool_name: string; tool_input: unknown } }
  | {
      event: 'tool_result';
      data: {
        call_id: string;
        tool_name: string;
        count?: number;
        unchecked: ToolResult['unchecked'];
        calls: ApiCall[];
        is_error: boolean;
      };
    }
  | { event: 'proposal'; data: { token: string; proposal: Proposal } }
  | { event: 'command_card'; data: { token: string; card: CommandCard } }
  /** Bob refused to start because its licence is not accepted (issue 207). Only the user's click can accept it. */
  | { event: 'licence_card'; data: { token: string; card: LicenceCard } }
  | { event: 'audit'; data: { summary: AuditSummary; result: AuditResult } }
  | { event: 'document'; data: { deployment_id: string; kind: 'sdd' | 'as-built'; version: number; title: string } }
  | { event: 'local_document'; data: { kind: 'as-is' | 'design'; title: string; files: { html: string; docx: string; drawio: string } } }
  | { event: 'progress'; data: { text: string } }
  | { event: 'text_delta'; data: { delta: string; trim?: number } }
  | { event: 'usage'; data: { input_tokens: number; output_tokens: number; cost_usd: number | null; model?: string; bobcoins?: number; cap_hit?: boolean; cache_read_tokens?: number; cache_write_tokens?: number } }
  | { event: 'history_append'; data: { messages: HistoryMessage[] } }
  | { event: 'error'; data: { message: string; recoverable: boolean } }
  | { event: 'done'; data: { turn_count: number } };
