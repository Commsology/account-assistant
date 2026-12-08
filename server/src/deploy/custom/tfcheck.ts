import type { CustomKind, TfFiles } from '../types.js';

/** The one provider version a build may use. */
export const TF_IBM_PROVIDER = '1.84.0';
/** The Terraform version the Schematics workspace is pinned to. */
export const TF_VERSION = 'terraform_v1.13';

/** What a build of each kind may create and look up. Anything not listed is refused. */
export const ALLOWED: Record<CustomKind, { resources: string[]; data: string[] }> = {
  'transit-gateway': { resources: ['ibm_tg_gateway', 'ibm_tg_connection'], data: [] },
};

const KIND_LABEL: Record<CustomKind, string> = { 'transit-gateway': 'Transit Gateway' };

const TOP_LEVEL = new Set(['terraform', 'provider', 'variable', 'locals', 'resource', 'data', 'output', 'module']);
/** `required_version` only pins; every other `terraform` setting (backend, cloud, experiments) is refused. */
const TERRAFORM_KEYS = new Set(['required_providers', 'required_version']);
const IBM_PROVIDER_KEYS = new Set(['region']);
/** The one credential the provider may be given: the app's short-lived IAM token, passed in as a sensitive variable. */
const TOKEN_VARIABLE = 'iam_token';
const TOKEN_REFERENCE = '${var.iam_token}';
const TOKEN_ONLY_IN_PROVIDER = 'the variable iam_token may be used only as the iam_token setting of the ibm provider';
const OUTPUT_KEYS = new Set(['value', 'description']);
/** The reason given when a gateway is not put in the build's own group. */
export const GROUP_REASON = 'the Transit Gateway must be in the build\'s resource group (${var.resource_group_id})';
/** The app sets these variables itself on the workspace, so the files may not give them a default. */
const APP_VARIABLES = new Set(['resource_group_id', 'deployment_tag', 'vpc_crns', 'global', TOKEN_VARIABLE]);
const VARIABLE_KEYS = new Set(['type', 'description', 'default']);
/** Only the token variable may be sensitive, and it must be a string. */
const TOKEN_VARIABLE_KEYS = new Set(['type', 'description', 'default', 'sensitive']);
/** Functions that compute from values only. Anything else, including every file reader, is refused. */
const FUNCTIONS = new Set([
  'toset', 'tolist', 'tomap', 'tostring', 'tonumber', 'tobool', 'index', 'length', 'concat', 'merge', 'lookup', 'format', 'join', 'split', 'element',
  'keys', 'values', 'flatten', 'distinct', 'contains', 'coalesce', 'try', 'can', 'one', 'zipmap', 'range', 'lower', 'upper', 'replace', 'substr',
  'trimspace', 'min', 'max', 'sort', 'reverse', 'slice', 'compact', 'setunion', 'setsubtract', 'setintersection', 'cidrsubnet', 'cidrhost',
]);
const FILE_FUNCTIONS = /^(file|templatefile|fileexists|fileset|abspath|pathexpand|dirname|basename)$|^file[a-z0-9]+$/i;
const BAD_EXPR = 'an expression is not allowed (only simple references, comparisons and approved functions)';
const IDENT = /[A-Za-z_][A-Za-z0-9_-]*/y;
const NUMBER = /-?[0-9]+(\.[0-9]+)?/y;
const FOR_EACH_VPCS = '${toset(var.vpc_crns)}';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** A Terraform JSON block is one object or an array of objects. Returns null for any other shape. */
function asObjects(v: unknown): Record<string, unknown>[] | null {
  if (isObject(v)) return [v];
  if (Array.isArray(v) && v.every(isObject)) return v as Record<string, unknown>[];
  return null;
}

