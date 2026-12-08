import { foldForNames, foldMarks } from '../model/lookalike.js';
import { pastedSecret } from '../model/pasted.js';

/** Input names that look like they hold a secret. Case does not matter; camelCase names match too. */
export const SECRET_INPUT = /pass|secret|token|api_?key|private_?key|credential|hmac|pwd/i;

/** Shown in place of a value that was not kept. */
export const HIDDEN_INPUT = '[held]';
export const REMOVED_INPUT = '[removed]';

const ASSIGNED = /(?:pass|secret|token|api_?key|private_?key|credential|hmac|pwd)\w*["']?[ \t]*[:=][ \t]*["']?[^\s"']/i;
/** True when text holds a credential-shaped value, or an assignment to a secret-named key (even a short value), after folding. */
export function textHoldsSecret(s: string): boolean {
  // pastedSecret folds look-alikes itself and tests for mixed scripts on text whose scripts are not yet mapped.
  const t = foldMarks(s);
  return pastedSecret(t, []) !== null || ASSIGNED.test(foldForNames(t));
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The placeholder for a key or name that is itself a credential. */
export const SECRET_KEY = '<secret-looking key>';

/** A key or name that is safe to show in a path: never one that holds credential-shaped text. */
const safeKey = (k: string): string => (NON_ASCII.test(k) ? '<non-ASCII name>' : k.length > 64 || textHoldsSecret(k) ? SECRET_KEY : k);
const join = (path: string, k: string): string => (path === '' ? safeKey(k) : `${path}.${safeKey(k)}`);

/**
 * The path of the first secret in a value, at any depth, or null. A secret is an object key or a `{name, value}` pair
 * name that matches SECRET_INPUT or is itself a credential, or a text that holds a credential. The path never holds
 * credential-shaped text, and the value itself is never returned.
 */
export function secretPath(v: unknown, path: string, skipNames: (p: string) => boolean = () => false): string | null {
  if (typeof v === 'string') return textHoldsSecret(v) ? path : null;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const hit = secretPath(v[i], `${path}[${i}]`, skipNames);
      if (hit) return hit;
    }
    return null;
  }
  if (isObj(v)) {
    if (typeof v.name === 'string' && 'value' in v && (textHoldsSecret(v.name) || (secretName(v.name) && !skipNames(path)))) return join(path, v.name);
    for (const [k, x] of Object.entries(v)) {
      if (NON_ASCII.test(k) || textHoldsSecret(k) || (secretName(k) && !skipNames(path))) return join(path, k);
      const hit = secretPath(x, join(path, k), skipNames);
      if (hit) return hit;
    }
  }
  return null;
}

/** The only thing allowed to stand in for a secret value: one plain reference. Any other expression may hide a literal. */
const PURE_REFERENCE = /^\$\{(var|local|data|module)\.[A-Za-z0-9_.[\]-]+\}$/;

const NON_ASCII = /[^\x00-\x7F]/;
const secretName = (k: string): boolean => SECRET_INPUT.test(k.normalize('NFKC'));

/**
 * Like secretPath, for the JSON of custom Terraform. A variable may be NAMED like a secret (no default, no value). A default
 * for it, any literal (text, number, true/false, at any depth) under a secret-named key elsewhere, or any text that holds a
 * credential is a secret. Under a secret-named key only null, empty text and one plain reference (${var.x}) are allowed.
 * A non-ASCII key is refused, so a look-alike of a secret name cannot slip past the name check.
 */
export function terraformSecretPath(v: unknown, path: string): string | null {
  return tfScan(v, path, 'files', false, false);
}

/**
 * Where a value sits in the Terraform: `files` is the object of file names, `file` one file's content, `declarations` the
 * `variable` block at the top of a file, and `other` anywhere else. Only `declarations` gives `variable` its meaning, so a key
 * called variable inside locals, a module, an output or a provider is an ordinary key.
 */
type Place = 'files' | 'file' | 'declarations' | 'other';

function tfScan(v: unknown, path: string, place: Place, secretVariable: boolean, held: boolean): string | null {
  if (typeof v === 'string') {
    if (textHoldsSecret(v)) return path;
    return held && v !== '' && !PURE_REFERENCE.test(v) ? path : null;
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const hit = tfScan(v[i], `${path}[${i}]`, place, secretVariable, held);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return held ? path : null;
  if (!isObj(v)) return null;
  for (const [k, x] of Object.entries(v)) {
    if (NON_ASCII.test(k) || textHoldsSecret(k)) return join(path, k);
    const here = join(path, k);
    if (secretVariable && k === 'default' && x !== null && x !== undefined && x !== '') return here;
    const named = secretName(k);
    let child: Place = 'other';
    if (place === 'files') child = 'file';
    else if (place === 'file' && k === 'variable') child = 'declarations';
    // variable.<name>: a secret-looking name is only a declaration, and gets no default. Anything but a block under it is a value.
    const declaration = place === 'declarations' && named && isObj(x);
    const hit = tfScan(x, here, child, declaration, held || (named && !declaration));
    if (hit) return hit;
  }
  return null;
}

/** The refusal text for the first secret in a plan's inputs, or null. Names the path only. */
export function secretRefusal(inputs: Record<string, unknown>): string | null {
  for (const [k, v] of Object.entries(inputs)) {
    const path = k === 'terraform' ? terraformSecretPath(v, 'terraform') : textHoldsSecret(k) || NON_ASCII.test(k) || secretName(k) ? safeKey(k) : secretPath(v, safeKey(k));
    if (path) return `The input ${path} looks like a secret. The app does not take or store secrets, so give it no secret value; set it in the IBM Cloud console or in IBM Cloud Projects instead.`;
  }
  return null;
}

/** A copy of a tool input that is safe to record, show or log: secret-named fields, credential keys and credential text are replaced. */
export function maskInput(v: unknown, depth = 0): unknown {
  if (depth > 20) return REMOVED_INPUT;
  if (typeof v === 'string') return textHoldsSecret(v) ? REMOVED_INPUT : v;
  if (Array.isArray(v)) return v.map((x) => maskInput(x, depth + 1));
  if (isObj(v)) {
    const pairHeld = typeof v.name === 'string' && (secretName(v.name) || NON_ASCII.test(v.name) || textHoldsSecret(v.name));
    let n = 0;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => {
      const odd = NON_ASCII.test(k);
      const keyHeld = odd || textHoldsSecret(k);
      const key = odd ? `<non-ASCII name${++n > 1 ? ` ${n}` : ''}>` : keyHeld ? `<redacted-key-${++n}>` : k;
      if (keyHeld || secretName(k) || (pairHeld && k === 'value')) return [key, HIDDEN_INPUT];
      if (k === 'name' && typeof x === 'string' && (textHoldsSecret(x) || NON_ASCII.test(x))) return [k, NON_ASCII.test(x) ? '<non-ASCII name>' : SECRET_KEY];
      return [key, maskInput(x, depth + 1)];
    }));
  }
  return v;
}
