/** The Claude models the app will call. A request may name one of these ids and nothing else. */
export const CLAUDE_MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
] as const;

export const DEFAULT_CLAUDE_MODEL: string = CLAUDE_MODELS[0].id;

/** The allow-list's own copy of `raw` when it is exactly one of the ids, else undefined. Never returns `raw` itself. */
export function allowedClaudeModel(raw: unknown): string | undefined {
  return CLAUDE_MODELS.find((m) => m.id === raw)?.id;
}