/** Every string value in the tree, and every key at every depth. */
function walk(v: unknown, onString: (s: string) => void, onKey: (k: string) => void): void {
  if (typeof v === 'string') onString(v);
  else if (Array.isArray(v)) v.forEach((x) => walk(x, onString, onKey));
  else if (isObject(v)) for (const [k, x] of Object.entries(v)) { onKey(k); walk(x, onString, onKey); }
}

/**
 * Reads one `${...}` body starting after the opening. Returns the index of the closing brace, or -1 if anything is not allowed.
 * Only identifiers, `.`, `,`, brackets, `==`, `!=`, plain quoted strings, numbers and single spaces are accepted.
 */
function readExpression(s: string, start: number, why: Set<string>): number {
  let i = start;
  let prevIsValue = false;
  let tokens = 0;
  while (i < s.length) {
    const c = s[i];
    const code = s.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) { why.add(BAD_EXPR); return -1; }
    if (c === ' ') { i++; continue; }
    if (c === '}') {
      if (tokens === 0) { why.add(BAD_EXPR); return -1; }
      return i;
    }
    tokens++;
    if (c === '"') {
      let k = i + 1;
      while (k < s.length && s[k] !== '"') {
        const ch = s[k];
        const cc = s.charCodeAt(k);
        if (ch === '\\' || cc < 0x20 || cc > 0x7e || ((ch === '$' || ch === '%') && s[k + 1] === '{')) { why.add(BAD_EXPR); return -1; }
        k++;
      }
      if (k >= s.length) { why.add(BAD_EXPR); return -1; }
      if (s.slice(i, k).includes(TOKEN_VARIABLE)) why.add(TOKEN_ONLY_IN_PROVIDER);
      i = k + 1; prevIsValue = true; continue;
    }
    IDENT.lastIndex = i;
    const id = IDENT.exec(s);
    if (id) {
      const name = id[0];
      let k = i + name.length;
      while (s[k] === ' ') k++;
      if (FILE_FUNCTIONS.test(name)) why.add(`reading files is not allowed (${name})`);
      if (name === 'path' || name === 'terraform') why.add(`${name} references are not allowed`);
      if (name.includes(TOKEN_VARIABLE)) why.add(TOKEN_ONLY_IN_PROVIDER);
      // "var" must be followed at once by .name or ["name"]: a bare var, a computed key or a spaced reference could reach the token.
      if (name === 'var' && !/^(\.[A-Za-z_][A-Za-z0-9_-]*|\["[A-Za-z0-9_-]*"\])/.test(s.slice(i + 3))) why.add('a reference to var must be written var.name');
      if (s[k] === '(' && !FUNCTIONS.has(name)) why.add(`the function ${name} is not allowed`);
      i += name.length; prevIsValue = true; continue;
    }
    NUMBER.lastIndex = i;
    const num = NUMBER.exec(s);
    if (num && !(num[0][0] === '-' && prevIsValue)) { i += num[0].length; prevIsValue = true; continue; }
    if (s.startsWith('==', i) || s.startsWith('!=', i)) { i += 2; prevIsValue = false; continue; }
    if ('.,(['.includes(c) && !(c === '.' && s[i + 1] === '.')) { i++; prevIsValue = false; continue; }
    if (')]'.includes(c)) { i++; prevIsValue = true; continue; }
    why.add(BAD_EXPR);
    return -1;
  }
  why.add(BAD_EXPR);
  return -1;
}

/** Checks every template sequence in a string. Directives (`%{`) and escapes (`$${`) are refused outright. */
function checkExpressions(s: string, why: Set<string>): void {
  if (s.includes('%{') || s.includes('$${')) { why.add(BAD_EXPR); return; }
  let i = 0;
  for (let j = s.indexOf('${', i); j >= 0; j = s.indexOf('${', i)) {
    const end = readExpression(s, j + 2, why);
    if (end < 0) return;
    i = end + 1;
  }
}

