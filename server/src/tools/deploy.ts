import { z } from 'zod';
import { flavorOf, type Entry } from '../corpus/types.js';
import { verificationLabel } from '../corpus/marks.js';
import type { EntryMark } from '../store/types.js';
import { PLANNED, REMOVABLE, WAIT_FOR_VALIDATION, nothingDeployed } from '../deploy/actions.js';
import { DEPLOY_NOT_SET_UP } from '../deploy/credential.js';
import { DeployRefusal, HIDDEN_INPUT, isSecretInput, type DeployService } from '../deploy/service.js';
import { groupsOf, outsideItems } from '../deploy/fence.js';
import { inputLines, inputsDigest } from '../deploy/inputs.js';
import { planParts, partsProblem } from '../deploy/parts.js';
import { SEC_ITEMS, adrSchema, coverageProblem, designSchema, sizingSchema, type Design } from '../deploy/design.js';
import { MAY_HAVE_DISCOUNT, priceLinesOf } from '../deploy/prices.js';
import type { Deployment } from '../deploy/types.js';
import { createdBy, outsideName, priceWords, progressOf } from '../deploy/custom/words.js';
import { issue } from './propose.js';
import type { ReadTool, ToolContext, ToolDef, ToolResult } from './types.js';

export type DeployToolDeps = {
  /** The declared catalog type of each input of the flavor, by name. Undefined when unknown. */
  inputTypes?(entryId: string, flavor: string): Promise<Record<string, string>>;
  /** Names of the deployment's inputs that hold secrets. Their values are never shown. */
  passwordInputs(d: Deployment): Promise<string[]>;
  /** How far the deployment's package has been proved ("not yet built for real", "built for real on <date>", ...). Undefined when unknown. */
  verification?(entryId: string): Promise<string | undefined>;
  /** What deploys the entry ('projects', 'kubernetes-service', ...). Undefined when unknown. */
  deploysWith?(entryId: string): Promise<string | undefined>;
};

/** What deploys a corpus entry. */
export function deploysWithFrom(corpus: { ready(): Promise<void>; get(id: string): Entry | undefined }): NonNullable<DeployToolDeps['deploysWith']> {
  return async (entryId) => {
    await corpus.ready();
    return corpus.get(entryId)?.deploys_with;
  };
}

/** The verification label of a corpus entry, with the real builds recorded so far. */
export function verificationFrom(corpus: { ready(): Promise<void>; get(id: string): Entry | undefined }, listEntryMarks: () => Promise<EntryMark[]>): NonNullable<DeployToolDeps['verification']> {
  return async (entryId) => {
    await corpus.ready();
    const entry = corpus.get(entryId);
    return entry ? verificationLabel(entry, await listEntryMarks()) : undefined;
  };
}

/** The warning added to a card for a package nothing has built for real yet. */
const NOT_BUILT = 'Not yet built for real: this app has not built this for real, so the first build is untested.';

/** Finds a deployment's password-type inputs from its corpus entry and flavor. */
export function passwordInputsFrom(corpus: { ready(): Promise<void>; get(id: string): Entry | undefined }): DeployToolDeps['passwordInputs'] {
  return async (d) => {
    await corpus.ready();
    const entry = corpus.get(d.entry_id);
    const flavor = entry ? flavorOf(entry, d.flavor) : undefined;
    return (flavor?.inputs ?? []).filter((i) => i.type === 'password').map((i) => i.name);
  };
}

/** Declared input types from the corpus entry's flavor. */
export function inputTypesFrom(corpus: { ready(): Promise<void>; get(id: string): Entry | undefined }): NonNullable<DeployToolDeps['inputTypes']> {
  return async (entryId, flavorName) => {
    await corpus.ready();
    const entry = corpus.get(entryId);
    const flavor = entry ? flavorOf(entry, flavorName) : undefined;
    return Object.fromEntries((flavor?.inputs ?? []).map((i) => [i.name, i.type]));
  };
}

