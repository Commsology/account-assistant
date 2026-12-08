import { DeployRefusal } from './refusal.js';
import type { OutsideResource } from './types.js';

/**
 * The deploy fence. Each build has one or more resource groups, the first being its main group, fixed when the build is
 * first planned and approved with its design. Every deploy, removal and change acts in those groups only, unless the
 * approval card for a change names the thing outside them and its group. The user's own key may reach further, so this
 * check in code is the only thing that keeps a build inside its groups: it never falls back to another group.
 */
export const OUTSIDE_GROUP =
  'This change is outside the resource groups in the approved design. To change something there, the card for this change must name it and its resource group.';

/** The approved groups of a build, the main group first. An older record has only `resource_group`: that is its one group. */
export const groupsOf = (d: { resource_group: string; resource_groups?: string[] }): string[] => (d.resource_groups?.length ? d.resource_groups : [d.resource_group]);

/** The approved groups in words: "resource group X", or "resource groups X (main group), Y, Z" when there are several. */
export function groupsWords(d: { resource_group: string; resource_groups?: string[] }): string {
  const [main, ...others] = groupsOf(d);
  return others.length === 0 ? `resource group ${main}` : `resource groups ${main} (main group), ${others.join(', ')}`;
}

/** The signed "outside change" items of a card: what the build touches outside its groups, by kind, CRN, name and resource group. */
export const outsideItems = (outside: OutsideResource[]): { kind: string; crn: string; name: string; resource_group: string }[] =>
  outside.map((o) => ({ kind: o.kind, crn: o.crn, name: o.name, resource_group: o.resource_group }));

/** The most groups a design may add to the main group. */
export const MAX_EXTRA_GROUPS = 5;

/** A group name the app will take: plain letters, digits, `_` and `-`, so no text can be read as anything else. */
const GROUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The resource group the harness suggests for a new build. */
export const groupFor = (deploymentId: string): string => `aa-${deploymentId}`;

/** The main group when none was asked for, the group asked for when it is approved, or a refusal when it is in none of the approved groups. */
export function pickGroup(requested: string | undefined, approved: string | readonly string[]): string {
  const groups = typeof approved === 'string' ? [approved] : approved;
  if (requested !== undefined && !groups.includes(requested)) throw new DeployRefusal(OUTSIDE_GROUP);
  return requested ?? groups[0];
}

/**
 * The extra groups a design proposes, checked as names: a list of plain names, no repeats, none the main group, at most
 * MAX_EXTRA_GROUPS, and none that holds a secret. Returns them as a list.
 */
export function checkGroupNames(names: unknown, main: string): string[] {
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) throw new DeployRefusal('The extra resource groups must be a list of names.');
  if (names.length > MAX_EXTRA_GROUPS) throw new DeployRefusal(`A build may name at most ${MAX_EXTRA_GROUPS} extra resource groups; ${names.length} were given.`);
  for (const n of names as string[]) {
    if (!GROUP_NAME.test(n)) throw new DeployRefusal('A resource group name may use only letters, digits, - and _, and must start with a letter or digit (up to 64 characters).');
    if (n === main) throw new DeployRefusal(`${n} is the main group of this build already; name only the extra groups.`);
  }
  if (new Set(names).size !== names.length) throw new DeployRefusal('A resource group is named more than once.');
  return names as string[];
}

/** An input value read as a requested group: unset or empty is no request, anything else is compared as text. */
const asRequested = (v: unknown): string | undefined => (v === undefined || v === null || v === '' ? undefined : typeof v === 'string' ? v : JSON.stringify(v));

/** A key read without case, `_` or `-`, so every spelling of the same name compares alike. */
const norm = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');

/** Any key that mentions a resource group, in any spelling: its value is compared with the approved group. */
const isGroupKey = (key: string): boolean => norm(key).includes('resourcegroup');

/**
 * The text with leading space, a byte order mark and HCL comments (`#` and `//` to the end of the line, and block
 * comments) removed, so a list or object cannot be hidden behind a comment. A block comment never closed is returned
 * as `undefined`: the text cannot be read, so the caller fails closed.
 */
export function withoutLeadingComments(v: string): string | undefined {
  let t = v.replace(/^[\s\uFEFF]+/, '');
  for (;;) {
    if (t.startsWith('#') || t.startsWith('//')) {
      const nl = t.indexOf('\n');
      t = nl < 0 ? '' : t.slice(nl + 1);
    } else if (t.startsWith('/*')) {
      const end = t.indexOf('*/', 2);
      if (end < 0) return undefined;
      t = t.slice(end + 2);
    } else return t;
    t = t.replace(/^[\s\uFEFF]+/, '');
  }
}

/**
 * JSON text of a list or object, read as the value it holds; plain text is not walked. Text that looks like a list or
 * object but is not JSON (HCL, as IBM's catalog writes defaults, with or without a leading comment) is refused: its
 * keys cannot be read, so it fails closed.
 */
const parsed = (v: string, path: string): unknown => {
  const t = withoutLeadingComments(v);
  // Plain text has none of the characters HCL needs for a value; anything with one is refused rather than guessed at.
  if (t !== undefined && !t.startsWith('{') && !t.startsWith('[')) {
    if (!/[=\{\[(]|<</.test(t)) return undefined;
    throw new DeployRefusal(`The input ${path} contains characters (= { [ ( or <<) that the app cannot check safely. Remove them, or give the value as structured data if it is a list or object.`);
  }
  try {
    return JSON.parse(t ?? '');
  } catch {
    throw new DeployRefusal(`The input ${path} must be given as structured data, not text, so its resource group can be checked.`);
  }
};

/** HCL reads `${...}` and `%{...}` in a quoted key or string as a template, so the text can spell any name or value. */
const hasTemplate = (v: string): boolean => v.includes('${') || v.includes('%{');

/** A key that is a plain name: nothing in it can be read by HCL as anything but itself. */
const isPlainKey = (key: string): boolean => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key);

/** Walks lists and objects (and JSON text of them), comparing every resource group key with the approved groups and refusing every key that is not a plain name. */
function walk(value: unknown, approved: readonly string[], path: string): void {
  if (typeof value === 'string') {
    if (hasTemplate(value)) throw new DeployRefusal(`The input ${path} contains a template (\${ or %{), which the app cannot check safely, so it cannot be given.`);
    const inner = parsed(value, path);
    if (inner !== undefined) walk(inner, approved, path);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => walk(v, approved, `${path}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const at = `${path}.${k}`;
      if (!isPlainKey(k)) throw new DeployRefusal(`The input ${path} has a key that is not a plain name, which the app cannot check safely, so it cannot be given.`);
      if (isGroupKey(k)) pickGroup(asRequested(v), approved);
      else walk(v, approved, at);
    }
  }
}

/**
 * Refuses when any input asks for a group that is not an approved one. Fails closed: any key that mentions a resource
 * group, in any spelling and at any depth, is compared with the approved groups, and text that could be read as anything
 * but what the card shows (a template, a key that is not a plain name, a list given as text) is refused.
 */
export function checkGroupInputs(inputs: Record<string, unknown>, approved: string | readonly string[]): void {
  const groups = typeof approved === 'string' ? [approved] : approved;
  for (const [name, value] of Object.entries(inputs)) {
    if (isGroupKey(name)) pickGroup(asRequested(value), groups);
    else walk(value, groups, name);
  }
}
