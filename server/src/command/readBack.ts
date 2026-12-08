// The read-back table (spec 4.3, issue 221). For each change the app can see on an approved card, one read command
// that shows the result, and a test of that read's output. The app runs the read itself after the card's lines, with
// the read identity. A line whose kind is not here has no read-back, and the answer about it is marked not verified.

import { IBMCLOUD_ALIASES } from './table.js';
import { parseLine } from './parse.js';

export type ReadBack = {
  /** The read line, as the model would type it. It must classify as a read. */
  read: string;
  /** True when the change removes the resource: the read is expected to say it is not there. */
  gone?: true;
  /** True when the output (after a clean exit) shows the change. Unused when `gone`. */
  shows?: (text: string) => boolean;
  /** True when the read lists every resource of a kind, so it says nothing about one resource before a change (the card preview skips it). */
  collection?: true;
};

export type Judged = 'shown' | 'not_found' | 'unchanged';

const NOT_FOUND = /not found|could not be found|cannot be found|cannot find|does not exist|notfound|not_found/i;
// Words that become part of a derived line must stay plain: no quotes, spaces or shell characters.
const PLAIN = /^[A-Za-z0-9._:/@=,+-]+$/;
const KUBE = ['oc', 'kubectl'];

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const field = (name: string, value: string): RegExp => new RegExp(`"${name}"\\s*:\\s*"?${escape(value)}"?(?![\\w.-])`);
const status = (...words: string[]): ((t: string) => boolean) => {
  const re = new RegExp(`"status"\\s*:\\s*"(${words.join('|')})"`);
  return (t) => re.test(t);
};

/** The value of `--name value` or `--name=value`, or undefined. */
function opt(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

/** The first word, when it is a plain word and not an option: the name or id these verbs take first. */
const first = (args: string[]): string | undefined => (args[0] !== undefined && !args[0].startsWith('-') && PLAIN.test(args[0]) ? args[0] : undefined);

type Derive = (args: string[], plugin: string) => ReadBack | undefined;

const one = (noun: string, gone?: true, shows?: ReadBack['shows']): Derive => (a, p) => {
  const id = first(a);
  return id === undefined ? undefined : { read: `ibmcloud ${p} ${noun} ${id} --output json`, ...(gone ? { gone } : { shows }) };
};
const listing = (noun: string): Derive => (a, p) => {
  const name = first(a);
  return name === undefined ? undefined : { read: `ibmcloud ${p} ${noun} --output json`, collection: true, shows: (t) => field('name', name).test(t) };
};

const tags = (attach: boolean): Derive => (a, p) => {
  const names = opt(a, '--tag-names')?.split(',');
  const id = opt(a, '--resource-id');
  if (!names || !id || !PLAIN.test(id) || !names.every((n) => n !== '' && PLAIN.test(n))) return undefined;
  const listed = (t: string, n: string): boolean => t.includes(JSON.stringify(n));
  return { read: `ibmcloud ${p} search 'crn:"${id}"' --output json`, shows: (t) => names.every((n) => listed(t, n) === attach) };
};

const resize: Derive = (a, p) => {
  const [cluster, pool, size] = [opt(a, '--cluster'), opt(a, '--worker-pool'), opt(a, '--size-per-zone')];
  if (![cluster, pool, size].every((v) => v !== undefined && PLAIN.test(v)) || !/^\d+$/.test(size!)) return undefined;
  return { read: `ibmcloud ${p} worker-pool get --cluster ${cluster} --worker-pool ${pool} --output json`, shows: (t) => new RegExp(`"(workerCount|sizePerZone)"\\s*:\\s*${size}(?!\\d)`).test(t) };
};

// Rows of ibmcloud <plugin> <verb>. `oc` and `ks` are the same plugin.
const IBMCLOUD: Record<string, Record<string, Derive>> = {
  resource: { 'tag-attach': tags(true), 'tag-detach': tags(false) },
  is: {
    'instance-stop': one('instance', undefined, status('stopped', 'stopping')),
    'instance-start': one('instance', undefined, status('running', 'starting', 'pending')),
    // A reboot leaves no lasting mark: this only shows the instance is up or coming up.
    'instance-reboot': one('instance', undefined, status('running', 'restarting', 'starting')),
    'vpc-create': listing('vpcs'),
    'subnet-create': listing('subnets'),
    'volume-create': listing('volumes'),
    'floating-ip-reserve': listing('floating-ips'),
    'vpc-delete': one('vpc', true),
    'subnet-delete': one('subnet', true),
    'volume-delete': one('volume', true),
    'floating-ip-release': one('floating-ip', true),
  },
  ks: { 'worker-pool-resize': resize },
};

/** The ibmcloud kinds of change the table covers, as `plugin verb` (`is instance-stop`). */
export const IBMCLOUD_KINDS: readonly string[] = Object.entries(IBMCLOUD).flatMap(([plugin, verbs]) => Object.keys(verbs).map((v) => `${plugin} ${v}`));

/** Every kind of change the table covers, plus the two the cluster programs have. */
export const CHANGE_KINDS: string[] = [...IBMCLOUD_KINDS, 'kube delete', 'kube scale'];

// Flags that name more than one object, or objects by file or label: no single read shows them.
const MANY = ['-l', '--selector', '--all', '--all-namespaces', '-A', '--field-selector', '-k', '-f', '--filename', '-R', '--recursive'];

/** `oc`/`kubectl` delete and scale. The object is `kind name` or `kind/name`, once. `apply -f` has none: reading a file back is itself a card. */
function kube(bin: string, verb: string, rest: string[]): ReadBack | undefined {
  const flagName = (w: string): string => w.split('=')[0];
  const ns = opt(rest, '--namespace') ?? opt(rest, '-n');
  const where = ns === undefined ? '' : ` -n ${ns}`;
  if (ns !== undefined && !PLAIN.test(ns)) return undefined;
  if (rest.some((w) => MANY.includes(flagName(w)))) return undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === '-n' || w === '--namespace') i++;
    else if (!w.startsWith('-')) words.push(w);
  }
  if (words.length < 1 || words.length > 2 || !words.every((w) => PLAIN.test(w)) || (words.length === 1) !== words[0].includes('/')) return undefined;
  const object = words.join(' ');
  if (verb === 'delete') return { read: `${bin} get ${object}${where} -o name`, gone: true };
  const replicas = opt(rest, '--replicas');
  if (verb === 'scale' && replicas !== undefined && /^\d+$/.test(replicas)) {
    return { read: `${bin} get ${object}${where} -o json`, shows: (t) => new RegExp(`"replicas"\\s*:\\s*${replicas}(?!\\d)`).test(t) };
  }
  return undefined;
}

