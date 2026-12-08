// File rules for run_command (plan 8, decision 11; spec 6.2 to 6.4).
//
// checkPath sorts one path word into three outcomes:
//   ok      - inside the conversation's work folder, /dev/null, or a file the user named (named files: reads only);
//   card    - anything else that is not a secret: it needs the user's approval;
//   refused - a secret path, wherever it is, even if named, even inside the work folder.
// The check is lexical. The runner checks again at run time (Task 10) by calling checkPath with the realpath of the
// file and of workDir, home, appHome and the named files, so a symlink cannot move a path to a kinder outcome.
//
// Secret matching is deliberately wider than any file system: it ignores case (macOS file systems do) and compares
// Unicode in NFKC form, so a different normal form or a compatibility look-alike cannot hide a secret. The work
// folder and named-file checks are exact (NFC only), so a different spelling can only make a card, never an ok.

import path from 'node:path';

export type PathContext = {
  workDir: string;
  home: string;
  named: string[];
  // The app's own folder (AA_HOME). Defaults to the folder that holds work/ (workDir is <app>/work/<conversation>),
  // or <home>/.aa when workDir is laid out differently.
  appHome?: string;
};

export type PathOutcome = 'ok' | 'card' | 'refused';
// abs is the file the command opens (for an @ word, the file after the @). paths holds every distinct reading of the
// word; the runner checks the realpath of each one. holdsSecrets is true for a secret path and for a folder that is,
// or holds, the fixed part of a secret pattern (`~`, `/`, `~/.aa`, `~/.ssh`): a recursive command on it reaches
// secrets, so the command table refuses those and may treat a plain listing as a read.
export type PathCheck = {
  outcome: PathOutcome;
  abs: string;
  paths: string[];
  holdsSecrets: boolean;
  reason: string;
};

// The app's own folder. Everything in it is secret except its work folder; it is matched by its own rule (below).
const APP_HOME_PATTERN = '~/.aa/**';

// Glob patterns, matched against the resolved absolute path, ignoring case. `~/` is the user's home, `*` is any text
// within one path segment, `**` is any number of segments (at least one when it ends the pattern).
export const SECRET_PATHS: readonly string[] = [
  // ssh keys and config (public keys are allowed, see SECRET_EXCEPTIONS)
  '~/.ssh/**',
  // the CLIs' own config and token files
  '~/.bluemix/**',
  '~/.ibmcloud/**',
  '~/.kube/**',
  '~/.docker/config.json', // brief entry; covered by the line below
  '~/.docker/**',
  '~/.config/containers/auth.json',
  '~/.terraformrc',
  '~/.terraform.d/credentials.tfrc.json',
  '~/.config/gh/hosts.yml',
  '~/.aws/**',
  '~/.azure/**',
  '~/.config/gcloud/**',
  '~/.gnupg/**',
  '~/Library/Keychains/**',
  '/Library/Keychains/**',
  '~/.claude/**',
  '~/.vault-token',
  '~/.cf/**',
  '~/.oci/**',
  '~/.config/rclone/rclone.conf',
  '~/.s3cfg',
  '~/.boto',
  '~/.config/op/**',
  '~/.password-store/**',
  '~/.local/share/keyrings/**',
  '~/.tsh/**',
  '~/.config/hub',
  '~/.config/glab-cli/**',
  '~/.config/ibmcloud/**',
  // browser profiles: cookies, saved passwords and session tokens
  '~/Library/Application Support/Google/Chrome/**',
  '~/Library/Application Support/Firefox/**',
  '~/Library/Application Support/Microsoft Edge/**',
  '~/Library/Application Support/BraveSoftware/**',
  '~/Library/Application Support/Arc/**',
  '~/.config/BraveSoftware/**',
  '~/.config/microsoft-edge/**',
  '~/.config/chromium/**',
  '~/Library/Cookies/**',
  '~/Library/Safari/**',
  '~/.config/google-chrome/**',
  '~/.mozilla/**',
  // per-conversation CLI homes (~/.aa/sessions/**) and the app's own files; never the work folder (~/.aa/work/**)
  APP_HOME_PATTERN,
  // credential files
  '~/.netrc',
  '~/.npmrc',
  '~/.pypirc',
  '~/.git-credentials',
  '~/.config/git/credentials',
  '~/.pgpass',
  '~/.my.cnf',
  '~/.yarnrc.yml',
  '~/.cargo/credentials*',
  '~/.gem/credentials',
  '~/.m2/settings.xml',
  '~/.gradle/gradle.properties',
  '~/.config/pip/pip.conf',
  '~/.pip/pip.conf',
  // shell history
  '/**/.*_history',
  '~/.zhistory',
  '~/.zsh_sessions/**',
  '~/.local/share/fish/fish_history',
  // process environment
  '/proc/*/environ',
  '/proc/*/task/*/environ',
  // password databases (macOS realpath turns /etc into /private/etc)
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/master.passwd',
  '/private/etc/master.passwd',
  '/private/etc/shadow',
  // anywhere, including the work folder
  '/**/.env*',
  // A key file named like ~/aa.env, as the install page suggests: it holds both IBM Cloud keys (issue 218).
  '/**/*.env',
  '/**/*.pem',
  '/**/*.key',
  '/**/*.p12',
  '/**/*.pfx',
  '/**/*.jks',
  '/**/*.keystore',
  '/**/*.ppk',
  '/**/apikey*.json',
  // terraform state and variables hold resource secrets and often the API key
  '/**/*.tfstate',
  '/**/*.tfstate.backup',
  '/**/*.tfvars',
  '/**/*.tfvars.json',
  // ssh private keys copied anywhere, for example into the work folder
  '/**/id_rsa',
  '/**/id_dsa',
  '/**/id_ecdsa',
  '/**/id_ed25519',
  '/**/id_ecdsa_sk',
  '/**/id_ed25519_sk',
];

