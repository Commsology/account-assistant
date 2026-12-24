#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { ConfigError, KEY_NAMES, loadLocalConfig, modelsWithKeys, scrubKeys, withKeychain, type LocalConfig } from '../local/config.js';
import { openBrowser, startLocal, type LocalHandle } from '../local/start.js';
import type { ModelId } from '../model/sse-types.js';
import { CliError, createClient, type Client } from './api.js';
import { createTurn, jsonOutput, type Out } from './render.js';
import { decideLicence } from './licence.js';
import { LICENCE_STILL_REFUSED } from '../model/keyMessages.js';
import { doctor, type DoctorDeps } from './doctor.js';
import { checkModelKey } from './modelKeys.js';
import { allKeyHelp } from './keyHelp.js';
import { installedVersion, update } from './update.js';
import { checkIdentities } from './identities.js';
import { setup, terminalPrompter, type Prompter } from './setup.js';
import { openKeychain, runKeyCommand, type Keychain } from '../local/keychain.js';
import { whichOnPath } from './doctor.js';
import { loadCurated } from '../corpus/curated.js';
import path from 'node:path';

const USAGE = `Usage:
  aa                  start the app on this laptop and open it in the browser
  aa health
  aa whoami
  aa ask "<question>" [--model claude|openrouter|bob] [--json] [--save-audit <file> [--force]]
  aa chat [--model claude|openrouter|bob]
  aa report <audit.json> -o <file.xlsx>
  aa autonomy         list each action's autonomy level and what a move up still needs
  aa autonomy promote <action> --yes   move an action up one level (for example: is instance-stop)
  aa autonomy demote <action>          move an action down one level
  aa --version        print the installed version
  aa setup            enter your keys (hidden as you type) and store them in the system keychain
  aa doctor           check the tool kit, the keys (names only) and the local service folder
  aa help keys        how to get and set each key: the page, the steps and the variable
  aa update           install the latest release from GitHub (needs gh signed in)

Options for any command: --env-file <file>  read keys from this .env file (the environment wins)

Keys are read from the environment first, then the --env-file file, then the keychain (where aa setup stores them).
The first time you run aa, aa chat or aa ask at a terminal without keys, aa setup runs first.

Environment (keys are never accepted as arguments):
  IC_API_KEY          your IBM Cloud API key: used only for a change you approve
  IC_API_KEY_READ     a read-only IBM Cloud API key: runs every command the agent writes
                      (aa doctor shows how to make it)
  ANTHROPIC_API_KEY   Anthropic key, for --model claude
  OPENROUTER_API_KEY  OpenRouter key, for --model openrouter
  BOB_API_KEY         Bob key (Inference type), for --model bob
  AA_HOME             the app's folder (default ~/.aa)

Where to make each key (aa help keys has the steps; docs/install.md has them too):
  IBM Cloud           https://cloud.ibm.com, Manage > Access (IAM) > API keys
  Claude              https://platform.claude.com/keys/api-keys
  OpenRouter          https://openrouter.ai/keys
  Bob                 https://bob.ibm.com; a General key also needs --team-id, and the first run needs
                      bob --accept-license

With no --model, aa ask and aa chat use Claude if its key is set, else the first model that has a key.

Note: "aa chat" ends at the first failed turn (exit 1).

Exit codes: 0 ok, 1 error or cut-off stream, 2 usage or missing key, 3 key rejected.
`;

export interface Io {
  env: Record<string, string | undefined>;
  stdout: Out;
  stderr: Out;
  stdin: NodeJS.ReadableStream;
  /** Whether stdin is a terminal. Only a person at a terminal can accept Bob's licence (issue 207). */
  isTTY?: boolean;
  fetch?: typeof fetch;
  /** Starts the app on this laptop. Tests stub it. */
  startLocal?: (config: LocalConfig, opts: { open: boolean; port?: number }) => Promise<LocalHandle>;
  /** Opens an address in the browser. Tests stub it. */
  openUrl?: (url: string) => void;
  /** Whether stdout is a terminal. aa setup prompts only when stdin and stdout both are (issue 206). */
  stdoutIsTTY?: boolean;
  /** The system keychain, or why there is none. Absent (as in tests) means no keychain is read. */
  keychain?: Keychain | { unavailable: string };
  /** Asks a person at the terminal; hidden for keys. */
  prompter?: Prompter;
  /** Runs an install that aa doctor offered and the user typed yes to. Tests stub it. */
  runInstall?: (argv: string[]) => Promise<number>;
}