/** The read-back for one approved line, or null when this kind of change has none. */
export function readBackFor(line: string): ReadBack | null {
  const parsed = parseLine(line);
  if (!parsed.ok || parsed.stages.length !== 1 || parsed.stages[0].redirects.length > 0) return null;
  const [bin, ...rest] = parsed.stages[0].argv;
  if (KUBE.includes(bin)) return rest.length > 0 ? kube(bin, rest[0], rest.slice(1)) ?? null : null;
  if (bin !== 'ibmcloud' || rest.length < 2) return null;
  const word = rest[0];
  const key = IBMCLOUD_ALIASES[word] ?? (word === 'oc' ? 'ks' : word);
  // `ibmcloud oc worker-pool resize` has its two words joined as one row key.
  const verb = key === 'ks' ? `${rest[1]}-${rest[2]}` : rest[1];
  const args = key === 'ks' ? rest.slice(3) : rest.slice(2);
  return IBMCLOUD[key]?.[verb]?.(args, word) ?? null;
}

/** The kind of change one line makes, as named in CHANGE_KINDS, or null when the table does not cover it. */
export function changeKindOf(line: string): string | null {
  const parsed = parseLine(line);
  if (!parsed.ok || parsed.stages.length !== 1) return null;
  const [bin, ...rest] = parsed.stages[0].argv;
  if (KUBE.includes(bin)) return rest[0] === 'delete' || rest[0] === 'scale' ? `kube ${rest[0]}` : null;
  if (bin !== 'ibmcloud' || rest.length < 2) return null;
  const key = IBMCLOUD_ALIASES[rest[0]] ?? (rest[0] === 'oc' ? 'ks' : rest[0]);
  const verb = key === 'ks' ? `${rest[1]}-${rest[2]}` : rest[1];
  return IBMCLOUD[key]?.[verb] ? `${key} ${verb}` : null;
}

/** Whether a read's result shows the change the line made. */
export function judge(rb: ReadBack, r: { exitCode: number | null; text: string }): Judged {
  if (rb.gone) return r.exitCode !== 0 && NOT_FOUND.test(r.text) ? 'not_found' : 'unchanged';
  return r.exitCode === 0 && (rb.shows?.(r.text) ?? true) ? 'shown' : 'unchanged';
}