const SECRET_EXCEPTIONS: readonly string[] = ['~/.ssh/**/*.pub'];

const REASON = {
  inside: 'Inside the work folder.',
  devNull: 'The empty device /dev/null.',
  named: 'A file you named in this conversation (reading only).',
  readOutside:
    'Outside the work folder and not a file you named, so reading it needs your approval.',
  writeOutside:
    'Outside the work folder, so writing it needs your approval (even to a file you named).',
  control: 'The path holds a control character, so using it needs your approval.',
  holdsSecrets: 'A folder that holds secret files, so using it needs your approval.',
  tooMany:
    'The word has too many =, @ or \\ characters to check every part for a secret, so it cannot be used. Split it into simpler words.',
  secret:
    'A secret file (a private key, .env file, CLI config or token, shell history or process environment). It cannot be read or written, even with approval.',
} as const;

const RANK: Record<PathOutcome, number> = { ok: 0, card: 1, refused: 2 };

const nfc = (s: string) => s.normalize('NFC');
// Wider than any file system: compatibility forms and case are folded on both sides.
const fold = (s: string) => s.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC');
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const resolveAbs = (p: string) => nfc(path.posix.resolve('/', p));

function within(abs: string, dir: string): boolean {
  return abs === dir || abs.startsWith(dir === '/' ? '/' : dir + '/');
}

function globToRegex(pattern: string, home: string): RegExp {
  let src = '^';
  let rest = fold(pattern);
  if (rest.startsWith('~/')) {
    src += escape(fold(home).replace(/\/+$/, '')) + '/';
    rest = rest.slice(2);
  }
  for (let i = 0; i < rest.length; i++) {
    if (rest.startsWith('**/', i)) {
      src += '(?:[^/]*/)*';
      i += 2;
    } else if (rest.startsWith('**', i)) {
      src += '[^/].*';
      i += 1;
    } else if (rest[i] === '*') src += '[^/]*';
    else src += escape(rest[i]);
  }
  return new RegExp(src + '$');
}

type Compiled = { secrets: RegExp[]; exceptions: RegExp[] };
const compiled = new Map<string, Compiled>();

// The regular expressions depend only on home, so they are built once per home.
function compile(home: string): Compiled {
  let c = compiled.get(home);
  if (c === undefined) {
    c = {
      secrets: SECRET_PATHS.filter((p) => p !== APP_HOME_PATTERN).map((p) => globToRegex(p, home)),
      exceptions: SECRET_EXCEPTIONS.map((p) => globToRegex(p, home)),
    };
    compiled.set(home, c);
  }
  return c;
}

// Folders that hold secrets wherever the user keeps them: the IBM Cloud CLI folder when IBMCLOUD_HOME is not the home
// folder (issue 218 review L5). Added once at start; never removed.
const extraRoots = new Set<string>();

/** Makes everything in `dir` secret, as `~/.bluemix/**` is. */
export function addSecretRoot(dir: string): void {
  extraRoots.add(fold(resolveAbs(dir)));
  foldedPrefixes.clear();
}

