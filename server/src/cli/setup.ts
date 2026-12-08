// Issue 206: `aa setup` asks for the keys and stores them in the operating system keychain, so a new user need not
// write a .env file. A key is typed with no echo, never printed, and goes only to the keychain.

import { KEY_NAMES } from '../local/config.js';
import { KeychainError, type Keychain, type StoredKey } from '../local/keychain.js';
import type { ModelId } from '../model/sse-types.js';
import { keyHelpLines, type KeyId } from './keyHelp.js';
import type { Out } from './render.js';

export interface Prompter {
  /** A visible answer, or undefined when the input ended. */
  line(question: string): Promise<string | undefined>;
  /** A hidden answer (no echo), or undefined when the input ended or the user pressed Ctrl-C. */
  secret(question: string): Promise<string | undefined>;
}

type TtyIn = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

/** Reads one line from a terminal; with `hidden` the typed characters are not shown. */
function readTyped(stdin: TtyIn, stdout: Out, question: string, hidden: boolean): Promise<string | undefined> {
  stdout.write(question);
  return new Promise((resolve) => {
    let typed = '';
    const raw = hidden && typeof stdin.setRawMode === 'function';
    if (raw) stdin.setRawMode!(true);
    const finish = (value: string | undefined) => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      if (raw) stdin.setRawMode!(false);
      stdin.pause();
      if (hidden) stdout.write('\n');
      resolve(value);
    };
    const onEnd = () => finish(typed === '' ? undefined : typed);
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString()) {
        if (ch === '\r' || ch === '\n') return finish(typed);
        if (ch === '\u0003') return finish(undefined);
        if (ch === '\u0004') return finish(typed === '' ? undefined : typed);
        if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.resume();
  });
}

/** The prompter for a person at a terminal. Hidden input uses raw mode, so nothing typed is echoed. */
export function terminalPrompter(stdin: TtyIn, stdout: Out): Prompter {
  return {
    line: (q) => readTyped(stdin, stdout, q, false),
    secret: (q) => readTyped(stdin, stdout, q, true),
  };
}

const MODEL_CHOICES: { id: ModelId; help: KeyId; env: StoredKey; label: string }[] = [
  { id: 'claude', help: 'claude', env: 'ANTHROPIC_API_KEY', label: 'Claude' },
  { id: 'openrouter', help: 'openrouter', env: 'OPENROUTER_API_KEY', label: 'OpenRouter' },
  { id: 'bob', help: 'bob', env: 'BOB_API_KEY', label: 'Bob' },
];
const MODEL_GROUPS = [KEY_NAMES.anthropic, KEY_NAMES.openrouter, KEY_NAMES.bob];

export interface SetupIo {
  stdout: Out;
  prompter: Prompter;
  keychain: Keychain;
  /** The keys from the environment and the env file; these are read before the keychain. */
  env: Record<string, string | undefined>;
}

class Stopped extends Error {}

const SAME_KEY = 'That is the same key as IC_API_KEY. The read key must be a separate read-only key (aa help keys shows how to make it).';

/** Asks for each key in turn and stores it. 0 when every key the app needs is set after, 2 when one is missing. */
export async function setup(io: SetupIo): Promise<number> {
  const { stdout, prompter, keychain, env } = io;
  const say = (s = '') => stdout.write(`${s}\n`);
  const fromEnv = (names: readonly string[]) => names.find((n) => env[n]);
  const current = (names: readonly string[]): string | undefined => {
    const n = fromEnv(names);
    return n ? env[n] : keychain.get(names[0] as StoredKey);
  };

  /** Asks for one key; returns true when it is set after (kept or stored). */
  const askKey = async (help: KeyId, names: readonly string[], refuse?: (v: string) => string | undefined): Promise<boolean> => {
    const name = names[0] as StoredKey;
    say();
    for (const l of keyHelpLines(help)) say(`  ${l}`);
    say();
    const envName = fromEnv(names);
    const had = current(names) !== undefined;
    if (envName) say(`${name} is already set (${envName}, in your environment or .env file, which the app reads before the keychain). Press Enter to keep it.`);
    else if (had) say(`${name} is already set (in ${keychain.label}). Press Enter to keep it, or paste a new key.`);
    const typed = await prompter.secret(`Paste ${name} (what you type is hidden), then press Enter: `);
    if (typed === undefined) throw new Stopped();
    const value = typed.trim();
    if (value === '') {
      say(had ? `Kept ${name}.` : `Skipped ${name}.`);
      return had;
    }
    const why = refuse?.(value);
    if (why) {
      say(`${why} ${name} was not stored.`);
      return had;
    }
    try {
      keychain.set(name, value);
    } catch (e) {
      say(e instanceof KeychainError ? e.message : `${name} could not be stored in ${keychain.label}.`);
      return had;
    }
    say(`Stored ${name} in ${keychain.label}.${envName ? ` Your environment still sets ${envName}, and the app uses that first.` : ''}`);
    return true;
  };

  say(`Account Assistant setup. Your keys are stored in ${keychain.label}. They are never shown on screen.`);
  say('You need three keys: your own IBM Cloud key, a read-only IBM Cloud key, and a key for one model.');
  const missing: string[] = [];
  try {
    if (!(await askKey('ibm', KEY_NAMES.ibm))) missing.push('IC_API_KEY');
    const sameAsWrite = (v: string) => (v === current(KEY_NAMES.ibm) ? SAME_KEY : undefined);
    if (!(await askKey('ibmRead', KEY_NAMES.ibmRead, sameAsWrite))) missing.push('IC_API_KEY_READ');

    const haveModel = MODEL_GROUPS.some((names) => current(names) !== undefined);
    say();
    const choice = await prompter.line(
      `Choose a model: 1 Claude, 2 OpenRouter, 3 Bob.${haveModel ? ' Press Enter to keep the model key you have.' : ''} Type 1, 2 or 3, then press Enter: `,
    );
    if (choice === undefined) throw new Stopped();
    const c = choice.trim().toLowerCase();
    const model = MODEL_CHOICES.find((m, i) => c === String(i + 1) || c === m.id || c === m.label.toLowerCase());
    let modelSet = haveModel;
    if (model) modelSet = (await askKey(model.help, MODEL_GROUPS[MODEL_CHOICES.indexOf(model)]!)) || haveModel;
    else if (c !== '') say(`"${choice.trim()}" is not 1, 2 or 3, so no model key was asked for.`);
    if (!modelSet) missing.push('a model key');
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
    say();
    say('Setup stopped. Each key stored before this point is kept. Run aa setup again to finish.');
    return 1;
  }
  say();
  if (missing.length > 0) {
    say(`Still missing: ${missing.join(', ')}. Run aa setup again when you have it. aa help keys shows how to get each key.`);
    return 2;
  }
  say('Setup is done. Run aa doctor to check the keys, then aa to start the app.');
  return 0;
}
