import { createHash } from 'node:crypto';
import type { Input } from '../corpus/types.js';
import { DeployRefusal } from './refusal.js';
import { withoutLeadingComments } from './fence.js';

/** Who set an input that is sent: the person (through the model), the app (its own settings and proposals) or the package's own default. */
export type InputSource = 'you' | 'app' | 'default';

/** How a plan's full input set was made, stored with the deployment so the card shows exactly what was sent. */
export type InputSet = {
  sources: Record<string, InputSource>;
  /** Inputs with no value and no default that are not required: nothing is sent for them. */
  not_set: string[];
  /** Secret inputs the app never sends a value for (the IBM Cloud key is supplied to Projects as the config's own credential). */
  secrets: string[];
  /** Inputs the catalog marks hidden (its console form does not show them): the card lists them too. */
  hidden?: string[];
};

/** The catalog's marker for a null default. */
const NULL_MARK = '__NULL__';

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** JSON text of a list or object, read like the fence reads it (leading comments skipped), or undefined. `bad` when it looks like one but is not JSON. */
function listText(v: string): { value: unknown } | 'bad' | undefined {
  const t = withoutLeadingComments(v);
  if (t === undefined) return 'bad';
  if (!/^[[{]/.test(t)) return undefined;
  try {
    return { value: JSON.parse(t) };
  } catch {
    return 'bad';
  }
}

/** A default that says "nothing": missing, null, empty text, the catalog's null marker, an empty list or an empty object, as data or as JSON text. */
export function isEmptyDefault(v: unknown): boolean {
  if (v === undefined || v === null || v === '' || v === NULL_MARK) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isObj(v)) return Object.keys(v).length === 0;
  if (typeof v === 'string') {
    const t = listText(v);
    if (t && t !== 'bad') return isEmptyDefault(t.value);
  }
  return false;
}

/**
 * Values the app proposes for an input of this name, in any package that has one. They are ordinary inputs: the card lists
 * them under "Set by the app", and a value the model gives for the same input replaces them. Each one stops the package
 * making an account-wide change (an IAM policy that covers the whole account, or account-wide metrics and logging routing)
 * that most users would not expect from building a VPC.
 */
export const PROPOSED: Readonly<Record<string, unknown>> = {
  skip_vpc_cos_iam_auth_policy: true,
  skip_cos_kms_iam_auth_policy: true,
  enable_platform_metrics: false,
  logs_routing_tenant_regions: [],
};

/** A default with no value at all (the catalog's null marker counts as none). Empty text and empty lists are values. */
const noDefault = (v: unknown): boolean => v === undefined || v === null || v === NULL_MARK;

/** The default as a typed value: a list or object written as JSON text becomes data, a number or boolean written as text becomes one. `unreadable` when it is written in a form the app cannot read. */
function typed(i: Input): { value: unknown } | 'unreadable' {
  const d = i.default;
  if (typeof d !== 'string') return { value: structuredClone(d) };
  const t = listText(d);
  if (t === 'bad') return 'unreadable';
  if (t) return { value: t.value };
  if (i.type === 'array' || i.type === 'object') return d.trim() === '' ? { value: i.type === 'array' ? [] : {} } : 'unreadable';
  if (i.type === 'boolean' && (d === 'true' || d === 'false')) return { value: d === 'true' };
  if (i.type === 'number' && d.trim() !== '' && Number.isFinite(Number(d))) return { value: Number(d) };
  return { value: d };
}

export type Complete = {
  inputs: Record<string, unknown>;
  set: InputSet;
  /** The values taken from the package's defaults, for the same checks the model's values get. */
  defaults: Record<string, unknown>;
  /** Required inputs that have no value and no default. */
  missing: string[];
};

/**
 * Every input the catalog lists for the flavor, with an explicit value, as a person filling in the console's input form
 * would set it. Order of precedence: the app's own settings, the model's value, the app's proposal (PROPOSED), the package default.
 * A secret input never gets a value here. A default written in a form the app cannot read and a secret input with a default
 * are refused: the app will not send them and will not leave them to the package. A hidden input with no default is not
 * required of the model: the catalog supplies it.
 */
export function completeInputs(
  catalog: readonly Input[],
  layers: { app: Record<string, unknown>; given: Record<string, unknown> },
  isSecret: (i: Input) => boolean,
  isKey: (name: string) => boolean,
): Complete {
  const inputs: Record<string, unknown> = {};
  const defaults: Record<string, unknown> = {};
  const sources: Record<string, InputSource> = {};
  const not_set: string[] = [];
  const secrets: string[] = [];
  const unreadable: string[] = [];
  const secretDefault: string[] = [];
  const missing: string[] = [];
  for (const i of catalog) {
    if (isKey(i.name) || isSecret(i)) {
      secrets.push(i.name);
      if (!isKey(i.name) && !isEmptyDefault(i.default)) secretDefault.push(i.name);
      continue;
    }
    const own = (l: Record<string, unknown>) => Object.hasOwn(l, i.name);
    if (own(layers.app)) {
      inputs[i.name] = layers.app[i.name];
      sources[i.name] = 'app';
    } else if (own(layers.given)) {
      inputs[i.name] = layers.given[i.name];
      sources[i.name] = 'you';
    } else if (Object.hasOwn(PROPOSED, i.name)) {
      inputs[i.name] = structuredClone(PROPOSED[i.name]);
      sources[i.name] = 'app';
    } else if (noDefault(i.default)) {
      not_set.push(i.name);
      if (i.required && !i.hidden) missing.push(i.name);
    } else {
      const v = typed(i);
      if (v === 'unreadable') unreadable.push(i.name);
      else {
        inputs[i.name] = v.value;
        defaults[i.name] = v.value;
        sources[i.name] = 'default';
      }
    }
  }
  // An input the model gave as nothing, with no default, is still missing.
  for (const i of catalog) {
    if (i.required && sources[i.name] === 'you' && noDefault(i.default) && (inputs[i.name] === null || inputs[i.name] === '')) missing.push(i.name);
  }
  if (secretDefault.length > 0) {
    throw new DeployRefusal(`The package gives the secret input ${secretDefault.join(', ')} a default value. The app does not send or show secrets and will not leave one for the package to fill in, so this flavor cannot be deployed from here.`);
  }
  if (unreadable.length > 0) {
    throw new DeployRefusal(`The package default of ${unreadable.join(', ')} is written in a form the app cannot read to check it (it is not JSON). Give ${unreadable.length === 1 ? 'that input' : 'each of those inputs'} as structured data (a list or object) so it can be checked and sent.`);
  }
  return { inputs, defaults, set: { sources, not_set, secrets, ...(catalog.some((i) => i.hidden) ? { hidden: catalog.filter((i) => i.hidden).map((i) => i.name) } : {}) }, missing: [...new Set(missing)] };
}

const group = (g: InputSource): string => (g === 'you' ? 'Set by you' : g === 'app' ? 'Set by the app' : 'Package defaults');

/** One line of a card: an input, who set it, and its value as text. */
export type InputLine = { name: string; group: string; value: string; hidden?: true };

/** The value as the card prints it: text as it is, anything else as JSON. */
const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** Every input of a deployment with its group and value, for the card. A secret is never shown with a value. Undefined when the plan stored no grouping (a plan made before the app listed every input). */
export function inputLines(d: { inputs: Record<string, unknown>; input_set?: InputSet }): InputLine[] | undefined {
  const s = d.input_set;
  if (!s) return undefined;
  const hidden = new Set(s.hidden);
  const lines: InputLine[] = Object.entries(d.inputs)
    .map(([name, v]): InputLine => ({ name, group: group(s.sources[name] ?? 'you'), value: show(v), ...(hidden.has(name) ? { hidden: true as const } : {}) }));
  for (const name of s.secrets) {
    lines.push(name.toLowerCase() === 'ibmcloud_api_key'
      ? { name, group: group('app'), value: 'set by the app (secret, not shown)' }
      : { name, group: 'Not set', value: 'secret, not shown (nothing is sent)' });
  }
  for (const name of s.not_set) lines.push({ name, group: 'Not set', value: 'not set', ...(hidden.has(name) ? { hidden: true as const } : {}) });
  const order = ['Set by you', group('app'), 'Package defaults', 'Not set'];
  return lines.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || a.name.localeCompare(b.name));
}

const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/** A fingerprint of the inputs sent to Projects, so the approval can tell the card still matches what Projects holds. */
export const inputsDigest = (inputs: Record<string, unknown>): string => createHash('sha256').update(JSON.stringify(sorted(inputs))).digest('hex');