/** Runs one program with no shell, on the user's terminal. */
const runInherited = (argv: string[]): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: 'inherit', shell: false });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });

const keychainOf = (io: Io): Keychain | undefined => (io.keychain && !('unavailable' in io.keychain) ? io.keychain : undefined);
const interactive = (io: Io): boolean => io.isTTY === true && io.stdoutIsTTY === true && io.prompter !== undefined;

const MODELS: readonly ModelId[] = ['claude', 'openrouter', 'bob', 'ibm'];

function pickModel(value: string | undefined): ModelId {
  if (value === undefined) return 'claude';
  if (!MODELS.includes(value as ModelId)) throw new CliError('--model must be claude, openrouter or bob.', 2);
  return value as ModelId;
}

const MODEL_KEYS: Record<ModelId, { label: string; name: string; vars: string; page: string; key: (c: LocalConfig) => string | undefined }> = {
  claude: { label: 'Claude', name: 'Anthropic', vars: 'ANTHROPIC_API_KEY', page: 'https://platform.claude.com/keys/api-keys', key: (c) => c.keys.anthropic },
  openrouter: { label: 'OpenRouter', name: 'OpenRouter', vars: 'OPENROUTER_API_KEY', page: 'https://openrouter.ai/keys', key: (c) => c.keys.openrouter },
  bob: { label: 'Bob', name: 'Bob', vars: 'BOB_API_KEY', page: 'https://bob.ibm.com', key: (c) => c.keys.bob },
  // Test-only: not in the usage text, aa setup or aa doctor.
  ibm: { label: 'IBM Cloud inference', name: 'IBM Cloud inference', vars: 'AA_IBM_INFERENCE_KEY and AA_IBM_INFERENCE_PROJECT', page: 'your IBM Cloud inference project', key: (c) => (c.keys.ibmInference && c.inference ? c.keys.ibmInference : undefined) },
};

/**
 * Issue 206: with no --model, Claude when its key is set, else the first model that has a key, so a user who chose Bob
 * or OpenRouter in aa setup can start without --model. An explicit --model is kept, and its key must be set.
 */
function chooseModel(value: string | undefined, config: LocalConfig, stderr: Out): ModelId {
  if (value !== undefined) return pickModel(value);
  const model = modelsWithKeys(config.keys)[0] ?? 'claude';
  // The user did not choose this model, so say which one answers and why. stderr only: --json output stays clean.
  if (model !== 'claude') stderr.write(`Using ${MODEL_KEYS[model].label} because no Claude key is set; use --model to choose.\n`);
  return model;
}

function needModelKey(config: LocalConfig, model: ModelId): void {
  const m = MODEL_KEYS[model];
  if (model === 'ibm' && !m.key(config)) throw new CliError('The ibm model needs AA_IBM_INFERENCE_KEY and AA_IBM_INFERENCE_PROJECT (the project ID), set in the environment or the env file.', 2);
  if (!m.key(config)) throw new CliError(`No ${m.name} key. Make one at ${m.page} and set ${m.vars}. Run aa help keys for the steps.`, 2);
}

function localConfig(io: Io, envFile?: string): LocalConfig {
  const env = io.env;
  const kc = keychainOf(io);
  try {
    const config = loadLocalConfig(env, { envFile, keychain: kc ? (n) => kc.get(n as never) : undefined });
    // The app keeps the keys in memory; nothing it starts should inherit them.
    if (env === process.env) scrubKeys(process.env);
    return config;
  } catch (err) {
    if (err instanceof ConfigError) throw new CliError(err.message, 2, !err.message.startsWith('Cannot read the env file'));
    throw err;
  }
}

