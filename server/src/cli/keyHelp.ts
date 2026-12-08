// How to get and set each key (issue 208). aa help, aa doctor and docs/install.md say the same things; the test
// key-help.test.ts keeps them together. A step that could not be confirmed is marked "(unconfirmed)".

export type KeyId = 'ibm' | 'ibmRead' | 'claude' | 'openrouter' | 'bob';

export const NOT_FRESH = 'Not yet checked with a fresh account; that check needs a person.';
export const KEY_HELP_NOTE = `These steps are ${NOT_FRESH.charAt(0).toLowerCase()}${NOT_FRESH.slice(1)}`;

/** The commands that make the read-only service ID and its key. The key goes to a file, never to the screen. */
export const READ_KEY_COMMANDS = [
  'ibmcloud iam service-id-create aa-reader -d "Account Assistant read-only"',
  'ibmcloud iam service-policy-create aa-reader --roles Viewer',
  'ibmcloud iam service-policy-create aa-reader --roles Reader --service-name containers-kubernetes',
  'ibmcloud iam service-policy-create aa-reader --roles Reader --service-name cloud-object-storage',
  'ibmcloud iam service-policy-create aa-reader --roles Viewer --resource-type resource-group',
  'ibmcloud iam service-api-key-create aa-reader-key aa-reader --file aa-reader-key.json',
];

export interface KeyHelp {
  title: string;
  env: string;
  page: string;
  steps: string[];
  extra: string[];
  /** What was checked, against what, and on which date. Never claims a fresh-account check. */
  checked: string;
}

export const KEY_HELP: Record<KeyId, KeyHelp> = {
  ibm: {
    title: 'IBM Cloud API key (your own, the write key)',
    env: 'IC_API_KEY',
    page: 'https://cloud.ibm.com (IBM Cloud console), Manage > Access (IAM) > API keys',
    steps: [
      'Sign in to the IBM Cloud console in the account the app will work in.',
      'Go to Manage > Access (IAM) > API keys and click "Create an IBM Cloud API key".',
      'Enter a name and description, then click Create.',
      'Click Copy (or Download). The key is shown only once; if you lose it, create another.',
      'Set it as IC_API_KEY in your environment or in the file you give to --env-file.',
    ],
    extra: [
      'The same key can be made with: ibmcloud iam api-key-create <name> --file <file>.',
      'Source: IBM Cloud docs, "Managing user API keys", read 2026-12-04.',
      'It is a different key from IC_API_KEY_READ, and the two must be two identities in one account.',
    ],
    checked: 'Checked on 2026-12-04 against the IBM Cloud docs page "Managing user API keys".',
  },
  ibmRead: {
    title: 'IBM Cloud read-only key (a service ID that can only view)',
    env: 'IC_API_KEY_READ',
    page: 'The IBM Cloud CLI: ibmcloud iam service-id-create (needs the right to manage service IDs, for example an account administrator)',
    steps: [
      'Sign in with ibmcloud login.',
      'Run these commands, one after the other:',
      ...READ_KEY_COMMANDS.map((c) => `    ${c}`),
      'Open aa-reader-key.json, copy the apikey value into IC_API_KEY_READ, then delete the file.',
    ],
    extra: ['Details of each policy: docs/install.md, "Make the read key".'],
    checked: 'Checked on 2026-12-02 against a real account (the policies; the account\'s resource groups showed only with the last policy).',
  },
  claude: {
    title: 'Claude (Anthropic) API key',
    env: 'ANTHROPIC_API_KEY',
    page: 'https://platform.claude.com/keys/api-keys (Claude Console)',
    steps: [
      'Sign in to the Claude Console at https://platform.claude.com, or create an account.',
      'Open https://platform.claude.com/keys/api-keys and click "Create key". If the dialog first offers other ways to connect, choose "Continue with an API key".',
      'Name the key and choose when it expires (this cannot be changed later) and its workspace.',
      'Copy the key. The Console shows it only once.',
      'Set it as ANTHROPIC_API_KEY.',
    ],
    extra: ['Use it with: aa --model claude. Source: Claude docs, "Get your Claude API key", read 2026-12-04.'],
    checked: 'Checked on 2026-12-04 against the Claude docs page "Get your Claude API key".',
  },
  openrouter: {
    title: 'OpenRouter API key',
    env: 'OPENROUTER_API_KEY',
    page: 'https://openrouter.ai/keys',
    steps: [
      'Sign in to OpenRouter (create an account if you have none) (unconfirmed: the sign-in steps were not read).',
      'Open https://openrouter.ai/keys and create a new key.',
      'Give it a name, and choose a credit limit or no limit. OpenRouter recommends a limit on every key.',
      'Copy the key (unconfirmed: whether it is shown only once).',
      'Set it as OPENROUTER_API_KEY.',
    ],
    extra: ['Use it with: aa --model openrouter. Source: OpenRouter docs, "Authentication", read 2026-12-04.'],
    checked: 'Checked on 2026-12-04 against the OpenRouter docs page "Authentication"; the OpenRouter docs could not be opened again on 2026-12-08.',
  },
  bob: {
    title: 'Bob API key',
    env: 'BOB_API_KEY',
    page: 'https://bob.ibm.com (needs an IBM Bob subscription)',
    steps: [
      'Go to https://bob.ibm.com and log in (unconfirmed today: the Bob docs could not be opened; these steps are from the Bob docs read on 2026-12-02).',
      'Open your subscription instance and its API key management section (unconfirmed today).',
      'Create a key and choose its type. "Inference" is the simplest and needs no team ID. Copy the value; it is shown once (unconfirmed today).',
      'Set it as BOB_API_KEY.',
      'First run only: accept the licence with: bob --accept-license -p "say hello"',
    ],
    extra: [
      'A key of type "General" also needs your team ID. Bob 2.1.0 takes it as --team-id <team-id> (confirmed by `bob run --help` on 2026-12-08; the Bob docs page was not read). This app does not pass a team ID to Bob, so a key of type General does not work here: make a key of type Inference.',
      'Bob refuses to start if BOBSHELL_API_KEY is also set to a different value.',
      'Use it with: aa --model bob.',
    ],
    checked: 'Checked on 2026-12-08 against `bob run --help` of Bob 2.1.0 only (the --team-id option and the licence option). The Bob docs could not be opened on 2026-12-04 or 2026-12-08, so the Bob steps are from the Bob docs read on 2026-12-02 and are not confirmed.',
  },
};

/** One key's help as lines for the screen: the page, the numbered steps, the variable and anything extra. */
export function keyHelpLines(id: KeyId): string[] {
  const k = KEY_HELP[id];
  return [
    `${k.title}`,
    `  Page:     ${k.page}`,
    `  Variable: ${k.env}`,
    '  Steps:',
    ...k.steps.map((s, i) => (s.startsWith('    ') ? s : `    ${i + 1 - k.steps.slice(0, i).filter((x) => x.startsWith('    ')).length}. ${s}`)),
    ...k.extra.map((e) => `  Note: ${e}`),
    `  ${k.checked} ${NOT_FRESH}`,
  ];
}

export const MODEL_KEY_IDS: KeyId[] = ['claude', 'openrouter', 'bob'];

/** The help for every key, for `aa help keys`. */
export function allKeyHelp(): string {
  return `${(['ibm', 'ibmRead', ...MODEL_KEY_IDS] as KeyId[]).map((id) => keyHelpLines(id).join('\n')).join('\n\n')}\n`;
}
