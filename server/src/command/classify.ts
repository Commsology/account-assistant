// Sorts each command line into read (runs at once), card (needs the user's approval) or refused (plan 8, spec 6.3).
//
// classify parses the line (Task 6), applies the command table (table.ts) to each pipe stage and checks every file
// word with the file rules (Task 7). It is pure: no I/O. A line is refused when any stage is refused, else a card when
// any stage is a card, else a read. Only three things are refused (owner principle): reading a secret, sending the
// user's token outside IBM Cloud, and shell features the parser cannot sort, which includes a pipe or argument into a
// shell or evaluator. Everything else the table does not know is a card.

import path from 'node:path';
import { parseLine, quoteForRemote, type Redirect, type Stage } from './parse.js';
import {
  checkPath,
  holdsSecrets,
  isSecretPath,
  looksLikePath,
  type PathCheck,
  type PathContext,
  type PathOutcome,
} from './paths.js';
import * as T from './table.js';

export type Target = { kind: 'account' } | { kind: 'cluster' } | { kind: 'host'; host: string } | { kind: 'laptop' };
export type Verdict =
  | { kind: 'read' }
  | { kind: 'card'; deletes: boolean; why: string }
  | { kind: 'refused'; reason: string };

// One ssh stage, ready for the runner: `ssh -o BatchMode=yes -o ConnectTimeout=15 ...options -- destination remote`.
// `remote` is `'sh' '-c' '<the re-quoted remote command>'`, one string for the remote login shell. It is absent only
// when the line has no remote command (a card).
export type SshRun = { stage: number; destination: string; host: string; options: string[]; remote?: string };

// One file-rule check made while sorting, kept so the runner can check the realpath of each reading again at run
// time (Task 7 note): a symlink must never move a path to a kinder outcome than the one the line was sorted with.
export type RunCheck = { stage: number; raw: string; mode: 'read' | 'write'; outcome: PathOutcome; paths: string[] };

export type Classified = {
  line: string;
  verdict: Verdict;
  stages: Stage[];
  checks: RunCheck[];
  // The file-rule context the line was sorted with; the runner checks realpaths against exactly this.
  context: PathContext;
  // Each stage's own outcome. A stage that is not a read may create or change links while the line runs.
  stageKinds: Array<'read' | 'card' | 'refused'>;
  // For each stage: a card whose only reason is a subcommand on a plain-change list (table.ts). Card risk is medium
  // only when every card stage is one of these.
  plainChanges: boolean[];
  // For each stage: a card whose only reason is a subcommand of a known ibmcloud plugin that is on no list and has no
  // action word (table.ts). The card says "not recognised" rather than high risk; it still needs approval.
  unrecognised: boolean[];
  targets: Target[];
  // True only for a read line that runs curl: the runner then adds the user's IAM token as a header file.
  curlAuth: boolean;
  signInCluster?: string;
  ssh: SshRun[];
};

export type ClassifiedList = { verdict: Verdict; items: Classified[] };

const FOLLOW = 'Follow mode never ends on its own; it stops at the 120 s time limit.';
const NO_SHELL =
  'No free shell: a shell or evaluator (sh, bash, eval, source, watch, xargs or find -exec running a shell) would run text the app cannot check.';
const ENVIRONMENT = 'Printing the environment is not allowed: it can hold keys and tokens.';
/** Issue 207: the app starts Bob itself, and Bob's licence is accepted only on a licence card, never by a command line. */
const NO_BOB = 'A command line cannot run bob: the app starts Bob itself, and its licence is accepted only with the licence card.';
/** Programs that run the next word as a command, in any case (macOS file names ignore case). */
const RUNS_NEXT = new Set([...T.WRAPPERS, ...T.ENV_COMMANDS, 'exec']);
/**
 * Whether this stage runs a program `is` matches: the program itself, or a wrapper, shell or `find -exec` that runs
 * another command names it, compared without case because macOS file names ignore it. The classifier is lexical and
 * never reads the file system, so a copy or a link under another name is not found by its real path here; such a
 * program is not on the read list, so it is a card.
 */
