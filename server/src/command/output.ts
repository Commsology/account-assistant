// The output check (plan 8, decision 16; spec 6.4). Every command's output passes through checkOutput before the
// model or the screen sees it. It is the backstop for the secrets the command table cannot foresee.
//
// 1. Clean: ANSI escape codes and control characters go, so a colour code cannot split a key past the patterns.
// 2. Field removal. JSON is parsed and walked. Anything else (YAML, .env, INI, text, and JSON cut off by the runner's
//    size limit) gets line rules: a `key: value` or `KEY=value` line, plus every line indented under it (block
//    scalars, nested maps, lists), plus a JSON line inside text. Removed values show as REMOVED.
//    - Keys match whole names, compared without case and separators (limits review R7): `userData` is `user_data`,
//      but `secret_group_id`, `token_type` and `next_page_token` are kept.
//    - The name side of a name/value pair, the key of a `KEY=value` line, an upper-case environment-style key and the
//      last part of a dotted key match more loosely (ends with a secret word), because those names are free-form:
//      `DB_PASSWORD`, `AWS_SECRET_ACCESS_KEY`, `spring.datasource.password`.
// 3. Exact values: the user's own keys, raw, URL-encoded and base64 (standard and URL-safe, at any byte offset).
// 4. Patterns: private key blocks, Authorization headers, URLs with a user and password, inline key/value pairs
//    (`"key": v`, `key=v`, `key: v`), `--password value` flags, then the log rules in keyGuard.ts. The 44-character IBM key rule needs a credential word on the same line
//    (limits review R8); a JWT is replaced with no credential word, because in output it is nearly always a credential.
// Nothing here throws to the caller. A JSON walk that fails falls back to the line rules; anything after that which
// fails returns FAILED, never the raw output. `removed` holds field and rule names only, never values.

import { CREDENTIAL_WORD, KEY_RULES } from '../keyGuard.js';
import { foldMapped, mixedScriptAt, SEPARATORS } from '../model/lookalike.js';

export const REMOVED = '[removed: may hold a secret]';
const REDACTED = '[redacted]';
const FAILED = '[removed: the output check failed, so the output is not shown]';

export const SECRET_FIELDS: ReadonlySet<string> = new Set([
  'credentials', 'password', 'passwd', 'passphrase', 'admin_pass', 'admin_password', 'apikey', 'api_key', 'secret',
  'secret_key', 'secret_access_key', 'private_key', 'private_key_pem', 'ssh_private_key', 'token', 'access_token',
  'refresh_token', 'iam_token', 'user_data', 'cloud_init', 'cloud-init', 'kubeconfig', 'payload', 'hmac_keys',
  'connection_string', 'connection_strings',
]);

// Other whole names that hold the same things: KubeVirt cloud-init, kubeconfig, Kubernetes Secrets, OAuth clients,
// HTTP headers and registry auth.
const EXTRA_FIELDS = [
  'userDataBase64', 'client-key-data', 'stringData', 'client_secret', 'authorization', 'auth', 'auth_token', 'id-token',
  'session_token', 'x-auth-token', 'x-api-key', 'cookie', 'set-cookie', 'secret_data', 'identitytoken', 'registrytoken',
];

const norm = (name: string): string => name.toLowerCase().replace(/[-_.\s]/g, '');
const WHOLE = new Set([...SECRET_FIELDS, ...EXTRA_FIELDS].map(norm));
const LOOSE_ENDS = [
  'password', 'passwd', 'passphrase', 'pwd', 'secret', 'token', 'apikey', 'accesskey', 'privatekey', 'secretkey',
  'clientkey', 'signingkey', 'masterkey', 'sessionkey', 'authkey', 'accountkey', 'credential', 'credentials',
  'signature', 'userdata', 'kubeconfig', 'connectionstring',
];
const LOOSE_SAFE_ENDS = ['pagetoken', 'nexttoken', 'continuationtoken'];

const wholeSecret = (name: string): boolean => WHOLE.has(norm(name));

// Words no metadata name holds, so they match anywhere in a name, in any case or style: `db_password`, `dbPassword`,
// `ssh_private_key_b64`, `admin-passphrase-2`. `token`, `secret` and `key` stay whole-name for lower-case names (R7).
const STRONG_WORDS = ['password', 'passwd', 'passphrase', 'apikey', 'secretkey', 'accesskey', 'privatekey'];
// A name that only describes or points to a secret (R7): its last word says what kind of fact it holds (`password_policy`,
// `apikey_id`, `password_last_changed`, `min_password_length`, `privateKeySecretRef`, `private_key_path`), or its first word
// makes it a yes/no (`has_private_key_set`). A name that ends in a strong word is always a secret.
const METADATA_LAST = new Set([
  'policy', 'policies', 'type', 'id', 'ids', 'at', 'count', 'length', 'required', 'enabled', 'expiry', 'expires',
  'expiration', 'reset', 'changed', 'updated', 'created', 'days', 'status', 'name', 'description', 'set', 'ref', 'refs',
  'reference', 'path', 'file', 'apikeys',
]);
const METADATA_FIRST = new Set(['is', 'has']);
const nameWords = (name: string): string[] =>
  name.split(/[-_.\s]+|(?<=[a-z0-9])(?=[A-Z])/).filter((w) => w !== '').map((w) => w.toLowerCase());
