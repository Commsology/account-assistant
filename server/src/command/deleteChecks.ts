// The checks before a delete (spec 4.2 item 5, issue 224). When a card holds a delete line, the app (never the model)
// reads, with the READ session only, what depends on each resource the line names, whether a protection flag is on,
// and whether a backup exists and where. Each finding is a hard stop, a warning or information. A hard stop refuses the
// card when it is made and again at Approve. A read that fails, or prints something the app cannot read, is itself a
// hard stop: a check that cannot be decided never passes. A delete of a type with no check here is marked
// "dependencies not checked". Field names are from the VPC API (vpc-go-sdk 0.93.0) and the COS SDK (ibm-cos-sdk-go).

import { classify, type Classified } from './classify.js';
import type { CliSession } from './cliSession.js';
import { checkOutput } from './output.js';
import { parseLine } from './parse.js';
import type { PathContext } from './paths.js';
import { runClassified } from './runner.js';
import { DELETE_WORDS, IBMCLOUD_ALIASES } from './table.js';

export type CheckClass = 'hard_stop' | 'warning' | 'information';
export type DeleteCheck = { class: CheckClass; text: string };
export type DeleteKind = 'subnet' | 'volume' | 'floating-ip' | 'bucket' | 'cluster' | 'other';
/** One resource a delete line names, and what the app found about it. `checked` is false for a type with no check. */
export type DeleteTarget = { line: string; kind: DeleteKind; name: string; checked: boolean; checks: DeleteCheck[] };
export type CheckDeps = { session: CliSession; ctx: PathContext; exact: string[]; signal: AbortSignal };

export const NOT_CHECKED = 'dependencies not checked';
export const KIND_LABEL: Record<DeleteKind, string> = {
  subnet: 'VPC subnet',
  volume: 'VPC block volume',
  'floating-ip': 'VPC floating IP',
  bucket: 'Object Storage bucket',
  cluster: 'cluster',
  other: 'resource',
};
const VPC_PROTECTION = 'protection not checked: VPC has no deletion protection flag the app can read';
const READ_TIMEOUT_MS = 20_000;
const SHOWN = 5;
const TEXT_MAX = 300;
const PLAIN = /^[A-Za-z0-9._:/@=,+-]+$/;
// Reserved IP target types (vpc-go-sdk 0.93.0), in plain words. Any target, known or not, is a hard stop.
const TARGET_WORDS: Record<string, string> = {
  network_interface: 'the network interface',
  virtual_network_interface: 'the virtual network interface',
  load_balancer: 'the load balancer',
  vpn_gateway: 'the VPN gateway',
  vpn_server: 'the VPN server',
  endpoint_gateway: 'the endpoint gateway (VPE)',
  cloud_resource: 'the cloud resource',
};
// What `cos object-lock-configuration-get` prints for a bucket that has no Object Lock set (S3 error code). Unverified
// against the live CLI: any other failure is a hard stop.
const NO_LOCK = /ObjectLockConfigurationNotFound/i;

type Parsed =
  | { kind: Exclude<DeleteKind, 'other'>; names: string[]; flags: string[]; plugin: string; storage?: boolean }
  | { kind: DeleteKind; bad: true; names: string[] }
  | { kind: 'other'; name: string };

