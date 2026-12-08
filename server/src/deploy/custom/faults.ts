import type { Fixer } from './fix.js';

/**
 * Faults for tests of a running server, read once at start. All are ignored unless AA_TEST_FAULTS=1. With it on, a fault fires only for a
 * deployment whose name starts with a fault prefix, so one server runs every acceptance check:
 * - `aafault-503-`: the first apply ends with a temporary (503) failure.
 * - `aafault-fail-`: the first apply ends with a failure that is not temporary, and the model fixer then offers Terraform with one
 *   extra connection resource (a third connection), which the app must refuse: the Terraform check allows only one connection resource.
 * Any other name has no fault.
 */
export const FAULT_PREFIX_503 = 'aafault-503-';
export const FAULT_PREFIX_FAIL = 'aafault-fail-';

export type Faults = {
  /** The error text for a deployment's first finished apply, once; undefined otherwise. */
  failFirstApply(deployment: { id: string; name: string }): string | undefined;
  /** The fixer to use: the given one, or, for the error of an `aafault-fail-` build, the faulty one. */
  fixer(inner: Fixer): Fixer;
};

const APPLY_503 = 'Error: 503 Service Unavailable. Temporary failure, try again.';
const APPLY_FAIL = 'Error: creating connection: invalid network';

/** The files with exactly one more connection: a copy of the first connection resource without its for_each, joined to the first VPC. */
function withThirdConnection(files: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(files)) as Record<string, unknown>;
  for (const tf of Object.values(copy)) {
    const resource = (tf as { resource?: unknown } | undefined)?.resource;
    for (const block of Array.isArray(resource) ? resource : [resource]) {
      const connections = (block as { ibm_tg_connection?: Record<string, unknown> } | undefined)?.ibm_tg_connection;
      const first = connections && Object.values(connections)[0];
      if (!connections || !first) continue;
      const { for_each: _f, count: _c, ...extra } = JSON.parse(JSON.stringify(first)) as Record<string, unknown>;
      connections.extra = { ...extra, name: '${var.name}-extra', network_id: '${var.vpc_crns[0]}' };
      return copy;
    }
  }
  return copy;
}

export function createFaults(env: NodeJS.ProcessEnv): Faults {
  const on = env.AA_TEST_FAULTS === '1';
  const seen = new Set<string>();
  return {
    failFirstApply(d) {
      const text = !on ? undefined : d.name.startsWith(FAULT_PREFIX_503) ? APPLY_503 : d.name.startsWith(FAULT_PREFIX_FAIL) ? APPLY_FAIL : undefined;
      if (!text || seen.has(d.id)) return undefined;
      seen.add(d.id);
      return text;
    },
    // The fix is chosen from the error text alone, so only the error that `aafault-fail-` builds are given draws the faulty answer.
    fixer: (inner) => (!on ? inner : async (input) => (input.error.includes(APPLY_FAIL) ? { kind: 'terraform', files: withThirdConnection(input.files) } : inner(input))),
  };
}
