import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { retestList } from '../corpus/checked.js';
import type { Entry } from '../corpus/types.js';
import { KEY_NAMES, foreignOwnerHelp } from '../local/config.js';
import type { Io } from './aa.js';
import type { IdentityReport, Who } from './identities.js';
import { keyHelpLines, KEY_HELP_NOTE, MODEL_KEY_IDS, READ_KEY_COMMANDS } from './keyHelp.js';
import { MODEL_HOST, type CheckableKey, type ModelKeyState } from './modelKeys.js';
import { runArgv, type Run } from './update.js';

/**
 * How to install a tool on one operating system (issue 206). `text` is shown. `run` is set only when the vendor's
 * own documented install is exactly one command with no download piped into a shell; doctor then offers to run it
 * (never without the user typing yes) when the command's first word is installed. Sources were read 2026-12-04; a
 * line marked "unconfirmed" could not be read from the vendor's page.
 */
type Way = { text: string; run?: string[] };
type Install = { mac: Way; linux: Way };

const brew = (pkg: string): Way => ({ text: `brew install ${pkg}`, run: ['brew', 'install', pkg] });
const page = (url: string, what = 'see'): Way => ({ text: `${what} ${url}` });

const TOOLS: [string, Install][] = [
  // https://github.com/cli/cli/blob/trunk/docs/install_macos.md and install_linux.md
  ['gh', { mac: brew('gh'), linux: page('https://github.com/cli/cli/blob/trunk/docs/install_linux.md') }],
  // https://cloud.ibm.com/docs/openshift?topic=openshift-cli-install gives a page, not a command.
  ['oc', { mac: page('https://cloud.ibm.com/docs/openshift?topic=openshift-cli-install'), linux: page('https://cloud.ibm.com/docs/openshift?topic=openshift-cli-install') }],
  // https://kubernetes.io/docs/tasks/tools/install-kubectl-macos/ and install-kubectl-linux/
  ['kubectl', { mac: brew('kubectl'), linux: page('https://kubernetes.io/docs/tasks/tools/install-kubectl-linux/') }],
  ['virtctl', { mac: page('https://kubevirt.io/user-guide/user_workloads/virtctl_client_tool/'), linux: page('https://kubevirt.io/user-guide/user_workloads/virtctl_client_tool/') }],
  // https://developer.hashicorp.com/terraform/install: two commands on macOS, so it is shown and not offered.
  ['terraform', { mac: { text: 'brew tap hashicorp/tap, then brew install hashicorp/tap/terraform' }, linux: page('https://developer.hashicorp.com/terraform/install') }],
  ['ssh', { mac: { text: 'ssh comes with macOS' }, linux: { text: "install the OpenSSH client package with your distribution's package manager (unconfirmed)" } }],
  // https://docs.ansible.com/projects/ansible/latest/installation_guide/intro_installation.html
  ['ansible', { mac: { text: 'python3 -m pip install --user ansible', run: ['python3', '-m', 'pip', 'install', '--user', 'ansible'] }, linux: { text: 'python3 -m pip install --user ansible', run: ['python3', '-m', 'pip', 'install', '--user', 'ansible'] } }],
  // https://jqlang.org/download/
  ['jq', { mac: brew('jq'), linux: { text: 'Debian and Ubuntu: sudo apt-get install jq; others: see https://jqlang.org/download/' } }],
  // https://github.com/mikefarah/yq#install
  ['yq', { mac: brew('yq'), linux: { text: 'snap install yq, or see https://github.com/mikefarah/yq#install' } }],
  ['curl', { mac: { text: 'curl comes with macOS' }, linux: { text: "install curl with your distribution's package manager" } }],
  ['python3', { mac: page('https://www.python.org/downloads/', 'see (unconfirmed)'), linux: { text: "install python3 with your distribution's package manager" } }],
];
// https://cloud.ibm.com/docs/cli?topic=cli-install-ibmcloud-cli: the installer pipes a download into a shell, so the
// app shows it and never runs it.
const IBMCLOUD: Install = {
  mac: { text: 'see https://cloud.ibm.com/docs/cli?topic=cli-install-ibmcloud-cli (the page gives: curl -fsSL https://clis.cloud.ibm.com/install/osx | sh)' },
  linux: { text: 'see https://cloud.ibm.com/docs/cli?topic=cli-install-ibmcloud-cli (the page gives: curl -fsSL https://clis.cloud.ibm.com/install/linux | sh)' },
};
const BOB: Install = {
  mac: page('https://bob.ibm.com', 'install Bob Shell: see (unconfirmed)'),
  linux: page('https://bob.ibm.com', 'install Bob Shell: see (unconfirmed)'),
};
/** The name `ibmcloud plugin install` takes, where it differs from the name doctor checks. */
const PLUGIN_INSTALL_NAME: Record<string, string> = { tg: 'tg-cli' };
const PLUGINS = [
  'vpc-infrastructure', 'container-service', 'schematics',
  'container-registry', 'tg', 'cloud-object-storage',
];

