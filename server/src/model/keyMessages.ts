/** The words the server uses when a key is refused. The browser reads these too, to show a plainer message. */
export const IBM_KEY_REJECTED = 'That IBM Cloud key was not accepted.';
export const ANTHROPIC_KEY_REJECTED = 'That Anthropic key was not accepted.';
export const OPENROUTER_KEY_REJECTED = 'That OpenRouter key was not accepted.';
export const BOB_KEY_REJECTED = 'That Bob key was not accepted.';

/** Bob refused the question for its licence again, right after the user accepted it (issue 207). The browser and the CLI show it. */
export const LICENCE_STILL_REFUSED = 'Bob still says its licence is not accepted, so it cannot answer. Ask Bob again to get a new licence card, or choose another model.';

/** Where to make a new model key, by the message the server sends when it refuses one (issue 206). */
export const REJECTED_KEY_PAGE: Record<string, { env: string; page: string }> = {
  [ANTHROPIC_KEY_REJECTED]: { env: 'ANTHROPIC_API_KEY', page: 'https://platform.claude.com/keys/api-keys' },
  [OPENROUTER_KEY_REJECTED]: { env: 'OPENROUTER_API_KEY', page: 'https://openrouter.ai/keys' },
};

/**
 * What to do about a refused Bob key (issue 208). Not confirmed against the Bob docs: they could not be opened on
 * 2026-12-08. The team ID option is confirmed only by `bob run --help` in Bob 2.1.0, and this app cannot pass it.
 */
export const BOB_KEY_FIX =
  'The key may have expired or been deleted. Make a new key in your IBM Bob subscription at https://bob.ibm.com, ' +
  'then run aa setup to store it (or change BOB_API_KEY where you set it). ' +
  'Choose the key type Inference: a key of type General also needs a team ID, and this app cannot give one to Bob. ' +
  'If Bob says its licence is not accepted, ask Bob a question again to get the licence card. ' +
  'These Bob steps are not confirmed: the Bob docs could not be opened when they were written.';

/** What to do about a refused model key, for the command line; undefined for any other message. */
export function keyRejectedFix(message: string): string | undefined {
  if (message === BOB_KEY_REJECTED) return BOB_KEY_FIX;
  const k = REJECTED_KEY_PAGE[message];
  return k
    ? `The key may have expired or been deleted. Make a new key at ${k.page}, then run aa setup to store it (or change ${k.env} where you set it).`
    : undefined;
}