function strongSecret(name: string): boolean {
  const n = norm(name);
  if (!STRONG_WORDS.some((w) => n.includes(w))) return false;
  if (STRONG_WORDS.some((w) => n.endsWith(w))) return true;
  const words = nameWords(name);
  return !(METADATA_LAST.has(words[words.length - 1] ?? '') || METADATA_FIRST.has(words[0] ?? ''));
}

export function looseSecret(name: string): boolean {
  const n = norm(name);
  if (WHOLE.has(n) || strongSecret(name)) return true;
  if (LOOSE_SAFE_ENDS.some((e) => n.endsWith(e))) return false;
  return LOOSE_ENDS.some((e) => n.endsWith(e));
}

// A key's name decides whether its value goes. Whole names by default (R7: `secret_group_id`, `token_type` are kept);
// environment-style names (`DB_PASSWORD`, `API_TOKEN`) and the last part of dotted names (`spring.datasource.password`)
// are free-form, so they use the looser match.
const ENV_STYLE = /^[A-Z][A-Z0-9_]*$/;
export function keySecret(name: string): boolean {
  if (wholeSecret(name) || strongSecret(name)) return true;
  if (ENV_STYLE.test(name)) return looseSecret(name);
  const dot = name.lastIndexOf('.');
  return dot >= 0 && dot < name.length - 1 && looseSecret(name.slice(dot + 1));
}

// `oc describe` shows an env var taken from a Secret as a reference, not a value. It is kept, so the agent can say
// which Secret and key it uses.
const SECRET_REF_TEXT = String.raw`<set to the key '[^'\n<>]*' (?:in secret|of config map) '[^'\n<>]*'>`;
const SECRET_REF = new RegExp(`^${SECRET_REF_TEXT}(?:[ \t]+Optional: (?:true|false))?$`);
export const isSecretRef = (value: string): boolean => SECRET_REF.test(value.trim());

// A `secret` map is kept only when it has the shape of a Kubernetes volume or projected source that names a Secret:
// `secretName` (or `name` with `items`, never both), `defaultMode`, `optional`, and `items` entries of `key`, `path`,
// `mode` only. Each field must hold what Kubernetes allows there: modes are integers, `optional` is a boolean, names
// are lower-case DNS-1123 names, and keys and paths are short file names with no UUID or long run that could be a
// token. Anything else is removed whole.
const isMode = (x: unknown): boolean => (typeof x === 'number' && Number.isInteger(x)) || (typeof x === 'string' && /^\d{1,4}$/.test(x));
const isBool = (x: unknown): boolean => typeof x === 'boolean' || x === 'true' || x === 'false';
// A token, not a name: a UUID, a hex run of 16 or more, or a run of 16 or more letters and digits that mixes both.
const looksRandom = (x: string): boolean =>
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(x) ||
  /[0-9a-f]{16,}/i.test(x) ||
  (x.match(/[A-Za-z0-9]{16,}/g) ?? []).some((run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run));
const isK8sName = (x: unknown): boolean =>
  typeof x === 'string' && /^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$/.test(x) && !looksRandom(x);
const isFileName = (x: unknown): boolean =>
  typeof x === 'string' && /^[-._A-Za-z0-9/]{1,64}$/.test(x) && !/[A-Za-z0-9]{20,}/.test(x) && !looksRandom(x);
const REF_TOP: Record<string, (x: unknown) => boolean> = { secretName: isK8sName, name: isK8sName, defaultMode: isMode, optional: isBool };
const REF_ITEM: Record<string, (x: unknown) => boolean> = { key: isFileName, path: isFileName, mode: isMode };
const isPlainObject = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
function refShape(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  for (const [k, x] of Object.entries(v)) {
    if (k === 'items') {
      if (!Array.isArray(x)) return false;
      if (!x.every((it) => isPlainObject(it) && Object.entries(it).every(([ik, ix]) => Object.hasOwn(REF_ITEM, ik) && REF_ITEM[ik](ix)))) return false;
    } else if (!Object.hasOwn(REF_TOP, k) || !REF_TOP[k](x)) return false;
  }
  if ('secretName' in v) return !('name' in v);
  return 'name' in v && Array.isArray(v.items);
}
const isSecretRefMap = (k: string, v: unknown): boolean => norm(k) === 'secret' && refShape(v);

class Ctx {
  readonly removed = new Set<string>();
  constructor(readonly exact: string[]) {}
  /** Records a field name. A name taken from the output is recorded only if it cannot itself be a value. */
  field(name: string): void {
    const plain =
      /^[A-Za-z0-9_.-]{1,64}$/.test(name) &&
      keyRules(name, new Set(), '') === name &&
      !this.exact.some((form) => name.includes(form));
    this.removed.add(plain ? name : 'field');
  }
}

// ---------- 1. Clean ----------

function clean(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?/g, '') // OSC (window titles, links)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') // CSI (colours, cursor)
    .replace(/\u009b[0-?]*[ -/]*[@-~]/g, '') // 8-bit CSI
    .replace(/\u001b[@-_]/g, '') // other two-character escapes
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