function runsProgram(argv: string[], is: (w: string) => boolean): boolean {
  const names = (w: string): boolean => w.split(/[\s;&|()<>`'"$={}]+/).some((part) => part !== '' && is(part));
  if (is(argv[0])) return true;
  const prog = lower(base(argv[0]));
  if (RUNS_NEXT.has(prog) || T.SHELLS.includes(prog)) return argv.slice(1).some(names);
  // find runs the command after -exec, -execdir, -ok or -okdir, which may itself be a wrapper or a shell: any later word
  // that names the program is refused. `find -name bob` only looks for a file.
  if (prog === 'find') {
    const at = argv.findIndex((w) => FIND_EXEC.has(lower(w)));
    return at !== -1 && argv.slice(at + 1).some(names);
  }
  return false;
}

const runsBob = (argv: string[]): boolean => runsProgram(argv, (w) => lower(base(w)) === 'bob');

/**
 * Issue 206: aa setup keeps the keys in the system keychain. These programs read, change or unlock a secret store,
 * so a command line may not run them at all, not even on an approved card. Every subcommand is refused, because the
 * app never needs one from a command line: it reads and writes the keychain itself, through its own runner
 * (local/keychain.ts), never through the classifier.
 */
const SECRET_STORES = new Set([
  'security', 'secret-tool', 'keyctl', 'gnome-keyring', 'gnome-keyring-daemon', 'kwallet-query', 'kwalletcli',
  'pass', 'op', 'lpass', 'bw',
]);
const NO_SECRET_STORE = 'A command line cannot use the keychain or another secret store, even with approval: it holds your keys.';
const runsSecretStore = (argv: string[]): boolean => runsProgram(argv, (w) => SECRET_STORES.has(lower(base(w))));

/**
 * Programs whose arguments can be a program (python3 -c, perl -e, node -e, osascript -e, an awk program). Shells and
 * evaluators are refused on their own (NO_SHELL), and command substitution is refused by the parser.
 */
const INTERPRETERS = new Set([
  'python', 'python3', 'python2', 'perl', 'ruby', 'node', 'nodejs', 'deno', 'bun', 'osascript', 'awk', 'gawk', 'nawk',
  'mawk', 'php', 'lua', 'tclsh', 'expect', 'rscript', 'jshell', 'swift', 'irb', 'jrunscript',
]);
/**
 * Text that reaches the keychain or another secret store from inside a program: a keychain subcommand of `security`,
 * a secret-store program, or a keychain file. Case is ignored (macOS) and each name must stand alone, so
 * "security group" does not match.
 */
const SECRET_STORE_TEXT = new RegExp(
  [
    'security[\'",\\s]+(?:find-[a-z-]+|dump-keychain|export|import|unlock-keychain|show-keychain-info|list-keychains|default-keychain|login-keychain|add-[a-z]+-password|delete-[a-z]+-password|set-[a-z-]+partition-list|cms|authorizationdb)',
    'find-generic-password', 'find-internet-password', 'dump-keychain', 'secret-tool', 'keyctl', 'secretsd',
    'kwallet[a-z-]*', 'gnome-keyring[a-z-]*', 'keychains?(?:-db)?',
  ].map((p) => `(?<![a-z0-9_-])${p}(?![a-z0-9_])`).join('|'),
  'i',
);
/**
 * Issue 206 review: an interpreter's arguments may be a program that runs the keychain, which the program-name check
 * cannot see. Rule: when a stage runs an interpreter (directly, through a wrapper or find -exec), every word of the
 * stage is searched for secret-store text and a match is refused. Words of any other program (a grep pattern, echo
 * text) are data, not a program, so they are not searched. This is lexical and cannot be complete (a script file, or
 * text built at run time, is not read): such a line is a card, and the card shows the user exactly what will run.
 */
const interpreterReachesSecretStore = (argv: string[]): boolean =>
  runsProgram(argv, (w) => INTERPRETERS.has(lower(base(w)))) && argv.some((w) => SECRET_STORE_TEXT.test(w));

const SECRET_CMD = 'This command shows a secret (a key, password, token or credentials), so it cannot run.';

// Collects the outcome of one stage.
class Sorter {
  refusals: string[] = [];
  cards: string[] = [];
  checks: PathCheck[] = [];
  runChecks: Omit<RunCheck, 'stage'>[] = [];
  handled = new Set<number>();
  // Words that are not on the laptop (an ssh remote command) are never path-checked.
  remote = new Set<number>();
  // Set by a rule when this stage's only card is a subcommand on a plain-change list (see table.ts).
  plainChange = false;
  // Cards that only say an option is not on the read list (no file, user, server or watch involved).
  genericOptionCards = 0;
  // Set by the ibmcloud rule when this stage's only card is a subcommand the app does not know with no action word.
  unrecognised = false;

  constructor(
    readonly ctx: PathContext,
    readonly argv: string[],
  ) {}

  refuse(reason: string): void {
    this.refusals.push(reason);
  }

  card(why: string): void {
    this.cards.push(why);
  }

  // Checks a word with the file rules and records the outcome. `index` marks the argv word as handled.
  path(word: string, mode: 'read' | 'write', index?: number): PathCheck {
    if (index !== undefined) this.handled.add(index);
    const c = checkPath(word, this.ctx, mode);
    this.checks.push(c);
    this.runChecks.push({ raw: word, mode, outcome: c.outcome, paths: c.paths });
    if (c.outcome === 'refused') this.refuse(c.reason);
    else if (c.outcome === 'card') this.card(c.reason);
    return c;
  }

  get kind(): 'read' | 'card' | 'refused' {
    if (this.refusals.length > 0) return 'refused';
    if (this.cards.length > 0) return 'card';
    return 'read';
  }
}

const base = (word: string) => path.posix.basename(word);
const lower = (s: string) => s.toLowerCase();
const optName = (w: string) => (w.startsWith('--') ? w.split('=')[0] : w);

// ---------------------------------------------------------------------------------------------------------------
// Option walking for the text tools and remote reads: allow-lists only.

type Item = { index: number; word: string };
type OptKind = 'flag' | 'value' | 'fileRead' | 'fileWrite' | 'program' | 'card' | 'cardValue' | 'follow' | 'two' | 'nameFile';
type FileCheck = (word: string, mode: 'read' | 'write', index: number) => void;

// Exact names only: a long-option prefix or an unlisted letter is never trusted.
function optKind(name: string, spec: T.ToolSpec): OptKind | null {
  if ((spec.cardValue ?? []).includes(name)) return 'cardValue';
  if ((spec.card ?? []).includes(name)) return 'card';
  if ((spec.follow ?? []).includes(name)) return 'follow';
  if ((spec.fileWrite ?? []).includes(name)) return 'fileWrite';
  if ((spec.fileRead ?? []).includes(name)) return 'fileRead';
  if ((spec.programFlags ?? []).includes(name)) return 'program';
  if ((spec.twoValues ?? []).includes(name)) return 'two';
  if ((spec.nameThenFile ?? []).includes(name)) return 'nameFile';
  if ((spec.value ?? []).includes(name)) return 'value';
  if ((spec.flags ?? []).includes(name)) return 'flag';
  return null;
}

const takesValue = (k: OptKind) => k !== 'flag' && k !== 'card' && k !== 'follow';

// Walks a tool's words. Option values are given their role (file values go to onFile); positional words are
// returned for the tool rule. Any option not on the tool's lists makes the line a card.
function walkTool(
  name: string,
  s: Sorter,
  spec: T.ToolSpec,
  onFile: FileCheck,
): { positionals: Item[]; programs: string[] } {
  const argv = s.argv;
  const positionals: Item[] = [];
  const programs: string[] = [];
  if (spec.noOptions) {
    for (let i = 1; i < argv.length; i++) positionals.push({ index: i, word: argv[i] });
    return { positionals, programs };
  }
  const unknown = (opt: string) => s.card(`${name} ${opt} is not on the read list, so it needs your approval.`);
  // index is the argv word that holds the value, or -1 when the value is part of the option word.
  const onOption = (kind: OptKind, opt: string, value: string | undefined, index: number) => {
    if (kind === 'card') s.card(`${name} ${opt} changes files or runs code, so it needs your approval.`);
    if (kind === 'follow') s.card(`${name} ${opt}: ${FOLLOW}`);
    if (!takesValue(kind)) return;
    if (value === undefined) {
      s.card(`${name} ${opt} needs a value.`);
      return;
    }
    if (kind === 'nameFile') s.card(`${name} ${opt} reads another file into the program, so it needs your approval.`);
    if (kind === 'fileRead' || kind === 'nameFile') onFile(value, 'read', index);
    else if (kind === 'fileWrite') onFile(value, 'write', index);
    else if (kind === 'cardValue') {
      s.card(`${name} ${opt} runs code or reads a program the app cannot check, so it needs your approval.`);
      onFile(value, 'read', index);
    } else if (kind === 'program') programs.push(value);
  };

  let ended = false;
  for (let i = 1; i < argv.length; i++) {
    const w = argv[i];
    if (ended || w === '-' || !w.startsWith('-') || (name === 'date' && w.startsWith('+'))) {
      positionals.push({ index: i, word: w });
      continue;
    }
    if (w === '--') {
      ended = true;
      continue;
    }
    if (spec.digits && /^-\d+$/.test(w)) continue;
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const opt = eq === -1 ? w : w.slice(0, eq);
      const kind = optKind(opt, spec);
      if (kind === null) {
        unknown(opt);
        continue;
      }
      if (kind === 'two') {
        i += 2;
        continue;
      }
      if (kind === 'nameFile') {
        onOption(kind, opt, argv[i + 2], i + 2);
        i += 2;
        continue;
      }
      if (eq !== -1) {
        // --opt=value. A flag given a value (--color=auto) keeps it as a plain value.
        onOption(kind, opt, w.slice(eq + 1), -1);
        if (kind === 'fileRead' || kind === 'fileWrite' || kind === 'cardValue') s.handled.add(i);
        continue;
      }
      if (takesValue(kind)) {
        onOption(kind, opt, argv[i + 1], i + 1);
        i++;
      } else onOption(kind, opt, undefined, -1);
      continue;
    }
    // A cluster of short options, such as -rn or -n5: every letter must be listed.
    for (let j = 1; j < w.length; j++) {
      const opt = '-' + w[j];
      const kind = optKind(opt, spec);
      if (kind === null || kind === 'two' || kind === 'nameFile') {
        unknown(opt);
        break;
      }
      if (takesValue(kind)) {
        const rest = w.slice(j + 1);
        if (rest !== '') {
          onOption(kind, opt, rest, -1);
          if (kind === 'fileRead' || kind === 'fileWrite' || kind === 'cardValue') s.handled.add(i);
        } else {
          onOption(kind, opt, argv[i + 1], i + 1);
          i++;
        }
        break;
      }
      onOption(kind, opt, undefined, -1);
    }
  }
  return { positionals, programs };
}

// ---------------------------------------------------------------------------------------------------------------
// Programs inside text tools.

const JQ_ENV = /(^|[^A-Za-z0-9_$.])(env|\$ENV)(?![A-Za-z0-9_])/;
const YQ_LOAD = /\b(load|load_str|load_xml|load_props|load_base64|strenv|env)\s*\(|\benvsubst\b/;
// awk is a read only when its program has none of these: commands, other files, redirection, the environment, gawk
// extensions or flushing.
const AWK_CARD = /\b(system|getline|close|fflush|ARGV|ARGC|PROCINFO)\b|[|<>@]/;
// jq is a read only without these: modules and the module search path, other inputs, file names, debug output.
// Matched with and without spaces.
const JQ_CARD = /(^|[^A-Za-z0-9_$])(import|include|modulemeta|get_search_list|input_filename|\$__loc__|debug|stderr|inputs?)(?![A-Za-z0-9_])/;

// A sed script is a read only in one plainly safe form: a single `s/…/…/` with flags g, p, i, I or a number; or p or d
// with an optional numeric or $ address. No `[` (a delimiter inside […] is literal to sed) and no w, W, e, r or R
// anywhere. Everything else is a card.
const SED_S = /^s([^A-Za-z0-9\s\\])((?:\\[^\n]|(?!\1)[^\\\n])*)\1((?:\\[^\n]|(?!\1)[^\\\n])*)\1[gpiI0-9]*$/;
const SED_PD = /^((\d+|\$)(,(\d+|\$))?)?[pd]$/;

function sedIsPlain(script: string): boolean {
  if (/[[wWerR\n]/.test(script)) return false;
  return SED_S.test(script) || SED_PD.test(script);
}

function checkPrograms(name: string, programs: string[], s: Sorter): void {
  for (const p of programs) {
    if (name === 'jq' || name === 'yq') {
      const forms = [p, p.replace(/\s+/g, '')];
      if (forms.some((f) => JQ_ENV.test(f))) s.refuse(`${name}: ${ENVIRONMENT}`);
      if (forms.some((f) => JQ_CARD.test(f))) s.card(`${name}: this program reads other input, loads modules or writes debug output, so it needs your approval.`);
    }
    if (name === 'yq') {
      if (YQ_LOAD.test(p)) s.refuse(`yq: loading files or the environment from a program is not allowed (a secret could be read). ${ENVIRONMENT}`);
    }
    if (name === 'awk') {
      if (/\bENVIRON\b/.test(p)) s.refuse(`awk: ${ENVIRONMENT}`);
      if (AWK_CARD.test(p)) s.card('awk: the program can run commands, read other files or write files, so it needs your approval.');
    }
    if (name === 'sed' && (programs.length > 1 || !sedIsPlain(p))) {
      s.card('sed: only one plain s/…/…/, p or d is a read; this script needs your approval.');
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Text tools (local, or remote with remote path checks).

function textTool(name: string, s: Sorter, onFile: FileCheck, spec: T.ToolSpec = T.TEXT_TOOLS[name]): Item[] {
  if (name === 'find') {
    findRule(s, onFile);
    return [];
  }
  const { positionals, programs } = walkTool(name, s, spec, onFile);
  let pos = positionals;
  if (spec.files === 'program') {
    if (name === 'yq' && pos.length > 1 && ['e', 'eval', 'ea', 'eval-all'].includes(pos[0].word)) pos = pos.slice(1);
    if (programs.length === 0 && pos.length > 0) {
      programs.push(pos[0].word);
      pos = pos.slice(1);
    }
    if (programs.length === 0) s.card(`${name} needs a program or pattern.`);
    if (name === 'jq') {
      // After --args or --jsonargs, positional words are values; the ones before it are still files.
      const at = s.argv.findIndex((w) => w === '--args' || w === '--jsonargs');
      if (at !== -1) pos = pos.filter((p) => p.index < at);
    }
  }
  checkPrograms(name, programs, s);
  if (name === 'date') {
    for (const p of pos) if (!p.word.startsWith('+')) s.card('date with a time argument sets the clock, so it needs your approval.');
    return pos;
  }
  if (spec.files === 'none') return pos;
  pos.forEach((p, k) => {
    const write = name === 'tee' || (spec.writeArgs ?? []).includes(k);
    onFile(p.word, write ? 'write' : 'read', p.index);
  });
  return pos;
}

const FIND_VALUE = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-lname', '-ilname',
  '-type', '-xtype', '-user', '-group', '-perm', '-size', '-mtime', '-atime', '-ctime', '-mmin', '-amin', '-cmin',
  '-maxdepth', '-mindepth', '-uid', '-gid', '-links', '-inum', '-printf', '-fstype', '-regextype', '-used',
  '-context', '-Bmin', '-Btime',
]);
const FIND_FILE = new Set(['-newer', '-anewer', '-cnewer', '-samefile', '-files0-from']);
const FIND_WRITE = new Set(['-fprint', '-fprint0', '-fls']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

function findRule(s: Sorter, onFile: FileCheck): void {
  const argv = s.argv;
  let i = 1;
  while (i < argv.length && /^-[HLP]$|^-O\d*$/.test(argv[i])) i++;
  if (argv[i] === '-D') i += 2;
  let starts = 0;
  for (; i < argv.length; i++) {
    const w = argv[i];
    if (w.startsWith('-') || w === '(' || w === '!' || w === ')' || w === ',') break;
    onFile(w, 'read', i);
    starts++;
  }
  if (starts === 0) onFile('.', 'read', -1);
  for (; i < argv.length; i++) {
    const w = argv[i];
    if (FIND_EXEC.has(w)) {
      const cmd = argv[i + 1];
      if (cmd !== undefined && (T.SHELLS.includes(base(cmd)) || T.WRAPPERS.includes(base(cmd)))) {
        const rest = argv.slice(i + 1);
        if (rest.some((x) => T.SHELLS.includes(base(x)))) s.refuse(NO_SHELL);
      }
      if (cmd !== undefined && T.ENV_COMMANDS.includes(base(cmd))) s.refuse(ENVIRONMENT);
      s.card(`find ${w} runs a command for each file, so it needs your approval.`);
      while (i < argv.length && argv[i] !== ';' && argv[i] !== '+') i++;
    } else if (w === '-delete') s.card('find -delete deletes files, so it needs your approval.');
    else if (FIND_WRITE.has(w)) {
      s.card(`find ${w} writes a file, so it needs your approval.`);
      if (argv[i + 1] !== undefined) onFile(argv[i + 1], 'write', i + 1);
      i++;
    } else if (w === '-fprintf') {
      s.card('find -fprintf writes a file, so it needs your approval.');
      if (argv[i + 1] !== undefined) onFile(argv[i + 1], 'write', i + 1);
      i += 2;
    } else if (FIND_FILE.has(w) || /^-newer[aBcmt][aBcmt]$/.test(w)) {
      if (argv[i + 1] !== undefined) onFile(argv[i + 1], 'read', i + 1);
      i++;
    } else if (FIND_VALUE.has(w)) i++;
    else if (!T.FIND_FLAGS.includes(w)) s.card(`find ${w} is not on the read list, so it needs your approval.`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// ibmcloud

// Go flag names without their one or two dashes and any =value: `-admin`, `--admin` and `--admin=true` are the same.
// An option whose name suggests it names a local file is never part of a plain change (risk rule).
const FILE_OPTION = /file|dir|path|config|template|script/i;
/** An option's name as the Go CLIs read it: one dash or two, and any `=value` dropped. */
export const goName = (w: string) => w.replace(/^--?/, '').split('=')[0];
const goNames = (list: readonly string[]) => list.map(goName);

// The last -o/--output value decides the format (Go flags let a later value replace an earlier one), including the
// attached short form `-ojson`. A json flag counts only as exactly --json or -json, or with =true or =1; any other
// value on it means the output may not be JSON.
function lastOutputIsJson(words: string[]): boolean {
  let last: string | undefined;
  let jsonFlag = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w.startsWith('-')) continue;
    const n = goName(w);
    const eq = w.indexOf('=');
    if (n === 'json') {
      if (eq === -1 || /^(true|1)$/i.test(w.slice(eq + 1))) jsonFlag = true;
      else return false;
      continue;
    }
    // Fail closed: a bundled single-dash word (`-qoyaml`, `-qo`) could hide an output flag, so the output is not
    // known to be JSON. Only -o<value>, -o=<value>, -output, -json and two-character flags are understood.
    if (!w.startsWith('--') && w.length > 2 && !w.startsWith('-o') && n !== 'json' && n !== 'output') return false;
    if (n === 'output' || n === 'o') last = eq !== -1 ? w.slice(eq + 1) : words[i + 1];
    else if (!w.startsWith('--') && w.startsWith('-o')) last = w.slice(2);
  }
  return last !== undefined ? /^json$/i.test(last) : jsonFlag;
}

// The words after an exact path: listed long options only, each once with a value that is not an option, and every
// required one given.
function exactOptionsOk(rest: string[], options: Record<string, T.ExactOption>): boolean {
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    const eq = w.indexOf('=');
    const name = eq === -1 ? w : w.slice(0, eq);
    if (!Object.prototype.hasOwnProperty.call(options, name) || seen.has(name)) return false;
    seen.add(name);
    const value = eq === -1 ? rest[++i] : w.slice(eq + 1);
    if (value === undefined || value === '' || value.startsWith('-')) return false;
    const allowed = options[name].values;
    if (allowed && !allowed.includes(lower(value))) return false;
  }
  return Object.entries(options).every(([n, o]) => !o.required || seen.has(n));
}

function flagValue(words: string[], names: string[]): string | undefined {
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    for (const n of names) {
      if (w === n) return words[i + 1];
      if (w.startsWith(n + '=')) return w.slice(n.length + 1);
    }
  }
  return undefined;
}

function matchPath(p: string[], cmd: string[]): boolean {
  const any = p[p.length - 1] === T.ANY;
  const fixed = any ? p.slice(0, -1) : p;
  if (any ? cmd.length < fixed.length : cmd.length !== fixed.length) return false;
  return fixed.every((w, k) => cmd[k] === w);
}

const ACTION_WORDS = new Set([...T.CHANGE_WORDS, ...T.DELETE_WORDS, ...T.IBMCLOUD_ACTION_WORDS]);
const NEVER_UNRECOGNISED = ['iam', 'account'];
const hasActionWord = (w: string): boolean => lower(w).split(/[^a-z0-9]+/).some((part) => ACTION_WORDS.has(part));

function ibmcloudRule(s: Sorter, out: { signInCluster?: string }): void {
  const words = s.argv.slice(1);
  const names = words.filter((w) => w.startsWith('-')).map(goName);
  if (names.some((n) => goNames(T.GLOBAL_REFUSED_FLAGS).includes(n))) {
    s.refuse(`--admin fetches the cluster's admin certificates. ${SECRET_CMD}`);
  }
  if (words[0] === 'login') {
    if (names.some((n) => ['apikey', 'p', 'password', 'cr-token'].includes(n))) {
      s.refuse('The app signs in for you. A key or password on the command line is a secret, so this cannot run.');
    } else s.card('The app signs in for you, so ibmcloud login is not needed. It needs your approval.');
    return;
  }
  const lead: string[] = [];
  for (const w of words) {
    if (w.startsWith('-')) break;
    lead.push(w);
  }
  const typed = lead[0] ?? '';
  const plugin = T.IBMCLOUD_ALIASES[typed] ?? typed;
  const known = plugin !== '' && T.IBMCLOUD_READS[plugin] !== undefined;
  const entry = known ? T.IBMCLOUD_READS[plugin] : T.IBMCLOUD_READS[''];
  const cmd = known ? lead.slice(1) : lead;
  const refusedKey = plugin === 'oc' ? 'ks' : plugin;
  const full = known ? [refusedKey, ...cmd] : cmd;
  // Some plugins accept flags before the subcommand (`ibmcloud sm --output json secret`), so a refused path also
  // counts when its words appear in order among the words that are not options.
  const bare = words.filter((w) => !w.startsWith('-')).map((w, k) => (k === 0 ? (T.IBMCLOUD_ALIASES[w] ?? w) : w));
  if (bare[0] === 'oc') bare[0] = 'ks';
  const inOrder = (r: string[]) => {
    let k = 0;
    for (const w of bare) if (w === r[k]) k++;
    return k === r.length && bare[0] === r[0];
  };
  if (T.IBMCLOUD_REFUSED.some((r) => r.every((x, k) => full[k] === x) || inOrder(r))) s.refuse(SECRET_CMD);
  if (goNames(entry.refusedFlags ?? []).some((f) => names.includes(f))) s.refuse(SECRET_CMD);
  const isClusterConfig = (refusedKey === 'ks') && cmd[0] === 'cluster' && cmd[1] === 'config';
  if (isClusterConfig && names.some((n) => goNames(T.CLUSTER_CONFIG_REFUSED_FLAGS).includes(n))) {
    s.refuse(`These cluster config options print or save the cluster's credentials. ${SECRET_CMD}`);
  }
  const shown = ['ibmcloud', ...lead].join(' ');
  if ((entry.jsonOnly ?? []).some((p) => matchPath([...p, T.ANY], cmd))) {
    if (!lastOutputIsJson(words)) {
      s.refuse(`${shown} shows secret values as plain text. Add --output json so the app can remove them.`);
    }
    return;
  }
  // `--help` after the command words, with no other option, makes the CLI print help and stop. Any other option could
  // take `--help` as its value (`--name --help`), so a line with one stays a card.
  if (words.length === lead.length + 1 && words[lead.length] === '--help') return;
  const exact = (entry.exact ?? []).find((e) => e.path.length === cmd.length && e.path.every((w, k) => cmd[k] === w));
  if (exact) {
    if (!exactOptionsOk(words.slice(lead.length), exact.options)) {
      s.card(`${shown} has an option or word that is not on the read list for it, so it needs your approval.`);
    }
    return;
  }
  if (!entry.paths.some((p) => matchPath(p, cmd))) {
    const verbOf = (w: string | undefined) => (w ?? '').split('-').pop() ?? '';
    const plainPlugin = known && T.IBMCLOUD_PLAIN_PLUGINS.includes(refusedKey);
    // A word read from a local file (@file) or a script for the new resource (user data) makes it more than plain.
    // Any option whose name may point at a local file (as in kubeOption) counts too.
    const script = words.some((w) => w.startsWith('@') || /^--?(user-data|cloud-init)/i.test(w) || (w.startsWith('-') && FILE_OPTION.test(goName(w))));
    const plain = !script && ((plainPlugin && cmd.slice(0, 2).some((w) => T.IBMCLOUD_PLAIN_VERBS.includes(verbOf(w)))) || typed === 'target');
    if (plain) s.plainChange = true;
    // Every word that is not an option is checked (option values too), so an option before the subcommand cannot
    // hide an action word. iam and account changes grant access, so they are never shown as merely unrecognised.
    else if (known && !script && !NEVER_UNRECOGNISED.includes(refusedKey) && !words.some((w) => !w.startsWith('-') && hasActionWord(w))) {
      s.unrecognised = true;
    }
    s.card(`${shown} is not on the read list, so it needs your approval.`);
    return;
  }
  if (names.some((n) => n === 'f' || n === 'follow')) s.card(`${shown} -f: ${FOLLOW}`);
  if (isClusterConfig) {
    const cluster = flagValue(words, ['-c', '--cluster']);
    if (cluster === undefined || cluster === '' || cluster.startsWith('-')) {
      s.card('ibmcloud oc cluster config needs -c <cluster>.');
    } else out.signInCluster = cluster;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// oc, kubectl, virtctl

function kubeKind(word: string): string {
  let k = lower(word).split('.')[0];
  if (k.length > 2 && k.endsWith('s')) k = k.slice(0, -1);
  return k;
}

type KubeScan = { positionals: string[]; flags: string[]; afterDashes: boolean };

// Reads oc/kubectl/virtctl options. Values of known value options are skipped; every other word is positional.
function kubeScan(s: Sorter, prog: string): KubeScan {
  const argv = s.argv;
  const positionals: string[] = [];
  const flags: string[] = [];
  let afterDashes = false;
  // The verb decides what -f means (logs: follow; elsewhere: a file).
  const verb = argv.slice(1).find((w) => !w.startsWith('-'));
  const special = [
    '--server', '-s', '--token', '--password', '--kubeconfig', '--client-key', '--client-certificate',
    '--certificate-authority', '--as', '--as-group', '--as-uid', '-v', '--v', '--loglevel', '--raw', '-k',
    '--kustomize', '--cache-dir', '--filename',
  ];
  const takesValue = (name: string) =>
    special.includes(name) ||
    T.KUBE_VALUE_FLAGS.includes(name) ||
    T.KUBE_EXTRA_VALUE_FLAGS.includes(name) ||
    (name === '-f' && verb !== 'logs');
  for (let i = 1; i < argv.length; i++) {
    const w = argv[i];
    if (w === '--') {
      afterDashes = true;
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!w.startsWith('-') || w === '-') {
      positionals.push(w);
      continue;
    }
    // Split the word into options: --name[=value], or a cluster of letters such as -Aw or -n5 (a letter that takes a
    // value takes the rest of the word, or the next word).
    const opts: { name: string; value?: string; index?: number }[] = [];
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq === -1 ? w : w.slice(0, eq);
      if (eq !== -1) opts.push({ name, value: w.slice(eq + 1) });
      else if (takesValue(name)) {
        opts.push({ name, value: argv[i + 1], index: i + 1 });
        i++;
      } else opts.push({ name });
    } else {
      for (let j = 1; j < w.length; j++) {
        const name = '-' + w[j];
        if (takesValue(name)) {
          const rest = w.slice(j + 1).replace(/^=/, '');
          if (rest !== '') opts.push({ name, value: rest });
          else {
            opts.push({ name, value: argv[i + 1], index: i + 1 });
            i++;
          }
          break;
        }
        opts.push({ name });
      }
    }
    for (const { name, value, index } of opts) kubeOption(s, prog, verb, name, value, index, flags);
  }
  return { positionals, flags, afterDashes };
}

// One oc/kubectl/virtctl option. Allow-list: an option not handled here or listed in the table is a card.
function kubeOption(
  s: Sorter,
  prog: string,
  verb: string | undefined,
  name: string,
  value: string | undefined,
  index: number | undefined,
  flags: string[],
): void {
  flags.push(name);
  if (name === '--server' || name === '-s') {
    s.refuse('--server would send the cluster sign-in token to another server, which may be outside IBM Cloud.');
  } else if (name === '--token' || name === '--password') {
    s.refuse(`A token or password on the command line is a secret, so ${prog} ${name} cannot run.`);
  } else if (name === '--kubeconfig') {
    const c = value === undefined ? undefined : s.path(value, 'read', index);
    if (c?.outcome !== 'refused') s.card('A kubeconfig file can run commands on the laptop, so --kubeconfig needs your approval.');
  } else if (['--client-key', '--client-certificate', '--certificate-authority'].includes(name)) {
    if (value !== undefined) s.path(value, 'read', index);
    s.card(`${prog} ${name} uses other credentials, so it needs your approval.`);
  } else if (['--as', '--as-group', '--as-uid'].includes(name)) {
    s.card(`${prog} ${name} acts as another user, so it needs your approval.`);
  } else if (name === '--insecure-skip-tls-verify') {
    s.card('Skipping the TLS check could expose the sign-in token, so it needs your approval.');
  } else if (name === '-v' || name === '--v' || name === '--loglevel') {
    s.card('Verbose logs can show request headers, so they need your approval.');
  } else if (name === '--raw') {
    s.refuse(`--raw reads any API path, including secrets. ${SECRET_CMD}`);
  } else if (['-w', '--watch', '--watch-only'].includes(name)) {
    s.card(`${prog} ${name}: ${FOLLOW}`);
  } else if ((name === '-f' || name === '--follow') && verb === 'logs') {
    if (value !== 'false') s.card(`${prog} logs ${name}: ${FOLLOW}`);
  } else if (name === '-f' || name === '--filename') {
    if (value !== undefined) s.path(value, 'read', index);
    s.card(`${prog} ${name} reads objects from a file the app cannot check, so it needs your approval.`);
  } else if (name === '-k' || name === '--kustomize') {
    s.card(`${prog} ${name} builds objects from a folder, so it needs your approval.`);
  } else if (name === '--cache-dir') {
    if (value !== undefined) s.path(value, 'write', index);
  } else if (T.KUBE_VALUE_FLAGS.includes(name) || T.KUBE_EXTRA_VALUE_FLAGS.includes(name)) {
    if (value === undefined) s.card(`${prog} ${name} needs a value.`);
    // -o go-template-file=F, jsonpath-file=F and --template F read a file; other values are checked if they look
    // like a path (the generic pass).
    else if (['-o', '--output', '--template'].includes(name)) s.path(value, 'read', index);
  } else if (name === '-t' || name === '--show-token') {
    // Refused by the whoami rule; a card anywhere else.
    if (verb !== 'whoami') s.card(`${prog} ${name} is not on the read list, so it needs your approval.`);
  } else if (!T.KUBE_BOOL_FLAGS.includes(name)) {
    // An option that may name a file is never generic.
    if (!FILE_OPTION.test(name)) s.genericOptionCards++;
    s.card(`${prog} ${name} is not on the read list, so it needs your approval.`);
  }
}

// For label and annotate (fail closed): plain only with exactly one target, `kind name` or `kind/name`, of a kind on
// the allow-list, and no key (`key=value`, or `key-` to remove it) with a platform prefix or a security word.
const LABEL_PLAIN_KINDS = new Set(T.KUBE_LABEL_PLAIN_KINDS.map(kubeKind));
function labelTouchesSecurity(rest: string[]): boolean {
  const isPair = (w: string) => w.includes('=') || w.endsWith('-');
  const targets = rest.filter((w) => !isPair(w));
  let kind: string;
  if (targets.length === 1 && !targets[0].includes(',') && targets[0].split('/').length === 2) kind = targets[0].split('/')[0];
  else if (targets.length === 2 && targets.every((w) => !w.includes(',') && !w.includes('/'))) kind = targets[0];
  else return true;
  if (kind.includes('.') || !LABEL_PLAIN_KINDS.has(kubeKind(kind))) return true;
  const keys = rest.filter(isPair).map((w) => lower(w.includes('=') ? w.slice(0, w.indexOf('=')) : w.slice(0, -1)));
  if (keys.length === 0) return true;
  return keys.some((key) => T.KUBE_LABEL_HIGH_PREFIXES.some((p) => key.startsWith(p) || key.includes(`.${p}`)) || T.KUBE_SECURITY_WORDS.test(key));
}

function kubeRule(s: Sorter, prog: string): void {
  const { positionals, flags } = kubeScan(s, prog);
  const [verb, ...rest] = positionals;
  const shown = `${prog} ${verb ?? ''}`.trim();
  if (verb === undefined) {
    s.card(`${prog} needs a command.`);
    return;
  }
  if (verb === 'config') {
    if (rest[0] === 'view') s.refuse(`${prog} config view shows the cluster sign-in. ${SECRET_CMD}`);
    else if (rest.length === 1 && T.KUBE_CONFIG_READS.includes(rest[0])) return;
    else s.card(`${prog} config ${rest[0] ?? ''} is not on the read list, so it needs your approval.`);
    return;
  }
  if (verb === 'extract') {
    s.refuse(`${prog} extract copies secrets out of the cluster. ${SECRET_CMD}`);
    return;
  }
  if (verb === 'create' && rest[0] === 'token') {
    s.refuse(`${prog} create token makes a sign-in token. ${SECRET_CMD}`);
    return;
  }
  if ((verb === 'sa' || verb === 'serviceaccounts') && ['get-token', 'new-token', 'create-kubeconfig'].includes(rest[0] ?? '')) {
    s.refuse(`${prog} ${verb} ${rest[0]} shows a sign-in token. ${SECRET_CMD}`);
    return;
  }
  if (verb === 'login' && flags.includes('-p')) {
    s.refuse(`A password on the command line is a secret, so ${prog} login cannot run.`);
    return;
  }
  if (verb === 'whoami') {
    if (flags.some((f) => f === '-t' || f === '--show-token')) {
      const raw = s.argv.find((w) => w.startsWith('--show-token='));
      if (raw === undefined || raw !== '--show-token=false') s.refuse(`${prog} whoami -t prints the sign-in token. ${SECRET_CMD}`);
    }
    return;
  }
  if (!T.KUBE_READ_VERBS.includes(verb)) {
    const labels = verb === 'label' || verb === 'annotate';
    const plain =
      (T.KUBE_PLAIN_CHANGES.includes(verb) && !(labels && labelTouchesSecurity(rest))) ||
      (verb === 'rollout' && T.KUBE_PLAIN_ROLLOUT.includes(rest[0] ?? '')) ||
      (verb === 'create' && T.KUBE_PLAIN_CREATE_KINDS.includes(lower(rest[0] ?? '')));
    if (plain) s.plainChange = true;
    s.card(`${shown} is not on the read list, so it needs your approval.`);
    return;
  }
  if (verb === 'cluster-info' && rest[0] === 'dump') {
    s.card(`${prog} cluster-info dump is not on the read list, so it needs your approval.`);
    return;
  }
  if (verb === 'get' || verb === 'describe') {
    const kinds = rest.flatMap((w) => w.split(/[,/]/)).map(kubeKind);
    if (kinds.some((k) => T.KUBE_SECRET_KINDS.includes(k))) s.refuse(`${prog} ${verb} of a secret. ${SECRET_CMD}`);
    const output = verb === 'describe' || flags.some((f) => f === '-o' || f === '--output');
    if (output && kinds.some((k) => T.KUBE_SECRET_OUTPUT_KINDS.includes(k))) {
      s.refuse(`The full contents of a ${kinds.find((k) => T.KUBE_SECRET_OUTPUT_KINDS.includes(k))} can hold secret values. ${SECRET_CMD}`);
    }
  }
}

function virtctlRule(s: Sorter): void {
  const { positionals } = kubeScan(s, 'virtctl');
  const verb = positionals[0];
  if (verb === undefined || !T.VIRTCTL_READS.includes(verb)) {
    if (verb !== undefined && T.VIRTCTL_PLAIN_CHANGES.includes(verb)) s.plainChange = true;
    s.card(`virtctl ${verb ?? ''} is not on the read list, so it needs your approval.`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// terraform, python3, ansible

// Only `terraform version` is a read. validate, fmt and show load code or settings from the work folder, which a read
// can write, so they are cards (ruling 1).
function terraformRule(s: Sorter): void {
  const argv = s.argv;
  let i = 1;
  for (; i < argv.length && argv[i].startsWith('-'); i++) {
    const w = argv[i];
    if (w.startsWith('-chdir=')) {
      s.handled.add(i);
      s.path(w.slice('-chdir='.length), 'read');
    } else if (w !== '-help' && w !== '-version') s.card(`terraform ${w} is not on the read list, so it needs your approval.`);
  }
  const sub = argv[i];
  const allowed = T.TERRAFORM_FLAGS[sub ?? ''];
  if (allowed === undefined) {
    s.card(`terraform ${sub ?? ''} loads code or settings from the work folder, so it needs your approval.`.replace('  ', ' '));
    return;
  }
  for (const w of argv.slice(i + 1)) {
    if (!allowed.includes(w)) s.card(`terraform ${sub} ${w} is not on the read list, so it needs your approval.`);
  }
}

const JSON_TOOL_FLAGS = new Set(['--sort-keys', '--tab', '--compact', '--no-ensure-ascii', '--json-lines']);

// Only `python3 -m json.tool` is a read. It is run with -I, so the work folder is never on the module path.
function python3Rule(s: Sorter, stage: Stage): void {
  const argv = s.argv;
  let i = 1;
  if (argv[i] === '-I') i++;
  if (argv[i] !== '-m' || argv[i + 1] !== 'json.tool') {
    s.card('python3 can run any program; only python3 -m json.tool is a read.');
    return;
  }
  const rest = argv.slice(i + 2);
  let files = 0;
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k];
    const index = i + 2 + k;
    if (w === '--indent') {
      k++;
      continue;
    }
    if (w.startsWith('--indent=') || JSON_TOOL_FLAGS.has(w)) continue;
    if (w.startsWith('-')) {
      s.card(`python3 -m json.tool ${w} is not on the read list, so it needs your approval.`);
      continue;
    }
    s.path(w, files === 0 ? 'read' : 'write', index);
    files++;
  }
  stage.argv = ['python3', '-I', '-m', 'json.tool', ...rest];
}

// ---------------------------------------------------------------------------------------------------------------
// curl

function curlRule(s: Sorter, out: { ibmHost: boolean; githubHost: boolean }): void {
  const argv = s.argv;
  const urls: { word: string; index?: number }[] = [];
  let method = 'GET';
  const notRead = (why: string) => s.card(why);
  const handle = (flag: string, value: string | undefined, index: number | undefined) => {
    if (value === undefined) {
      notRead(`curl ${flag} needs a value.`);
      return;
    }
    if (T.CURL_CONFIG_FLAGS.includes(flag)) {
      s.path(value, 'read', index);
      notRead('curl -K reads a config file, which can send your data anywhere, so it needs your approval.');
      return;
    }
    if (!T.CURL_READ_VALUE_FLAGS.includes(flag)) {
      // Not a read option. The value is still checked as a file curl may read and send: checkPath looks at the text
      // after every = and @ (`-F f=@.env`, `-d @file`, `-T file`).
      s.path(value, 'read', index);
      notRead(`curl ${flag} is not on the read list, so it needs your approval.`);
      return;
    }
    if (flag === '-X' || flag === '--request') method = value.toUpperCase();
    else if (flag === '-H' || flag === '--header') {
      if (value.startsWith('@')) {
        s.path(value, 'read', index);
        notRead('curl -H @file reads headers from a file, so it needs your approval.');
      } else {
        const header = /^\s*([A-Za-z0-9-]+)\s*:/.exec(value)?.[1]?.toLowerCase();
        if (header === undefined || !T.CURL_HEADERS.includes(header)) {
          notRead('curl -H: only Accept, Content-Type and User-Agent headers are a read; this one needs your approval.');
        }
      }
    } else if (flag === '-o' || flag === '--output') {
      wrote = true;
      s.path(value, 'write', index);
    } else if (flag === '-w' || flag === '--write-out') {
      if (value.startsWith('@')) s.path(value, 'read', index);
      if (!T.CURL_WRITE_OUT.test(value) || value.includes('%output')) {
        notRead('curl -w with this format can read or write files, so it needs your approval.');
      }
    } else if (flag === '--url') urls.push({ word: value, index });
  };
  let wrote = false;
  let ended = false;
  for (let i = 1; i < argv.length; i++) {
    const w = argv[i];
    if (ended || !w.startsWith('-') || w === '-') {
      urls.push({ word: w, index: i });
      continue;
    }
    if (w === '--') {
      ended = true;
      continue;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const flag = eq === -1 ? w : w.slice(0, eq);
      if (T.CURL_READ_FLAGS.includes(flag)) {
        if (flag === '--head') method = 'HEAD';
        continue;
      }
      if (T.CURL_READ_VALUE_FLAGS.includes(flag) || T.CURL_CONFIG_FLAGS.includes(flag)) {
        if (eq !== -1) handle(flag, w.slice(eq + 1), undefined);
        else {
          handle(flag, argv[i + 1], i + 1);
          i++;
        }
        continue;
      }
      // Unknown long option: curl may take its value from the next word; that word is checked as a path below.
      notRead(`curl ${flag} is not on the read list, so it needs your approval.`);
      continue;
    }
    for (let j = 1; j < w.length; j++) {
      const flag = '-' + w[j];
      if (T.CURL_SHORT_VALUE.includes(w[j])) {
        const rest = w.slice(j + 1);
        if (rest !== '') handle(flag, rest, undefined);
        else {
          handle(flag, argv[i + 1], i + 1);
          i++;
        }
        break;
      }
      if (flag === '-I') method = 'HEAD';
      if (!T.CURL_READ_FLAGS.includes(flag)) notRead(`curl ${flag} is not on the read list, so it needs your approval.`);
    }
  }
  if (method !== 'GET' && method !== 'HEAD') notRead(`curl -X ${method} is not a read, so it needs your approval.`);
  if (urls.length === 0) notRead('curl needs a URL.');
  for (const u of urls) {
    if (/^file:/i.test(u.word)) {
      let file: string;
      try {
        file = decodeURIComponent(new URL(u.word).pathname);
      } catch {
        notRead('curl with a file:// URL the app cannot read needs your approval.');
        continue;
      }
      s.path(file, 'read');
      notRead('curl with a file:// URL reads a laptop file, so it needs your approval.');
      continue;
    }
    // The raw text decides: no backslash, @, space or control character, and the authority must be exactly a listed
    // host (no user, no port, no trailing dot, lower case), before any URL parser can reinterpret it.
    const authority = /^https:\/\/([^/?#]*)/.exec(u.word)?.[1];
    const clean = authority !== undefined && !/[\\@\s\u0000-\u001f\u007f{}[\]]/.test(u.word);
    if (clean && T.CURL_GITHUB_HOSTS.some((r) => r.test(authority))) {
      const rest = u.word.slice(('https://' + authority).length);
      let parsed = '';
      try {
        parsed = new URL(u.word).pathname;
      } catch {
        parsed = '\0';
      }
      if (parsed === rest && T.githubPathOk(authority, rest)) out.githubHost = true;
      else notRead('curl to GitHub is a read only for a plain repository file or API path (no query, fragment, encoding or dot segment), so this needs your approval.');
      continue;
    }
    let ok = clean && T.CURL_HOSTS.some((r) => r.test(authority));
    if (ok) {
      try {
        const url = new URL(u.word);
        // The API path, decoded and lower-cased (%69nitialization), with runs of / collapsed, both as written and as
        // curl normalises it. A path that cannot be decoded is not a read.
        const raw = u.word.slice(('https://' + authority).length);
        const wheres = [raw, url.pathname + url.search].map((x) => decodeURIComponent(x).toLowerCase().replace(/\/+/g, '/'));
        if (wheres.some((w) => T.CURL_REFUSED_PATHS.some((r) => r.test(w)))) {
          s.refuse(`This VPC API path returns a secret. ${SECRET_CMD}`);
        }
      } catch {
        ok = false;
      }
    }
    if (ok) out.ibmHost = true;
    else notRead('curl to a host that is not an IBM Cloud API host or a public GitHub source host on the read lists needs your approval.');
  }
  if (out.githubHost && wrote) notRead('curl -o with a GitHub URL writes a file, so it needs your approval; a GitHub read goes to the screen.');
}

// ---------------------------------------------------------------------------------------------------------------
// ssh

const REMOTE_HOME = '/remote-home';

function remoteAbs(word: string): string {
  const p = word === '~' || word.startsWith('~/') ? REMOTE_HOME + word.slice(1) : word;
  const abs = path.posix.resolve(REMOTE_HOME, p);
  // /var/run is a link to /run on RHEL, RHCOS and Ubuntu: compare one spelling.
  return abs === '/var/run' || abs.startsWith('/var/run/') ? abs.slice(4) : abs;
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : dir + '/');

function remoteHomes(abs: string): string[] {
  const homes = new Set([REMOTE_HOME, '/root', '/']);
  const m = /^(\/home\/[^/]+|\/var\/home\/[^/]+|\/Users\/[^/]+)(\/|$)/.exec(abs);
  if (m) homes.add(m[1]);
  return [...homes];
}

function remoteSecret(word: string): boolean {
  const readings = [word, ...word.split(/[=@]/).slice(1)].filter((w) => w !== '');
  return readings.some((r) => {
    const abs = remoteAbs(r);
    if (T.SSH_REMOTE_SECRETS.some((re) => re.test(abs))) return true;
    return remoteHomes(abs).some((h) => isSecretPath(abs, h));
  });
}

function remoteHoldsSecrets(word: string): boolean {
  const abs = lower(remoteAbs(word));
  if (abs === '/' || abs === REMOTE_HOME) return true;
  if (/^\/(home|var\/home|users)\/[^/]+$/.test(abs) || abs.split('/').includes('.ssh')) return true;
  // The laptop rule (task 7) for every possible remote home: a folder that is, or sits above, the fixed part of a
  // ~/… secret pattern (~/.config/gh, ~/.aws, ~/.kube, ~/.docker and the rest) holds secrets.
  const asTyped = remoteAbs(word);
  if (remoteHomes(asTyped).some((h) => holdsSecrets(asTyped, h))) return true;
  // Case-insensitive, like the secret regexes.
  const folders = T.SSH_REMOTE_SECRET_FOLDERS.map(lower);
  if ([...folders, ...T.SSH_REMOTE_HOME_ROOTS].some((f) => within(f, abs))) return true;
  return folders.some((f) => within(abs, f));
}

const SECRET_REMOTE = 'A secret file on the remote host (a private key, password file, credentials or history). It cannot be read.';

function isRecursive(name: string, argv: string[]): boolean {
  const r = T.RECURSIVE_COPY[name];
  if (r === undefined) return false;
  if (r.short === undefined && r.long === undefined) return true;
  for (let i = 1; i < argv.length; i++) {
    const w = argv[i];
    if (w === '--') break;
    if (w.startsWith('--')) {
      if ((r.long ?? []).includes(w) || (r.long ?? []).includes(optName(w))) return true;
    } else if (w.startsWith('-') && [...w.slice(1)].some((c) => (r.short ?? '').includes(c))) return true;
    if (w === '-d' && argv[i + 1] === 'recurse') return true;
  }
  return false;
}

// Sorts one stage of the remote command with the remote read table.
function remoteStage(argv: string[], s: Sorter): void {
  const name = base(argv[0]);
  const r = new Sorter(s.ctx, argv);
  if (runsSecretStore(argv) || interpreterReachesSecretStore(argv)) r.refuse(NO_SECRET_STORE);
  else if (T.SHELLS.includes(name)) r.refuse(NO_SHELL);
  else if (T.ENV_COMMANDS.includes(name)) r.refuse(ENVIRONMENT);
  else if (T.WRAPPERS.includes(name)) {
    if (argv.slice(1).some((w) => T.SHELLS.includes(base(w)))) r.refuse(NO_SHELL);
    else r.card(`${name} on the remote host runs another command, so it needs your approval.`);
  } else if (argv[0].includes('/')) r.card('A program given by its path is not on the read list, so it needs your approval.');
  else if (T.TEXT_TOOLS[name] !== undefined) {
    const recursive = isRecursive(name, argv) || name === 'find';
    textTool(name, r, (word, mode) => {
      if (remoteSecret(word)) r.refuse(SECRET_REMOTE);
      else if (recursive && remoteHoldsSecrets(word)) r.refuse(`${name} walks a remote folder that holds secrets. ${SECRET_REMOTE}`);
      else if (mode === 'write') r.card(`${name} writes a file on the remote host, so it needs your approval.`);
    });
  } else if (T.SSH_REMOTE_READS.includes(name)) remoteRead(name, argv, r);
  else r.card(`${name} on the remote host is not on the read list, so it needs your approval.`);
  // Any remote word that names a secret file is refused, whatever the command.
  for (const w of argv.slice(1)) if (!w.startsWith('-') && /[/~]|^\./.test(w) && remoteSecret(w)) r.refuse(SECRET_REMOTE);
  s.refusals.push(...r.refusals.map((x) => `On the remote host: ${x}`));
  s.cards.push(...r.cards.map((x) => `On the remote host: ${x}`));
}

const REMOTE_FILE: (r: Sorter) => FileCheck = (r) => (word) => {
  if (remoteSecret(word)) r.refuse(SECRET_REMOTE);
};

// Remote reads are allow-lists too: any option not listed for the command is a card.
function remoteRead(name: string, argv: string[], r: Sorter): void {
  const args = argv.slice(1);
  if (name === 'ip') {
    const pos: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const w = args[i];
      if (w === '-n' || w === '-netns') {
        i++;
        continue;
      }
      if (w.startsWith('-')) {
        if (!T.IP_FLAGS.includes(w)) r.card(`ip ${w} is not on the read list, so it needs your approval.`);
        continue;
      }
      pos.push(w);
    }
    const ok = T.IP_OBJECTS.includes(pos[0] ?? '') && (pos.length === 1 || T.IP_SHOW.includes(pos[1]));
    if (!ok) r.card(`ip ${pos.join(' ')} is not on the read list, so it needs your approval.`);
    return;
  }
  if (name === 'top') {
    const n1 = args.includes('-n1') || args.some((w, i) => w === '-n' && args[i + 1] === '1');
    const allowed = args.every((w, i) => ['-b', '-n1', '-c', '-w'].includes(w) || w === '-n' || (w === '1' && args[i - 1] === '-n'));
    if (!args.includes('-b') || !n1 || !allowed) r.card('top without exactly -b -n1 never ends on its own; it stops at the 120 s time limit.');
    return;
  }
  const spec = T.REMOTE_TOOLS[name];
  if (name === 'ps') {
    // BSD-style words: only a, u, x, w and f. An e shows each process's environment.
    for (const w of args) {
      if (w.startsWith('-')) continue;
      if (w.includes('e')) r.refuse(`ps ${w} shows each process's environment. ${ENVIRONMENT}`);
      else if (!/^[auxwf]+$/.test(w)) r.card(`ps ${w} is not on the read list, so it needs your approval.`);
    }
  }
  const { positionals } = walkTool(name, r, spec, REMOTE_FILE(r));
  if (name === 'hostname' && positionals.length > 0) r.card('hostname with a name sets the host name, so it needs your approval.');
  if (name === 'systemctl' && positionals[0]?.word !== 'status') {
    r.card(`systemctl ${positionals[0]?.word ?? ''} is not on the read list, so it needs your approval.`);
  }
}

function sshRule(s: Sorter, stageIndex: number, out: { ssh?: SshRun; host?: string }): void {
  const argv = s.argv;
  const options: string[] = [];
  let i = 1;
  let terminated = false;
  const option = (flag: string, value: string | undefined) => {
    if (T.SSH_TUNNEL_FLAGS.includes(flag)) {
      s.refuse(`ssh ${flag}: ssh tunnels and port forwarding are not supported; they open a path between the laptop and other networks.`);
    } else if (T.SSH_SECRET_FLAGS.includes(flag)) {
      s.refuse(`ssh ${flag} forwards your ssh keys or credentials to the remote host (a secret), so it cannot run.`);
    } else if (T.SSH_CARD_FLAGS.includes(flag)) {
      s.card(`ssh option ${flag} needs your approval.`);
    } else if (flag === '-i') {
      if (value === undefined) return;
      const abs = path.posix.resolve(s.ctx.workDir, value === '~' || value.startsWith('~/') ? s.ctx.home + value.slice(1) : value);
      // The key is passed to ssh, which never prints it; it is not read into the output.
      if (!within(abs, path.posix.join(path.posix.resolve(s.ctx.home), '.ssh'))) s.card('ssh option -i with a key outside ~/.ssh needs your approval.');
    } else if (flag === '-o') {
      if (value === undefined) return;
      const key = lower(value.split(/[=\s]/)[0]);
      if (T.SSH_OPTION_SHELL.includes(key)) s.refuse(`${NO_SHELL} (ssh -o ${value.split(/[=\s]/)[0]} runs a command on the laptop.)`);
      else if (T.SSH_OPTION_SECRET.includes(key)) s.refuse(`ssh -o ${key} forwards your ssh keys or credentials to the remote host (a secret), so it cannot run.`);
      else if (T.SSH_OPTION_TUNNEL.includes(key)) s.refuse(`ssh -o ${key}: ssh tunnels and port forwarding are not supported.`);
      else if (key === 'proxyjump') option('-J', value.slice(value.search(/[=\s]/) + 1).trim());
      else if (!T.SSH_OPTION_PLAIN.includes(key)) s.card(`ssh option -o ${key} needs your approval.`);
    } else if (flag === '-F') {
      if (value !== undefined) s.path(value, 'read');
      s.card('ssh option -F: the config file can run commands on the laptop, so it needs your approval.');
    } else if (flag === '-E') {
      if (value !== undefined) s.path(value, 'write');
      s.card('ssh option -E writes a log file, so it needs your approval.');
    } else if (T.SSH_CARD_VALUE_FLAGS.includes(flag)) {
      s.card(`ssh option ${flag} needs your approval.`);
    } else if (flag === '-J') {
      const hops = (value ?? '').split(',');
      if (!hops.every((h) => /^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+(:\d+)?$/.test(h) && !h.startsWith('-'))) {
        s.card('ssh option -J with an unusual jump host needs your approval.');
      }
    } else if (flag === '-l') {
      if (value === undefined || !/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(value)) s.card('ssh option -l with an unusual user name needs your approval.');
    } else if (flag === '-p') {
      if (value === undefined || !/^\d+$/.test(value)) s.card('ssh option -p needs a port number.');
    } else if (!T.SSH_VALUE_FLAGS.includes(flag) && !T.SSH_BOOL_FLAGS.includes(flag)) {
      s.card(`ssh option ${flag} is not on the read list, so it needs your approval.`);
    }
  };
  const takesValue = (f: string) =>
    T.SSH_VALUE_FLAGS.includes(f) || T.SSH_TUNNEL_FLAGS.includes(f) || T.SSH_CARD_VALUE_FLAGS.includes(f) || f === '-i';
  // OpenSSH reads options before the destination and again right after it, so both places are checked.
  const readOptions = () => {
    for (; i < argv.length; i++) {
      const w = argv[i];
      if (w === '--') {
        terminated = true;
        s.handled.add(i);
        i++;
        return;
      }
      if (!w.startsWith('-') || w === '-') return;
      options.push(w);
      s.handled.add(i);
      for (let j = 1; j < w.length; j++) {
        const flag = '-' + w[j];
        if (takesValue(flag)) {
          let value: string | undefined = w.slice(j + 1);
          if (value === '') {
            value = argv[i + 1];
            if (value !== undefined) {
              options.push(value);
              s.handled.add(i + 1);
            }
            i++;
          }
          if (value === undefined) s.card(`ssh option ${flag} needs a value.`);
          option(flag, value);
          break;
        }
        option(flag, undefined);
      }
    }
  };
  readOptions();
  const destination = argv[i];
  if (destination === undefined) {
    s.card('ssh needs a host and a command.');
    return;
  }
  s.handled.add(i);
  i++;
  if (!terminated) readOptions();
  const host = destination.startsWith('ssh://')
    ? destination.slice('ssh://'.length).split('@').pop()!.replace(/:\d+$/, '')
    : destination.split('@').pop()!;
  out.host = host;
  if (!/^[A-Za-z0-9._-]+$|^\[?[0-9A-Fa-f:.]+\]?$/.test(host) || host.startsWith('-')) {
    s.card('ssh to an unusual host name needs your approval.');
  }
  const remoteWords = argv.slice(i);
  for (let k = i; k < argv.length; k++) s.remote.add(k);
  const run: SshRun = { stage: stageIndex, destination, host, options };
  out.ssh = run;
  if (remoteWords.length === 0) {
    s.card('ssh needs a command: with no command it opens an interactive session, which never ends on its own.');
    return;
  }
  // ssh joins the remote words with spaces and the remote shell parses the result, so the app does the same.
  const parsed = parseLine(remoteWords.join(' '));
  if (!parsed.ok) {
    s.refuse(`On the remote host: ${parsed.reason}`);
    return;
  }
  const parts: string[] = [];
  try {
    for (const st of parsed.stages) {
      remoteStage(st.argv, s);
      parts.push([quoteForRemote(st.argv), ...st.redirects.map((r) => remoteRedirect(r, s))].join(' '));
    }
    run.remote = quoteForRemote(['sh', '-c', parts.join(' | ')]);
  } catch (e) {
    s.refuse(`On the remote host: ${(e as Error).message}`);
  }
}

function remoteRedirect(r: Redirect, s: Sorter): string {
  if (r.op === 'merge') return '2>&1';
  if (r.target !== '/dev/null') s.card('On the remote host: the command writes a file, so it needs your approval.');
  if (remoteSecret(r.target)) s.refuse(SECRET_REMOTE);
  return `${r.fd === 2 ? '2' : ''}${r.op} ${quoteForRemote([r.target])}`;
}

// ---------------------------------------------------------------------------------------------------------------
// One stage, one line, a list of lines.

function deletes(stages: Stage[]): boolean {
  return stages.some(
    (st) =>
      st.argv.some((w) => lower(w).split(/[^a-z0-9]+/).some((part) => T.DELETE_WORDS.includes(part))) ||
      (st.argv[0] === 'ibmcloud' && st.argv.some((w) => (T.IBMCLOUD_ALIASES[w] ?? w) === 'is') && st.argv.some((w) => T.IS_DELETE_ALIASES.includes(w))),
  );
}

function wrapperRule(name: string, s: Sorter): void {
  const rest = s.argv.slice(1);
  if (rest.some((w) => T.SHELLS.includes(base(w)))) {
    s.refuse(NO_SHELL);
    return;
  }
  if (rest.some((w) => T.ENV_COMMANDS.includes(base(w)))) {
    s.refuse(ENVIRONMENT);
    return;
  }
  if ((name === 'sudo' || name === 'doas') && rest.some((w) => /^-[a-zA-Z]*[si]/.test(w) || w === '--shell' || w === '--login')) {
    s.refuse(NO_SHELL);
    return;
  }
  s.card(`${name} runs another command, so it needs your approval.`);
}

type StageOut = { targets: Target[]; signInCluster?: string; ssh?: SshRun; curl: boolean; curlGithub?: boolean };

function classifyStage(stage: Stage, index: number, s: Sorter): StageOut {
  const argv = stage.argv;
  const prog = argv[0];
  const name = base(prog);
  const out: StageOut = { targets: [], curl: false };
  const allWordsAsFiles = () => {
    for (let k = 1; k < argv.length; k++) if (!s.handled.has(k) && !s.remote.has(k)) s.path(argv[k], 'write', k);
  };

  if (runsBob(argv)) s.refuse(NO_BOB);
  else if (runsSecretStore(argv) || interpreterReachesSecretStore(argv)) s.refuse(NO_SECRET_STORE);
  else if (T.SHELLS.includes(name)) s.refuse(NO_SHELL);
  else if (T.ENV_COMMANDS.includes(name)) s.refuse(ENVIRONMENT);
  else if (prog.includes('/')) {
    s.path(prog, 'read');
    s.card('A program given by its path is not on the read list, so it needs your approval.');
  } else if (T.WRAPPERS.includes(name)) wrapperRule(name, s);
  else if (name === 'ibmcloud') {
    out.targets.push({ kind: 'account' });
    const o: { signInCluster?: string } = {};
    ibmcloudRule(s, o);
    out.signInCluster = o.signInCluster;
  } else if (name === 'oc' || name === 'kubectl') {
    out.targets.push({ kind: 'cluster' });
    kubeRule(s, name);
  } else if (name === 'virtctl') {
    out.targets.push({ kind: 'cluster' });
    virtctlRule(s);
  } else if (name === 'terraform') {
    out.targets.push({ kind: 'account' });
    terraformRule(s);
  } else if (name === 'ssh') {
    const o: { ssh?: SshRun; host?: string } = {};
    sshRule(s, index, o);
    if (o.host !== undefined) out.targets.push({ kind: 'host', host: o.host });
    out.ssh = o.ssh;
  } else if (name === 'curl') {
    const o = { ibmHost: false, githubHost: false };
    curlRule(s, o);
    out.curl = o.ibmHost;
    out.curlGithub = o.githubHost;
    out.targets.push(o.ibmHost ? { kind: 'account' } : { kind: 'laptop' });
  } else if (name === 'python3') python3Rule(s, stage);
  else if (name === 'ansible' || name === 'ansible-inventory' || name === 'ansible-playbook') {
    s.card(`${name} loads ansible.cfg and inventory templates from the work folder, which can run code on the laptop, so it needs your approval.`);
  } else if (T.TEXT_TOOLS[name] !== undefined) {
    textTool(name, s, (word, mode, k) => {
      s.path(word, mode, k >= 0 ? k : undefined);
    });
  } else s.card(`${name} is not on the read list, so it needs your approval.`);

  if (out.targets.length === 0) out.targets.push({ kind: 'laptop' });

  // Every word that looks like a path is checked, whatever the verdict (spec 6.3, 7.5). For --opt=value the value
  // is what looks like a path; checkPath checks every reading of the word.
  for (let k = 1; k < argv.length; k++) {
    if (s.handled.has(k) || s.remote.has(k)) continue;
    const w = argv[k];
    const eq = w.indexOf('=');
    if (looksLikePath(w) || w.includes('@') || (eq !== -1 && looksLikePath(w.slice(eq + 1)))) s.path(w, 'write', k);
  }
  // A card may write or send any of its words, so every word is a file it writes (bare `.env` or `x.pem` included).
  if (s.kind === 'card') allWordsAsFiles();
  for (const r of stage.redirects) if (r.op !== 'merge') s.path(r.target, 'write');
  // Walking or copying a folder that holds secrets is a secret read (task 7).
  if (isRecursive(name, argv) && s.checks.some((c) => c.holdsSecrets)) {
    s.refuse(`${name} walks or copies a folder that holds secret files, so it cannot run.`);
  }
  return out;
}

const unique = <V>(xs: V[]) => [...new Map(xs.map((x) => [JSON.stringify(x), x])).values()];

export function classify(line: string, ctx: PathContext): Classified {
  const parsed = parseLine(line);
  if (!parsed.ok) {
    return { line, verdict: { kind: 'refused', reason: parsed.reason }, stages: [], checks: [], context: ctx, stageKinds: [], plainChanges: [], unrecognised: [], targets: [], curlAuth: false, ssh: [] };
  }
  const refusals: string[] = [];
  const cards: string[] = [];
  const targets: Target[] = [];
  const ssh: SshRun[] = [];
  const checks: RunCheck[] = [];
  const stageKinds: Array<'read' | 'card' | 'refused'> = [];
  const plainChanges: boolean[] = [];
  const unrecognised: boolean[] = [];
  let signInCluster: string | undefined;
  let curl = false;
  let curlGithub = false;
  parsed.stages.forEach((stage, index) => {
    const s = new Sorter(ctx, stage.argv);
    const out = classifyStage(stage, index, s);
    refusals.push(...s.refusals);
    cards.push(...s.cards);
    checks.push(...s.runChecks.map((c) => ({ stage: index, ...c })));
    stageKinds.push(s.kind);
    plainChanges.push(s.kind === 'card' && s.plainChange && s.cards.length === 1 + s.genericOptionCards);
    unrecognised.push(s.kind === 'card' && s.unrecognised && s.cards.length === 1);
    targets.push(...out.targets);
    if (out.ssh) ssh.push(out.ssh);
    if (out.signInCluster !== undefined) signInCluster = out.signInCluster;
    if (out.curl) curl = true;
    if (out.curlGithub) curlGithub = true;
  });
  if (curl && curlGithub) {
    cards.push('curl with an IBM Cloud host and a GitHub host on one line needs your approval: only the IBM Cloud host may get your token.');
  }
  let verdict: Verdict;
  if (refusals.length > 0) verdict = { kind: 'refused', reason: refusals[0] };
  else if (cards.length > 0) verdict = { kind: 'card', deletes: deletes(parsed.stages), why: [...new Set(cards)].join(' ') };
  else verdict = { kind: 'read' };
  const result: Classified = {
    line,
    verdict,
    stages: parsed.stages,
    checks,
    context: ctx,
    stageKinds,
    plainChanges,
    unrecognised,
    targets: unique(targets),
    curlAuth: verdict.kind === 'read' && curl,
    ssh,
  };
  if (signInCluster !== undefined && verdict.kind === 'read') result.signInCluster = signInCluster;
  return result;
}

// One verdict for a list of lines (spec 6.3): refused if any line is refused, else one card for the whole list if any
// line needs one (it deletes if any line deletes), else read.
export function classifyAll(lines: string[], ctx: PathContext): ClassifiedList {
  const items = lines.map((l) => classify(l, ctx));
  if (items.length === 0) return { verdict: { kind: 'refused', reason: 'No command lines were given.' }, items };
  const refused = items.findIndex((i) => i.verdict.kind === 'refused');
  if (refused !== -1) {
    const v = items[refused].verdict as { reason: string };
    return { verdict: { kind: 'refused', reason: `Line ${refused + 1}: ${v.reason}` }, items };
  }
  const cards = items.filter((i) => i.verdict.kind === 'card');
  if (cards.length > 0) {
    const why = cards.map((c) => (c.verdict as { why: string }).why).join(' ');
    const del = cards.some((c) => c.verdict.kind === 'card' && c.verdict.deletes);
    return { verdict: { kind: 'card', deletes: del, why }, items };
  }
  return { verdict: { kind: 'read' }, items };
}
