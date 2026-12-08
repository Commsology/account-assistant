// Issue 206: keys kept in the operating system keychain, so a new user need not write a .env file.
// A key is never put in an argument list (where the process list shows it): on macOS it goes to `security -i` as a
// command line on stdin; on Linux it goes to `secret-tool store` on stdin. The stderr of both is dropped, because a
// failed `security -i` line could echo the command, key included.

import { spawnSync } from 'node:child_process';

export const STORED_KEYS = ['IC_API_KEY', 'IC_API_KEY_READ', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'BOB_API_KEY'] as const;
export type StoredKey = (typeof STORED_KEYS)[number];

/** The keychain service name every key is stored under; the account is the variable name. */
export const KEYCHAIN_SERVICE = 'account-assistant';

export type KeyRunResult = { code: number; stdout: string };
/** Runs one program with no shell. `input` is written to its stdin. Its stderr is discarded. */
export type KeyRun = (argv: string[], input?: string) => KeyRunResult;

export class KeychainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeychainError';
  }
}

export interface Keychain {
  /** Where the keys go, for messages: "the macOS keychain". */
  label: string;
  get(name: StoredKey): string | undefined;
  /** Stores the key and reads it back; throws KeychainError if it is not there after. */
  set(name: StoredKey, value: string): void;
}

export const runKeyCommand: KeyRun = (argv, input) => {
  const [cmd, ...args] = argv;
  const r = spawnSync(cmd!, args, { input: input ?? '', encoding: 'utf-8', shell: false, stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000 });
  return { code: r.error ? -1 : (r.status ?? 1), stdout: r.stdout ?? '' };
};

const NO_SECRET_TOOL =
  'No keychain was found: aa setup uses secret-tool on Linux, and it is not installed. Install it (for example the libsecret-tools package), or put your keys in a .env file readable only by you (chmod 600 <file>) and run aa --env-file <file>. docs/install.md has the steps.';
const NO_WINDOWS =
  'aa setup does not support Windows. Put your keys in a .env file readable only by you and run aa --env-file <file>. docs/install.md has the steps.';

const KEY_CHARS = /^[A-Za-z0-9._~+/=-]+$/;

function checkValue(value: string): void {
  if (value === '') throw new KeychainError('The key is empty, so nothing was stored.');
  // Only the characters real IBM Cloud, Anthropic, OpenRouter and Bob keys use. Nothing in such a key can end the
  // quoted value on the `security -i` command line, so no quoting rule of `security` is relied on.
  if (!KEY_CHARS.test(value)) {
    throw new KeychainError('That key has unusual characters (such as a space, a quote or a line break), so it was not stored. Check that you copied the whole key and nothing else, or put it in a .env file and use --env-file instead.');
  }
}

const stripNewline = (s: string): string => s.replace(/\r?\n$/, '');

export function openKeychain(opts: { platform: NodeJS.Platform; run: KeyRun; which: (cmd: string) => string | null }): Keychain | { unavailable: string } {
  const { run } = opts;
  let label: string;
  let read: (name: StoredKey) => KeyRunResult;
  let write: (name: StoredKey, value: string) => void;
  if (opts.platform === 'darwin') {
    label = 'the macOS keychain';
    read = (name) => run(['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', name, '-w']);
    write = (name, value) => {
      // checkValue allowed only key characters, so the value needs no escaping inside the quotes.
      run(['security', '-i'], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${name} -l "Account Assistant ${name}" -w "${value}"\n`);
    };
  } else if (opts.platform === 'linux') {
    if (!opts.which('secret-tool')) return { unavailable: NO_SECRET_TOOL };
    label = 'the system keyring (secret-tool)';
    read = (name) => run(['secret-tool', 'lookup', 'service', KEYCHAIN_SERVICE, 'account', name]);
    write = (name, value) => {
      run(['secret-tool', 'store', `--label=Account Assistant ${name}`, 'service', KEYCHAIN_SERVICE, 'account', name], value);
    };
  } else {
    return { unavailable: NO_WINDOWS };
  }
  const get = (name: StoredKey): string | undefined => {
    const r = read(name);
    const v = r.code === 0 ? stripNewline(r.stdout) : '';
    return v === '' ? undefined : v;
  };
  return {
    label,
    get,
    set(name, value) {
      checkValue(value);
      write(name, value);
      // `security -i` exits 0 even when the store failed, so the only proof is reading the key back.
      if (get(name) !== value) throw new KeychainError(`${name} could not be stored in ${label}. Put it in a .env file instead (docs/install.md).`);
    },
  };
}