/** The same tree without the one allowed use of the token: provider.ibm.iam_token, when it is exactly ${var.iam_token}. */
function withoutProviderToken(tf: Record<string, unknown>): Record<string, unknown> {
  const blocks = asObjects(tf.provider);
  if (!blocks) return tf;
  const strip = (cfg: Record<string, unknown>): Record<string, unknown> => {
    if (cfg[TOKEN_VARIABLE] !== TOKEN_REFERENCE) return cfg;
    const { [TOKEN_VARIABLE]: _drop, ...rest } = cfg;
    return rest;
  };
  const provider = blocks.map((b) => Object.fromEntries(Object.entries(b).map(([name, v]) => {
    const cfgs = asObjects(v);
    if (name !== 'ibm' || !cfgs) return [name, v];
    return [name, Array.isArray(v) ? cfgs.map(strip) : strip(cfgs[0])];
  })));
  return { ...tf, provider: Array.isArray(tf.provider) ? provider : provider[0] };
}

function scan(v: unknown, why: Set<string>): void {
  walk(v, (s) => checkExpressions(s, why), (k) => {
    if (k === 'provisioner' || k === 'connection') why.add('provisioners are not allowed');
    if (k.includes('${') || k.includes('%{')) why.add('a key may not contain an expression');
  });
}

function hasTemplate(v: unknown): boolean {
  let found = false;
  walk(v, (s) => { if (s.includes('${') || s.includes('%{') || s.includes('$$')) found = true; }, () => undefined);
  return found;
}

function checkFileName(name: string, why: Set<string>): void {
  const bad = !name.endsWith('.tf.json') || name === '.tf.json' || name.startsWith('.') || /[/\\]/.test(name) || name.includes('..')
    || name === 'override.tf.json' || name.endsWith('_override.tf.json');
  if (bad) why.add(`the file name "${name}" is not allowed: it must end in .tf.json, must not be an override file and must be a plain name`);
}

function checkTerraformBlock(blocks: Record<string, unknown>[], why: Set<string>): boolean {
  let pinned = false;
  for (const b of blocks) {
    for (const [k, v] of Object.entries(b)) {
      if (!TERRAFORM_KEYS.has(k)) { why.add(`the terraform setting "${k}" is not allowed`); continue; }
      if (k === 'required_version') continue;
      const rps = asObjects(v);
      if (!rps) { why.add('required_providers has a shape that is not understood'); continue; }
      for (const rp of rps) {
        for (const [name, spec] of Object.entries(rp)) {
          const ok = name === 'ibm' && isObject(spec) && Object.keys(spec).every((x) => x === 'source' || x === 'version')
            && spec.source === 'IBM-Cloud/ibm' && spec.version === TF_IBM_PROVIDER;
          if (ok) pinned = true;
          else why.add(`only IBM-Cloud/ibm ${TF_IBM_PROVIDER} is allowed as a provider`);
        }
      }
    }
  }
  return pinned;
}

/** True when some file declares the variable iam_token as a string with sensitive = true. */
function tokenVariableIsSensitive(files: TfFiles): boolean {
  for (const tf of Object.values(files)) {
    if (!isObject(tf)) continue;
    for (const b of asObjects(tf.variable) ?? []) {
      for (const body of asObjects(b[TOKEN_VARIABLE]) ?? []) if (body.sensitive === true && body.type === 'string') return true;
    }
  }
  return false;
}

function checkProviders(blocks: Record<string, unknown>[], tokenSensitive: boolean, why: Set<string>): void {
  for (const b of blocks) {
    for (const [name, v] of Object.entries(b)) {
      if (name !== 'ibm') { why.add('only the ibm provider may be configured'); continue; }
      const configs = asObjects(v);
      if (!configs) { why.add('the ibm provider block has a shape that is not understood'); continue; }
      for (const c of configs) {
        for (const [k, val] of Object.entries(c)) {
          if (k === TOKEN_VARIABLE) {
            if (val !== TOKEN_REFERENCE) why.add(`the ibm provider setting "iam_token" must be exactly ${TOKEN_REFERENCE}`);
            else if (!tokenSensitive) why.add('the ibm provider setting "iam_token" needs a variable iam_token of type string declared with sensitive = true');
          } else if (!IBM_PROVIDER_KEYS.has(k)) why.add(`the ibm provider setting "${k}" is not allowed; only region and iam_token may be set`);
        }
      }
    }
  }
}

