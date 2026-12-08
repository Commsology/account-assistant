import type { LedgerItem, PlanSummary, PlannedResource } from '../types.js';

/**
 * Reads the human-readable plan that Terraform 1.x writes ("Terraform will perform the following actions:" ... "Plan: N to add, ...")
 * and compares two plans. The comparison decides whether a build may run, so it fails closed: a line the reader does not
 * understand for certain is kept in `unreadable`, and any plan with something unreadable counts as different.
 * Two things are ignored on purpose: warnings, and the outputs section ("Changes to Outputs:"), since neither changes what is built.
 * Error lines still fail closed wherever they appear.
 */

/** The settings the comparison looks at, per resource type (top-level attributes only). */
export const KEY_SETTINGS: Record<string, string[]> = {
  ibm_tg_gateway: ['name', 'location', 'global', 'resource_group'],
  ibm_tg_connection: ['name', 'network_type', 'network_id'],
};

const UNKNOWN = '(known after apply)';

const STR = '"(?:[^"\\\\]|\\\\.)*"';
const SCALAR = `(?:${STR}|-?\\d+(?:\\.\\d+)?|true|false|null|\\(known after apply\\)|\\(sensitive value\\)|\\[\\]|\\{\\})`;
const VALUE = `${SCALAR}(?: -> ${SCALAR})?`;
const SYM = '(?:\\+/-|-/\\+|<=|\\+|-|~)';
const KEY = `(?:[A-Za-z0-9_]+|${STR})`;
const FORCES = '(?: # forces replacement)?';

const RE = {
  prefix: /^\s*\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? [^|]*\| ?/,
  start: /^Terraform will perform the following actions:$/,
  plan: /^Plan: (\d+) to add, (\d+) to change, (\d+) to destroy\.$/,
  header: /^# (.+?) (will be created|will be updated in-place|will be destroyed|must be replaced|will be read during apply)$/,
  address: /^(data\.)?([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)(?:\[(?:"(?:[^"\\]|\\.)*"|\d+)\])?$/,
  opener: new RegExp(`^(${SYM}) (resource|data) "([a-z][a-z0-9_]*)" "([A-Za-z0-9_-]+)" \\{$`),
  attr: new RegExp(`^(${SYM}) (${KEY}) += (${VALUE})${FORCES}$`),
  attrOpen: new RegExp(`^(${SYM}) (${KEY}) += ([\\[{])${FORCES}$`),
  blockOpen: new RegExp(`^([+-]) ([A-Za-z0-9_]+) \\{${FORCES}$`),
  element: new RegExp(`^(?:${SYM} )?${SCALAR},?${FORCES}$`),
  elementOpen: new RegExp(`^(?:${SYM} )?([\\[{])$`),
  closer: /^([}\]]),?$/,
  hidden: /^# \(\d+ unchanged (?:attributes|blocks|elements) hidden\)$/,
};

const NO_CHANGES = 'No changes. Your infrastructure matches the configuration.';

/**
 * Lines anywhere in the log that mean the plan is not the plain create/change list the reader understands.
 * Warnings are not listed: they do not change what the plan does, and PlanSummary has no field for them.
 */
const SUSPECT = [
  /^Terraform detected the following changes made outside of Terraform/,
  /^Objects have changed outside of Terraform/,
  /^[│╷]? ?Error:/,
];

const ACTION_OF_HEADER: Record<string, PlannedResource['action']> = {
  'will be created': 'create',
  'will be updated in-place': 'update',
  'will be destroyed': 'delete',
  'must be replaced': 'replace',
  'will be read during apply': 'read',
};
const SYMBOL_OF_ACTION: Record<PlannedResource['action'], string[]> = {
  create: ['+'],
  update: ['~'],
  delete: ['-'],
  replace: ['-/+', '+/-'],
  read: ['<='],
};

