/*
 * Props for every key field. The keys are not a login, so browsers and password managers
 * must not offer to save them: no type="password", names that are not "password", and the
 * password-manager opt-outs. The text is masked with CSS (-webkit-text-security, see styles.scss).
 */
export const keyFieldProps = {
  autoComplete: 'off',
  spellCheck: false,
  autoCapitalize: 'off',
  autoCorrect: 'off',
  'data-1p-ignore': '',
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
};

export const MODEL_NAMES = { claude: 'Claude', openrouter: 'OpenRouter', bob: 'Bob', ibm: 'IBM Cloud inference' } as const;

export const KEY_LABELS = {
  claude: 'Anthropic API key',
  openrouter: 'OpenRouter API key',
  bob: 'Bob API key (Inference)',
} as const;