function checkVariables(blocks: Record<string, unknown>[], why: Set<string>): void {
  for (const b of blocks) {
    for (const [name, v] of Object.entries(b)) {
      const bodies = asObjects(v);
      if (!bodies) { why.add('"variable" has a shape that is not understood'); continue; }
      for (const body of bodies) {
        const allowedKeys = name === TOKEN_VARIABLE ? TOKEN_VARIABLE_KEYS : VARIABLE_KEYS;
        for (const k of Object.keys(body)) if (!allowedKeys.has(k)) why.add(`the variable setting "${k}" is not allowed; only type, description and default may be set`);
        if (name === TOKEN_VARIABLE && (body.sensitive !== true || body.type !== 'string')) why.add('the variable iam_token must have type string and sensitive = true');
        if (own(body, 'default')) {
          if (APP_VARIABLES.has(name)) why.add(`the variable ${name} is set by the app and may not have a default`);
          else if (hasTemplate(body.default)) why.add(`the default of variable ${name} must be a plain value`);
        }
      }
    }
  }
}

/** Calls `fn` for each `type.name` body of a `resource` or `data` section. Returns false on an unknown shape. */
function eachBody(section: unknown, fn: (type: string, name: string, body: Record<string, unknown>) => void): boolean {
  const types = asObjects(section);
  if (!types) return false;
  for (const t of types) {
    for (const [type, instances] of Object.entries(t)) {
      const named = asObjects(instances);
      if (!named) return false;
      for (const n of named) {
        for (const [name, body] of Object.entries(n)) {
          const bodies = asObjects(body);
          if (!bodies) return false;
          bodies.forEach((b) => fn(type, name, b));
        }
      }
    }
  }
  return true;
}

const isTagFor = (v: unknown, deploymentId: string): boolean => v === '${var.deployment_tag}' || v === `aa-deployment:${deploymentId}`;

function checkGateway(body: Record<string, unknown>, deploymentId: string, why: Set<string>): void {
  if (own(body, 'count') || own(body, 'for_each')) why.add('the Transit Gateway may not use count or for_each');
  if (!Array.isArray(body.tags) || !body.tags.some((t) => isTagFor(t, deploymentId))) {
    why.add('the Transit Gateway must carry the deployment tag (${var.deployment_tag})');
  }
  if (body.resource_group !== '${var.resource_group_id}') {
    why.add(GROUP_REASON);
  }
}

function checkConnection(body: Record<string, unknown>, outsideCrns: string[], gateways: Set<string>, why: Set<string>): void {
  if (body.network_type !== 'vpc') why.add('a connection must have network_type "vpc"');
  const id = body.network_id;
  if (body.for_each !== FOR_EACH_VPCS || own(body, 'count')) why.add('the connection must use for_each over toset(var.vpc_crns), and no count');
  const fromVars = id === '${each.key}' && body.for_each === FOR_EACH_VPCS;
  const listed = typeof id === 'string' && !hasTemplate(id) && outsideCrns.includes(id);
  if (!fromVars && !listed) why.add('a connection names a network that is not one of the VPCs chosen for this build');
  const m = typeof body.gateway === 'string' ? /^\$\{ibm_tg_gateway\.([A-Za-z0-9_-]+)\.id\}$/.exec(body.gateway) : null;
  if (!m || !gateways.has(m[1])) why.add('a connection must join a Transit Gateway declared in these files');
}

