// A private CLI home per conversation (plan 8, decisions 4 and 5).
//
// Each conversation gets <app home>/sessions/<conversation>/ as HOME, IBMCLOUD_HOME, KUBECONFIG folder and TMPDIR, so
// `ibmcloud target` or `oc project` in one conversation cannot touch another or the user's own CLI. The user's
// ibmcloud plugins are linked in (only the plugins folder; the user's config.json is never read or copied). Commands
// run in <app home>/work/<conversation>/.
//
// The app signs the CLI in itself: `ibmcloud login` with the key in that child's environment only, never in argv. It
// signs in again when the last sign-in is over 50 minutes old, or when the runner forces it after a read says the
// session expired. It also signs `oc` in (ocSignIn.ts): the cluster token goes only into the 0600 kubeconfig, and is
// an exact value of the output check. The key is a private field: it never appears in JSON, inspect output or env().
//
// Two kinds (issue 218). A conversation's session is a read session: it holds the read-only key, and no approved line
// runs in it. A write session holds the user's write key and is made by the approve route for one card only, in its
// own folder under <app home>/write-sessions/, then discarded (writeSession.ts).
//
// Issue 275: an approved line may write in the write session's home, so every program a write session runs itself
// (its sign-in, target and cluster calls) runs inside the same keychain boundary as the approved lines. Anything a line
// leaves there, such as a plugin program, then only ever runs inside the boundary.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { keychainBoundary, type Boundary } from './boundary.js';
import { OcSignInError, clusterAddresses, clusterIdentity, signOcIn } from './ocSignIn.js';
import { checkOutput } from './output.js';
import { runPipeline, type PipelineOptions } from './runner.js';
import type { Stage } from './parse.js';
import { parseTarget, type Named, type SessionTarget } from './target.js';

export const LOGIN_MAX_AGE_MS = 50 * 60_000;
const LOGIN_TIMEOUT_MS = 60_000;
export const LOGIN_ARGV = ['ibmcloud', 'login', '-a', 'https://cloud.ibm.com', '--no-region', '-q'];

/** What a plugin keeps in its own folder about the user, never shared into a session: see #linkPlugins. */
const PLUGIN_STATE = ['clusters', 'config.json', '.lastcheck'];

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export type SessionKind = 'read' | 'write';

export type CliSessionOptions = {
  home: string;
  conversationId: string;
  ibmKey: string;
  /** 'read' unless set. Only a write session runs approved lines or gives terraform the key. */
  kind?: SessionKind;
  /** A write session's own home folder; a read session's is <app home>/sessions/<conversation>. */
  sessionHome?: string;
  // The folder that holds the user's own `.bluemix` (their IBMCLOUD_HOME, or their home folder).
  userBluemixHome: string;
  now?: () => number;
  spawnFn?: typeof spawn;
  // Only for tests: the HTTP client that asks the cluster for the oc token.
  fetchFn?: typeof fetch;
  // Only for tests: a write session's keychain boundary (issue 275). The default is keychainBoundary.
  boundary?: () => Boundary;
};

export class CliSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliSessionError';
  }
}

export class CliSession {
  readonly workDir: string;
  readonly sessionHome: string;
  readonly appHome: string;
  readonly kind: SessionKind;
  readonly #ibmKey: string;
  readonly #now: () => number;
  readonly #spawnFn: typeof spawn;
  readonly #tmp: string;
  readonly #fetchFn: typeof fetch | undefined;
  readonly #boundary: (() => Boundary) | undefined;
  #ocTokens: string[] = [];
  // The cluster API server addresses the app itself got from `ibmcloud oc cluster get`, never from the kubeconfig.
  #pinned: string[] = [];
  // The cluster's ID and name from that same answer: the cluster oc is signed in to, for cards (issue 219).
  #cluster: Named | undefined;
  #lastLogin: number | undefined;
  #pending: Promise<void> | undefined;