// ---------- 2a. JSON ----------

const MAX_DEPTH = 500;

const hasContent = (v: unknown): boolean =>
  v !== null &&
  v !== undefined &&
  typeof v !== 'boolean' &&
  v !== '' &&
  !(Array.isArray(v) && v.length === 0) &&
  !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);

function walk(v: unknown, ctx: Ctx, depth: number, field: string): unknown {
  if (depth > MAX_DEPTH) throw new Error('too deep');
  if (typeof v === 'string') return checkString(v, ctx, depth, field);
  if (Array.isArray(v)) return v.map((x) => walk(x, ctx, depth + 1, field));
  if (v === null || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  const secretKind = o.kind === 'Secret';
  // A name/value pair (env lists, Code Engine, Schematics, Terraform outputs): the value goes when the name looks
  // secret, or the pair says it is a literal, secure or sensitive.
  const pairName = typeof o.name === 'string' ? o.name : typeof o.key === 'string' ? o.key : undefined;
  const secretPair =
    'value' in o &&
    (o.type === 'literal' || o.secure === true || o.sensitive === true || (pairName !== undefined && looseSecret(pairName)));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(o)) {
    if (hasContent(val) && ((keySecret(k) && !isSecretRefMap(k, val)) || (secretKind && (k === 'data' || k === 'stringData')))) {
      out[k] = REMOVED;
      ctx.field(k);
    } else if (k === 'value' && secretPair && hasContent(val)) {
      out[k] = REMOVED;
      ctx.field(pairName ?? k);
    } else {
      out[k] = walk(val, ctx, depth + 1, k);
    }
  }
  for (const [valuesKey, markerKey] of TF_SENSITIVE) {
    if (valuesKey in out && markerKey in o) out[valuesKey] = maskSensitive(out[valuesKey], o[markerKey], ctx, valuesKey, 0);
  }
  return out;
}

// terraform show -json marks sensitive values in a sibling map of the same shape, with `true` at each sensitive leaf
// (or `true` for the whole value): `values`/`sensitive_values` in state, `before`/`after` with `*_sensitive` in a plan.
const TF_SENSITIVE = [
  ['values', 'sensitive_values'],
  ['before', 'before_sensitive'],
  ['after', 'after_sensitive'],
] as const;

function maskSensitive(v: unknown, marker: unknown, ctx: Ctx, field: string, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error('too deep');
  if (marker === true) {
    if (!hasContent(v)) return v;
    ctx.field(field);
    return REMOVED;
  }
  if (Array.isArray(marker) && Array.isArray(v)) return v.map((x, i) => maskSensitive(x, marker[i], ctx, field, depth + 1));
  if (marker !== null && typeof marker === 'object' && v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const m = marker as Record<string, unknown>;
    const copy = { ...(v as Record<string, unknown>) };
    for (const k of Object.keys(copy)) if (k in m) copy[k] = maskSensitive(copy[k], m[k], ctx, k, depth + 1);
    return copy;
  }
  return v;
}

function parseJson(text: string): unknown {
  const t = text.trim();
  if (!((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))) return undefined;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return undefined;
  }
}

/** A string inside JSON: JSON inside it is walked; anything else gets the text rules, with the field name as context. */
function checkString(s: string, ctx: Ctx, depth: number, field: string): string {
  const inner = parseJson(s);
  if (inner !== undefined) {
    try {
      return JSON.stringify(walk(inner, ctx, depth + 1, field));
    } catch {
      // fall through to the text rules
    }
  }
  return patterns(exactPass(lineRules(s, ctx), ctx), ctx, field);
}

// ---------- 2b. Line rules ----------