const value = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.array(z.record(z.string(), z.unknown())), z.record(z.string(), z.unknown())]);

/**
 * Converts a value to the input's declared catalog type. A string-type input keeps its text. Throws a DeployRefusal naming the input when the value does not fit.
 * `pattern`: the entry is a pattern built with Schematics, whose adapted Terraform arrives as the input `terraform`.
 */
export function decode(name: string, type: string | undefined, v: z.infer<typeof value>, listFromText = false, pattern = false): unknown {
  if (name === 'terraform' && type === undefined) {
    // The adapted Terraform of a pattern entry is not a declared input: it always arrives as JSON text for an object. No other entry takes it.
    if (!pattern) throw new DeployRefusal('The input terraform is only for a pattern entry; this entry does not take Terraform.');
    type = 'object';
  }
  if (type === undefined || type === 'string' || type === 'password') {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) throw new DeployRefusal(`The input ${name} must be text, not an object.`);
    return v;
  }
  // Only for a ROVS cluster: a list may also arrive as plain text such as "eu-de-1, eu-de-2". Catalog packages keep the JSON rule.
  if (listFromText && type === 'array' && typeof v === 'string' && !/^\s*[[{"]/.test(v)) return v.split(',').map((x) => x.trim()).filter((x) => x !== '');
  const bad = () => new DeployRefusal(`The input ${name} must be a ${type}.`);
  const read = (t: string): unknown => { try { return JSON.parse(t.trim()); } catch { throw bad(); } };
  // An object input may arrive as an object, as JSON text, or as JSON text that was encoded twice (text of a text).
  let parsed: unknown = typeof v === 'string' ? read(v) : v;
  if (type === 'object' && typeof parsed === 'string') parsed = read(parsed);
  const ok =
    type === 'number' ? typeof parsed === 'number'
    : type === 'boolean' ? typeof parsed === 'boolean'
    : type === 'array' ? Array.isArray(parsed)
    : type === 'object' ? parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    : true;
  if (!ok) throw bad();
  return parsed;
}

/** A custom build as the model sees it: state of the work, each fix attempt and what is outside the group. No ids, files or ledger. */
function customView(d: Deployment): Record<string, unknown> {
  const c = d.custom!;
  const progress = progressOf(d);
  return {
    ...(progress ? { progress } : {}),
    routing: c.routing,
    outside: c.outside.map(outsideName),
    price: priceWords(c.price),
    attempts: c.attempts.map((a) => ({ at: a.at, kind: a.kind, outcome: a.outcome, ...(a.reason ? { reason: a.reason } : {}) })),
  };
}

const refused = (reason: string): ToolResult => ({ data: { refused: true, reason }, unchecked: [], calls: [] });

const NO_SECOND_CLUSTER = 'Do not plan another cluster in this turn; tell the person why and ask what they want.';

/** The turns (one context each, made per user message) in which a cluster plan was refused. */
const clusterRefusedTurns = new WeakSet<ToolContext>();

const planInput = z.object({
  deployment_id: z.string().optional().describe('Only to change a planned deployment (state validated or validation_failed): the deployment_id plan_deployment returned. The entry and flavor must be the same.'),
  entry_id: z.string().describe('The id of a deployable corpus entry, exactly as search_corpus gave it.'),
  flavor: z.string().describe('The name of one of the entry\'s flavors.'),
  name: z.string().min(1).max(100).describe('A short name for this deployment.'),
  region: z.string().describe('The IBM Cloud region to deploy into, such as eu-de.'),
  extra_resource_groups: z.array(z.string()).optional().describe('Only when the design needs more than the build\'s main group: the names of extra resource groups, such as a group that already holds a network. Plain names only (letters, digits, - and _), at most 5. They are shown on the design and fixed when the build is first planned. Naming a group does not approve it: the user gets a card for each, to create it if it does not exist or to use it if it does, and the build can use a group only after that card is approved. Leave out when the main group is enough.'),
  inputs: z
    .array(z.object({ name: z.string(), value }))
    .describe('The package inputs the user chose, as name and value pairs. A number, true/false or list may be given as JSON text. For a pattern entry, the custom Terraform is one of these inputs, named terraform, with an object (or JSON text of an object) as its value. Do not include the resource group or the tags: the server sets them. The app does not take or store secrets: an input that holds a password, key or token (by name, at any depth, or in its text) is refused.'),
});

/** A design written now carries the roles, decision records and sizing the three tabs show. Designs stored earlier lack them and still render. */
const newDesignSchema = designSchema.extend({
  components: z.array(z.object({ name: z.string(), role: z.string() })).min(1).describe('The parts the plan builds, each with a one-sentence role.'),
  // The local service has no record of the corpus entries read in a conversation, so a decision's corpus_entry cannot be checked here and is dropped.
  adrs: z.array(adrSchema.omit({ corpus_entry: true })).min(1),
  sizing: z.array(sizingSchema),
});

const writeInput = z.object({
  deployment_id: z.string().describe('The deployment_id plan_deployment returned.'),
  design: newDesignSchema.describe('The solution design for the user to read.'),
});

/** What is wrong with a design, in words for the model, or undefined when it can be written. */
export function designProblem(d: Design, parts?: { name: string; role?: string }[], costed: string[] = [], priceLines: string[] = []): string | undefined {
  const missing = SEC_ITEMS.filter((i) => !d.security_ops.some((o) => o.item === i));
  if (missing.length) return `security_ops must cover all ${SEC_ITEMS.length} items; missing: ${missing.join(', ')}.`;
  const bare = d.security_ops.find((o) => o.provided === 'left out' && !o.note.trim());
  if (bare) return `Say why ${bare.item} is left out: a left out item needs a note.`;
  if (d.decisions.length === 0) return 'decisions must list the choices made for the user; it is empty.';
  if (!parts) return undefined;
  const names = parts.map((p) => p.name);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice !== undefined) return `Part names must be unique: "${twice}" appears twice.`;
  const clash = (d.adrs ?? []).find((a) => names.includes(a.number));
  if (clash) return `A part is named ${clash.number}, which is also a decision number; rename the part.`;
  const unnamed = priceLines.find((l) => !(d.sizing ?? []).some((r) => r.price_line === l));
  if (unnamed !== undefined) return `Price line ${unnamed} has no sizing row: add a sizing row with price_line set to ${unnamed}.`;
  return coverageProblem(d, parts, costed);
}

const NO_GROUP_ID = 'was recorded before the app kept group IDs, so the app will not delete it. Delete it in the IBM Cloud console if it is yours to remove.';

const proposeInput = z.object({
  deployment_id: z.string().describe('The deployment_id plan_deployment returned.'),
  action: z.enum(['deploy', 'remove', 'delete_groups']).describe('deploy: start the deployment. remove: remove the deployment and everything it created. delete_groups: only after the removal has finished (state removed), one card for each resource group this build created and has a stored ID for, to delete it if it is empty. A group recorded without an ID gets no card and is listed in no_card; it is deleted in the IBM Cloud console.'),
});

const getInput = z.object({ deployment_id: z.string().describe('The deployment_id plan_deployment returned.') });

/** The card text for building a ROVS cluster: size, zones and the price including the ROVS licence. */
function clusterSummary(d: Deployment): string {
  const c = d.cluster!;
  const total = c.workers_per_zone * c.zones.length;
  const price = d.cluster_preview?.price;
  const where = `${total} × ${c.flavor} in ${c.zones.map((z) => z.zone).join(', ')}`;
  return `Build ROVS cluster ${d.name}: ${where}, ${price ? `about ${price.per_hour} USD an hour (${price.per_month} a month) at list price, including the ROVS licence; ${MAY_HAVE_DISCOUNT}.` : 'price not read.'}`;
}

/** The groups line of a card: the one group, or the main group and the others in the design. */
function groupsLine(d: Deployment): string {
  const [main, ...others] = groupsOf(d);
  return others.length === 0 ? `Resource group: ${main}.` : `Main group: ${main}. Other groups in the design: ${others.join(', ')}.`;
}

/** The card text for a custom build: where the gateway is created, what it creates, what it touches outside its group, and the price. */
function customSummary(d: Deployment): string {
  const c = d.custom!;
  const outside = c.outside.length ? c.outside.map(outsideName).join(', ') : 'none';
  return `${d.name}: a Transit Gateway in ${c.location ?? d.region}; ${createdBy(c).length} to create; outside ${groupsOf(d).length > 1 ? 'these groups' : 'this group'}: ${outside}; price: ${priceWords(c.price)}`;
}

/**
 * The model's tools for deployments. All are non-strict (see NON_STRICT in registry.ts). Both act as the
 * signed-in user only: a deployment of another user is never found.
 */
/** Tells the model that validation is slow, so it waits instead of planning again. */
function validatingNote(since: string): string {
  const base = 'Validation usually takes 2 to 5 minutes.';
  const started = Date.parse(since);
  if (Number.isNaN(started)) return base;
  const n = Math.max(0, Math.floor((Date.now() - started) / 60_000));
  return `${base} Started ${n} minute${n === 1 ? '' : 's'} ago.`;
}

/** The four deployment tools' names, descriptions and inputs. The laptop lists the same ones and sends each call to the local service. */
export const DEPLOY_TOOL_DEFS: ToolDef[] = [
  {
    name: 'plan_deployment',
    description:
      'Start a deployment of a catalog package for the signed-in user. Each build has a main resource group, which the app names (aa- and the deployment id), and may have extra groups you name in extra_resource_groups; the user approves all of them with the design and they never change. The call checks that the user may create resources in the main group, makes the build\'s own IBM Cloud Projects project in it, adds a configuration and starts the validation (a plan only, nothing is built). Choose the catalog package that best fits the request: the card the user approves lists every input with its value and why the package was chosen. ' +
      'Returns {deployment_id, state, resource_group (the main group), resource_groups (when there are several), missing_inputs}: if missing_inputs is not empty, ask the user for those values and call again; nothing was created. ' +
      'If the state is planning, the build\'s main group does not exist yet, or an extra group is not approved yet, and the user was shown a card for each (create it, or use the existing group): once they approve them, call plan_deployment again with the same inputs and this deployment_id. ' +
      'Poll get_deployment until the state is validated or validation_failed. ' +
      'To change a planned deployment (for example another region), call plan_deployment again with its deployment_id; then write the design again before proposing. ' +
      'For a pattern entry, the adapted Terraform goes in inputs as the input named terraform (plan_deployment has no separate Terraform field): an object, or JSON text of an object, of file names ending .tf.json and their content, built only from the pattern\'s own Terraform. Routing and the other settings are inputs too; the Terraform variables are set by the app. ' +
      'For a ROVS cluster (a corpus entry that deploys with kubernetes-service) the inputs are the flavor\'s: name the VPC deployment, give zones as a list, and the check is read-only; the cluster is built only after the user approves the card. ' +
      'A refusal comes back as {refused, reason}: tell the user the reason.',
    input: planInput,
  },
  {
    name: 'get_deployment',
    description:
      'Read one of the user\'s deployments: its state, inputs (secret values are never shown), the validation preview with cost and compliance result, and any error. Once deployed, as_built is the latest record of what exists (read back from IBM Cloud) and as_built_versions is how many records there are. comments: only the open ones, which must be answered in write_design\'s comment_replies; answered_comments is how many were already answered. It reads IBM Cloud Projects first, so the state is current. ' +
      'A custom build (a pattern entry with adapted Terraform) has custom_build: progress (planning, compare, apply or removal), the resources outside the approved resource groups (each is named on the approval card with its group), the price, and each fix attempt with its outcome and reason; last_failure says why it failed. ' +
      'A ROVS cluster deployment also has cluster (the chosen zones, subnets, server type and version), cluster_preview (what it will create and the price) and progress (what exists so far). ' +
      'States: validating, validated, validation_failed, deploying, deployed, deploy_failed, removing, removed, remove_failed.',
    input: getInput,
  },
  {
    name: 'write_design',
    description:
      'Write the Solution Design Document for a deployment whose state is validated or validation_failed, and show it to the user. Each call stores a new version. ' +
      'design: intent; requirements; settings_explained (name, value, why, for the inputs the user chose); security_ops with one row for each of the 14 security and operations items (logging, monitoring, activity tracker, key protect encryption, backups, scc posture, workload protection, disaster recovery, high availability, network security, identity and access, compliance profile, day-2 operations and data protection), never skipping one, saying whether it is provided by the package, added or left out (a left out item needs a note); operations (day-2 tasks); decisions (the choices you made for the user, never empty); components (the app lists the parts from the plan and get_deployment returns them as plan_parts: give one component for each, with exactly that name and a one-sentence role; a plan part left out, or a part the plan does not build, is refused); adrs (one decision record for each decision, every component covered by at least one, each rejected alternative with its reason (or "no alternative considered" with the reason), the trade-off, the risks and the basis; An alternative is the assistant\'s reasoning unless a basis is cited. Never present it as a fact from IBM. The basis is a corpus entry, an IBM page or a command result you read in this conversation, or "the assistant\'s judgement". The number looks like ADR-1; status proposed, because the app shows accepted once the user approves the design); sizing (one row for each assumption behind the price: assumption, the component, value, basis "given by you" or "assumption, not measured", why, and the ADR it belongs to; one row for each price line the plan shows, with price_line set to the line\'s label (for example Monthly estimate, Worker part per worker per hour, Gateway price; totals and counts need none), because the price itself is read from IBM\'s estimate, never written by you); the user sees three views of the design: Components, Decisions and Cost; every security_ops row also names its ADR in adr; comment_replies (one {comment_id, reply} for every open comment the user left on an earlier version, reply one line of at most 300 characters; a new version is refused while any open comment has no reply). ' +
      'Returns {sdd_version}; the app shows the user a button to open the document. A refusal comes back as {refused, reason}: tell the user the reason.',
    input: writeInput,
  },
  {
    name: 'propose_deployment',
    description:
      'Show the user an approval card to deploy a validated deployment (action deploy), or to remove a deployment and everything it created (action remove); remove also discards a planned deployment (validated or validation_failed) that was never deployed, and a build stuck in planning (its resource group card was never approved). ' +
      'Nothing is built or removed until the user approves the card in the app; it is never automatic. For deploy, write_design must have been called for the current settings first, and the state must be validated. ' +
      'Returns {status: awaiting_approval}, or {refused, reason}: tell the user the reason.',
    input: proposeInput,
  },
];

const def = (name: string): ToolDef => DEPLOY_TOOL_DEFS.find((d) => d.name === name)!;

export function deployTools(service: DeployService, deps: DeployToolDeps): ReadTool[] {
  const who = async (ctx: ToolContext): Promise<string> => {
    if (!ctx.changes) throw new DeployRefusal('Deployments need a signed-in user.');
    return (await ctx.changes.identity()).iamId;
  };

  const plan: ReadTool = {
    ...def('plan_deployment'),
    async run(ctx, raw): Promise<ToolResult> {
      const q = planInput.parse(raw);
      if (!service.configured()) return refused(DEPLOY_NOT_SET_UP);
      const types = (await deps.inputTypes?.(q.entry_id, q.flavor)) ?? {};
      const inputs: Record<string, unknown> = {};
      let isCluster = false;
      try {
        const deploysWith = await deps.deploysWith?.(q.entry_id);
        isCluster = deploysWith === 'kubernetes-service';
        if (isCluster && clusterRefusedTurns.has(ctx)) return refused(NO_SECOND_CLUSTER);
        const fromText = deploysWith === 'kubernetes-service';
        for (const { name, value: v } of q.inputs) inputs[name] = decode(name, types[name], v, fromText, deploysWith === 'schematics');
        const d = await service.plan(ctx, { entry_id: q.entry_id, flavor: q.flavor, name: q.name, region: q.region, inputs, ...(q.deployment_id ? { deployment_id: q.deployment_id } : {}), ...(q.extra_resource_groups ? { extra_groups: q.extra_resource_groups } : {}) });
        const groups = groupsOf(d);
        const where = { resource_group: d.resource_group, ...(groups.length > 1 ? { resource_groups: groups } : {}), ...(d.requested_groups ? { requested_groups: d.requested_groups } : {}) };
        if (d.state === 'planning') {
          // A group the build will use does not exist: the app offers to create each one, on a card like any other change.
          const cards: ToolResult[] = [];
          for (const { name: group, exists } of d.pending_groups ?? [{ name: d.resource_group, exists: false }]) {
            const card = await issue(ctx, exists ? 'use_resource_group' : 'create_resource_group', 'Create', {
              id: d.id,
              crn: '',
              name: d.name,
              region: d.region,
              params: { deployment_id: d.id, resource_group: group },
              summary: exists
                ? `Allow ${d.name} to use the existing resource group ${group}. The build may then change things in it.`
                : `Create the resource group ${group} for ${d.name}.`,
            }, []);
            cards.push(card);
          }
          const shown = cards.length === 1 ? { card: cards[0].data } : { cards: cards.map((c) => c.data) };
          return { ...cards[0], data: { deployment_id: d.id, state: d.state, ...where, missing_inputs: [], ...shown } };
        }
        return { data: { deployment_id: d.id, state: d.state, ...where, missing_inputs: [] }, unchecked: [], calls: [] };
      } catch (e) {
        if (e instanceof DeployRefusal) {
          if (e.missing) return { data: { deployment_id: '', state: 'planning', missing_inputs: e.missing }, unchecked: [], calls: [] };
          if (isCluster && e.kind === 'profile') {
            clusterRefusedTurns.add(ctx);
            return refused(`${e.message} ${NO_SECOND_CLUSTER}`);
          }
          return refused(e.message);
        }
        throw e;
      }
    },
  };

  const get: ReadTool = {
    ...def('get_deployment'),
    async run(ctx, raw): Promise<ToolResult> {
      const { deployment_id } = getInput.parse(raw);
      if (!service.configured()) return refused(DEPLOY_NOT_SET_UP);
      const iamId = await who(ctx);
      const unchecked: ToolResult['unchecked'] = [];
      let d: Deployment | undefined;
      try {
        d = await service.refresh(iamId, deployment_id);
      } catch (e) {
        if (e instanceof DeployRefusal) return refused(e.message);
        d = await service.get(iamId, deployment_id);
        if (!d) return refused(`No deployment ${deployment_id} was found.`);
        unchecked.push({ scope: 'state refresh', reason: e instanceof Error && e.message ? e.message : 'IBM Cloud Projects could not be read' });
      }
      const secret = new Set(await deps.passwordInputs(d));
      const inputs = Object.fromEntries(Object.entries(d.inputs).map(([k, v]) => [k, secret.has(k) || isSecretInput(k) ? HIDDEN_INPUT : v]));
      const { as_built: versions, comments: all, custom: _custom, ...rest } = d;
      const open = (all ?? []).filter((c) => c.status === 'open');
      const latest = versions?.at(-1);
      return { data: { ...rest, inputs, plan_parts: planParts(d), ...(d.custom ? { custom_build: customView(d) } : {}), ...(all ? { comments: open, answered_comments: all.length - open.length } : {}), ...(latest ? { as_built: latest, as_built_versions: versions?.length } : {}), ...(d.state === 'validating' ? { note: validatingNote(d.validating_since ?? d.created) } : {}) }, unchecked, calls: [] };
    },
  };

  const write: ReadTool = {
    ...def('write_design'),
    async run(ctx, raw): Promise<ToolResult> {
      const { deployment_id, design } = writeInput.parse(raw);
      if (!service.configured()) return refused(DEPLOY_NOT_SET_UP);
      const iamId = await who(ctx);
      const planned = await service.get(iamId, deployment_id);
      const problem = (planned ? partsProblem(planParts(planned), design.components.map((c) => c.name)) : undefined) ?? designProblem(design, design.components, [...new Set(design.sizing.map((r) => r.part))], (planned ? priceLinesOf(planned).lines : []).filter((l) => l.priced).map((l) => l.item));
      if (problem) return refused(problem);
      try {
        const version = await service.saveDesign(iamId, deployment_id, design);
        const d = await service.get(iamId, deployment_id);
        ctx.emit({ event: 'document', data: { deployment_id, kind: 'sdd', version, title: `Design for ${d?.name ?? deployment_id}` } });
        return { data: { sdd_version: version }, unchecked: [], calls: [] };
      } catch (e) {
        if (e instanceof DeployRefusal) return refused(e.message);
        throw e;
      }
    },
  };

  const propose: ReadTool = {
    ...def('propose_deployment'),
    async run(ctx, raw): Promise<ToolResult> {
      const { deployment_id, action } = proposeInput.parse(raw);
      if (!service.configured()) return refused(DEPLOY_NOT_SET_UP);
      const iamId = await who(ctx);
      let d: Deployment | undefined;
      try {
        d = await service.refresh(iamId, deployment_id);
      } catch (e) {
        if (e instanceof DeployRefusal) return refused(e.message);
        return refused('The current state of the deployment could not be read from IBM Cloud Projects, so no card was made. Try again.');
      }
      if (action === 'delete_groups') {
        if (d.state !== 'removed') return refused(`The removal of ${d.name} is not finished (it is ${d.state}). No card to delete its resource groups is offered until its resources are gone.`);
        const made = d.created_groups ?? [];
        if (made.length === 0) return refused(`${d.name} created no resource group that is left to delete.`);
        // A group with no stored ID is never deleted by the app, so no card is offered for it.
        const noCard = made.filter((g) => !d.created_group_ids?.[g]).map((g) => ({ resource_group: g, reason: NO_GROUP_ID }));
        if (noCard.length === made.length) return refused(`No card is offered: ${noCard.map((n) => n.resource_group).join(', ')} ${NO_GROUP_ID}`);
        const cards: ToolResult[] = [];
        for (const group of made.filter((g) => d.created_group_ids?.[g])) {
          cards.push(
            await issue(ctx, 'delete_resource_group', 'Delete', {
              id: d.id,
              crn: '',
              name: d.name,
              region: d.region,
              params: { deployment_id: d.id, resource_group: group },
              summary: `Delete the resource group ${group}, which ${d.name} created. IBM Cloud refuses the delete if anything is left in it; the app also checks that no other build of yours uses it.`,
            }, []),
          );
        }
        const shown = cards.length === 1 ? { card: cards[0].data } : { cards: cards.map((c) => c.data) };
        return { ...cards[0], data: { deployment_id: d.id, state: d.state, ...shown, ...(noCard.length > 0 ? { no_card: noCard } : {}) } };
      }
      const latest = d.sdd?.length ? d.sdd[d.sdd.length - 1] : undefined;
      if (action === 'deploy') {
        if (d.state !== 'validated') return refused(`Only a validated deployment can be deployed; this one is ${d.state}.`);
        if (d.approved) return refused('A deploy of this deployment was already approved.');
        // Rights can be lost after the plan was made; the deployer would still act.
        const reason = await service.createRefusal(ctx, d);
        if (reason) return refused(reason);
        if (!latest || latest.config_version !== d.config_version) {
          return refused('Write the design for the current settings with write_design first: the user approves a deployment by approving its design.');
        }
      } else if (d.state === 'validating') {
        return refused(WAIT_FOR_VALIDATION);
      } else if (!REMOVABLE.includes(d.state) && !PLANNED.includes(d.state) && !nothingDeployed(d) && !((d.engine === 'cluster' || d.engine === 'custom') && d.state === 'deploying')) {
        return refused(`Only a deployed deployment, a planned one, a ROVS cluster or custom build being built, or one that failed to deploy or remove, can be removed; this one is ${d.state}.`);
      } else {
        const inUse = await service.vpcInUse(d);
        if (inUse) return refused(inUse);
      }
      const planned = action === 'remove' && (PLANNED.includes(d.state) || nothingDeployed(d));
      // A catalog build's card lists every input with its value, and signs the list: a later change to any input makes the card stale.
      const catalog = action === 'deploy' && d.engine !== 'cluster' && d.engine !== 'custom';
      const lines = catalog ? inputLines(d) : undefined;
      if (catalog && !lines) return refused('This deployment was planned before the app listed every input on the card. Plan it again with plan_deployment (same deployment_id) so the card can show every input.');
      const customDeploy = action === 'deploy' && d.engine === 'custom';
      const openComments = (d.comments ?? []).filter((c) => c.status === 'open').length;
      const cost = d.preview?.monthly_cost ? `${d.preview.monthly_cost}${d.preview.currency ? ` ${d.preview.currency}` : ''} a month at list price (${MAY_HAVE_DISCOUNT})` : 'cost not reported';
      const warn = (d.engine === 'cluster' || d.engine === 'custom') && action === 'deploy' && (await deps.verification?.(d.entry_id)) === 'not yet built for real' ? ` ${NOT_BUILT}` : '';
      const summary =
        action === 'deploy' && d.engine === 'cluster' && d.cluster
          ? `${clusterSummary(d)}${openComments > 0 ? ` ${openComments} open comment${openComments === 1 ? '' : 's'} on the design.` : ''}${warn}`
          : action === 'deploy' && d.engine === 'custom' && d.custom
          ? `${customSummary(d)}${openComments > 0 ? ` ${openComments} open comment${openComments === 1 ? '' : 's'} on the design.` : ''}${warn}`
          : action === 'deploy'
          ? `Deploy ${d.name} to ${d.region}: ${cost}, ${d.preview?.add ?? 0} resources to add${openComments > 0 ? `, ${openComments} open comment${openComments === 1 ? '' : 's'} on the design` : ''}`
          : planned
            ? `Discard the planned deployment ${d.name}. Nothing was deployed.`
            : `Remove ${d.name} and everything it created`;
      return issue(
        ctx,
        action === 'deploy' ? 'deploy_package' : 'remove_deployment',
        action,
        {
          id: d.id,
          crn: '',
          name: d.name,
          region: d.region,
          params: { deployment_id: d.id, resource_group: d.resource_group, resource_groups: groupsOf(d), ...(customDeploy && d.custom ? { outside_changes: outsideItems(d.custom.outside) } : {}), sdd_version: latest?.version ?? 0, config_version: d.config_version ?? 0, ...(lines ? { inputs: lines, inputs_digest: inputsDigest(d.inputs) } : {}), ...(planned ? { planned: true } : {}) },
          summary: `${summary}${summary.endsWith('.') ? '' : '.'} ${groupsLine(d)}`,
        },
        [],
      );
    },
  };

  return [plan, get, write, propose];
}