export function checkTerraform(
  files: TfFiles,
  rules: { kind: CustomKind; deploymentId: string; outsideCrns: string[] },
): { ok: true } | { ok: false; reasons: string[] } {
  const why = new Set<string>();
  const allowed = own(ALLOWED, rules.kind) ? ALLOWED[rules.kind] : undefined;
  if (!allowed) return { ok: false, reasons: ['this kind of build is not known'] };
  const label = KIND_LABEL[rules.kind];
  const names = Object.keys(files);
  if (names.length === 0) return { ok: false, reasons: ['there are no Terraform files'] };
  let pinned = false;
  let gatewayCount = 0;
  const gateways = new Set<string>();
  const connections: Record<string, unknown>[] = [];
  const tokenSensitive = tokenVariableIsSensitive(files);

  for (const name of names) {
    const tf = files[name];
    checkFileName(name, why);
    if (!isObject(tf)) { why.add(`"${name}" is not a JSON object`); continue; }
    scan(withoutProviderToken(tf), why);
    for (const [key, value] of Object.entries(tf)) {
      if (key === 'module') { why.add('modules are not allowed'); continue; }
      if (!TOP_LEVEL.has(key)) { why.add(`the top-level key "${key}" is not allowed`); continue; }
      if (key === 'terraform' || key === 'provider') {
        const blocks = asObjects(value);
        if (!blocks) { why.add(`"${key}" has a shape that is not understood`); continue; }
        if (key === 'terraform') pinned = checkTerraformBlock(blocks, why) || pinned;
        else checkProviders(blocks, tokenSensitive, why);
      } else if (key === 'variable') {
        const blocks = asObjects(value);
        if (!blocks) why.add('"variable" has a shape that is not understood');
        else checkVariables(blocks, why);
      } else if (key === 'output') {
        const blocks = asObjects(value);
        if (!blocks || !blocks.every((b) => Object.values(b).every((x) => asObjects(x) !== null))) why.add('"output" has a shape that is not understood');
        else for (const b of blocks) for (const x of Object.values(b)) for (const body of asObjects(x) ?? []) {
          for (const k of Object.keys(body)) if (!OUTPUT_KEYS.has(k)) why.add(`the output setting "${k}" is not allowed; only value and description may be set`);
        }
      } else if (key === 'locals') {
        if (!asObjects(value)) why.add('"locals" has a shape that is not understood');
      } else if (key === 'resource' || key === 'data') {
        const section = key;
        const ok = eachBody(value, (type, instance, body) => {
          const list = section === 'resource' ? allowed.resources : allowed.data;
          if (own(body, 'provider') && body.provider !== 'ibm') why.add('the provider setting of a resource must be "ibm"');
          if (!list.includes(type)) {
            why.add(`${section === 'resource' ? 'resource' : 'data source'} ${type} is not on the list for a ${label} build`);
          } else if (section === 'resource' && type === 'ibm_tg_gateway') {
            gatewayCount++;
            gateways.add(instance);
            checkGateway(body, rules.deploymentId, why);
          } else if (section === 'resource' && type === 'ibm_tg_connection') connections.push(body);
        });
        if (!ok) why.add(`"${section}" has a shape that is not understood`);
      }
    }
  }
  // One gateway, and one connection resource that makes a connection per chosen VPC: the plan can then be read as the card shows it.
  if (gatewayCount !== 1) why.add('a Transit Gateway build declares exactly one ibm_tg_gateway resource');
  if (connections.length !== 1) why.add('a Transit Gateway build declares exactly one ibm_tg_connection resource, with for_each over toset(var.vpc_crns)');
  for (const c of connections) checkConnection(c, rules.outsideCrns, gateways, why);
  if (!pinned) why.add(`only IBM-Cloud/ibm ${TF_IBM_PROVIDER} is allowed as a provider, and it must be pinned in required_providers`);
  return why.size === 0 ? { ok: true } : { ok: false, reasons: [...why] };
}
