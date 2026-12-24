import Anthropic from '@anthropic-ai/sdk';
import { claudeChat, type ClaudeChatArgs } from './claude.js';
import { DEFAULT_IBM_MODEL, INFERENCE_PROJECT_MISSING, inferenceBaseUrl, type InferenceSettings } from './ibmSettings.js';
import type { SSEEvent } from './sse-types.js';

/** An Anthropic SDK client for the project: the key goes in an `Authorization: Bearer` header and in no other header. */
export function ibmClient(key: string, project: string, fetch?: typeof globalThis.fetch): Anthropic {
  return new Anthropic({ authToken: key, apiKey: null, baseURL: inferenceBaseUrl(project), maxRetries: 1, ...(fetch ? { fetch } : {}) });
}

let configured: InferenceSettings | undefined;
/** Set once at start from the loaded configuration; read by the model version lookup. */
export function setInferenceSettings(s: InferenceSettings | undefined): void {
  configured = s;
}
export function ibmModel(): string {
  return configured?.model ?? DEFAULT_IBM_MODEL;
}

/** The conversation loop for the `ibm` model: Claude's loop, with the IBM address and without the Claude-only request fields. */
export function ibmChatFor(settings: () => InferenceSettings | undefined): (args: ClaudeChatArgs) => AsyncGenerator<SSEEvent> {
  return async function* ibmChat(args) {
    const s = settings();
    if (!s) {
      yield { event: 'error', data: { message: INFERENCE_PROJECT_MISSING, recoverable: false } };
      yield { event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: null, model: DEFAULT_IBM_MODEL } };
      yield { event: 'history_append', data: { messages: [] } };
      yield { event: 'done', data: { turn_count: 0 } };
      return;
    }
    yield* claudeChat({ ...args, inference: s, makeClient: args.makeClient ?? ((key) => ibmClient(key, s.project)) });
  };
}