export function isSecretPath(abs: string, home: string, appHome?: string): boolean {
  const resolved = resolveAbs(abs);
  const folded = fold(resolved);
  for (const r of extraRoots) if (within(folded, r)) return true;
  const h = resolveAbs(home);
  const defaultApp = path.posix.join(h, '.aa');
  const app = appHome === undefined ? defaultApp : resolveAbs(appHome);
  // The work folder is the one part of the app home that is not secret (in any case: on macOS it is the same folder).
  if (!within(folded, fold(path.posix.join(app, 'work')))) {
    for (const a of new Set([defaultApp, app])) {
      if (within(folded, fold(a)) && folded !== fold(a)) return true;
    }
  }
  const { secrets, exceptions } = compile(h);
  if (exceptions.some((r) => r.test(folded))) return false;
  return secrets.some((r) => r.test(folded));
}

// The fixed part of a pattern: its path up to the first segment with a wildcard (`/` for the "anywhere" patterns).
function fixedPrefix(pattern: string, home: string): string {
  const full = pattern.startsWith('~/') ? home + pattern.slice(1) : pattern;
  const segments = full.split('/');
  const cut = segments.findIndex((seg) => seg.includes('*'));
  return resolveAbs(cut === -1 ? full : segments.slice(0, cut).join('/') || '/');
}

const foldedPrefixes = new Map<string, string[]>();

// The folded fixed parts of every secret pattern and of the app home, built once per (home, appHome).
function prefixesFor(h: string, appHome: string | undefined): string[] {
  const key = `${h}\0${appHome ?? ''}`;
  let prefixes = foldedPrefixes.get(key);
  if (prefixes === undefined) {
    const raw = SECRET_PATHS.filter((p) => p !== APP_HOME_PATTERN).map((p) => fixedPrefix(p, h));
    raw.push(path.posix.join(h, '.aa'));
    if (appHome !== undefined) raw.push(resolveAbs(appHome));
    prefixes = [...new Set([...raw.map(fold), ...extraRoots])];
    foldedPrefixes.set(key, prefixes);
  }
  return prefixes;
}

export function holdsSecrets(abs: string, home: string, appHome?: string): boolean {
  if (isSecretPath(abs, home, appHome)) return true;
  const folded = fold(resolveAbs(abs));
  return prefixesFor(resolveAbs(home), appHome).some((p) => within(p, folded));
}

// `~` and `~/…` are expanded to home; `~user` is a literal name, as it is without a shell.
function expand(raw: string, ctx: PathContext): string {
  const p = raw === '~' || raw.startsWith('~/') ? ctx.home + raw.slice(1) : raw;
  return resolveAbs(path.posix.resolve(ctx.workDir, p));
}

// The ways a word could be read: as written; the text after every = and every @ (an --opt=value word, curl's @file,
// a name=@file form), each with any leading run of = and @ removed; and the backslash-as-separator form of each.
// Task 8 also splits --opt=value words; checking them here as well means a missed split cannot hide a secret.
// A word with more than MAX_SPLITS of these characters is not split (checkPath makes it a card), so the work stays
// linear in the length of the word.
const MAX_SPLITS = 32;
const SPLIT = /[=@\\]/g;

export function readings(raw: string): string[] | null {
  if ((raw.match(SPLIT)?.length ?? 0) > MAX_SPLITS) return null;
  const out = new Set<string>([raw]);
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '=' && raw[i] !== '@') continue;
    const rest = raw.slice(i + 1).replace(/^[=@]+/, '');
    if (rest !== '') out.add(rest);
  }
  for (const r of [...out]) if (r.includes('\\')) out.add(r.replace(/\\/g, '/'));
  return [...out];
}

function appHomeOf(ctx: PathContext): string {
  if (ctx.appHome !== undefined) return ctx.appHome;
  const parent = path.posix.dirname(resolveAbs(ctx.workDir));
  return path.posix.basename(parent) === 'work'
    ? path.posix.dirname(parent)
    : path.posix.join(ctx.home, '.aa');
}

type Reading = { outcome: PathOutcome; abs: string; reason: string };