/** Finds a program on PATH without running it. */
export function whichOnPath(cmd: string, env: Record<string, string | undefined> = process.env): string | null {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      /* next */
    }
  }
  return null;
}

export type DoctorDeps = {
  which?: (cmd: string) => string | null;
  run?: Run;
  env?: Record<string, string | undefined>;
  /** The key names whose value came from the keychain (issue 206). */
  fromKeychain?: ReadonlySet<string>;
  nodeVersion?: string;
  /** The app's folder (AA_HOME, default ~/.aa). The local service keeps its records in `service` under it. */
  home?: string;
  /** Who each key is and what the read key may do. Reads only. */
  identities?: () => Promise<IdentityReport>;
  /** Tests one model key with a single cheap call (issue 208). Absent: the keys are not tested. */
  checkModelKey?: (id: CheckableKey, key: string) => Promise<ModelKeyState>;
  /** The corpus facts, to find those checked against another plugin version than the installed one. */
  corpusFacts?: () => Entry[];
  /** The operating system, for the install line to show (issue 206). */
  platform?: NodeJS.Platform;
  /** Asks the person at the terminal. Absent when there is none, so nothing is offered. */
  ask?: (question: string) => Promise<string | undefined>;
  /** Runs an install command with no shell, its output on the terminal. Returns the exit code. */
  install?: (argv: string[]) => Promise<number>;
};

/** How to make the read-only key (issue 218). The key goes to a file, never to the screen. */
export const MAKE_READ_KEY = [
  '    Make a read-only service ID and its key (needs an account administrator, or rights to manage service IDs):',
  ...READ_KEY_COMMANDS.map((c) => `      ${c}`),
  '    Put the apikey value from aa-reader-key.json in your .env as IC_API_KEY_READ, then delete the file.',
];

const whoText = (w: Who | undefined): string => {
  if (w === undefined) return 'not set';
  if (w === 'rejected') return 'IBM Cloud did not accept this key';
  if (w === 'unreachable') return 'not checked (IBM Cloud could not be reached)';
  return `${w.name || '(no name)'} (${w.serviceId ? 'service ID' : 'user'} ${w.iamId})`;
};

/** The folder the local service keeps its records in: no network call, only the folder's own state. */
function serviceFolderState(home: string): { state: string; help?: string } {
  const dir = path.join(home, 'service');
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return { state: 'missing', help: `The folder ${dir} is made the first time aa starts. Run aa once to make it.` };
  }
  if (!st.isDirectory()) return { state: 'not a folder', help: `${dir} must be a folder. Move the file away, then run aa once to make the folder.` };
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    const me = process.getuid?.();
    if (me !== undefined && st.uid !== me) {
      return {
        state: 'not writable',
        help: foreignOwnerHelp(dir, st.uid),
      };
    }
    return { state: 'not writable', help: `You cannot write to ${dir}, so records cannot be saved. Run: chmod 700 ${dir}` };
  }
  if ((st.mode & 0o777) !== 0o700) {
    return { state: 'not private', help: `${dir} can be read by other users on this computer, and it holds your records. Run: chmod 700 ${dir}` };
  }
  return { state: `ok: ${dir} is there, private to you and writable` };
}

