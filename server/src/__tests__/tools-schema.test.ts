import { describe, expect, it, vi } from 'vitest';
import { corpusTools } from '../tools/corpus.js';
import { deployTools } from '../tools/deploy.js';
import { readTools, toAnthropicTools, toOpenAITools } from '../tools/registry.js';

/** Keywords Anthropic's strict tool schemas reject; the API answered 400 for maxItems in a live check. */
const REJECTED = ['maxItems', 'minItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'format', '$schema'];
const NON_STRICT = ['search_corpus', 'read_corpus_entry', 'search_ibm_docs'];

describe('tool schemas', () => {
  const tools = [
    ...readTools({ runTidy: vi.fn() as never, runAudit: (async () => ({})) as never }),
    ...corpusTools({} as never),
    ...deployTools({ configured: () => true } as never, { passwordInputs: async () => [] }),
  ];

  it('send no keyword that strict tool schemas reject, to either provider', () => {
    // Enum values are data ("pattern" is an entry type), not schema keywords.
    const dropEnums = (k: string, v: unknown) => (k === 'enum' ? undefined : v);
    for (const schema of [JSON.stringify(toAnthropicTools(tools), dropEnums), JSON.stringify(toOpenAITools(tools), dropEnums)]) {
      for (const k of REJECTED) expect(schema, k).not.toContain(`"${k}"`);
    }
  });

  it('keeps at most 20 strict tools, the audit and tidy tools strict, and the corpus and deployment tools non-strict', () => {
    const list = toAnthropicTools(tools);
    expect(list.filter((t) => t.strict).length).toBeLessThanOrEqual(20);
    for (const n of ['run_account_audit', 'find_tidy_ups']) expect(list.find((t) => t.name === n)?.strict, n).toBe(true);
    for (const n of [...NON_STRICT, 'plan_deployment', 'get_deployment', 'write_design', 'propose_deployment']) expect(list.find((t) => t.name === n)?.strict, n).toBeFalsy();
  });
});