function cleanLine(raw: string): string {
  // Colour codes, then the Schematics "2026/11/04 10:12:33 Terraform plan | " prefix, then indentation.
  return raw
    .replace(/\r$/, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(RE.prefix, '')
    .trim();
}

function plainValue(raw: string): string | undefined {
  if (raw.startsWith('"') && raw.endsWith('"') && !raw.includes(' -> ')) {
    try {
      const v: unknown = JSON.parse(raw);
      return typeof v === 'string' ? v : undefined;
    } catch {
      return undefined;
    }
  }
  return raw;
}

function emptySummary(jobId: string, now: string, unreadable: string[]): PlanSummary {
  return { resources: [], unreadable, job_id: jobId, read_at: now };
}

export function readPlan(log: string, jobId: string, now: string): PlanSummary {
  const lines = (log ?? '').split('\n').map(cleanLine);
  const unreadable: string[] = [];
  const resources: PlannedResource[] = [];

  let state = 'before' as 'before' | 'inside' | 'after';
  let blocks = 0;
  let noChanges = false;
  let inOutputs = false;
  let counts: [number, number, number] | undefined;
  let pending: { address: string; action: PlannedResource['action']; type: string; name: string; isData: boolean } | undefined;
  let current: (PlannedResource & { sym: string }) | undefined;
  let stack: string[] = [];

  lines.forEach((line, i) => {
    const n = i + 1;
    const flag = (why: string): void => {
      unreadable.push(`line ${n}: ${why}: ${line.slice(0, 120)}`);
    };
    if (state !== 'inside') {
      // "Changes to Outputs:" runs to the next blank line. Outputs do not change resources, so the section is skipped.
      if (inOutputs) {
        if (line === '') inOutputs = false;
        return;
      }
      if (line === 'Changes to Outputs:') {
        inOutputs = true;
        return;
      }
      if (line === NO_CHANGES) noChanges = true;
      if (SUSPECT.some((re) => re.test(line))) flag('unexpected output');
      if (RE.start.test(line)) {
        blocks += 1;
        if (blocks > 1) flag('second list of actions');
        state = 'inside';
        pending = undefined;
        current = undefined;
        stack = [];
      }
      return;
    }
    // Inside the list of actions.
    if (line === '') return;
    const planLine = RE.plan.exec(line);
    if (planLine) {
      if (pending || current) flag('plan ended inside a resource');
      counts = [Number(planLine[1]), Number(planLine[2]), Number(planLine[3])];
      state = 'after';
      return;
    }
    if (!current) {
      const h = RE.header.exec(line);
      if (h) {
        if (pending) flag('heading without a resource');
        const a = RE.address.exec(h[1]);
        if (!a) {
          flag('address not understood');
          pending = undefined;
          return;
        }
        pending = { address: h[1], action: ACTION_OF_HEADER[h[2]], type: a[2], name: a[3], isData: a[1] !== undefined };
        return;
      }
      const o = RE.opener.exec(line);
      if (o && pending) {
        const { address, action, type, name, isData } = pending;
        pending = undefined;
        if (o[3] !== type || o[4] !== name || (o[2] === 'data') !== isData) return flag('resource does not match its heading');
        if (!SYMBOL_OF_ACTION[action].includes(o[1])) return flag('symbol does not match its heading');
        if (!isData && !(type in KEY_SETTINGS)) return flag('resource type not understood');
        if (resources.some((r) => r.address === address)) return flag('address listed twice');
        current = { address, type, action, settings: {}, sym: o[1] };
        stack = ['{'];
        return;
      }
      return flag('line not understood');
    }
    // Inside one resource.
    const res = current;
    const closer = RE.closer.exec(line);
    if (closer) {
      const open = stack.pop();
      if ((closer[1] === '}' && open !== '{') || (closer[1] === ']' && open !== '[')) return flag('brackets do not match');
      if (stack.length === 0) {
        resources.push({ address: res.address, type: res.type, action: res.action, settings: res.settings });
        current = undefined;
      }
      return;
    }
    if (RE.hidden.test(line)) return;
    const attr = RE.attr.exec(line);
    if (attr) {
      if (stack.length === 1) {
        const key = attr[2];
        if ((KEY_SETTINGS[res.type] ?? []).includes(key)) {
          const v = plainValue(attr[3]);
          if (v === undefined || key in res.settings) return flag('setting not understood');
          res.settings[key] = v;
        }
      }
      return;
    }
    const open = RE.attrOpen.exec(line) ?? RE.elementOpen.exec(line);
    if (open) {
      stack.push(open[open.length - 1]);
      return;
    }
    if (RE.blockOpen.test(line)) {
      stack.push('{');
      return;
    }
    if (stack.length > 1 && RE.element.test(line)) return;
    flag('line not understood');
  });

  if (blocks === 0 && noChanges) return { resources: [], unreadable, job_id: jobId, read_at: now };
  if (blocks === 0) return emptySummary(jobId, now, ['no plan found']);
  if (state === 'inside') unreadable.push('the list of actions never reached its "Plan:" line');
  if (current || pending) unreadable.push('the list of actions ended inside a resource');
  if (counts) {
    const add = resources.filter((r) => r.action === 'create' || r.action === 'replace').length;
    const change = resources.filter((r) => r.action === 'update').length;
    const destroy = resources.filter((r) => r.action === 'delete' || r.action === 'replace').length;
    if (counts[0] !== add || counts[1] !== change || counts[2] !== destroy) {
      unreadable.push(`the "Plan:" line says ${counts[0]} to add, ${counts[1]} to change, ${counts[2]} to destroy but the list shows ${add}, ${change}, ${destroy}`);
    }
  }
  return { resources, unreadable, job_id: jobId, read_at: now };
}

/**
 * Is a planned create already built? The ledger item must be live (no gone_at) and match with certainty:
 * - ibm_tg_gateway: same type and the item's `name` equals the planned `name`, and exactly one planned gateway has that name.
 * - ibm_tg_connection: same type and the item's `crn` equals the planned `network_id` (the ledger records a connection's
 *   network_id, the VPC crn, in `crn`).
 * Anything else is "not built", so the new plan must still show the resource as created (the stricter result).
 */
function isBuilt(r: PlannedResource, approved: PlannedResource[], ledger: LedgerItem[]): boolean {
  if (r.action !== 'create') return false;
  const live = ledger.filter((l) => l.type === r.type && !l.gone_at);
  if (r.type === 'ibm_tg_connection') {
    const id = r.settings.network_id;
    return !!id && id !== UNKNOWN && live.some((l) => l.crn === id);
  }
  if (r.type === 'ibm_tg_gateway') {
    const name = r.settings.name;
    if (!name || name === UNKNOWN) return false;
    const same = approved.filter((a) => a.type === r.type && a.settings.name === name);
    return same.length === 1 && live.some((l) => l.name === name);
  }
  return false;
}

export function samePlan(
  approved: PlanSummary,
  now: PlanSummary,
  built: LedgerItem[],
): { same: true } | { same: false; differences: string[] } {
  const differences: string[] = [];
  if (approved.unreadable.length > 0 || now.unreadable.length > 0) {
    differences.push('Part of the plan could not be read, so it cannot be treated as the plan you approved.');
  }
  const expected = approved.resources.filter((r) => !isBuilt(r, approved.resources, built));
  const actual = new Map(now.resources.map((r) => [r.address, r]));
  const wanted = new Set(expected.map((r) => r.address));

  for (const e of expected) {
    const a = actual.get(e.address);
    if (!a) {
      differences.push(`${e.address} was in the approved plan but is not in the new plan.`);
      continue;
    }
    if (a.action !== e.action) differences.push(`${e.address} was going to be "${e.action}" and is now "${a.action}".`);
    for (const key of new Set([...Object.keys(e.settings), ...Object.keys(a.settings)])) {
      const before = e.settings[key];
      const after = a.settings[key];
      if (before === UNKNOWN && after === UNKNOWN) continue;
      if (before !== after) differences.push(`${e.address}: ${key} was ${before ?? 'not set'} and is now ${after ?? 'not set'}.`);
    }
  }
  for (const a of now.resources) {
    if (!wanted.has(a.address)) differences.push(`${a.address} is in the new plan (${a.action}) but was not in the approved plan.`);
  }
  return differences.length === 0 ? { same: true } : { same: false, differences };
}
