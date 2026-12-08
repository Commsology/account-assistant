/**
 * A key name such as api_key, db_password or my-token, then its value. The name is the whole run of word characters and hyphens
 * (it starts where the run starts, and the lookahead checks it holds one of the words), so the pattern takes linear time even on
 * a very long run: no other start inside the run is tried, and the name cannot be cut short and tried again.
 */
const KEY_NAME_VALUE = /((?<![\w-])(?=[\w-]*?(?:api[_-]?key|apikey|_key|pass|secret|token|authorization|credential))[\w-]+(?![\w-])["']?\s*[:=]\s*)["']?[^\s"',}]+["']?/gi;

/** Removes anything that looks like a key, token or password from text that is stored. Free-form failure text is never logged. */
export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, '[redacted]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(KEY_NAME_VALUE, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]')
    .replace(/[A-Za-z0-9+/]{32,}={0,2}/g, '[redacted]');
}

/**
 * How much text past the cut is read before keys are removed. A pattern above must see the whole start of a secret that begins
 * before the cut: at most 40 characters for the longest fixed-length pattern (a run of 40 token characters), about 40 for a
 * "-----BEGIN RSA PRIVATE KEY-----" header, and a key name with its separator. 200 characters covers all of them with room to spare.
 */
const CUT_MARGIN = 200;

/** A character that cannot be part of a key or token value in any pattern above. */
const VALUE_END = /[\s"',}]/;

/**
 * Removes keys from text and cuts it to at most max characters, in time that does not grow with the text's length.
 * Only max + CUT_MARGIN characters are read. When the text was longer, the read part ends at the last character that cannot be
 * inside a value, so it never ends in a piece of a key too short to be recognised: removing keys shortens the text, and that
 * piece could otherwise move inside the cut.
 */
export function redactAndCut(text: string, max: number): string {
  let part = text;
  if (text.length > max + CUT_MARGIN) {
    part = text.slice(0, max + CUT_MARGIN);
    let end = part.length;
    while (end > 0 && !VALUE_END.test(part[end - 1])) end--;
    part = part.slice(0, end);
  }
  return redactSecrets(part).slice(0, max);
}
