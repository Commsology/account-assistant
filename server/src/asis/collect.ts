// The as-is inventory (plan 8, Task 21): the fixed read lines for a VPC, a resource group or a cluster, and the
// inventory built only from what those lines returned. A line that failed, or whose answer is not the expected shape,
// is listed as not checked and contributes nothing to the inventory.

import { cleanText } from '../docs/diagram/scene.js';

export type AsIsScope = { kind: 'vpc'; id: string; region: string } | { kind: 'resource_group'; name: string } | { kind: 'cluster'; name: string };

export type AsIsInventory = {
  scope: AsIsScope;
  /** The name shown: what the commands reported, else what the user asked for. */
  name: string;
  vpc?: { id: string; name: string; status?: string; resourceGroup?: string };
  subnets: { id: string; name: string; zone?: string; cidr?: string; publicGatewayId?: string }[];
  instances: { id: string; name: string; zone?: string; subnetId?: string; profile?: string; status?: string; ip?: string }[];
  publicGateways: { id: string; name: string; zone?: string }[];
  securityGroups: { id: string; name: string; rules?: number }[];
  loadBalancers: { id: string; name: string; isPublic?: boolean }[];
  vpnGateways: { id: string; name: string; mode?: string }[];
  endpointGateways: { id: string; name: string }[];
  vpcs: { id: string; name: string; status?: string; region?: string }[];
  /** Resource group: the regions whose VPC list was read. */
  regionsRead: string[];
  /** Resource group: the regions the CLI listed. */
  regionNames?: string[];
  services: { name: string; service?: string; region?: string; state?: string }[];
  cluster?: { name: string; id?: string; state?: string; version?: string; provider?: string };
  workers: { id: string; pool?: string; state?: string; flavor?: string; zone?: string; ip?: string }[];
  pools: { name: string; flavor?: string; size?: number; zones: string[] }[];
  nodes: { name: string; roles: string[]; ready?: boolean }[];
  vms: { name: string; namespace?: string; status?: string }[];
};

export type AsIsRun = (line: string) => Promise<{ ok: boolean; json?: unknown; reason?: string }>;
export type AsIsUnchecked = { scope: string; reason: string };

/** The exact lines for a scope. Every one is a read; the flags are the ones `ibmcloud ... --help` lists. */
export function ASIS_COMMANDS(scope: AsIsScope): string[] {
  switch (scope.kind) {
    case 'vpc': {
      const all = '--all-resource-groups --output json';
      return [
        `ibmcloud target -r ${scope.region}`,
        `ibmcloud is vpc ${scope.id} --output json`,
        `ibmcloud is subnets --vpc ${scope.id} ${all}`,
        `ibmcloud is instances --vpc ${scope.id} ${all}`,
        // These three have no --vpc flag: the lists are filtered by the VPC below.
        `ibmcloud is public-gateways ${all}`,
        `ibmcloud is security-groups --vpc ${scope.id} ${all}`,
        `ibmcloud is load-balancers ${all}`,
        `ibmcloud is vpn-gateways ${all}`,
        `ibmcloud is endpoint-gateways --vpc ${scope.id} ${all}`,
      ];
    }
    case 'resource_group':
      // The VPC lists are read region by region after the region list (see rgRegionLines).
      return [`ibmcloud resource service-instances -g ${scope.name} --output json`, 'ibmcloud is regions --output json'];
    case 'cluster':
      return [
        `ibmcloud oc cluster get -c ${scope.name} --output json`,
        `ibmcloud oc worker ls -c ${scope.name} --output json`,
        `ibmcloud oc worker-pool ls -c ${scope.name} --output json`,
        `ibmcloud oc cluster config -c ${scope.name}`,
        'oc get nodes -o json',
        'oc get vm -A -o json',
      ];
  }
}

/** The two lines that read a resource group's VPCs in one region. */
export const rgRegionLines = (name: string, region: string): string[] => [`ibmcloud target -r ${region}`, `ibmcloud is vpcs --resource-group-name ${name} --output json`];