/** Options each known delete takes: true when the option takes a value. Anything else makes the line unreadable. */
const IS_DELETE_OPTS: Record<string, boolean> = { '--vpc': true, '--output': true, '-f': false, '--force': false, '-q': false, '--quiet': false };
const COS_OPTS: Record<string, boolean> = { '--bucket': true, '--region': true, '--output': true, '--force': false, '--json': false };
const CLUSTER_OPTS: Record<string, boolean> = {
  '--cluster': true,
  '-c': true,
  '-f': false,
  '-q': false,
  '--delete-storage': false,
  '--delete-openshift-registry-cos-bucket': false,
  '--skip-advance-permissions-check': false,
};
// The verbs and the short aliases `ibmcloud is help` lists (plugin 17.4.0).
const IS_KINDS: Record<string, Exclude<DeleteKind, 'other' | 'bucket' | 'cluster'>> = {
  'subnet-delete': 'subnet',
  subnetd: 'subnet',
  'volume-delete': 'volume',
  vold: 'volume',
  'floating-ip-release': 'floating-ip',
  ipd: 'floating-ip',
};
// An `is` verb that names a checked kind but is not one of the forms above is stopped, so a new alias cannot skip the
// checks. Detaching a volume and releasing a reserved address are other changes, with no check.
const IS_CHECKED_NOUN = /^(subnet|vol|floating-ip|fip)|^ip[a-z]?$/;
const IS_OTHER_NOUN = /^(volume-attachment|subnet-reserved-ip)/;
// `cos delete-bucket` is a hidden alias of bucket-delete.
const COS_KINDS = ['bucket-delete', 'delete-bucket'];
const CHECKED_PLUGINS = ['is', 'cos', 'ks'];
const pluginKey = (w: string): string => {
  const k = IBMCLOUD_ALIASES[w] ?? w;
  return k === 'oc' ? 'ks' : k;
};
const deletesWord = (w: string): boolean => w.toLowerCase().split(/[^a-z0-9]+/).some((part) => DELETE_WORDS.includes(part));

/** Words and option values of `args`, read against `opts`; null when a word is an option the app does not know or a value is missing. */
function readArgs(args: string[], opts: Record<string, boolean>): { words: string[]; values: Record<string, string>; seen: Set<string> } | null {
  const words: string[] = [];
  const values: Record<string, string> = {};
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (!w.startsWith('-')) {
      words.push(w);
      continue;
    }
    const [name, inline] = w.includes('=') ? [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [w, undefined];
    if (!(name in opts)) return null;
    seen.add(name);
    if (!opts[name]) {
      if (inline !== undefined) return null;
      continue;
    }
    const v = inline ?? args[++i];
    if (v === undefined) return null;
    values[name] = v;
  }
  return { words, values, seen };
}

const firstWord = (args: string[]): string | undefined => args.find((w) => !w.startsWith('-'));

/** The name to type for a delete the app has no check for: the object of `oc`/`kubectl delete`, the word after an ibmcloud verb, else the first word after the program. */
function otherName(argv: string[]): string {
  const [bin, ...rest] = argv;
  if (bin === 'oc' || bin === 'kubectl') {
    const words: string[] = [];
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === '-n' || rest[i] === '--namespace') i++;
      else if (!rest[i].startsWith('-')) words.push(rest[i]);
    }
    const object = words.length === 1 ? words[0].split('/').pop() : words[1];
    if (object) return object;
  }
  if (bin === 'ibmcloud') {
    const words = rest.filter((w) => !w.startsWith('-'));
    if (words[2]) return words[2];
  }
  return firstWord(rest) ?? argv.join(' ');
}

/**
 * What a delete line deletes. Under a plugin that has checks (is, cos, ks/oc under any of their names), the plugin and
 * the verb must be the first words, with no option before them, and a verb for a checked kind must be a known form:
 * otherwise the line is `bad` (a hard stop), never "other". "other" is a delete the app has no check for.
 */