/** The environment with the env file under it; keys in the environment win. */
function envWithFile(io: Io, envFile?: string): Io['env'] {
  if (!envFile) return io.env;
  try {
    return { ...parseEnv(fs.readFileSync(envFile, 'utf-8')), ...Object.fromEntries(Object.entries(io.env).filter(([, v]) => v)) };
  } catch {
    throw new CliError(`Cannot read the env file ${envFile}.`, 2, false);
  }
}

/** What `aa doctor` needs: the keys (from the environment and the env file) and the app's folder. */
function doctorDeps(io: Io, envFile?: string): DoctorDeps {
  const fileEnv = envWithFile(io, envFile);
  const kc = keychainOf(io);
  const env = kc ? withKeychain(fileEnv, (n) => kc.get(n as never)) : fileEnv;
  const fromKeychain = new Set(Object.keys(env).filter((n) => env[n] && !fileEnv[n]));
  const first = (names: readonly string[]): string | undefined => names.map((n) => env[n]).find((v) => v);
  const ask = interactive(io) ? io.prompter!.line : undefined;
  return {
    env,
    fromKeychain,
    ask,
    install: ask ? (io.runInstall ?? runInherited) : undefined,
    // server/src/cli and server/dist/cli both sit three levels below the repo root, where corpus/curated ships.
    corpusFacts: () => loadCurated(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../corpus/curated')),
    home: path.resolve(env.AA_HOME || path.join(os.homedir(), '.aa')),
    checkModelKey: (id, key) => checkModelKey(id, key, io.fetch ?? fetch),
    identities: () => checkIdentities({ read: first(KEY_NAMES.ibmRead), write: first(KEY_NAMES.ibm) }, io.fetch ?? fetch),
  };
}

/** `aa setup`: only at a terminal, and only with a keychain. */
async function runSetup(io: Io, envFile?: string): Promise<number> {
  if (!interactive(io)) {
    throw new CliError('aa setup asks for your keys, so it needs a terminal. In a script, set the keys in the environment or a .env file; aa doctor shows what is missing.', 2, false);
  }
  if (io.keychain && 'unavailable' in io.keychain) throw new CliError(io.keychain.unavailable, 2, false);
  const keychain = keychainOf(io);
  if (!keychain) throw new CliError('No keychain is available. Set the keys in the environment or a .env file; docs/install.md has the steps.', 2, false);
  return setup({ stdout: io.stderr, prompter: io.prompter!, keychain, env: envWithFile(io, envFile) });
}

/**
 * Issue 206: the first start at a terminal, with a key the app needs missing (the write key, the read key or every
 * model key), runs aa setup first. A script, a pipe or --json never prompts: it gets the plain message instead.
 * Returns a code to stop with, or undefined to go on.
 */
async function setupIfMissing(io: Io, envFile: string | undefined, json: boolean): Promise<number | undefined> {
  const kc = keychainOf(io);
  if (json || !kc || !interactive(io)) return undefined;
  const env = withKeychain(envWithFile(io, envFile), (n) => kc.get(n as never));
  const has = (names: readonly string[]) => names.some((n) => env[n]);
  const models = [KEY_NAMES.anthropic, KEY_NAMES.openrouter, KEY_NAMES.bob];
  if (has(KEY_NAMES.ibm) && has(KEY_NAMES.ibmRead) && models.some(has)) return undefined;
  io.stderr.write('Some keys are missing, so aa setup runs first.\n');
  const code = await runSetup(io, envFile);
  return code === 0 ? undefined : code;
}

export async function main(argv: string[], io: Io): Promise<number> {
  try {
    return await run(argv, io);
  } catch (err) {
    if (err instanceof CliError) {
      io.stderr.write(`${err.message}\n`);
      if (err.code === 2 && err.showUsage) io.stderr.write(`\n${USAGE}`);
      return err.code;
    }
    io.stderr.write('Something went wrong in the aa command.\n');
    return 1;
  }
}

function refuseOverwrite(file: string | undefined, force: boolean | undefined): void {
  if (file && !force && fs.existsSync(file)) {
    throw new CliError(`${file} already exists. Use --force to overwrite it.`, 2);
  }
}

/** Account data: owner-only, and never over an existing file unless --force. */
function writePrivate(file: string, data: string | Buffer, force: boolean | undefined): void {
  try {
    fs.writeFileSync(file, data, { mode: 0o600, flag: force ? 'w' : 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new CliError(`${file} already exists. Use --force to overwrite it.`, 2);
    }
    throw new CliError(`Could not write ${file}.`, 1);
  }
  fs.chmodSync(file, 0o600);
}

/** Starts the app; a refusal at start (keys that are not a read and a write identity) is a usage error. */
async function start(io: Io, config: LocalConfig, opts: { open: boolean }): Promise<LocalHandle> {
  try {
    return await (io.startLocal ?? startLocal)(config, opts);
  } catch (err) {
    if (err instanceof ConfigError) throw new CliError(err.message, 2, false);
    throw err;
  }
}

/** Starts the app on this laptop for one command, hands the CLI client to `fn`, and closes the app after. */
async function withApp<T>(io: Io, config: LocalConfig, fn: (client: Client) => Promise<T>): Promise<T> {
  const local = await start(io, config, { open: false });
  try {
    return await fn(createClient(`http://127.0.0.1:${local.port}`, io.fetch ?? fetch, local.runToken));
  } finally {
    await local.close();
  }
}

async function ask(
  rest: string[],
  values: { json?: boolean; force?: boolean; 'save-audit'?: string; model?: string },
  io: Io,
  envFile?: string,
): Promise<number> {
  const newTurn = () => createTurn({ json: !!values.json, stdout: io.stdout, stderr: io.stderr });
  let turn = newTurn();
  let saved = false;
  let model = values.model ?? 'claude';
  try {
    if (rest.length !== 1) throw new CliError('Give the question as one quoted argument.', 2);
    pickModel(values.model);
    const stop = await setupIfMissing(io, envFile, !!values.json);
    if (stop !== undefined) return stop;
    const config = localConfig(io, envFile);
    const chosen = chooseModel(values.model, config, io.stderr);
    model = chosen;
    needModelKey(config, chosen);
    const target = values['save-audit'];
    refuseOverwrite(target, values.force);
    await withApp(io, config, async (client) => {
      const message = rest[0]!;
      await streamTurn(client, turn, [], message, chosen);
      if (!turn.result.licence) return;
      const decided = await decideLicence(turn.result.licence, { interactive: !values.json && io.isTTY === true, readLine: () => firstLine(io.stdin), client, stderr: io.stderr });
      if (decided !== true) {
        turn.result.error = decided;
        return;
      }
      // Asked again once; a second refusal is an error, never a second prompt.
      turn = newTurn();
      await streamTurn(client, turn, [], message, chosen);
      if (turn.result.licence) turn.result.error = LICENCE_STILL_REFUSED;
    });
    const code = turn.finish();
    if (target) {
      if (turn.result.audit) {
        writePrivate(target, JSON.stringify(turn.result.audit, null, 2), values.force);
        saved = true;
      } else {
        io.stderr.write('No audit result in this answer; nothing saved.\n');
      }
    }
    if (values.json) io.stdout.write(jsonOutput(turn.result, saved, model));
    return code;
  } catch (err) {
    if (!values.json || !(err instanceof CliError)) throw err;
    turn.result.error = err.message;
    io.stderr.write(`${err.message}\n`);
    io.stdout.write(jsonOutput(turn.result, false, model));
    return err.code;
  }
}

/** Streams one question's answer into `turn`. A cut-off stream is the turn's error, not a crash. */
async function streamTurn(client: Client, turn: ReturnType<typeof createTurn>, history: unknown[], message: string, model: ModelId): Promise<void> {
  try {
    for await (const e of client.chat({ history, message, model })) turn.onEvent(e);
  } catch (err) {
    if (!(err instanceof CliError) || err.code !== 1) throw err;
    turn.result.error = err.message;
  }
}

/** The first line typed on stdin, or undefined when it ends first. */
async function firstLine(stdin: NodeJS.ReadableStream): Promise<string | undefined> {
  const rl = readline.createInterface({ input: stdin, output: undefined, terminal: false });
  try {
    const n = await rl[Symbol.asyncIterator]().next();
    return n.done ? undefined : n.value;
  } finally {
    rl.close();
  }
}

/** `aa` with no command: start the app, open the browser, and print a fresh address each time Enter is pressed. */
async function serve(io: Io, envFile?: string): Promise<number> {
  const stop = await setupIfMissing(io, envFile, false);
  if (stop !== undefined) return stop;
  const config = localConfig(io, envFile);
  const local = await start(io, config, { open: true });
  const openUrl = io.openUrl ?? openBrowser;
  io.stdout.write(`Open this address (it works once, for 10 minutes):\n${local.url}\n`);
  io.stderr.write('Press Enter for a new address. Press Ctrl-D or Ctrl-C to stop.\n');
  const rl = readline.createInterface({ input: io.stdin, output: undefined, terminal: false });
  try {
    for await (const _line of rl) {
      const url = local.newCodeUrl();
      io.stdout.write(`${url}\n`);
      openUrl(url);
    }
  } finally {
    rl.close();
    await local.close();
  }
  return 0;
}

/** `aa autonomy`, `aa autonomy promote <action> --yes` and `aa autonomy demote <action>`. The service decides; this only asks. */
async function autonomy(rest: string[], yes: boolean, io: Io, envFile?: string): Promise<number> {
  const [sub, ...words] = rest;
  const action = words.join(' ').trim();
  if (sub !== undefined && !['promote', 'demote'].includes(sub)) throw new CliError(`Unknown autonomy command: ${sub}`, 2);
  if (sub !== undefined && !action) throw new CliError(`Name the action, for example: aa autonomy ${sub} is instance-stop`, 2);
  if (sub === 'promote' && !yes) throw new CliError(`Nothing changed. To move "${action}" up one level, run it again with --yes.`, 2, false);
  return withApp(io, localConfig(io, envFile), async (client) => {
    if (sub === 'demote') {
      const m = await client.demote(action);
      io.stdout.write(`"${m.action}" is now at level ${m.level} (it was at level ${m.previous_level}).\n${m.note}\n`);
      return 0;
    }
    const list = await client.autonomy();
    if (sub === 'promote') {
      const level = list.actions.find((a) => a.action === action)?.level ?? 1;
      if (level >= 3) throw new CliError(`"${action}" is already at the top level, 3.`, 1, false);
      const m = await client.promote(action, level + 1);
      io.stdout.write(`"${m.action}" is now at level ${m.level} (it was at level ${m.previous_level}).\n${m.note}\n`);
      return 0;
    }
    io.stdout.write(`Levels: ${Object.entries(list.levels).map(([n, t]) => `${n}, ${t}`).join('; ')}.\n\n`);
    for (const a of list.actions) {
      io.stdout.write(`${a.action.padEnd(28)} level ${a.level}   ${a.uses} good approved uses over ${a.days} days\n`);
      if (a.proposal) io.stdout.write(`  ${a.proposal}\n`);
      else for (const m of a.missing) io.stdout.write(`  - ${m}\n`);
    }
    io.stdout.write(`\n${list.note}\n`);
    return 0;
  });
}

async function run(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean' },
        force: { type: 'boolean' },
        'save-audit': { type: 'string' },
        model: { type: 'string' },
        'env-file': { type: 'string' },
        output: { type: 'string', short: 'o' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        yes: { type: 'boolean' },
      },
    });
  } catch (err) {
    // Show the option name only: never echo a value someone typed after "=".
    const m = /'(-[^'=]*)/.exec(err instanceof Error ? err.message : '');
    throw new CliError(`Unknown or incomplete option${m ? ` ${m[1]}` : ''}.`, 2);
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  const envFile = values['env-file'];
  if (values.help) {
    io.stdout.write(USAGE);
    return 0;
  }
  if (values.version) {
    io.stdout.write(`${installedVersion()}\n`);
    return 0;
  }
  if (!command) return serve(io, envFile);

  switch (command) {
    case 'health':
      return withApp(io, localConfig(io, envFile), async (client) => {
        io.stdout.write(`${(await client.health()).version}\n`);
        return 0;
      });
    case 'whoami':
      return withApp(io, localConfig(io, envFile), async (client) => {
        const s = await client.session();
        const r = s.read_identity;
        const who = r?.iam_id ? ` (${[r.name, r.service_id ? 'service ID' : 'user', r.iam_id].filter(Boolean).join(', ')})` : '';
        io.stdout.write(
          `Account:    ${s.accountName}\nAccount ID: ${s.identity.accountId}\nIAM ID:     ${s.identity.iamId}\n${s.identity.keyName ? `Key name:   ${s.identity.keyName}\n` : ''}` +
            `Read key:   IC_API_KEY_READ${who}, runs every command the agent writes\n` +
            'Write key:  IC_API_KEY, used only for a card you approve, in a session made for that card\n',
        );
        return 0;
      });
    case 'ask':
      return ask(rest, values, io, envFile);
    case 'chat': {
      pickModel(values.model);
      const stop = await setupIfMissing(io, envFile, false);
      if (stop !== undefined) return stop;
      const config = localConfig(io, envFile);
      const model = chooseModel(values.model, config, io.stderr);
      needModelKey(config, model);
      return withApp(io, config, async (client) => {
        const history: unknown[] = [];
        const rl = readline.createInterface({ input: io.stdin, output: undefined, terminal: false });
        // One reader for the questions and for a typed licence decision, so the two never compete for the input.
        const lines = rl[Symbol.asyncIterator]();
        const nextLine = async (): Promise<string | undefined> => {
          const n = await lines.next();
          return n.done ? undefined : n.value;
        };
        try {
          io.stderr.write('Ask a question. An empty line ends the chat.\n> ');
          for (let line = await nextLine(); line !== undefined; line = await nextLine()) {
            const message = line.trim();
            if (!message) break;
            let turn = createTurn({ json: false, stdout: io.stdout, stderr: io.stderr });
            await streamTurn(client, turn, history, message, model);
            if (turn.result.licence) {
              const decided = await decideLicence(turn.result.licence, { interactive: io.isTTY === true, readLine: nextLine, client, stderr: io.stderr });
              if (decided !== true) turn.result.error = decided;
              else {
                turn = createTurn({ json: false, stdout: io.stdout, stderr: io.stderr });
                await streamTurn(client, turn, history, message, model);
                if (turn.result.licence) turn.result.error = LICENCE_STILL_REFUSED;
              }
            }
            const code = turn.finish();
            if (code !== 0) return code;
            history.push(...turn.result.history);
            io.stderr.write('> ');
          }
        } finally {
          rl.close();
        }
        return 0;
      });
    }
    case 'update':
      return update(io);
    case 'help':
      io.stdout.write(rest[0] === 'keys' ? allKeyHelp() : USAGE);
      return 0;
    case 'setup':
      return runSetup(io, envFile);
    case 'doctor':
      return doctor(io, doctorDeps(io, envFile));
    case 'report': {
      const [input] = rest;
      if (rest.length !== 1 || !values.output) throw new CliError('Usage: aa report <audit.json> -o <file.xlsx>', 2);
      const config = localConfig(io, envFile);
      let audit: unknown;
      try {
        audit = JSON.parse(fs.readFileSync(input!, 'utf-8'));
      } catch {
        throw new CliError(`Could not read ${input} as JSON.`, 2);
      }
      refuseOverwrite(values.output, values.force);
      const xlsx = await withApp(io, config, (client) => client.report(audit));
      writePrivate(values.output, xlsx, values.force);
      io.stderr.write(`Wrote ${values.output}\n`);
      return 0;
    }
    case 'autonomy':
      return autonomy(rest, !!values.yes, io, envFile);
    default:
      throw new CliError(`Unknown command: ${command}`, 2);
  }
}

// Run only when started as a program, not when a test imports main().
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    isTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
    keychain: openKeychain({ platform: process.platform, run: runKeyCommand, which: (c) => whichOnPath(c) }),
    prompter: terminalPrompter(process.stdin, process.stderr),
  }).then((code) => {
    process.exitCode = code;
  });
}