const KEY_LINE = /^([ \t]*(?:-[ \t]+)?)(export[ \t]+)?(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\3([ \t]*)([:=])([ \t]*)(.*)$/;
// [ \t] rather than \s: with the m flag, \s would run across lines and make the search quadratic.
const SECRET_KIND = /^[ \t]*(?:-[ \t]+)?["']?kind["']?[ \t]*:[ \t]*["']?Secret["']?,?[ \t]*$/m;
const TRIVIAL = new Set(['', '""', "''", 'null', '~', 'true', 'false', '[]', '{}']);
const indentOf = (line: string): number => line.length - line.trimStart().length;
const isBlank = (line: string): boolean => line.trim() === '';
const unquote = (s: string): string => s.trim().replace(/,$/, '').replace(/^(["'])(.*)\1$/, '$2');

function lineRules(text: string, ctx: Ctx): string {
  if (!/[:=]/.test(text)) return text;
  const lines = text.split('\n');
  const secretKind = SECRET_KIND.test(text);
  const out: string[] = [];
  // The current list item or JSON object, for name/value pairs written one field per line.
  let pair: { col: number; name: string; secret: boolean } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const json = parseJson(line);
    if (json !== undefined) {
      try {
        out.push(line.slice(0, indentOf(line)) + JSON.stringify(walk(json, ctx, 0, '')));
        continue;
      } catch {
        // fall through to the line rules
      }
    }
    const m = KEY_LINE.exec(line);
    if (pair && !isBlank(line) && (indentOf(line) < pair.col || (m !== null && m[1].includes('-')))) pair = null;
    if (!m) {
      out.push(line);
      continue;
    }
    const [, lead, exp = '', q, key, sp1, sep, sp2, value] = m;
    const col = lead.length + exp.length;
    const v = unquote(value);
    if (key === 'name' && sep === ':') pair = { col, name: v, secret: looseSecret(v) };
    else if (
      sep === ':' &&
      ((key === 'type' && v === 'literal') || ((key === 'secure' || key === 'sensitive') && v === 'true'))
    ) {
      if (pair && pair.col === col) pair.secret = true;
      else pair = { col, name: 'value', secret: true };
    }
    const pairValue = pair !== null && pair.secret && key === 'value' && col === pair.col;
    const secret =
      pairValue ||
      (sep === '='
        ? looseSecret(key)
        : (keySecret(key) && !isSecretRef(value) && !(norm(key) === 'secret' && refBlock(lines, i, col))) ||
          (secretKind && (key === 'data' || key === 'stringData')));
    if (!secret) {
      out.push(line);
      continue;
    }

    // The block under the key: deeper lines (and blank lines between them).
    let j = i + 1;
    while (j < lines.length && (isBlank(lines[j]) || indentOf(lines[j]) > col)) j++;
    // YAML allows a list at the key's own indent: `key:` then `- a`.
    if (value.trim() === '') {
      while (j < lines.length && indentOf(lines[j]) === col && /^\s*-(\s|$)/.test(lines[j])) {
        j++;
        while (j < lines.length && (isBlank(lines[j]) || indentOf(lines[j]) > col)) j++;
      }
    }
    while (j > i + 1 && isBlank(lines[j - 1])) j--;
    const v2 = value.trim().replace(/,$/, '');
    if (TRIVIAL.has(v2) && j === i + 1) {
      out.push(line);
      continue;
    }
    let comma = value.trim().endsWith(',');
    if ((v2 === '{' || v2 === '[') && j < lines.length && /^\s*[}\]],?\s*$/.test(lines[j]) && indentOf(lines[j]) <= col) {
      comma = lines[j].trim().endsWith(',');
      j++;
    }
    const shown = q === '"' && sep === ':' ? `"${REMOVED}"${comma ? ',' : ''}` : REMOVED;
    out.push(`${lead}${exp}${q}${key}${q}${sp1}${sep}${sp2 || (sep === ':' ? ' ' : '')}${shown}`);
    ctx.field(pairValue && pair ? pair.name : key);
    i = j - 1;
  }
  return out.join('\n');
}

/** The YAML block under a `secret:` line has the shape refShape keeps (a pod volume's secretName and items). */
function refBlock(lines: string[], i: number, col: number): boolean {
  if (lines[i].replace(/^[^:]*:/, '').trim() !== '') return false;
  const obj: Record<string, unknown> = {};
  let items: Record<string, unknown>[] | null = null;
  let top = -1;
  for (let j = i + 1; j < lines.length && (isBlank(lines[j]) || indentOf(lines[j]) > col); j++) {
    if (isBlank(lines[j])) continue;
    const m = KEY_LINE.exec(lines[j]);
    if (!m || m[6] !== ':') return false;
    const [, lead, , , key, , , , value] = m;
    const v = unquote(value);
    if (top === -1) top = indentOf(lines[j]);
    if (lead.includes('-')) {
      if (!items) return false;
      items.push({ [key]: v });
    } else if (indentOf(lines[j]) === top) {
      if (key in obj) return false;
      if (key === 'items') {
        if (v !== '') return false;
        items = [];
        obj.items = items;
      } else {
        items = null;
        obj[key] = v;
      }
    } else {
      const last = items?.[items.length - 1];
      if (!last || key in last) return false;
      last[key] = v;
    }
  }
  return refShape(obj);
}

// ---------- 3. Exact values ----------

const MIN_EXACT = 8;

export function exactForms(exact: string[]): string[] {
  const forms = new Set<string>();
  for (const v of exact) {
    if (typeof v !== 'string' || v.length < MIN_EXACT) continue;
    forms.add(v);
    forms.add(encodeURIComponent(v));
    const bytes = Buffer.from(v);
    for (const enc of ['base64', 'base64url'] as const) {
      forms.add(bytes.toString(enc));
      // Inside a longer base64 value (`user:key`), the key starts at one of three byte offsets. For each, keep only
      // the characters that depend on the key's bytes alone.
      for (const [off, skip] of [[0, 0], [1, 2], [2, 3]] as const) {
        const buf = Buffer.concat([Buffer.alloc(off), bytes]);
        const core = buf.toString(enc).slice(skip, Math.floor(buf.length / 3) * 4);
        if (core.length >= MIN_EXACT) forms.add(core);
      }
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

// Characters that can sit inside a value without being seen: the replacement character from invalid UTF-8, control
// characters (including line breaks), zero-width and format characters, and the escapes JSON writes for them.
const NOISE = String.raw`(?:[�\u0000-\u001f\u007f-\u009f­؜᠎​-‏ -‮⁠-⁯﻿]|\\[nrtbf]|\\u[0-9a-fA-F]{4})*`;
const tolerantCache = new Map<string, RegExp>();

// The same value with any run of NOISE between its characters (Task 10 review 4). The value's own characters are
// matched literally, so one stray byte, line break or zero-width character inside a key cannot hide it.
function tolerant(form: string): RegExp {
  let re = tolerantCache.get(form);
  if (re === undefined) {
    const chars = Array.from(form).map((ch) => ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
    re = new RegExp(chars.join(NOISE), 'g');
    if (tolerantCache.size > 256) tolerantCache.clear();
    tolerantCache.set(form, re);
  }
  return re;
}

function exactPass(text: string, ctx: Ctx): string {
  let t = text;
  for (const form of ctx.exact) {
    if (t.includes(form)) {
      t = t.split(form).join(REDACTED);
      ctx.removed.add('exact');
    }
    const next = t.replace(tolerant(form), REDACTED);
    if (next !== t) {
      t = next;
      ctx.removed.add('exact');
    }
  }
  return t;
}

// ---------- 4. Patterns ----------

function replaceRule(text: string, re: RegExp, rule: string, ctx: Ctx | Set<string>, to: string): string {
  const next = text.replace(re, to);
  if (next !== text) (ctx instanceof Ctx ? ctx.removed : ctx).add(rule);
  return next;
}

const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$(?![\s\S]))/g;
const AUTH_HEADER = /\b(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/=-]{6,})/gi;
// After Bearer or Basic, anything is taken for a credential except prose: a few words, a plain word of at most 15
// letters (a lower-case token that short is let through, a known limit), or an auth parameter (`realm="iam"`).
const AUTH_PROSE = new Set(['authentication', 'authorization', 'auth', 'token', 'scheme', 'realm']);
export const PLAIN_WORD = /^(?:[a-z]{1,15}|[A-Z][a-z]{0,14})$/;
const AUTH_PARAM = /^(?:realm|scope|error|error_description|error_uri|charset)=/i;
const isAuthProse = (word: string): boolean => AUTH_PROSE.has(word.toLowerCase()) || PLAIN_WORD.test(word) || AUTH_PARAM.test(word);
// A user and password run to the last `@` (a password can hold `@` and `/`), capped so a long line stays linear.
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{1,20}:\/\/)(?:[^\s/?#"'<>:@]*:[^\s"'<>]{0,256}@|[^\s/@"'<>]+@)/gi;
// `password: value` in the middle of a line (logs, YAML flow maps, curl -H). The value is quoted, or runs to a space,
// `,` or `}`. A closing quote or bracket at its end is kept only when it matches the opener right before the key
// (`-H 'X-Auth-Token: v'`, `(password: v)`); one inside the value is part of it (`abc)def`).
const INLINE_COLON = new RegExp(
  `(?<=([\\s{,|'"(\\[]))([A-Za-z_][A-Za-z0-9_.-]{0,63})(:[ \\t]+)(${SECRET_REF_TEXT}|"[^"\\n]*"|'[^'\\n]*'|[^\\s,}]+)`,
  'g',
);
const CLOSER: Record<string, string> = { '(': ')', '[': ']', "'": "'", '"': '"' };
// An Authorization header's value is a scheme and then a credential, so it runs to the end of the line or the quote.
const INLINE_AUTH = /(?<=[\s{,|'"(\[])((?:proxy-)?authorization)(:[ \t]+)([^\n"'\\]+)/gi;
// `--password value` with a space: only password, key and token flags, never a flag that names a resource
// (`--registry-secret`). Help text placeholders (`value`, `<TOKEN>`) and a next flag are kept.
const SPACE_FLAG = /(?<=^|[ \t])(--[A-Za-z][A-Za-z0-9-]{0,63})([ \t]+)([^\s]+)/gm;
const FLAG_ENDS = ['password', 'passwd', 'passphrase', 'apikey', 'token', 'clientsecret', 'secretkey'];
// `value`, and the Go/cobra help types (`--apikey string`).
const PLACEHOLDERS = new Set(['value', 'string', 'strings', 'int', 'bool', 'duration']);
const isPlaceholder = (v: string): boolean => v.startsWith('-') || PLACEHOLDERS.has(v.toLowerCase()) || /^[<[{].*[>\]}]$/.test(v);
const QUOTED_KEY = /(\\?)"([A-Za-z0-9_.-]{1,64})\1"[ \t]*:[ \t]*/g;
const EQ_HEAD = /(?<=^|[\s?&;:,"'(-])([A-Za-z_][A-Za-z0-9_.-]{0,63})=/gm;
const EQ_VALUE = /"[^"\n]*"|'[^'\n]*'|[^\s&;,"'<>)]+/y;
const EQ_STOP = /[^\s&;,"'<>)]*/y;
// The IBM key rule for output: also not part of a longer base64 run, such as an SSH public key (`+` or `/` on either
// side, `=` padding after). `=` before is allowed, for `--apikey=<key>`.
const IBM_KEY_OUTPUT = /(?<![A-Za-z0-9_+/-])[A-Za-z0-9_-]{44}(?![A-Za-z0-9_+/=-])/g;

/**
 * Where the value that starts at `start` ends. A quoted value runs to its closing quote, or to the end of the line when
 * there is none (fail closed). Any other value runs while `stop` (a sticky pattern for the characters that may be in it)
 * matches. There is no length cap, and each call reads the value once, so a very long value is removed whole.
 */
export function scanValueEnd(text: string, start: number, stop: RegExp): number {
  const q = text[start];
  if (q === '"' || q === "'") {
    // The closing quote first, then a line break only inside the value, so no call scans past the value it reads.
    const close = text.indexOf(q, start + 1);
    if (close !== -1 && !text.slice(start, close).includes('\n')) return close + 1;
    const nl = text.indexOf('\n', start);
    return nl === -1 ? text.length : nl;
  }
  stop.lastIndex = start;
  stop.exec(text);
  return stop.lastIndex;
}

// `--from-literal=KEY=value` (kubectl, oc): the name before the second `=` decides, which EQ_HEAD cannot see.
const FROM_LITERAL_HEAD = /(--from-literal=["']?)([A-Za-z_][A-Za-z0-9_.-]{0,63})=/g;
const LITERAL_STOP = /[^\s&;,"'<>)]*/y;

function fromLiteral(text: string, ctx: Ctx): string {
  let out = '';
  let last = 0;
  FROM_LITERAL_HEAD.lastIndex = 0;
  for (let m = FROM_LITERAL_HEAD.exec(text); m !== null; m = FROM_LITERAL_HEAD.exec(text)) {
    // The value under a name that is not secret is never read: the scan goes on from the end of the head, so a head inside
    // that value (`--from-literal=a='x --from-literal=password=v`, `a=x--from-literal=password=v`) is seen. Each head
    // moves the scan past itself, and only a removed value is read, once, so this stays linear.
    if (!looseSecret(m[2])) continue;
    const start = m.index + m[0].length;
    const marker = markerAt(text, start, LITERAL_STOP);
    if (marker > 0) {
      FROM_LITERAL_HEAD.lastIndex = start + marker;
      continue;
    }
    const end = scanValueEnd(text, start, LITERAL_STOP);
    FROM_LITERAL_HEAD.lastIndex = Math.max(end, start);
    ctx.field(m[2]);
    out += `${text.slice(last, m.index)}${m[1]}${m[2]}=${REMOVED}`;
    last = end;
  }
  return out + text.slice(last);
}

/**
 * `KEY=value` pairs. The value under a name that is not secret is never read: the scan goes on from the end of the head,
 * so a pair inside a quoted log message (`msg='connecting password=v'`) or inside another value is still seen. Only a
 * removed value is read, once, so this stays linear.
 */
function eqPairs(text: string, ctx: Ctx): string {
  let out = '';
  let last = 0;
  EQ_HEAD.lastIndex = 0;
  for (let m = EQ_HEAD.exec(text); m !== null; m = EQ_HEAD.exec(text)) {
    const name = m[1];
    if (!looseSecret(name)) continue;
    const start = m.index + m[0].length;
    const marker = markerAt(text, start, EQ_STOP);
    if (marker > 0) {
      EQ_HEAD.lastIndex = start + marker;
      continue;
    }
    EQ_VALUE.lastIndex = start;
    const v = EQ_VALUE.exec(text);
    if (v === null) continue;
    EQ_HEAD.lastIndex = start + v[0].length;
    ctx.field(name);
    out += `${text.slice(last, m.index)}${name}=${REMOVED}`;
    last = start + v[0].length;
  }
  return out + text.slice(last);
}

// The whole marker this check writes, and nothing after it but the end of the value: only then is a value already removed.
const MARKERS = [REMOVED, REDACTED, `"${REMOVED}"`, `'${REMOVED}'`, `"${REDACTED}"`];
function markerAt(text: string, start: number, stop: RegExp): number {
  for (const m of MARKERS) {
    if (!text.startsWith(m, start)) continue;
    stop.lastIndex = start + m.length;
    stop.exec(text);
    if (stop.lastIndex === start + m.length) return m.length;
  }
  return 0;
}

const alreadyRemoved = (v: string): boolean => /^["']?\[(?:removed|redacted)/.test(v);

/** `"secret_key": <value>` anywhere in a line: JSON cut off on one line, or JSON inside a log line. */
function quotedPairs(text: string, ctx: Ctx): string {
  const parts: string[] = [];
  let last = 0;
  QUOTED_KEY.lastIndex = 0;
  for (let m = QUOTED_KEY.exec(text); m !== null; m = QUOTED_KEY.exec(text)) {
    const [whole, esc, name] = m;
    const start = m.index + whole.length;
    if (!keySecret(name) || start < last) continue;
    const end = esc ? escapedStringEnd(text, start) : valueEnd(text, start);
    const value = text.slice(start, end);
    if (end <= start || alreadyRemoved(value) || TRIVIAL.has(value.trim()) || refMapText(name, value)) continue;
    parts.push(text.slice(last, start), esc ? `\\"${REMOVED}\\"` : `"${REMOVED}"`);
    last = end;
    QUOTED_KEY.lastIndex = end;
    ctx.field(name);
  }
  if (last === 0) return text;
  parts.push(text.slice(last));
  return parts.join('');
}

/** A whole `secret` object in the text that only names a Kubernetes Secret (cut-off text stays removed). */
function refMapText(name: string, value: string): boolean {
  if (norm(name) !== 'secret' || !value.startsWith('{')) return false;
  return isSecretRefMap(name, parseJson(value));
}

function escapedStringEnd(text: string, start: number): number {
  if (!text.startsWith('\\"', start)) return start;
  const close = text.indexOf('\\"', start + 2);
  return close === -1 ? text.length : close + 2;
}

/** The end of the JSON value at start: a string, a balanced object or array (or the end of the text), or a scalar. */
function valueEnd(text: string, start: number): number {
  const c = text[start];
  if (c === '"') {
    let i = start + 1;
    while (i < text.length && text[i] !== '"' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
    return Math.min(text[i] === '"' ? i + 1 : i, text.length);
  }
  if (c === '{' || c === '[') {
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return text.length;
  }
  let i = start;
  while (i < text.length && !',}]\n'.includes(text[i])) i++;
  return i;
}

// Copies, so this module never shares lastIndex state with the logger.
const LOG_RULES = KEY_RULES.map(({ rule, pattern }) => ({ rule, pattern: new RegExp(pattern.source, 'g') }));

/** The log rules. The 44-character IBM key rule runs only on lines with a credential word (context is the field). */
function keyRules(text: string, removed: Set<string>, context: string): string {
  let t = text;
  for (const { rule, pattern } of LOG_RULES) {
    if (rule === 'ibm_api_key') {
      const lines = t.split('\n');
      let changed = false;
      for (let i = 0; i < lines.length; i++) {
        if (!CREDENTIAL_WORD.test(i === 0 ? `${context} ${lines[i]}` : lines[i])) continue;
        const next = lines[i].replace(IBM_KEY_OUTPUT, REDACTED);
        if (next !== lines[i]) {
          lines[i] = next;
          changed = true;
        }
      }
      if (changed) {
        t = lines.join('\n');
        removed.add(rule);
      }
    } else {
      t = replaceRule(t, pattern, rule, removed, REDACTED);
    }
  }
  return t;
}

function patterns(text: string, ctx: Ctx, context = ''): string {
  let t = text;
  t = replaceRule(t, PEM, 'private_key_block', ctx, REDACTED);
  t = t.replace(AUTH_HEADER, (all, word: string, space: string, token: string) => {
    if (isAuthProse(token)) return all;
    ctx.removed.add('authorization_header');
    return `${word}${space}${REDACTED}`;
  });
  t = replaceRule(t, URL_USERINFO, 'url_userinfo', ctx, `$1${REDACTED}@`);
  t = quotedPairs(t, ctx);
  t = fromLiteral(t, ctx);
  t = eqPairs(t, ctx);
  t = t.replace(INLINE_AUTH, (all, name: string, sep: string, value: string) => {
    if (alreadyRemoved(value) || TRIVIAL.has(value.trim())) return all;
    ctx.field(name);
    return `${name}${sep}${REMOVED}`;
  });
  t = t.replace(INLINE_COLON, (all, opener: string, name: string, sep: string, raw: string) => {
    const close = CLOSER[opener];
    const quoted = /^["']/.test(raw);
    let tail = '';
    if (close && !quoted && raw.length > 1 && raw.endsWith(close)) tail = raw.endsWith(`\\${close}`) ? `\\${close}` : close;
    const value = raw.slice(0, raw.length - tail.length);
    if (!keySecret(name) || alreadyRemoved(value) || TRIVIAL.has(value) || isSecretRef(value)) return all;
    ctx.field(name);
    return `${name}${sep}${REMOVED}${tail}`;
  });
  t = t.replace(SPACE_FLAG, (all, flag: string, space: string, value: string) => {
    if (!FLAG_ENDS.some((e) => norm(flag).endsWith(e)) || isPlaceholder(value) || alreadyRemoved(value)) return all;
    ctx.field(flag.replace(/^-+/, ''));
    return `${flag}${space}${REDACTED}`;
  });
  return keyRules(t, ctx.removed, context);
}

// ---------- The two entry points ----------

/**
 * The output check. When the checked text holds non-ASCII characters, a folded copy (full-width, accented,
 * zero-width-split, Cyrillic or Greek letters, and every NFKC form of `:` and `=`) is checked as a whole, so a name/value
 * pair or a block across lines keeps its context. Each line that check changed is found by comparing the copy's lines with
 * the check's lines, and its place is mapped back to the original: the original line keeps what came before the change
 * and loses the rest (all of it when no separator comes first), and the lines the check dropped under it go too. A name
 * that mixes Latin with another script loses its value the same way. The returned text is always built from the original
 * characters; the folded copy is never shown.
 */
export function checkOutput(text: string, exact: string[]): { text: string; removed: string[] } {
  const forms = exactForms(exact);
  const plain = checkOnce(text, forms);
  if (!/[^\x00-\x7F]/.test(plain.text)) return plain;
  try {
    return lookAlikes(plain.text, plain.removed, forms);
  } catch {
    return { text: FAILED, removed: [...plain.removed, 'output_check_failed'] };
  }
}

function lookAlikes(src: string, removedBefore: string[], forms: string[]): { text: string; removed: string[] } {
  const removed = new Set(removedBefore);
  const lines = src.split('\n');
  const starts: number[] = [];
  for (let i = 0, at = 0; i < lines.length; at += lines[i].length + 1, i++) starts.push(at);
  // Per original line: where its value starts to go (an offset in the line), or DROP for a line that goes whole.
  const cut = new Map<number, number>();
  const DROP = -1;
  const mark = (i: number, at: number) => {
    const was = cut.get(i);
    if (was === undefined || (was !== DROP && at < was)) cut.set(i, at);
  };

  const { text: folded, at } = foldMapped(src);
  if (folded !== src) {
    const again = checkOnce(folded, forms);
    if (again.removed.length > 0) {
      for (const r of again.removed) removed.add(r);
      const f = folded.split('\n');
      const r = again.text.split('\n');
      const fStarts: number[] = [];
      for (let i = 0, a = 0; i < f.length; a += f[i].length + 1, i++) fStarts.push(a);
      let j = 0;
      for (let i = 0; i < f.length; i++) {
        if (j < r.length && f[i] === r[j]) {
          j++;
          continue;
        }
        const line = f[i];
        const got = r[j] ?? '';
        let p = 0;
        while (p < line.length && p < got.length && line[p] === got[p]) p++;
        mark(i, at[fStarts[i] + p] - starts[i]);
        j++;
        // The block the check dropped under this line: deeper or blank lines, and a closing bracket at its own indent.
        const col = indentOf(line);
        let k = i + 1;
        while (k < f.length && (j >= r.length || f[k] !== r[j]) && (isBlank(f[k]) || indentOf(f[k]) > col)) k++;
        if (k < f.length && (j >= r.length || f[k] !== r[j]) && /[{[]\s*$/.test(line) && /^\s*[}\]],?\s*$/.test(f[k]) && indentOf(f[k]) === col) k++;
        for (let d = i + 1; d < k; d++) cut.set(d, DROP);
        i = k - 1;
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (!/[^\x00-\x7F]/.test(lines[i])) continue;
    const name = mixedScriptAt(lines[i]);
    if (name < 0) continue;
    removed.add('look_alike_name');
    let s = name;
    while (s < lines[i].length && !SEPARATORS.has(lines[i][s])) s++;
    mark(i, s + 1);
  }
  if (cut.size === 0) return { text: src, removed: [...removed] };
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const c = cut.get(i);
    if (c === undefined) out.push(lines[i]);
    else if (c !== DROP) out.push(maskFrom(lines[i], Math.max(0, Math.min(c, lines[i].length))));
  }
  return { text: out.join('\n'), removed: [...removed] };
}

/** The line up to `at`, then the marker. With no separator before `at`, the whole line goes. A quoted value keeps its quotes and comma. */
function maskFrom(line: string, at: number): string {
  const head = line.slice(0, at);
  if (![...head].some((ch) => SEPARATORS.has(ch))) return `${line.slice(0, indentOf(line))}${REMOVED}`;
  const rest = line.slice(at);
  const comma = /[,\uff0c]\s*$/.test(rest) ? ',' : '';
  if (/["\uff02]$/.test(head)) return `${head}${REMOVED}"${comma}`;
  // Cut right after the separator: keep one space, and the quotes when the value was quoted.
  const lead = SEPARATORS.has(head[head.length - 1]) && /^[ \t\u3000]/.test(rest) ? ' ' : '';
  return /^[ \t\u3000]*["\uff02]/.test(rest) ? `${head}${lead}"${REMOVED}"${comma}` : `${head}${lead}${REMOVED}${comma}`;
}

function checkOnce(text: string, forms: string[]): { text: string; removed: string[] } {
  const ctx = new Ctx(forms);
  try {
    const cleaned = clean(text);
    let body: string | undefined;
    const json = parseJson(cleaned);
    if (json !== undefined) {
      try {
        body = JSON.stringify(walk(json, ctx, 0, ''), null, 2);
      } catch {
        body = undefined;
      }
    }
    if (body === undefined) body = lineRules(cleaned, ctx);
    body = patterns(exactPass(body, ctx), ctx);
    return { text: body, removed: [...ctx.removed] };
  } catch {
    return { text: FAILED, removed: [...ctx.removed, 'output_check_failed'] };
  }
}

/** Cuts text for the model, with a note of how much was left out. Never splits a surrogate pair. */
export function capForModel(text: string, max = 60_000): string {
  if (text.length <= max) return text;
  let cut = max;
  const code = text.charCodeAt(cut - 1);
  if (cut > 0 && code >= 0xd800 && code <= 0xdbff) cut--;
  return `${text.slice(0, cut)}\n[cut: ${text.length - cut} more characters not shown]`;
}

/** Free text bound for a stored record: the output check, so a secret value in a command line or a reason is not kept. */
export const maskForRecord = (text: string, exact: string[]): string => checkOutput(text, exact).text;