export function parseDelete(line: string): Parsed {
  const p = parseLine(line);
  if (!p.ok || p.stages.length !== 1) return { kind: 'other', name: line.trim() };
  const argv = p.stages[0].argv;
  if (argv[0] !== 'ibmcloud') return { kind: 'other', name: otherName(argv) };
  const words = argv.slice(1);
  const bare = words.filter((w) => !w.startsWith('-'));
  const checkedIndex = bare.findIndex((w) => CHECKED_PLUGINS.includes(pluginKey(w)));
  if (checkedIndex === -1) return { kind: 'other', name: otherName(argv) };
  const stop = (kind: DeleteKind = 'other'): Parsed => ({ kind, bad: true, names: [] });
  // An option before the plugin word: the app cannot be sure which words are the plugin and verb.
  if (words[0]?.startsWith('-') || checkedIndex !== 0) return stop();
  const [plugin, ...rest] = words;
  const key = pluginKey(plugin);
  const redirected = p.stages[0].redirects.length > 0;
  if (key === 'is') {
    const verb = rest[0];
    if (verb === undefined || verb.startsWith('-')) return stop();
    const kind = IS_KINDS[verb];
    if (kind === undefined) return IS_CHECKED_NOUN.test(verb) && !IS_OTHER_NOUN.test(verb) ? stop() : { kind: 'other', name: otherName(argv) };
    const a = readArgs(rest.slice(1), IS_DELETE_OPTS);
    if (redirected || !a || a.words.length === 0 || !a.words.every((w) => PLAIN.test(w)) || (a.values['--vpc'] !== undefined && !PLAIN.test(a.values['--vpc']))) return { kind, bad: true, names: a?.words ?? [] };
    return { kind, names: a.words, flags: a.values['--vpc'] ? ['--vpc', a.values['--vpc']] : [], plugin };
  }
  if (key === 'cos') {
    const verb = rest[0];
    if (verb === undefined || verb.startsWith('-')) return stop('bucket');
    if (!COS_KINDS.includes(verb)) return { kind: 'other', name: otherName(argv) };
    const a = readArgs(rest.slice(1), COS_OPTS);
    const b = a?.values['--bucket'];
    const region = a?.values['--region'];
    if (redirected || !a || a.words.length > 0 || !b || !PLAIN.test(b) || (region !== undefined && !PLAIN.test(region))) return { kind: 'bucket', bad: true, names: b ? [b] : [] };
    return { kind: 'bucket', names: [b], flags: region ? ['--region', region] : [], plugin };
  }
  const [group, verb] = rest;
  if (group === undefined || group.startsWith('-')) return stop();
  // `cluster-rm` and other one-word forms that delete a cluster are not forms the CLI documents: stopped.
  if (group.startsWith('cluster-') && deletesWord(group)) return stop('cluster');
  if (group !== 'cluster') return { kind: 'other', name: otherName(argv) };
  if (verb === undefined || verb.startsWith('-')) return stop('cluster');
  if (verb !== 'rm') return deletesWord(verb) ? stop('cluster') : { kind: 'other', name: otherName(argv) };
  const a = readArgs(rest.slice(2), CLUSTER_OPTS);
  const vals = a ? [a.values['--cluster'], a.values['-c']].filter((v) => v !== undefined) : [];
  if (redirected || !a || a.words.length > 0 || vals.length !== 1 || !PLAIN.test(vals[0])) return { kind: 'cluster', bad: true, names: vals };
  return { kind: 'cluster', names: [vals[0]], flags: [], plugin, storage: a.seen.has('--delete-storage') };
}

/** The group a delete line belongs to for "one card per resource type group". */
const kindOf = (line: string): DeleteKind => parseDelete(line).kind;

/** Why these card lines cannot share one card, or undefined. A card with a delete holds only deletes of one resource type. */
export function deleteCardProblem(items: Classified[]): string | undefined {
  const dels = items.filter((i) => i.verdict.kind === 'card' && i.verdict.deletes);
  if (dels.length === 0) return undefined;
  if (dels.length < items.length) return 'A delete goes on its own card, without other changes. Propose the deletes in one call and the other changes in another.';
  const kinds = new Set(dels.map((i) => kindOf(i.line)));
  if (kinds.size > 1) return `A delete card holds one resource type. These lines delete ${[...kinds].map((k) => KIND_LABEL[k]).join(', ')}: propose each type in a call of its own.`;
  return undefined;
}

type Read = { ok: true; json: unknown } | { ok: false; why: string; exit: number | null; text: string };