  constructor(opts: CliSessionOptions) {
    if (!CONVERSATION_ID.test(opts.conversationId)) {
      throw new CliSessionError('The conversation id must be letters, digits, - or _.');
    }
    this.appHome = path.resolve(opts.home);
    this.kind = opts.kind ?? 'read';
    if ((this.kind === 'write') !== (opts.sessionHome !== undefined)) {
      throw new CliSessionError('Only a write session has its own home folder, and it must have one.');
    }
    this.sessionHome = opts.sessionHome !== undefined ? path.resolve(opts.sessionHome) : path.join(this.appHome, 'sessions', opts.conversationId);
    this.workDir = path.join(this.appHome, 'work', opts.conversationId);
    this.#tmp = path.join(this.sessionHome, 'tmp');
    this.#ibmKey = opts.ibmKey;
    this.#now = opts.now ?? Date.now;
    this.#spawnFn = opts.spawnFn ?? spawn;
    this.#fetchFn = opts.fetchFn;
    this.#boundary = opts.boundary;
    for (const dir of [this.workDir, this.sessionHome, this.#tmp, path.join(this.sessionHome, '.kube'), path.join(this.sessionHome, '.bluemix')]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    fs.chmodSync(this.sessionHome, 0o700);
    this.#linkPlugins(path.resolve(opts.userBluemixHome));
  }

  // Issue 218 review L5: the session gets a plugins folder of its own. Each installed plugin's program files are
  // linked from the user's folder; the plugins' own state is not, because plugins keep cluster configurations (with
  // admin certificates from the user's own `--admin` use), settings and project files there. The list of installed
  // plugins is copied. A whole-folder link made by an earlier version is replaced.
  #linkPlugins(userBluemixHome: string): void {
    const source = path.join(userBluemixHome, '.bluemix', 'plugins');
    const mine = path.join(this.sessionHome, '.bluemix', 'plugins');
    if (!fs.existsSync(source)) return;
    try {
      if (fs.lstatSync(mine).isSymbolicLink()) fs.unlinkSync(mine);
    } catch {
      // not there yet
    }
    fs.mkdirSync(mine, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(source)) {
      const from = path.join(source, name);
      if (name === 'config.json') {
        fs.copyFileSync(from, path.join(mine, name));
        continue;
      }
      if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
      const dir = path.join(mine, name);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const entry of fs.readdirSync(from)) {
        if (PLUGIN_STATE.includes(entry) || /\.ya?ml$/i.test(entry)) continue;
        const to = path.join(dir, entry);
        if (fs.lstatSync(to, { throwIfNoEntry: false }) === undefined) fs.symlinkSync(path.join(from, entry), to);
      }
    }
  }

  // The fixed environment every child gets (Global Constraints). Never process.env, never a key.
  env(): Record<string, string> {
    const env: Record<string, string> = {
      // Only absolute entries: an empty or relative entry would put the work folder on the PATH.
      PATH: (process.env.PATH ?? '').split(':').filter((e) => e.startsWith('/')).join(':') || '/usr/local/bin:/usr/bin:/bin',
      LANG: process.env.LANG || 'en_US.UTF-8',
      TERM: 'dumb',
      NO_COLOR: '1',
      HOME: this.sessionHome,
      IBMCLOUD_HOME: this.sessionHome,
      KUBECONFIG: path.join(this.sessionHome, '.kube', 'config'),
      TMPDIR: this.#tmp,
      IBMCLOUD_COLOR: 'false',
      IBMCLOUD_VERSION_CHECK: 'false',
    };
    if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
    return env;
  }

