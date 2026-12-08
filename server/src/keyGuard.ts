/**
 * Looks for key-like text in a serialised log line and removes it. Used by the logger before a line is written
 * anywhere, so a key never leaves the process. The patterns are the ones in spec 2.7.
 */

export type KeyRule = 'anthropic' | 'openrouter' | 'ibm_api_key' | 'bob' | 'jwt' | 'github' | 'gitlab' | 'private_key_block' | 'unknown';

export const CREDENTIAL_WORD = /token|key|secret|password|authorization|bearer/i;

export type KeyRuleSpec = Readonly<{ rule: Exclude<KeyRule, 'unknown'>; pattern: RegExp; needsCredentialWord?: boolean }>;

const RULE_LIST: KeyRuleSpec[] = [
  // The whole block, so no key material stays in a log line; an unterminated block runs to the end of the text.
  {
    rule: 'private_key_block',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$(?![\s\S]))/g,
  },
  { rule: 'anthropic', pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { rule: 'openrouter', pattern: /sk-or-[A-Za-z0-9_-]{20,}/g },
  { rule: 'bob', pattern: /[a-z]{3}_[A-Za-z0-9_-]{140,}/g },
  { rule: 'ibm_api_key', pattern: /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{44}(?![A-Za-z0-9_-])/g },
  { rule: 'github', pattern: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})(?![A-Za-z0-9_])/g },
  { rule: 'gitlab', pattern: /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}/g },
  { rule: 'jwt', pattern: /eyJ[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+){0,2}/g, needsCredentialWord: true },
];

/** The key-like-text rules. The output check (command/output.ts) reads them too; it never calls .test() on them. */
export const KEY_RULES: readonly KeyRuleSpec[] = Object.freeze(RULE_LIST.map((r) => Object.freeze({ ...r })));

function collectStrings(value: unknown, into: string[]): void {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, into);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.push(k);
      collectStrings(v, into);
    }
  }
}

function redactValue(value: unknown, apply: (text: string) => string): unknown {
  if (typeof value === 'string') return apply(value);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, apply));
  if (value !== null && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) copy[apply(k)] = redactValue(v, apply);
    return copy;
  }
  return value;
}

/**
 * A copy of the log entry with every key-like string replaced by `[redacted]`, and which rules matched. The rules run on the
 * real string values (and property names), not on the JSON text, so a JSON escape such as \n cannot hide a key's edge.
 * The entry is first round-tripped through JSON, so what is checked is exactly what would be written.
 * The returned entry is always that checked copy (redacted or not), so what is written is what was checked.
 */
export function redactEntry(entry: Record<string, unknown>): { entry: Record<string, unknown>; rules: KeyRule[] } {
  const plain = JSON.parse(JSON.stringify(entry)) as Record<string, unknown>;
  const strings: string[] = [];
  collectStrings(plain, strings);
  const hasCredentialWord = strings.some((t) => CREDENTIAL_WORD.test(t));
  const rules: KeyRule[] = [];
  const active = KEY_RULES.filter((r) => !r.needsCredentialWord || hasCredentialWord);
  const apply = (text: string): string => {
    let t = text;
    for (const { rule, pattern } of active) {
      const next = t.replace(pattern, '[redacted]');
      if (next !== t) {
        if (!rules.includes(rule)) rules.push(rule);
        t = next;
      }
    }
    return t;
  };
  const redacted = redactValue(plain, apply) as Record<string, unknown>;
  return { entry: rules.length === 0 ? plain : redacted, rules };
}