// ---------- reading the answers ----------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
// Text from the commands is shown to people: control characters (NUL, line breaks) and the characters that reorder or
// hide text (bidi marks and overrides, zero-width characters) are removed, so a name cannot look like another name.
const HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2028\u2029\u2060-\u2069\uFEFF]/g;
export const cleanName = (s: string): string => cleanText(s).replace(HIDDEN, '');
const str = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = cleanName(v);
  return t === '' ? undefined : t;
};
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const at = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), v);
const strAt = (v: unknown, ...keys: string[]): string | undefined => str(at(v, ...keys));
/** The array of objects, or undefined when the answer is not one (so the caller reports it as not checked). */
const list = (v: unknown): Obj[] | undefined => (Array.isArray(v) && v.every(isObj) ? (v as Obj[]) : undefined);
const items = (v: unknown): Obj[] | undefined => list(at(v, 'items'));
/** The first of each id (or name): the same resource twice in an answer is drawn and counted once. */
const once = <T extends { id?: string; name?: string }>(xs: T[]): T[] => [...new Map(xs.map((x) => [x.id ?? x.name, x])).values()];
const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

const crnPart = (crn: unknown, i: number): string | undefined => str(typeof crn === 'string' ? crn.split(':')[i] : undefined);

export function emptyInventory(scope: AsIsScope): AsIsInventory {
  const name = scope.kind === 'vpc' ? scope.id : scope.name;
  return { scope, name, subnets: [], instances: [], publicGateways: [], securityGroups: [], loadBalancers: [], vpnGateways: [], endpointGateways: [], vpcs: [], regionsRead: [], services: [], workers: [], pools: [], nodes: [], vms: [] };
}

const WITH_ID = ['subnets', 'instances', 'publicGateways', 'securityGroups', 'loadBalancers', 'vpnGateways', 'endpointGateways', 'vpcs', 'workers'] as const;
function dedupe(inv: AsIsInventory): void {
  for (const k of WITH_ID) (inv[k] as { id: string }[]) = once(inv[k] as { id: string }[]);
}

type Step = { label: string; line: string; apply(inv: AsIsInventory, json: unknown): boolean };

const NOT_A_LIST = 'the answer was not the list that was expected';