const short = (s: string): string => (s.length > 160 ? `${s.slice(0, 159)}…` : s).replace(/\s+/g, ' ').trim();

/** Runs one read line in the read session. Never throws. */
async function read(line: string, d: CheckDeps): Promise<Read> {
  try {
    const c = classify(line, d.ctx);
    if (c.verdict.kind !== 'read') return { ok: false, why: 'the read is not allowed', exit: null, text: '' };
    const signal = AbortSignal.any([d.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    const r = await runClassified(c, d.session, { signal, iamToken: async () => { throw new Error('A delete check never uses a token of its own.'); }, approved: false, exact: d.exact, timeoutMs: READ_TIMEOUT_MS });
    const text = [r.stdout, r.stderr].filter((s) => s !== '').join('\n');
    if (r.timedOut) return { ok: false, why: 'it timed out', exit: null, text };
    if (r.exitCode !== 0) return { ok: false, why: `exit ${r.exitCode}${text ? `: ${short(checkOutput(text, d.exact).text)}` : ''}`, exit: r.exitCode, text };
    try {
      return { ok: true, json: JSON.parse(r.stdout) };
    } catch {
      return { ok: false, why: 'its output was not JSON', exit: 0, text };
    }
  } catch {
    return { ok: false, why: 'it could not run', exit: null, text: '' };
  }
}

const unread = (what: string, line: string, why: string): DeleteCheck => ({ class: 'hard_stop', text: `The app could not read ${what} with "${line}" (${why}), so the delete is refused.` });
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** The resource as the read printed it, only when it names itself (an id or a name): any other answer is not it. */
const resource = (v: unknown): Record<string, unknown> | undefined => {
  const o = obj(v);
  return o && (str(o.id) !== undefined || str(o.name) !== undefined) ? o : undefined;
};
const nameOf = (v: unknown): string => str(obj(v)?.name) ?? str(obj(v)?.id) ?? '?';
/** A list printed bare or inside the named field; undefined when it is neither. */
function list(json: unknown, field: string): unknown[] | undefined {
  if (Array.isArray(json)) return json;
  const inner = obj(json)?.[field];
  return Array.isArray(inner) ? inner : undefined;
}
const some = (xs: string[]): string => `${xs.slice(0, SHOWN).join(', ')}${xs.length > SHOWN ? ` (and ${xs.length - SHOWN} more)` : ''}`;
const regionOfZone = (zone: string | undefined): string | undefined => zone?.replace(/-\d+$/, '');

async function subnet(name: string, flags: string[], d: CheckDeps): Promise<DeleteCheck[]> {
  const extra = flags.length ? ` ${flags.join(' ')}` : '';
  const out: DeleteCheck[] = [];
  const getLine = `ibmcloud is subnet ${name}${extra} --output json`;
  const g = await read(getLine, d);
  const s = g.ok ? resource(g.json) : undefined;
  if (!g.ok || !s) out.push(unread('the subnet', getLine, g.ok ? 'its output was not a subnet' : g.why));
  else {
    if (s.public_gateway) out.push({ class: 'hard_stop', text: `The public gateway ${nameOf(s.public_gateway)} is attached to this subnet. Detach it first.` });
    if (s.routing_table) out.push({ class: 'information', text: `Routing table: ${nameOf(s.routing_table)}. It stays. Routes in other tables that send traffic into this subnet were not checked.` });
  }
  const ipsLine = `ibmcloud is subnet-reserved-ips ${name}${extra} --output json`;
  const r = await read(ipsLine, d);
  const ips = r.ok ? list(r.json, 'reserved_ips') : undefined;
  if (!r.ok || !ips) out.push(unread('the addresses in use in the subnet', ipsLine, r.ok ? 'its output was not a list' : r.why));
  else {
    for (const ip of ips.map(obj)) {
      if (!ip) {
        out.push(unread('the addresses in use in the subnet', ipsLine, 'an entry was not readable'));
        break;
      }
      const target = obj(ip.target);
      if (ip.target !== undefined && ip.target !== null) {
        const type = str(target?.resource_type) ?? 'unknown';
        out.push({ class: 'hard_stop', text: `Address ${str(ip.address) ?? '?'} is used by ${TARGET_WORDS[type] ?? `a resource of type ${type}`} ${nameOf(target)}. Remove it from the subnet first.` });
      } else if (ip.owner === 'user') {
        out.push({ class: 'warning', text: `Address ${str(ip.address) ?? '?'} (${str(ip.name) ?? '?'}) was reserved by a user. It is released with the subnet.` });
      }
    }
  }
  out.push({ class: 'information', text: VPC_PROTECTION });
  return out;
}

async function volume(name: string, d: CheckDeps): Promise<DeleteCheck[]> {
  const out: DeleteCheck[] = [];
  const getLine = `ibmcloud is volume ${name} --output json`;
  const g = await read(getLine, d);
  const v = g.ok ? resource(g.json) : undefined;
  const atts = v ? v.volume_attachments : undefined;
  let region: string | undefined;
  if (!g.ok || !v || !Array.isArray(atts)) out.push(unread('the volume', getLine, g.ok ? 'its output was not a volume' : g.why));
  else {
    region = regionOfZone(str(obj(v.zone)?.name));
    for (const a of atts.map(obj)) {
      const server = nameOf(a?.instance);
      out.push(a?.type === 'boot' ? { class: 'hard_stop', text: `This is the boot volume of the server ${server}.` } : { class: 'hard_stop', text: `The volume is attached to the server ${server}. Detach it first.` });
    }
  }
  const snapLine = `ibmcloud is snapshots --volume ${name} --all-resource-groups --output json`;
  const s = await read(snapLine, d);
  const snaps = s.ok ? list(s.json, 'snapshots') : undefined;
  if (!s.ok || !snaps) out.push(unread('the snapshots of the volume', snapLine, s.ok ? 'its output was not a list' : s.why));
  else if (snaps.length === 0) out.push({ class: 'warning', text: 'No snapshot of this volume exists. Its data cannot be recovered after the delete.' });
  else {
    const names = snaps.map(nameOf);
    const away = snaps.flatMap((x) => (Array.isArray(obj(x)?.copies) ? (obj(x)?.copies as unknown[]) : [])).map(obj).flatMap((c) => {
      const remote = obj(c?.remote);
      const where = str(obj(remote?.region)?.name);
      const account = str(obj(remote?.account)?.id);
      return (where !== undefined && where !== region) || account !== undefined ? [`${nameOf(c)} in ${where ?? 'another account'}${account ? ` (account ${account})` : ''}`] : [];
    });
    out.push(
      away.length > 0
        ? { class: 'information', text: `Snapshots: ${some(names)}. A copy is kept elsewhere: ${some(away)}.` }
        : { class: 'warning', text: `Snapshots: ${some(names)}, all in the same region as the volume (${region ?? 'unknown'}) and the same account. A loss of that region or account loses them too.` },
    );
  }
  out.push({ class: 'information', text: VPC_PROTECTION });
  return out;
}

async function floatingIp(name: string, d: CheckDeps): Promise<DeleteCheck[]> {
  const getLine = `ibmcloud is floating-ip ${name} --output json`;
  const g = await read(getLine, d);
  const f = g.ok ? resource(g.json) : undefined;
  if (!g.ok || !f) return [unread('the floating IP', getLine, g.ok ? 'its output was not a floating IP' : g.why), { class: 'information', text: VPC_PROTECTION }];
  const out: DeleteCheck[] = [];
  if (f.target !== undefined && f.target !== null) out.push({ class: 'hard_stop', text: `The floating IP is bound to ${TARGET_WORDS[str(obj(f.target)?.resource_type) ?? ''] ?? 'the resource'} ${nameOf(f.target)}. Unbind it first.` });
  out.push({ class: 'warning', text: `The address ${str(f.address) ?? '?'} is given back to IBM and cannot be reserved again.` });
  out.push({ class: 'information', text: VPC_PROTECTION });
  return out;
}

async function bucket(name: string, flags: string[], d: CheckDeps): Promise<DeleteCheck[]> {
  const extra = flags.length ? ` ${flags.join(' ')}` : '';
  const out: DeleteCheck[] = [];
  const objLine = `ibmcloud cos objects --bucket ${name}${extra} --max-items 1 --output json`;
  const o = await read(objLine, d);
  // Only a listing that names this bucket counts; any other answer could hide objects under another key.
  const listed = o.ok && obj(o.json)?.Name === name ? obj(o.json) : undefined;
  const contents = listed?.Contents;
  if (!o.ok || !listed || (contents !== undefined && contents !== null && !Array.isArray(contents))) out.push(unread('the objects in the bucket', objLine, o.ok ? 'its output was not an object list' : o.why));
  else if (Array.isArray(contents) && contents.length > 0) out.push({ class: 'hard_stop', text: `The bucket is not empty: it holds objects, such as ${str(obj(contents[0])?.Key) ?? '?'}. Objects under legal hold or retention are among them if any.` });
  const lockLine = `ibmcloud cos object-lock-configuration-get --bucket ${name}${extra} --output json`;
  const l = await read(lockLine, d);
  if (!l.ok && l.exit !== null && l.exit !== 0 && NO_LOCK.test(l.text)) out.push({ class: 'information', text: 'Object Lock is not set on this bucket.' });
  else if (!l.ok || !obj(obj(l.json)?.ObjectLockConfiguration)) out.push(unread('the Object Lock setting of the bucket', lockLine, l.ok ? 'its output was not a lock setting' : l.why));
  else {
    const cfg = obj(obj(l.json)?.ObjectLockConfiguration);
    if (cfg?.ObjectLockEnabled === 'Enabled') {
      const r = obj(obj(cfg.Rule)?.DefaultRetention);
      const span = r ? ` (default retention: ${str(r.Mode) ?? '?'} ${r.Days !== undefined ? `${String(r.Days)} days` : `${String(r.Years ?? '?')} years`})` : '';
      out.push({ class: 'hard_stop', text: `Object Lock is on for this bucket${span}. Its retention protects the data; remove the lock with the owner's agreement first.` });
    } else out.push({ class: 'information', text: 'Object Lock is not on for this bucket.' });
  }
  out.push({ class: 'information', text: 'Retention policy (Immutable Object Storage) not checked: no CLI command reads it. Object Storage refuses to delete a bucket that still holds objects.' });
  out.push({ class: 'information', text: 'Backup not checked: the app does not read Object Storage backup vaults or replication.' });
  return out;
}

async function cluster(name: string, plugin: string, storage: boolean, d: CheckDeps): Promise<DeleteCheck[]> {
  const out: DeleteCheck[] = [];
  const getLine = `ibmcloud ${plugin} cluster get --cluster ${name} --output json`;
  const g = await read(getLine, d);
  const c = g.ok ? resource(g.json) : undefined;
  if (!g.ok || !c) return [unread('the cluster', getLine, g.ok ? 'its output was not a cluster' : g.why)];
  out.push({ class: 'warning', text: `Every workload on the cluster ${str(c.name) ?? name} (state ${str(c.state) ?? '?'}) is deleted with it.` });
  const pinned = d.session.pinnedCluster();
  if (pinned !== undefined && str(c.id) !== undefined && pinned.id === c.id) {
    const pvcLine = 'oc get pvc -A -o json';
    const p = await read(pvcLine, d);
    const pvcs = p.ok ? list(p.json, 'items') : undefined;
    if (!p.ok || !pvcs) out.push(unread('the persistent volume claims', pvcLine, p.ok ? 'its output was not a list' : p.why));
    else out.push({ class: 'warning', text: pvcs.length ? `Persistent volume claims: ${some(pvcs.map((x) => `${str(obj(obj(x)?.metadata)?.namespace) ?? '?'}/${str(obj(obj(x)?.metadata)?.name) ?? '?'}`))}.` : 'No persistent volume claims.' });
    const wlLine = 'oc get deployments,statefulsets -A -o json';
    const w = await read(wlLine, d);
    const wls = w.ok ? list(w.json, 'items') : undefined;
    if (!w.ok || !wls) out.push(unread('the workloads', wlLine, w.ok ? 'its output was not a list' : w.why));
    else out.push({ class: 'warning', text: wls.length ? `Workloads: ${some(wls.map((x) => `${str(obj(x)?.kind) ?? '?'} ${str(obj(obj(x)?.metadata)?.namespace) ?? '?'}/${str(obj(obj(x)?.metadata)?.name) ?? '?'}`))}.` : 'No deployments or stateful sets.' });
  } else {
    out.push({ class: 'warning', text: 'Workloads and persistent volume claims not listed: oc is not signed in to this cluster in this conversation.' });
  }
  out.push(storage ? { class: 'warning', text: 'The persistent storage is deleted too (--delete-storage). Deleted data cannot be recovered.' } : { class: 'information', text: 'The persistent storage is kept (no --delete-storage).' });
  out.push({ class: 'information', text: 'No etcd backup is known to the app.' });
  out.push({ class: 'information', text: 'protection not checked: the app knows no deletion protection flag for clusters' });
  return out;
}

const clean = (checks: DeleteCheck[], exact: string[]): DeleteCheck[] =>
  checks.map((c) => {
    const t = checkOutput(c.text, exact).text;
    return { class: c.class, text: t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX - 1)}…` : t };
  });

/** The checks for each delete line of a card, in order. Reads only, in the given (read) session. Never throws. */
export async function checkDeletes(lines: string[], d: CheckDeps): Promise<DeleteTarget[]> {
  const out: DeleteTarget[] = [];
  for (const line of lines) {
    const p = parseDelete(line);
    if ('bad' in p) {
      out.push({ line, kind: p.kind, name: p.names.join(' ') || '?', checked: true, checks: [{ class: 'hard_stop', text: `The app could not tell which ${KIND_LABEL[p.kind]} this line deletes, so it cannot check it. Write the plugin and command first, with no option before them, in the form the CLI help shows, with plain names.` }] });
      continue;
    }
    if (p.kind === 'other') {
      out.push({ line, kind: 'other', name: checkOutput(p.name, d.exact).text, checked: false, checks: [{ class: 'warning', text: NOT_CHECKED }] });
      continue;
    }
    for (const name of p.names) {
      const checks =
        p.kind === 'subnet' ? await subnet(name, p.flags, d)
        : p.kind === 'volume' ? await volume(name, d)
        : p.kind === 'floating-ip' ? await floatingIp(name, d)
        : p.kind === 'bucket' ? await bucket(name, p.flags, d)
        : await cluster(name, p.plugin, p.storage === true, d);
      out.push({ line, kind: p.kind, name, checked: true, checks: clean(checks, d.exact) });
    }
  }
  return out;
}

/** The targets with a hard stop. */
export const hardStops = (ts: DeleteTarget[]): DeleteTarget[] => ts.filter((t) => t.checks.some((c) => c.class === 'hard_stop'));

/** The refusal reason for targets with a hard stop: each reason, as read from the account. */
export const refusalText = (ts: DeleteTarget[]): string =>
  `The delete is refused. ${hardStops(ts).map((t) => `${KIND_LABEL[t.kind]} ${t.name}: ${t.checks.filter((c) => c.class === 'hard_stop').map((c) => c.text).join(' ')}`).join(' ')}`;

/** What the user must type to approve: the names, in order, separated by single spaces. */
export const confirmText = (ts: DeleteTarget[]): string => ts.map((t) => t.name).join(' ');
