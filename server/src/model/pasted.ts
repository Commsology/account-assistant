import { CREDENTIAL_WORD, KEY_RULES } from '../keyGuard.js';
import { foldForNames, foldMarks, mixedScriptPair } from './lookalike.js';
import { exactForms, isSecretRef, keySecret, looseSecret, PLAIN_WORD, scanValueEnd } from '../command/output.js';

export const PASTED_REFUSAL = 'That looks like a key; the app does not take secrets in chat.';

// A credential word counts for a 44-character run when it is on the run's line or within this many characters before it.
const LABEL_REACH = 100;
const MIN_VALUE = 8;
const PROFILE_ID = /^Profile-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Heads only: a value is read to its real end by scanValueEnd, with no cap, so a long value cannot be cut short. The space
// runs have no bound either: a head starts only at the start of a word, so each run is read once.
const PAIR_HEAD = /(?<![A-Za-z0-9_])["']?([A-Za-z_][A-Za-z0-9_.-]{0,63})["']?[ \t]*([:=])[ \t]*/g;
const PAIR_STOP = /[^\s,;&"'<>)}\]]*/y;
const FROM_LITERAL_HEAD = /--from-literal=["']?([A-Za-z_][A-Za-z0-9_.-]{0,63})=/g;
const LITERAL_STOP = /[^\s&;,"'<>)]*/y;
const URL_HEAD = /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{1,256}:/gi;
const URL_STOP = /[^\s@/]*/y;
const SECRET_KIND = /^[ \t]*kind[ \t]*:[ \t]*["']?Secret["']?[ \t]*$/m;
// A base64 value right at a head, quoted or bare: read only as far as base64 characters run, so it never reads past
// another head.
const BASE64_AT = /(?:"[A-Za-z0-9+/_-]{16,}={0,2}"|'[A-Za-z0-9+/_-]{16,}={0,2}'|[A-Za-z0-9+/_-]{16,}={0,2}(?![^\s,;&"'<>)}\]]))/y;

const SPACE = /\s/;

/**
 * The value from `a` to `b` of the message looks like a credential, not prose or a placeholder: 8 or more characters, no
 * spaces, not a plain word. It is judged in place, without copying it, and the cheap tests come first, so a long value
 * that starts like a placeholder costs nothing.
 */
function credentialShaped(message: string, a: number, b: number): boolean {
  while (a < b && SPACE.test(message[a])) a++;
  while (b > a && SPACE.test(message[b - 1])) b--;
  const q = message[a];
  if (b - a >= 2 && (q === '"' || q === "'") && message[b - 1] === q) {
    a++;
    b--;
  }
  if (b - a < MIN_VALUE || '$<[{*'.includes(message[a])) return false;
  let same = true;
  for (let i = a + 1; i < b && same; i++) same = message[i] === message[a];
  if (same) return false;
  // Only a quoted value can hold a space; an unquoted one ends at the first.
  if (q === '"' || q === "'") for (let i = a; i < b; i++) if (SPACE.test(message[i])) return false;
  if (b - a <= 15 && PLAIN_WORD.test(message.slice(a, b))) return false;
  return !isSecretRef(message.slice(a, Math.min(b, a + 512)));
}

/**
 * Each head, and a reader for its value. A value is read only when the caller asks (for a secret name). The scan always
 * goes on from the end of the head unless the caller skips the value, so a head inside another value
 * (`msg='connecting password=v'`, `a=x--from-literal=password=v`, `password=$x;password=v`) is still seen. An unquoted
 * value ends where its run of value characters ends, so a later head inside the same run reuses that end instead of
 * reading the run again: each character is read once by the head pattern and once by the value reader, and the whole
 * check stays linear.
 */
function* heads(message: string, head: RegExp, stop: RegExp): Generator<{ groups: string[]; read: () => { start: number; end: number }; skip: (end: number) => void }> {
  let runStart = -1;
  let runEnd = -1;
  head.lastIndex = 0;
  for (let m = head.exec(message); m !== null; m = head.exec(message)) {
    const start = m.index + m[0].length;
    const resume = head.lastIndex;
    yield {
      groups: m.slice(1),
      read: () => {
        let end: number;
        const quoted = message[start] === '"' || message[start] === "'";
        if (!quoted && start >= runStart && start <= runEnd) end = runEnd;
        else {
          end = scanValueEnd(message, start, stop);
          if (!quoted) [runStart, runEnd] = [start, end];
        }
        head.lastIndex = resume;
        return { start, end };
      },
      skip: (end: number) => {
        head.lastIndex = Math.max(end, start);
      },
    };
  }
}

/** A secret-named key with a credential-shaped value, or a password in a URL. */
function secretValue(message: string): boolean {
  const asSecret = SECRET_KIND.test(message);
  for (const { groups, read } of heads(message, FROM_LITERAL_HEAD, LITERAL_STOP)) if (looseSecret(groups[0])) {
    const { start, end } = read();
    if (credentialShaped(message, start, end)) return true;
  }
  for (const { read, skip } of heads(message, URL_HEAD, URL_STOP)) {
    const { start, end } = read();
    if (message[end] === '@' && credentialShaped(message, start, end)) return true;
    skip(end);
  }
  for (const { groups: [name, sep], read } of heads(message, PAIR_HEAD, PAIR_STOP)) {
    if (sep === '=' ? looseSecret(name) : keySecret(name)) {
      const { start, end } = read();
      if (credentialShaped(message, start, end)) return true;
      continue;
    }
    // A Kubernetes Secret keeps every value under data: as base64, whatever its key is called.
    BASE64_AT.lastIndex = PAIR_HEAD.lastIndex;
    if (asSecret && sep === ':' && BASE64_AT.test(message)) return true;
  }
  return false;
}

/**
 * The name of the first rule the message breaks, `exact` when it holds one of the user's own key values (raw, URL-encoded
 * or base64), `secret_value` for a credential-shaped value under a secret-named key, else null. A JWT counts only next to a
 * credential word anywhere in the message. A 44-character run counts only with one on its line or just before it, so a CRN,
 * a profile ID or a hash passes. The match itself is never returned.
 */
export function pastedSecret(message: string, exact: readonly string[]): string | null {
  if (exactForms([...exact]).some((f) => f.length >= 16 && message.includes(f))) return 'exact';
  if (exact.some((v) => v.length >= MIN_VALUE && message.includes(v))) return 'exact';
  const anyWord = CREDENTIAL_WORD.test(message);
  for (const { rule, pattern, needsCredentialWord } of KEY_RULES) {
    const re = new RegExp(pattern.source, 'g');
    if (rule === 'ibm_api_key') {
      for (const m of message.matchAll(re)) {
        if (PROFILE_ID.test(m[0])) continue;
        const at = m.index ?? 0;
        const start = message.lastIndexOf('\n', at - 1) + 1;
        const nl = message.indexOf('\n', at);
        const line = message.slice(start, nl === -1 ? undefined : nl);
        if (CREDENTIAL_WORD.test(line) || CREDENTIAL_WORD.test(message.slice(Math.max(0, at - LABEL_REACH), at))) return rule;
      }
    } else if ((!needsCredentialWord || anyWord) && re.test(message)) return rule;
  }
  if (secretValue(message)) return 'secret_value';
  // A look-alike secret name: full-width, accented, zero-width-split, Cyrillic or Greek letters, or a name mixing scripts.
  if (!/[^\x00-\x7F]/.test(message)) return null;
  const folded = foldForNames(message);
  return (folded !== message && secretValue(folded)) || mixedScriptPair(foldMarks(message)) ? 'secret_value' : null;
}