function steps(scope: AsIsScope, inv: AsIsInventory): { first?: Step; steps: Step[] } {
  const lines = ASIS_COMMANDS(scope);
  const at1 = (i: number) => lines[i]!;
  if (scope.kind === 'vpc') {
    // A list without --vpc is kept only for this VPC: by its own vpc field, or by the subnets that were read.
    const mine = (o: Obj): boolean => {
      const id = strAt(o, 'vpc', 'id');
      return id !== undefined && (id === inv.vpc?.id || id === scope.id);
    };
    const subnetIds = (): Set<string> => new Set(inv.subnets.map((s) => s.id));
    const s: Step[] = [
      { label: 'VPC', line: at1(1), apply: (v, j) => {
        if (!isObj(j) || !str(j.id) || (str(j.id) !== scope.id && str(j.name) !== scope.id)) return false;
        v.vpc = { id: str(j.id)!, name: str(j.name) ?? str(j.id)!, status: str(j.status), resourceGroup: strAt(j, 'resource_group', 'name') };
        v.name = v.vpc.name;
        return true;
      } },
      { label: 'subnets', line: at1(2), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        v.subnets = l.flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)!, zone: strAt(o, 'zone', 'name'), cidr: str(o.ipv4_cidr_block), publicGatewayId: strAt(o, 'public_gateway', 'id') }] : []));
        return true;
      } },
      { label: 'servers', line: at1(3), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        v.instances = l.flatMap((o) => {
          if (!str(o.id)) return [];
          const nic = at(o, 'primary_network_interface') ?? at(o, 'primary_network_attachment');
          return [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)!, zone: strAt(o, 'zone', 'name'), subnetId: strAt(nic, 'subnet', 'id'), profile: strAt(o, 'profile', 'name'), status: str(o.status), ip: strAt(nic, 'primary_ip', 'address') }];
        });
        return true;
      } },
      { label: 'public gateways', line: at1(4), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        v.publicGateways = l.filter(mine).flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)!, zone: strAt(o, 'zone', 'name') }] : []));
        return true;
      } },
      { label: 'security groups', line: at1(5), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        v.securityGroups = l.flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)!, rules: Array.isArray(o.rules) ? o.rules.length : undefined }] : []));
        return true;
      } },
      { label: 'load balancers', line: at1(6), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        const ids = subnetIds();
        v.loadBalancers = l.filter((o) => Array.isArray(o.subnets) && o.subnets.some((x) => ids.has(strAt(x, 'id') ?? ''))).flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)!, isPublic: typeof o.is_public === 'boolean' ? o.is_public : undefined }] : []));
        return true;
      } },
      { label: 'VPN gateways', line: at1(7), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        const ids = subnetIds();
        v.vpnGateways = l.filter((o) => ids.has(strAt(o, 'subnet', 'id') ?? '')).flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)!, mode: str(o.mode) }] : []));
        return true;
      } },
      { label: 'endpoint gateways', line: at1(8), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        v.endpointGateways = l.flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)! }] : []));
        return true;
      } },
    ];
    return { first: { label: 'region', line: at1(0), apply: () => true }, steps: s };
  }
  if (scope.kind === 'resource_group') {
    return {
      steps: [
        { label: 'service instances', line: at1(0), apply: (v, j) => {
          const l = list(j);
          if (!l) return false;
          v.services = l.flatMap((o) => (str(o.name) ? [{ name: str(o.name)!, service: crnPart(o.crn, 4), region: str(o.region_id) ?? crnPart(o.crn, 5), state: str(o.state) }] : []));
          return true;
        } },
        { label: 'regions', line: at1(1), apply: (v, j) => {
          const l = list(j);
          if (!l) return false;
          v.regionNames = l.flatMap((o) => (str(o.name) ? [str(o.name)!] : []));
          return true;
        } },
      ],
    };
  }
  return {
    steps: [
      { label: 'cluster', line: at1(0), apply: (v, j) => {
        if (!isObj(j) || !str(j.name)) return false;
        v.cluster = { name: str(j.name)!, id: str(j.id), state: str(j.state), version: str(j.masterKubeVersion) ?? str(j.kubeVersion), provider: str(j.provider) };
        v.name = v.cluster.name;
        return true;
      } },
      { label: 'workers', line: at1(1), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        v.workers = l.flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, pool: str(o.poolName), state: str(o.state), flavor: str(o.flavor), zone: str(o.location), ip: strAt(Array.isArray(o.networkInterfaces) ? o.networkInterfaces[0] : undefined, 'ipAddress') }] : []));
        return true;
      } },
      { label: 'worker pools', line: at1(2), apply: (v, j) => {
        const l = list(j);
        if (!l) return false;
        v.pools = l.flatMap((o) => {
          const name = str(o.poolName) ?? str(o.name);
          if (!name) return [];
          const zones = (Array.isArray(o.zones) ? o.zones : []).filter(isObj);
          const counts = zones.map((z) => num(z.workerCount)).filter((n): n is number => n !== undefined);
          return [{ name, flavor: str(o.flavor), size: counts.length ? counts.reduce((a, b) => a + b, 0) : (num(o.workerCount) ?? num(o.size)), zones: zones.flatMap((z) => (str(z.id) ? [str(z.id)!] : [])) }];
        });
        return true;
      } },
      { label: 'cluster sign-in', line: at1(3), apply: () => true },
      { label: 'nodes', line: at1(4), apply: (v, j) => {
        const l = items(j);
        if (!l) return false;
        v.nodes = l.flatMap((o) => {
          const name = strAt(o, 'metadata', 'name');
          if (!name) return [];
          const labels = at(o, 'metadata', 'labels');
          const roles = isObj(labels) ? Object.keys(labels).flatMap((k) => (k.startsWith('node-role.kubernetes.io/') ? [k.slice('node-role.kubernetes.io/'.length)] : [])) : [];
          const conds = at(o, 'status', 'conditions');
          const ready = Array.isArray(conds) ? conds.find((c) => at(c, 'type') === 'Ready') : undefined;
          return [{ name, roles: unique(roles), ready: ready ? at(ready, 'status') === 'True' : undefined }];
        });
        return true;
      } },
      { label: 'virtual machines', line: at1(5), apply: (v, j) => {
        const l = items(j);
        if (!l) return false;
        v.vms = l.flatMap((o) => (strAt(o, 'metadata', 'name') ? [{ name: strAt(o, 'metadata', 'name')!, namespace: strAt(o, 'metadata', 'namespace'), status: strAt(o, 'status', 'printableStatus') }] : []));
        return true;
      } },
    ],
  };
}

