/** The rule for adding a typed tool is in docs/typed-tools.md. This file checks it. */
export type ToolKind = 'reads' | 'counts' | 'proposes';

export type RegisterEntry = {
  name: string;
  kind: ToolKind;
  /** True when the tool can change the account. Only a proposes tool may: it goes through the card path. */
  changes_account: boolean;
  /** core: part of the backbone. tested: added because a test failed after a skill rule was tried. unrecorded: the test id was not found. */
  justification: 'core' | 'tested' | 'unrecorded';
  test_id?: string;
  skill_rule?: string;
  justified_by: string;
  /** The skills and corpus entries that explain the tool (spec 4.5). Checked against the real ones; at most three in all. */
  links?: { skills: string[]; corpus: string[] };
};

export type RuleLimits = { offeredAtOnce: number };

/** Anthropic allows 20 strict tools per request; the check fails above it. */
export const LIMITS: RuleLimits = { offeredAtOnce: 20 };

/** Past this many tools offered at once, load tools on demand before adding more. Reported, not a failure. */
export const SOFT_LIMIT = 15;

export type RuleReport = { failures: string[]; unrecorded: string[] };

const KINDS = new Set<string>(['reads', 'counts', 'proposes']);

export function checkToolRule(tools: string[], register: RegisterEntry[], limits: RuleLimits): RuleReport {
  const failures: string[] = [];
  const unrecorded: string[] = [];
  const entries = new Map(register.map((e) => [e.name, e]));
  const offered = new Set(tools);

  for (const name of tools) if (!entries.has(name)) failures.push(`${name} has no register entry`);
  for (const name of entries.keys()) if (!offered.has(name)) failures.push(`${name} is in the register but not offered`);
  if (offered.size > limits.offeredAtOnce) failures.push(`${offered.size} tools are offered at once; the limit is ${limits.offeredAtOnce}`);

  for (const e of register) {
    if (!KINDS.has(e.kind)) failures.push(`${e.name} has kind ${e.kind}; a tool reads, counts or proposes`);
    else if (e.changes_account && e.kind !== 'proposes') failures.push(`${e.name} changes the account but is not kind proposes, so it does not go through the card path`);
    if (!e.justified_by.trim()) failures.push(`${e.name} has no justified_by text`);
    if (e.justification === 'tested') {
      if (!e.test_id?.trim()) failures.push(`${e.name} has no test id`);
      if (!e.skill_rule?.trim()) failures.push(`${e.name} has no skill rule that was tried first`);
    }
    if (e.justification === 'unrecorded') unrecorded.push(e.name);
  }
  return { failures, unrecorded };
}
