import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import type { ModelId } from '../model/sse-types.js';
import { parseInferenceSettings, type InferenceSettings } from '../model/ibmSettings.js';
import { WRITE_SESSIONS, sweepWriteSessions } from '../command/writeSession.js';

/**
 * `ibm` is the user's own key (the write identity). It runs only the lines of a card the user approved, in a write
 * session made for that card (issue 218). In this process it also names the user: the local service takes its IAM ID and account
 * once at start, and its fixed tools (corpus search, IBM docs search, deployment planning, designs and proposals) then act with
 * an IAM token from that key on input the model wrote. That is kept on purpose: the service answers only this user, keeps records and
 * deployments by user, and checks before a build card is approved that the user may create what it builds, which a
 * read-only token would fail. `ibmRead` is the read-only key: every command the model writes, the oc sign-in, curl and
 * the audit, tidy and bucket tools use it.
 */
export type LocalKeys = { ibm: string; ibmRead: string; anthropic?: string; openrouter?: string; bob?: string; ibmInference?: string };
/** `serviceUrl` is set only by AA_SERVICE_URL, a test override: `aa` otherwise starts its own service. */
export type LocalConfig = { home: string; keys: LocalKeys; serviceUrl?: string; inference?: InferenceSettings };

/** The key for the test-only `ibm` model. It has no keychain entry and no other names: it is a project key for IBM Cloud inference. */
export const IBM_INFERENCE_KEY_NAME = 'AA_IBM_INFERENCE_KEY';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** The advice when another user owns the folder aa keeps its records in. Used by `aa doctor` and by the start failure. */
export const foreignOwnerHelp = (dir: string, uid: number): string =>
  `${dir} is owned by another user (user ID ${uid}), so you cannot write to it and records cannot be saved. Change the owner to you: sudo chown -R "$USER" '${dir.replace(/'/g, `'\\''`)}'`;

// Spec name first, then the old names in priority order.
export const KEY_NAMES = {
  ibm: ['IC_API_KEY', 'IBMCLOUD_API_KEY', 'AA_IBM_API_KEY'],
  ibmRead: ['IC_API_KEY_READ'],
  anthropic: ['ANTHROPIC_API_KEY', 'AA_MODEL_KEY'],
  openrouter: ['OPENROUTER_API_KEY', 'AA_OPENROUTER_KEY'],
  bob: ['BOB_API_KEY', 'AA_BOB_KEY'],
} as const;

export const READ_KEY_MISSING =
  'IC_API_KEY_READ is not set. The app runs your questions with a read-only IBM Cloud key and uses IC_API_KEY only when you approve a change. Run aa doctor to see how to make the read-only key.';
export const READ_KEY_SAME =
  'IC_API_KEY_READ is the same key as IC_API_KEY. The read key must be a separate read-only key. Run aa doctor to see how to make it.';

const ALL_KEY_NAMES: string[] = Object.values(KEY_NAMES).flat();

function pick(env: Record<string, string | undefined>, names: readonly string[]): string | undefined {
  for (const n of names) if (env[n]) return env[n];
  return undefined;
}

export const IBM_KEY_MISSING =
  'IC_API_KEY is not set. Run aa setup in a terminal to store your keys in the keychain, or set them in the environment or a .env file. aa doctor shows what is missing.';

/**
 * Issue 206: the keychain is the last place a key is read from, after the environment and the env file. Only the
 * spec name of a key none of whose names is set is looked up. The result is a copy: the keychain value never enters
 * the environment, so nothing the app starts inherits it.
 */
export function withKeychain(
  env: Record<string, string | undefined>,
  keychain: (name: string) => string | undefined,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const names of Object.values(KEY_NAMES)) {
    if (pick(env, names)) continue;
    const v = keychain(names[0]);
    if (v) out[names[0]] = v;
  }
  return out;
}

export function loadLocalConfig(
  env: Record<string, string | undefined>,
  opts: { envFile?: string; home?: string; keychain?: (name: string) => string | undefined } = {},
): LocalConfig {
  let merged = env;
  if (opts.envFile) {
    let fromFile: Record<string, string | undefined>;
    try {
      fromFile = parseEnv(fs.readFileSync(opts.envFile, 'utf-8'));
    } catch {
      throw new ConfigError(`Cannot read the env file ${opts.envFile}.`);
    }
    merged = { ...fromFile, ...Object.fromEntries(Object.entries(env).filter(([, v]) => v)) };
  }
  if (opts.keychain) merged = withKeychain(merged, opts.keychain);
  const ibm = pick(merged, KEY_NAMES.ibm);
  if (!ibm) throw new ConfigError(IBM_KEY_MISSING);
  // Fail closed (issue 218): without a read-only key the model's commands would need the write key, so the app does
  // not start.
  const ibmRead = pick(merged, KEY_NAMES.ibmRead);
  if (!ibmRead) throw new ConfigError(READ_KEY_MISSING);
  if (ibmRead === ibm) throw new ConfigError(READ_KEY_SAME);
  const keys: LocalKeys = { ibm, ibmRead };
  const anthropic = pick(merged, KEY_NAMES.anthropic);
  const openrouter = pick(merged, KEY_NAMES.openrouter);
  const bob = pick(merged, KEY_NAMES.bob);
  if (anthropic) keys.anthropic = anthropic;
  if (openrouter) keys.openrouter = openrouter;
  if (bob) keys.bob = bob;
  const inferenceKey = merged[IBM_INFERENCE_KEY_NAME];
  if (inferenceKey) keys.ibmInference = inferenceKey;
  // The project and model are checked when set: the address the key goes to is built from them.
  let inference: InferenceSettings | undefined;
  if (merged.AA_IBM_INFERENCE_PROJECT) {
    const parsed = parseInferenceSettings(merged.AA_IBM_INFERENCE_PROJECT, merged.AA_IBM_INFERENCE_MODEL);
    if (!parsed.ok) throw new ConfigError(parsed.error);
    inference = parsed.settings;
  }
  const config = {
    home: path.resolve(opts.home || merged.AA_HOME || path.join(os.homedir(), '.aa')),
    ...(merged.AA_SERVICE_URL ? { serviceUrl: merged.AA_SERVICE_URL } : {}),
    ...(inference ? { inference } : {}),
  } as LocalConfig;
  // Non-enumerable, so JSON.stringify, util.inspect and spreads never show the keys.
  Object.defineProperty(config, 'keys', { value: keys, enumerable: false });
  return config;
}

export function scrubKeys(env: NodeJS.ProcessEnv): void {
  for (const n of [...ALL_KEY_NAMES, IBM_INFERENCE_KEY_NAME]) delete env[n];
}

export function ensureHome(home: string): void {
  // An existing home may be a user folder such as $HOME, so only a home we create gets 0700.
  const homeExisted = fs.existsSync(home);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!homeExisted) fs.chmodSync(home, 0o700);
  for (const dir of [path.join(home, 'work'), path.join(home, 'sessions'), path.join(home, WRITE_SESSIONS)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  // A write session holds a sign-in of the write key; one left by an app that stopped half-way is deleted (issue 218).
  sweepWriteSessions(home);
  dropOldSignIns(home);
}

const READ_KEY_MARK = '.read-key-sessions';
/** Raised when the clean-up below learns to delete more, so it runs again once on each app home. */
const CLEAN_UP_VERSION = '2';

/**
 * Once per app home and clean-up version: conversation sessions made before the read key (issue 218) kept a CLI and
 * oc sign-in of the user's own key, and may hold curl token files. Each session's kubeconfig folder, CLI sign-in and
 * private tmp folder are deleted, so every conversation signs in again with the read key. The work folders stay.
 */
function dropOldSignIns(home: string): void {
  const mark = path.join(home, READ_KEY_MARK);
  let done = '';
  try {
    done = fs.readFileSync(mark, 'utf8');
  } catch {
    done = '';
  }
  if (done === CLEAN_UP_VERSION) return;
  const sessions = path.join(home, 'sessions');
  for (const name of fs.readdirSync(sessions)) {
    const s = path.join(sessions, name);
    for (const f of [path.join(s, '.kube'), path.join(s, '.bluemix', 'config.json'), path.join(s, 'tmp')]) {
      fs.rmSync(f, { recursive: true, force: true });
    }
  }
  fs.writeFileSync(mark, CLEAN_UP_VERSION, { mode: 0o600 });
}

/** The models the app offers in its picker. The test-only `ibm` model is left out on purpose. */
export function modelsWithKeys(keys: LocalKeys): ModelId[] {
  const out: ModelId[] = [];
  if (keys.anthropic) out.push('claude');
  if (keys.openrouter) out.push('openrouter');
  if (keys.bob) out.push('bob');
  return out;
}