/**
 * Runs the scope's lines in order and builds the inventory from what they returned. A line that fails, or returns
 * the wrong shape, is listed as not checked. Lines that depend on an earlier one (the region, the cluster sign-in,
 * the subnet list) are not run, or not used, when it failed, so nothing is read from a stale setting or guessed.
 */
export async function collectAsIs(
  scope: AsIsScope,
  run: AsIsRun,
): Promise<{ inventory: AsIsInventory; ran: string[]; unchecked: AsIsUnchecked[] }> {
  const inventory = emptyInventory(scope);
  const ran: string[] = [];
  const unchecked: AsIsUnchecked[] = [];
  const plan = steps(scope, inventory);
  const failed = new Set<string>();

  const attempt = async (s: Step): Promise<boolean> => {
    ran.push(s.line);
    const r = await run(s.line);
    if (!r.ok) {
      unchecked.push({ scope: s.label, reason: r.reason ?? 'the command failed' });
      failed.add(s.label);
      return false;
    }
    if (!s.apply(inventory, r.json)) {
      unchecked.push({ scope: s.label, reason: NOT_A_LIST });
      failed.add(s.label);
      return false;
    }
    dedupe(inventory);
    return true;
  };
  const skip = (s: Step, why: string): void => {
    unchecked.push({ scope: s.label, reason: `not run: ${why}` });
    failed.add(s.label);
  };

  if (plan.first && !(await attempt(plan.first))) {
    for (const s of plan.steps) skip(s, 'the region could not be set');
    return { inventory, ran, unchecked };
  }
  for (const s of plan.steps) {
    if (scope.kind === 'vpc' && s.label !== 'VPC' && failed.has('VPC')) {
      // The lists without a --vpc flag would return whatever is in the targeted region: never read as this VPC's.
      skip(s, `the VPC could not be read in ${scope.region}, so nothing else was read`);
      continue;
    }
    if (scope.kind === 'cluster' && (s.label === 'nodes' || s.label === 'virtual machines') && failed.has('cluster sign-in')) {
      skip(s, 'the sign-in to the cluster failed, so these would not be this cluster');
      continue;
    }
    if (scope.kind === 'vpc' && (s.label === 'load balancers' || s.label === 'VPN gateways') && failed.has('subnets')) {
      skip(s, 'the subnet list failed, so these cannot be matched to this VPC');
      continue;
    }
    await attempt(s);
  }
  if (scope.kind === 'resource_group') await readRegions(scope.name);
  return { inventory, ran, unchecked };

  // A resource group spans regions and `ibmcloud is` reads one region at a time: each listed region is targeted and read in turn.
  async function readRegions(name: string): Promise<void> {
    if (failed.has('regions')) {
      skip({ label: 'VPCs', line: '', apply: () => true }, 'the list of regions could not be read');
      return;
    }
    for (const region of inventory.regionNames ?? []) {
      const [target, vpcs] = rgRegionLines(name, region);
      const label = `VPCs in ${region}`;
      let found: Obj[] | undefined;
      ran.push(target!);
      const t = await run(target!);
      if (!t.ok) {
        unchecked.push({ scope: label, reason: `the region could not be set: ${t.reason ?? 'the command failed'}` });
        continue;
      }
      ran.push(vpcs!);
      const r = await run(vpcs!);
      if (!r.ok) {
        unchecked.push({ scope: label, reason: r.reason ?? 'the command failed' });
        continue;
      }
      found = list(r.json);
      if (!found) {
        unchecked.push({ scope: label, reason: NOT_A_LIST });
        continue;
      }
      inventory.vpcs.push(...found.flatMap((o) => (str(o.id) ? [{ id: str(o.id)!, name: str(o.name) ?? str(o.id)!, status: str(o.status), region: crnPart(o.crn, 5) ?? region }] : [])));
      inventory.regionsRead.push(region);
    }
    dedupe(inventory);
  }
}