export async function doctor(io: Io, deps: DoctorDeps = {}): Promise<number> {
  const env = deps.env ?? io.env;
  const which = deps.which ?? ((c: string) => whichOnPath(c, env));
  const run = deps.run ?? runArgv;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const lines: string[] = [];
  const row = (name: string, state: string) => lines.push(`  ${name.padEnd(30)}${state}`);
  const mac = (deps.platform ?? process.platform) === 'darwin';
  const offers: { name: string; argv: string[] }[] = [];
  const offer = (name: string, argv: string[]) => {
    if (which(argv[0]!)) offers.push({ name, argv });
  };
  const fix = (name: string, i: Install) => {
    const way = mac ? i.mac : i.linux;
    lines.push(`    ${mac ? 'macOS' : 'Linux'}: ${way.text}`);
    if (!way.run) return;
    if (way.run[0] === 'brew' && !which('brew')) lines.push('    (brew is not installed: see https://brew.sh)');
    offer(name, way.run);
  };

  const major = Number(nodeVersion.split('.')[0]);
  const nodeOk = major >= 22;
  row('node', nodeOk ? `ok (${nodeVersion})` : `too old (${nodeVersion}); need 22 or later`);
  if (!nodeOk) lines.push('    macOS: brew install node@22', '    Linux: see https://nodejs.org/en/download');

  const haveIbm = which('ibmcloud') !== null;
  let installed = new Map<string, string>();
  const check = (name: string, install: Install) => {
    if (which(name)) return row(name, 'ok');
    row(name, 'missing');
    fix(name, install);
  };
  check('gh', TOOLS[0]![1]);
  if (which('gh')) {
    let signedIn = false;
    try {
      signedIn = (await run(['gh', 'auth', 'status', '--hostname', 'github.com'])).code === 0;
    } catch {
      /* shown as not signed in */
    }
    if (!signedIn) {
      lines.splice(lines.findIndex((l) => l.startsWith('  gh ')), 1, `  ${'gh'.padEnd(30)}not signed in`, '    Run: gh auth login (aa update and the install need it)');
    }
  }
  check('ibmcloud', IBMCLOUD);

  if (haveIbm) {
    // Each plugin name and alias, with the version the list shows after it.
    const listed = new Map<string, string>();
    try {
      const r = await run(['ibmcloud', 'plugin', 'list']);
      // A line reads "code-engine[ce]   1.64.2" or "tg-cli[tg]   0.8.29": the name, then its aliases in brackets, then the version.
      for (const l of r.stdout.split('\n')) {
        const [first = '', version = ''] = l.trim().split(/\s+/);
        const m = /^([^[]+)(?:\[(.*)\])?$/.exec(first);
        if (m) for (const n of [m[1]!, ...(m[2] ?? '').split('/')].filter(Boolean)) listed.set(n, version);
      }
    } catch {
      /* every plugin shows as missing */
    }
    installed = listed;
    for (const p of PLUGINS) {
      if (listed.has(p)) row(`plugin ${p}`, 'ok');
      else {
        row(`plugin ${p}`, 'missing');
        const argv = ['ibmcloud', 'plugin', 'install', PLUGIN_INSTALL_NAME[p] ?? p];
        lines.push(`    ${argv.join(' ')}`);
        offer(`plugin ${p}`, argv);
      }
    }
  }

  // Facts checked against another plugin version than the installed one need trying again (issue 228).
  let facts: Entry[] = [];
  try {
    facts = deps.corpusFacts?.() ?? [];
  } catch {
    /* the corpus could not be read: no list */
  }
  const retest = retestList(facts, installed);
  if (retest.length > 0) {
    lines.push('', 'Corpus facts to re-test (checked against another plugin version than the one installed):');
    for (const t of retest) row(t.id, `${t.plugin}: checked ${t.checked}, installed ${t.installed}`);
  }

  for (const [name, install] of TOOLS.slice(1)) check(name, install);
  if (KEY_NAMES.bob.some((n) => env[n])) check('bob', BOB);

  lines.push('', 'Keys (names only; values are never shown):');
  const LABELS: Record<string, string> = { ibm: 'IBM Cloud', ibmRead: 'IBM Cloud read' };
  for (const [label, names] of Object.entries(KEY_NAMES)) {
    const set = names.find((n) => env[n]);
    row(LABELS[label] ?? label, set ? `set (${set}${deps.fromKeychain?.has(set) ? ', from the keychain' : ''})` : `not set (${names[0]})`);
  }
  const modelSet = [KEY_NAMES.anthropic, KEY_NAMES.openrouter, KEY_NAMES.bob].some((ns) => ns.some((n) => env[n]));
  if (![KEY_NAMES.ibm, KEY_NAMES.ibmRead].every((ns) => ns.some((n) => env[n])) || !modelSet) {
    lines.push('    Run aa setup in a terminal to enter the missing keys; it stores them in the system keychain.');
  }
  // Issue 218: the model's commands run with the read key; the write key runs only a card the user approved.
  let identitiesOk = KEY_NAMES.ibmRead.some((n) => env[n]);
  let showHowTo = !identitiesOk;
  let rejectedWrite = false;
  if (deps.identities) {
    let report: IdentityReport;
    try {
      report = await deps.identities();
    } catch {
      report = {};
    }
    lines.push('', "Identities (names only; key values are never shown):");
    row('read key (IC_API_KEY_READ)', whoText(report.read));
    row('write key (IC_API_KEY)', whoText(report.write));
    if (report.read === 'rejected') {
      identitiesOk = false;
      showHowTo = true;
    }
    if (report.write === 'rejected') rejectedWrite = true;
    const r = report.read;
    const w = report.write;
    if (typeof r === 'object' && typeof w === 'object' && r.iamId === w.iamId) {
      lines.push('    the read key and the write key are the same identity. The read key must be a separate read-only identity.');
      identitiesOk = false;
      showHowTo = true;
    }
    const rights = report.rights;
    if (rights === 'unreadable') {
      row('read key rights', 'NOT checked: the read key could not read its own access policies, so the app cannot say it is read-only');
      identitiesOk = false;
    } else if (rights !== undefined) {
      if (rights.writeRoles.length > 0) {
        row('read key rights', `NOT read-only: ${rights.writeRoles.join(', ')}`);
        lines.push('    Remove these roles from the read identity. It needs only:');
        identitiesOk = false;
        showHowTo = true;
      } else {
        row('read key rights', `read-only: ${rights.roles.join(', ') || 'no roles'} (${rights.policies} ${rights.policies === 1 ? 'policy' : 'policies'})`);
      }
      for (const g of rights.unchecked) lines.push(`    access group ${g}: not checked (its policies could not be read)`);
      if (rights.unchecked.length > 0) identitiesOk = false;
    }
  }
  if (showHowTo) lines.push(...MAKE_READ_KEY);

  // Issue 208: each model key that is set gets one cheap call. Only a refusal fails doctor; no network is not the key's fault.
  const rejectedModel: Parameters<typeof keyHelpLines>[0][] = [];
  const MODEL_ROWS: [CheckableKey, string, readonly string[]][] = [
    ['claude', 'Anthropic', KEY_NAMES.anthropic],
    ['openrouter', 'OpenRouter', KEY_NAMES.openrouter],
  ];
  if (deps.checkModelKey) {
    const any = MODEL_ROWS.some(([, , ns]) => ns.some((n) => env[n])) || KEY_NAMES.bob.some((n) => env[n]);
    if (any) lines.push('', 'Model keys (one cheap call each; nothing is asked of the model):');
    for (const [id, label, names] of MODEL_ROWS) {
      const value = names.map((n) => env[n]).find((v) => v);
      if (!value) continue;
      let state: ModelKeyState;
      try {
        state = await deps.checkModelKey(id, value);
      } catch {
        state = 'unreachable';
      }
      if (state === 'ok') row(`${label} key check`, 'ok');
      else if (state === 'rejected') {
        row(`${label} key check`, 'rejected: it may have expired or been deleted');
        rejectedModel.push(id);
      } else row(`${label} key check`, `not checked: could not reach ${MODEL_HOST[id]}; check the network and run aa doctor again`);
    }
    if (KEY_NAMES.bob.some((n) => env[n])) {
      row('Bob key check', 'not tested: Bob has no free check. A refused key shows when you ask Bob a question; steps: aa help keys');
    }
  }
  const modelRejected = rejectedModel.length > 0;

  // Issue 208: a key that is missing or rejected comes with the steps to get it, not just its name.
  const helpFor: Parameters<typeof keyHelpLines>[0][] = [];
  if (!KEY_NAMES.ibm.some((n) => env[n]) || rejectedWrite) helpFor.push('ibm');
  if (![KEY_NAMES.anthropic, KEY_NAMES.openrouter, KEY_NAMES.bob].some((ns) => ns.some((n) => env[n]))) helpFor.push(...MODEL_KEY_IDS);
  helpFor.push(...rejectedModel);
  for (const id of helpFor) lines.push('', ...keyHelpLines(id).map((l) => `    ${l}`));
  if (helpFor.length > 0) lines.push('', `    ${KEY_HELP_NOTE}`);

  lines.push('');
  const folder = serviceFolderState(deps.home ?? path.join(os.homedir(), '.aa'));
  row('local service folder', folder.state);
  if (folder.help) lines.push(`    ${folder.help}`);

  io.stdout.write(`${lines.join('\n')}\n`);
  await offerInstalls(io, offers, deps);
  return nodeOk && haveIbm && KEY_NAMES.ibm.some((n) => env[n]) && identitiesOk && !modelRejected ? 0 : 1;
}

/** Offers each one-command install in turn; runs one only when the user types yes. */
async function offerInstalls(io: Io, offers: { name: string; argv: string[] }[], deps: DoctorDeps): Promise<void> {
  if (!deps.ask || !deps.install || offers.length === 0) return;
  io.stdout.write('\n');
  for (const o of offers) {
    const answer = await deps.ask(`Install ${o.name} now with: ${o.argv.join(' ')} ? Type yes to run it, or press Enter to skip: `);
    if (answer === undefined) return;
    if (answer.trim().toLowerCase() !== 'yes') {
      io.stdout.write(`Skipped ${o.name}.\n`);
      continue;
    }
    let code: number;
    try {
      code = await deps.install(o.argv);
    } catch {
      code = -1;
    }
    io.stdout.write(code === 0 ? `Installed ${o.name}. Run aa doctor again to check.\n` : `The install of ${o.name} did not finish (exit ${code}).\n`);
  }
}