  // For the runner only: the extra environment of an approved terraform child. A read session gives none.
  terraformEnv(): Record<string, string> {
    return this.kind === 'write' ? { IC_API_KEY: this.#ibmKey } : {};
  }

  // For the runner only (issue 218, review H1): an approved program other than ibmcloud, oc, kubectl and virtctl
  // (terraform, python3, ansible, ...) gets a home folder of its own, empty of the write session's CLI and oc sign-in.
  // This removes the easy path to them; it is not a wall, since the program runs as the user.
  codeEnv(): Record<string, string> {
    const clean = path.join(this.sessionHome, 'code-home');
    fs.mkdirSync(clean, { recursive: true, mode: 0o700 });
    return { HOME: clean, IBMCLOUD_HOME: clean, KUBECONFIG: path.join(clean, '.kube', 'config') };
  }

  /** The keychain boundary of a write session's programs (issue 275). A read session has none and never asks. */
  boundary(): Boundary {
    if (this.kind !== 'write') throw new CliSessionError('Only a write session runs inside the keychain boundary.');
    return this.#boundary ? this.#boundary() : keychainBoundary({ workDir: this.workDir, sessionHome: this.sessionHome });
  }

  // Runs one program the app wrote itself. In a write session it runs inside the boundary, or not at all.
  #run(stages: Stage[], opts: Omit<PipelineOptions, 'cwd' | 'spawnFn' | 'wrap'>) {
    let wrap: PipelineOptions['wrap'];
    if (this.kind === 'write') {
      const b = this.boundary();
      if ('refused' in b) throw new CliSessionError(b.refused);
      wrap = b.wrap;
    }
    return runPipeline(stages, { ...opts, cwd: this.workDir, spawnFn: this.#spawnFn, wrap });
  }

  // Runs the output check with this session's key among the exact values.
  check(text: string, exact: string[] = []): { text: string; removed: string[] } {
    return checkOutput(text, [this.#ibmKey, ...this.#ocTokens, ...exact]);
  }

  // Signs in when there is no sign-in younger than 50 minutes, or always with force. Calls at the same time share
  // one sign-in.
  ensureLoggedIn(signal: AbortSignal, force = false): Promise<void> {
    if (this.#pending) return this.#pending;
    if (!force && this.#lastLogin !== undefined && this.#now() - this.#lastLogin < LOGIN_MAX_AGE_MS) {
      return Promise.resolve();
    }
    this.#pending = this.#login(signal).finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  async #login(signal: AbortSignal): Promise<void> {
    const r = await this.#run([{ argv: LOGIN_ARGV, redirects: [] }], {
      env: { ...this.env(), IBMCLOUD_API_KEY: this.#ibmKey },
      signal,
      timeoutMs: LOGIN_TIMEOUT_MS,
    });
    if (r.exitCode !== 0) {
      this.#lastLogin = undefined;
      const why = r.timedOut ? 'it took longer than 60 s' : `exit code ${r.exitCode ?? 'none'}`;
      const detail = this.check(`${r.stdout}\n${r.stderr}`.trim()).text.slice(0, 1000);
      throw new CliSessionError(`Signing in to IBM Cloud failed (${why}).${detail ? `\n${detail}` : ''}`);
    }
    this.#lastLogin = this.#now();
  }

  // Runs one ibmcloud command the app wrote itself (never a model's line) in this session.
  #ibmcloud(args: string[], signal: AbortSignal) {
    return this.#run([{ argv: ['ibmcloud', ...args], redirects: [] }], { env: this.env(), signal, timeoutMs: LOGIN_TIMEOUT_MS });
  }

  // Points this session at a region and resource group: a value sets it, null unsets it, undefined leaves it. The
  // group is given by ID. Throws a CliSessionError when ibmcloud refuses.
  async setTarget(to: { region?: string | null; resource_group?: Named | null }, signal: AbortSignal): Promise<void> {
    const args: string[] = [];
    if (to.region !== undefined) args.push(...(to.region === null ? ['--unset-region'] : ['-r', to.region]));
    if (to.resource_group !== undefined) args.push(...(to.resource_group === null ? ['--unset-resource-group'] : ['-g', to.resource_group.id]));
    if (args.length === 0) return;
    await this.ensureLoggedIn(signal);
    const r = await this.#ibmcloud(['target', ...args], signal);
    if (r.exitCode !== 0) throw new CliSessionError('The app could not set the region and resource group (ibmcloud target).');
  }

  // Signs this session's oc in to one cluster, as the app does after a model's `ibmcloud oc cluster config`: the
  // cluster config, then the app's own look-up of its addresses, then the oc token from this session's key.
  async signInToCluster(cluster: string, signal: AbortSignal): Promise<void> {
    await this.ensureLoggedIn(signal);
    const r = await this.#ibmcloud(['oc', 'cluster', 'config', '-c', cluster], signal);
    if (r.exitCode !== 0) throw new CliSessionError(`The app could not get the configuration of cluster ${cluster} (ibmcloud oc cluster config).`);
    await this.pinCluster(cluster, signal);
    await this.ensureOcSignedIn(signal, true);
  }

  // After `ibmcloud oc cluster config -c <cluster>` worked: the app asks IBM Cloud itself for that cluster's API server
  // addresses and keeps them for this conversation. The key is sent to those addresses only. A new cluster config
  // replaces them. A failure leaves nothing recorded.
  async pinCluster(cluster: string, signal: AbortSignal): Promise<void> {
    this.#pinned = [];
    this.#cluster = undefined;
    const r = await this.#run([{ argv: ['ibmcloud', 'oc', 'cluster', 'get', '-c', cluster, '--output', 'json'], redirects: [] }], {
      env: this.env(),
      signal,
      timeoutMs: LOGIN_TIMEOUT_MS,
    });
    const found = r.exitCode === 0 ? clusterAddresses(r.stdout) : [];
    if (found.length === 0) throw new CliSessionError(`The app could not get the API server address of cluster ${cluster} from IBM Cloud, so it did not sign oc in.`);
    this.#pinned = found;
    this.#cluster = clusterIdentity(r.stdout);
  }

  /** The cluster oc was last signed in to, as IBM Cloud named it to the app; undefined when there is none. */
  pinnedCluster(): Named | undefined {
    return this.#cluster;
  }

  // Where this session's CLI is pointed, read by the app with `ibmcloud target --output json` (issue 219). Throws a
  // CliSessionError when it cannot be read; the user's name and e-mail in the answer are dropped.
  async readTarget(signal: AbortSignal): Promise<SessionTarget> {
    await this.ensureLoggedIn(signal);
    const r = await this.#run([{ argv: ['ibmcloud', 'target', '--output', 'json'], redirects: [] }], { env: this.env(), signal, timeoutMs: LOGIN_TIMEOUT_MS });
    const t = r.exitCode === 0 ? parseTarget(r.stdout) : undefined;
    if (t === undefined) throw new CliSessionError('The app could not read where the CLI is pointed (ibmcloud target).');
    return t;
  }

  // Signs `oc` in as the key's user by writing a cluster token into this conversation's kubeconfig. Without force it
  // acts only when the kubeconfig has no user. Resolves to true when it wrote a token, false when there was nothing to
  // do. A failure is a CliSessionError with a plain message that never holds the key or a token.
  async ensureOcSignedIn(signal: AbortSignal, force = false): Promise<boolean> {
    try {
      const token = await signOcIn(this.env().KUBECONFIG, this.#ibmKey, signal, { force, pinned: this.#pinned, fetchFn: this.#fetchFn });
      if (token === undefined) return false;
      this.#ocTokens.push(token);
      return true;
    } catch (e) {
      const why = e instanceof OcSignInError ? e.message : 'an unexpected error';
      throw new CliSessionError(`The app could not sign oc in to the cluster: ${this.check(why).text}.`);
    }
  }

  // Writes `Authorization: Bearer <token>` to a 0600 file in the session's private tmp folder (never the work
  // folder, which a read can cat) and returns curl's `-H @file`. cleanup deletes the file.
  async withCurlAuth(token: string): Promise<{ args: string[]; cleanup(): Promise<void> }> {
    if (token === '' || /[\r\n\0]/.test(token)) throw new CliSessionError('The IAM token is not a single line.');
    const file = path.join(this.#tmp, `curl-auth-${randomBytes(12).toString('hex')}`);
    await fsp.writeFile(file, `Authorization: Bearer ${token}`, { mode: 0o600, flag: 'wx' });
    return {
      args: ['-H', `@${file}`],
      cleanup: () => fsp.rm(file, { force: true }),
    };
  }

  toJSON(): Record<string, string> {
    return { workDir: this.workDir, sessionHome: this.sessionHome };
  }
}