function checkOne(abs: string, ctx: PathContext, mode: 'read' | 'write'): Reading {
  if (isSecretPath(abs, ctx.home, appHomeOf(ctx)))
    return { outcome: 'refused', abs, reason: REASON.secret };
  if (abs === '/dev/null') return { outcome: 'ok', abs, reason: REASON.devNull };
  // /dev/fd/N and /proc/self/fd/N are not named here, so they stay cards: they reach whatever file a descriptor
  // holds, which the lexical check cannot see.
  if (within(abs, resolveAbs(ctx.workDir))) return { outcome: 'ok', abs, reason: REASON.inside };
  if (mode === 'write') return { outcome: 'card', abs, reason: REASON.writeOutside };
  if (ctx.named.some((n) => resolveAbs(n) === abs))
    return { outcome: 'ok', abs, reason: REASON.named };
  return { outcome: 'card', abs, reason: REASON.readOutside };
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function checkPath(raw: string, ctx: PathContext, mode: 'read' | 'write'): PathCheck {
  const split = readings(raw);
  const words = split ?? [raw];
  const paths = [...new Set(words.map((w) => expand(w, ctx)))];
  // The outcome is the strictest of all readings. abs is the reading that decided it, preferring the one after an @.
  const checks = paths.map((p) => checkOne(p, ctx, mode));
  const preferred =
    raw.length > 1 && raw.startsWith('@') ? [...checks.slice(1), checks[0]] : checks;
  let result = preferred[0];
  for (const c of preferred) if (RANK[c.outcome] > RANK[result.outcome]) result = c;
  const holds = paths.some((p) => holdsSecrets(p, ctx.home, appHomeOf(ctx)));
  if (holds && result.outcome !== 'refused') {
    return {
      outcome: 'card',
      abs: result.abs,
      paths,
      holdsSecrets: true,
      reason: REASON.holdsSecrets,
    };
  }
  if (split === null && result.outcome !== 'refused') {
    // Not every part could be checked for a secret, so it is refused (a card could let a secret be read).
    return { outcome: 'refused', abs: result.abs, paths, holdsSecrets: holds, reason: REASON.tooMany };
  }
  if (result.outcome === 'ok' && CONTROL.test(raw)) {
    return { outcome: 'card', abs: result.abs, paths, holdsSecrets: holds, reason: REASON.control };
  }
  return { ...result, paths, holdsSecrets: holds };
}

const LEAD = /^[([{<"'`]+/;
const TRAIL = /[)\]}>"'`.,;:!?]+$/;
const QUOTED = /(^|[\s([{<:=])(["'`])([^\n]*?)\2(?=$|[\s)\]}>.,;:!?])/g;
const isCandidate = (s: string) => s.startsWith('/') || s.startsWith('~/');

// Paths in the user's own messages that are absolute or start with `~/`, are files, and are not secret, in the order
// they appear. A path with spaces must be quoted ("…", '…' or `…`). `isFile` must return true only for an existing
// regular file, never a folder: a named folder would make a recursive read of everything under it a read.
export function namedFilesFrom(
  userMessages: string[],
  home: string,
  isFile: (p: string) => boolean,
  appHome?: string,
): string[] {
  const found: string[] = [];
  const consider = (variants: string[]) => {
    for (const v of variants) {
      if (!isCandidate(v)) continue;
      const abs = resolveAbs(v.startsWith('~/') ? home + v.slice(1) : v);
      if (abs === '/' || abs === resolveAbs(home)) continue;
      if (isSecretPath(abs, home, appHome)) return;
      if (isFile(abs)) {
        if (!found.includes(abs)) found.push(abs);
        return;
      }
    }
  };
  for (const message of userMessages) {
    const spans: { at: number; variants: string[] }[] = [];
    const rest = message.replace(
      QUOTED,
      (whole: string, before: string, _q: string, inner: string, at: number) => {
        if (!isCandidate(inner)) return whole;
        spans.push({ at: at + before.length, variants: [inner] });
        return before + ' '.repeat(whole.length - before.length);
      },
    );
    for (const m of rest.matchAll(/\S+/g)) {
      const lead = m[0].replace(LEAD, '');
      spans.push({ at: m.index, variants: [lead.replace(TRAIL, ''), lead] });
    }
    for (const s of spans.sort((a, b) => a.at - b.at)) consider(s.variants);
  }
  return found;
}

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export function looksLikePath(word: string): boolean {
  if (URL_SCHEME.test(word)) return false;
  if (/^(\/|~|\.\/|\.\.\/)/.test(word)) return true;
  if (word.startsWith('@')) return looksLikePath(word.slice(1));
  return word.split(/[\\/]/).includes('..');
}
