import { BUILDS_NOT_AVAILABLE, canBuild } from '../access.js';
import { randomBytes } from 'node:crypto';
import { flavorOf, type Entry } from '../corpus/types.js';
import { canCreate as realCanCreate, type CreateService } from '../ibm/canCreate.js';
import type { Store } from '../store/types.js';
import type { ToolContext } from '../tools/types.js';
import { DEPLOY_NOT_SET_UP, type DeployerAuth } from './credential.js';
import type { ProjectsClient } from './projects.js';
import type { Design } from './design.js';
import { diffAsBuilt } from './drift.js';
import { buildAsBuilt, NOT_LEFTOVERS } from './asbuilt.js';
import { ProjectsError } from './projects.js';
import { BUSY, acquire, inflight } from './inflight.js';
import type { Found, SearchClient } from './search.js';
import type { AsBuilt, Comment, Deployment } from './types.js';
import { upgradeDeployment } from './types.js';
import { redactSecrets } from './redact.js';
import { logger } from '../logger.js';
import { placeResources } from './placement.js';
import type { VpcClient } from './vpc.js';
import type { KsClient } from './cluster/ks.js';
import type { Platform } from './cluster/platform.js';
import { readClusterPrice } from './cluster/pricing.js';
import { planCluster } from './cluster/plan.js';
import { stepCluster } from './cluster/steps.js';
import { readBackClusterChecked } from './cluster/readback.js';
import type { SchematicsClient } from './custom/schematics.js';
import type { TgwClient } from './custom/tgw.js';
import { readTgwPrice } from './custom/pricing.js';
import { readSchematicsJobError } from './custom/schematics-log.js';
import { WORKSPACE_LOCATION, planCustom, refreshCustom } from './custom/plan.js';
import { stepCustom } from './custom/steps.js';
import { readCustom } from './custom/readback.js';
import { SECRET_INPUT, secretRefusal } from './secretInput.js';
import { UNKNOWN } from '../changes/recorder.js';
import { noFixer, type Fixer } from './custom/fix.js';
import type { Faults } from './custom/faults.js';
import { DeployRefusal } from './refusal.js';
import { checkGroupInputs, checkGroupNames, groupFor, groupsOf, withoutLeadingComments } from './fence.js';
import { completeInputs } from './inputs.js';

/** An undeploy job that finished well. "passed" is kept in case IBM Cloud uses it. */
const UNDEPLOY_OK = new Set(['succeeded', 'passed']);

/** Shown in place of a secret value. */
export { HIDDEN_INPUT } from './secretInput.js';

/** A request the server will not carry out. The message is safe to show to the model and the user. */
export const COMMENTS_CLOSED = 'Comments can be added while the design can still change: before the deployment is approved.';

export { DeployRefusal };

export type PlanInput = {
  entry_id: string;
  flavor: string;
  name: string;
  region: string;
  inputs: Record<string, unknown>;
  /** Set to change a planned deployment (same package and flavor) instead of starting a new one. */
  deployment_id?: string;
  /** Names of groups the design asks to add to the build's main group. Each is approved only by its own card. Fixed when the build is first planned; on a re-plan it must match the stored list or be left out. */
  extra_groups?: string[];
};

export type DeployDeps = {
  projects: ProjectsClient;
  auth: DeployerAuth;
  store: Store;
  /** Reads back what exists by tag. Without it the read-back is unknown. */
  search?: SearchClient;
  /** Reads where the VPC resources sit. Without it, or when it fails, the record has no placement. */
  vpc?: VpcClient;
  corpus: { ready(): Promise<void>; get(id: string): Entry | undefined };
  /** The account the app belongs to. Builds run only for callers whose key is from it; unset, no one may build. */
  appAccount?: string;
  canCreate?: typeof realCanCreate;
  /** Kubernetes Service, resource controller and price list. The resource controller (platform) finds each build's group; without ks and platform a cluster cannot be planned. */
  ks?: KsClient;
  platform?: Platform;
  price?: typeof readClusterPrice;
  /** Schematics, Transit Gateway and the catalog price, for custom builds. Without schematics, tgw and platform a custom build cannot be planned. */
  schematics?: SchematicsClient;
  tgw?: TgwClient;
  tgwPrice?: typeof readTgwPrice;
  /** Offers a fix when a custom build's apply fails, after the built-in rules. Without it only the rules can fix a build. */
  fixer?: Fixer;
  /** Test-only faults, from AA_TEST_FAULTS. Absent in normal running. */
  faults?: Faults;
  /** The fetch used to read Schematics job logs. Default: the global fetch. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** Names this server copy in the step lease of a cluster deployment. Default: random, once per service. */
  leaseOwner?: string;
  /** Waits between taking a step lease and checking it is still ours. Default 2000 ms. */
  stepSettle?: () => Promise<void>;
  newId?: () => string;
  /** How long a comment or a design waits for a busy deployment, in ms. Default 5000. */
  busyWaitMs?: number;
};

/** The shape the stores accept for an ID. Anything else cannot name a deployment. */
const SAFE_ID = /^[A-Za-z0-9_.:-]+$/;
const FENCE_REFUSAL = 'This package cannot be placed in an allowed resource group and tagged, so it cannot be deployed safely from here.';

/** Minutes before a state that Projects does not show yet is taken to be a job that never started. */
const SETTLE_MINUTES = 5;
/** Minutes to wait after undeploy finished for the leftovers to clear. */
const REMOVAL_WAIT_MINUTES = 15;
/** A removal not finished by Projects after this long is given up on. */
const REMOVAL_CEILING_MINUTES = 120;
/** Failed config deletes before the removal is called failed. */
const DELETE_ATTEMPTS = 3;
/** How many times a group just created is looked up before the app gives up, with a wait between. */
const GROUP_LOOKUPS = 5;

/** Shown when Projects was asked to validate and never did. */
const VALIDATION_NOT_STARTED = 'Validation could not be started; change it again or discard it';

const isSecretName = (n: string) => n.toLowerCase() === 'ibmcloud_api_key';

/** Whether a value, or any string inside it, is a Projects reference (`ref:/configs/...`), which Projects would resolve across the shared project. */
const hasRef = (v: unknown): boolean =>
  typeof v === 'string' ? v.trim().toLowerCase().startsWith('ref:') : Array.isArray(v) ? v.some(hasRef) : v !== null && typeof v === 'object' ? Object.values(v).some(hasRef) : false;

/** Names that look like they hold a secret, whatever the catalog says their type is. */
export { SECRET_INPUT };
export const isSecretInput = (name: string): boolean => SECRET_INPUT.test(name);

export class DeployService {
  /** Who holds a cluster step lease. Internal: used by deploy/cluster/steps. */
  readonly stepOwner: string;

  constructor(private readonly deps: DeployDeps) {
    this.stepOwner = deps.leaseOwner ?? randomBytes(8).toString('hex');
  }

  /** Internal: used by deploy/cluster/steps. */
  stepSettle(): Promise<void> {
    return this.deps.stepSettle ? this.deps.stepSettle() : new Promise((r) => setTimeout(r, 2000));
  }

  private now(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  /** Records the refusal, then refuses. */
  private async refuse(ctx: ToolContext, iamId: string, reason: string, missing?: string[], code?: DeployRefusal['code'], kind?: DeployRefusal['kind']): Promise<never> {
    await this.deps.store.appendRecord({
      time: this.now(),
      iam_id: iamId,
      type: 'tool_call',
      model: ctx.changes?.model ?? 'claude',
      conversation_id: ctx.conversationId || UNKNOWN,
      model_version: (await ctx.changes?.modelVersion?.().catch(() => undefined)) || UNKNOWN,
      detail: { tool: 'plan_deployment', refused: reason },
    });
    throw new DeployRefusal(reason, missing, code, kind);
  }

  /**
   * Checks a request and, if it passes, creates the build's own Projects project in the build's resource group, adds a config
   * to it and starts validation. The group is the harness's suggestion for a new build (`aa-<id>`) and is never changed after.
   * When that group does not exist yet, only a `planning` record is stored, so the tool can offer a card to create it.
   * Nothing is created in IBM Cloud or the store on a refusal, or when required inputs are missing.
   */
  async plan(ctx: ToolContext, input: PlanInput): Promise<Deployment> {
    if (!ctx.changes) throw new DeployRefusal('Deployments need a signed-in user.');
    const { iamId, accountId } = await ctx.changes.identity();
    const refuse = (reason: string, missing?: string[], code?: DeployRefusal['code'], kind?: DeployRefusal['kind']) => this.refuse(ctx, iamId, reason, missing, code, kind);
    /** Turns a refusal thrown by a check into a recorded one. */
    const fenced = async (check: () => void): Promise<void> => {
      try {
        check();
      } catch (e) {
        if (e instanceof DeployRefusal) await refuse(e.message);
        throw e;
      }
    };

    if (!canBuild(accountId, this.deps.appAccount)) return refuse(BUILDS_NOT_AVAILABLE);
    if (!this.deps.auth.configured()) return refuse(DEPLOY_NOT_SET_UP);
    let existing: Deployment | undefined;
    if (input.deployment_id !== undefined) {
      const stored = await this.get(iamId, input.deployment_id);
      if (!stored) return refuse(`No deployment ${input.deployment_id} was found.`);
      // The group is the one stored with the build: a request for another is refused before anything is read from IBM Cloud.
      await fenced(() => checkGroupInputs(input.inputs, groupsOf(stored)));
      if (stored.entry_id !== input.entry_id || stored.flavor !== input.flavor) return refuse('Plan a new deployment for a different package.');
      if (stored.state === 'planning') {
        existing = stored;
      } else {
        try {
          existing = await this.refresh(iamId, input.deployment_id);
        } catch (e) {
          if (e instanceof DeployRefusal) return refuse(e.message);
          existing = stored;
        }
        if (existing.state !== 'validated' && existing.state !== 'validation_failed') {
          return refuse(`This deployment is ${existing.state}; it cannot be changed now.`);
        }
      }
    }
    const rest = async (): Promise<Deployment> => {
      await this.deps.corpus.ready();
      const entry = this.deps.corpus.get(input.entry_id);
      if (!entry) return refuse(`No corpus entry has the id ${input.entry_id}.`);
      // Before any engine: a secret in any input is refused for every kind of deployment.
      const secretReason = secretRefusal(input.inputs);
      if (secretReason) return refuse(secretReason);
      if (entry.type === 'deployable' && entry.deploys_with === 'kubernetes-service') {
        try {
          return await planCluster(this, ctx, input, existing, entry);
        } catch (e) {
          if (e instanceof DeployRefusal) return refuse(e.message, e.missing, e.code, e.kind);
          throw e;
        }
      }
      if (entry.type === 'pattern' && entry.deploys_with === 'schematics') {
        try {
          return await planCustom(this, ctx, input, existing, entry);
        } catch (e) {
          if (e instanceof DeployRefusal) return refuse(e.message, e.missing, e.code);
          throw e;
        }
      }
      if (entry.type !== 'deployable' || entry.deploys_with !== 'projects') {
        return refuse(`${entry.title} cannot be deployed from here: it is not a package that deploys with IBM Cloud Projects.`);
      }
      const flavor = flavorOf(entry, input.flavor);
      if (!flavor) {
        const names = (entry.flavors ?? []).map((f) => f.name).join(', ') || 'none';
        return refuse(`${entry.title} has no flavor ${input.flavor}. Its flavors are: ${names}.`);
      }

      const names = new Set(flavor.inputs.map((i) => i.name));
      if (!names.has('existing_resource_group_name') || !names.has('resource_tags')) return refuse(FENCE_REFUSAL);

      // The group comes before the other input checks, so a wrong group is always told as the group.
      const id = existing?.id ?? (this.deps.newId ?? (() => `d-${randomBytes(4).toString('hex')}`))();
      const group = existing?.resource_group ?? groupFor(id);
      let requested!: string[];
      await fenced(() => {
        requested = this.requestedGroups(input.extra_groups, existing, group);
      });
      // Only groups whose card the user approved count: what the model asked for is never enough.
      const groups = existing ? groupsOf(existing) : [group];
      // A list or object input given as text could hide a group the walk cannot read, so only structured data is taken.
      // An input whose catalog default is a list or object counts as one, whatever type the catalog gives it.
      // Read like the fence reads it, so a comment before the list does not hide it; a comment never closed counts as a list.
      const listLike = (d: string): boolean => {
        const t = withoutLeadingComments(d);
        return t === undefined || /^[[{]/.test(t);
      };
      const isList = (i: (typeof flavor.inputs)[number]): boolean => i.type === 'array' || i.type === 'object' || (typeof i.default === 'string' && listLike(i.default));
      const asText = flavor.inputs.find((i) => isList(i) && typeof input.inputs[i.name] === 'string');
      if (asText) return refuse(`The input ${asText.name} must be given as structured data, not text, so its resource group can be checked.`);
      await fenced(() => checkGroupInputs(input.inputs, groups));

      const secrets = new Set(flavor.inputs.filter((i) => i.type === 'password').map((i) => i.name));
      const known = new Set(flavor.inputs.map((i) => i.name));
      // The app does not take or store secrets: a secret in any input, at any depth, refuses the plan. Only the path is named.
      for (const k of Object.keys(input.inputs)) {
        const path = isSecretName(k) || secrets.has(k) ? k : null;
        if (path) return refuse(`The input ${path} looks like a secret. The app does not take or store secrets, so give it no secret value; set it in the IBM Cloud console or in IBM Cloud Projects instead.`);
      }
      const needs = flavor.inputs.filter((i) => i.required && (i.default === undefined || i.default === null) && !isSecretName(i.name) && (i.type === 'password' || isSecretInput(i.name))).map((i) => i.name);
      if (needs.length > 0) return refuse(`${flavor.name} needs ${needs.join(', ')}, which ${needs.length === 1 ? 'is a secret' : 'are secrets'}. The app does not take or store secrets and cannot supply one, so it cannot deploy this package; deploy it from the IBM Cloud console or IBM Cloud Projects.`);
      const given: Record<string, unknown> = {};
      const unknown: string[] = [];
      for (const [k, v] of Object.entries(input.inputs)) {
        if (!known.has(k)) unknown.push(k);
        else given[k] = v;
      }
      if (unknown.length > 0) {
        return refuse(`The flavor ${flavor.name} has no input named ${unknown.join(', ')}. Known inputs: ${[...known].filter((n) => !isSecretName(n) && !secrets.has(n) && !isSecretInput(n)).join(', ')}.`);
      }

      for (const [k, v] of Object.entries(given)) {
        if (hasRef(v)) return refuse(`The input ${k} holds a reference (ref:). Give the value itself; references to other configurations are not allowed.`);
      }
      // A tag the model supplied that looks like ours is dropped: only the server may say which deployment a resource belongs to.
      const tags = (Array.isArray(given.resource_tags) ? given.resource_tags.map(String) : []).filter((t) => !t.trim().toLowerCase().startsWith('aa-deployment:'));
      // Every input the catalog lists gets an explicit value, as in the console's form: the app's own settings, then the model's
      // value, then the app's proposal, then the package's default. Nothing is left for the package to fill in.
      let full!: ReturnType<typeof completeInputs>;
      await fenced(() => {
        full = completeInputs(
          flavor.inputs,
          {
            app: { ...(names.has('region') ? { region: input.region } : {}), existing_resource_group_name: group, resource_tags: [...tags, `aa-deployment:${id}`] },
            given,
          },
          (i) => i.type === 'password' || isSecretInput(i.name),
          isSecretName,
        );
      });
      // The defaults the app adds pass the same checks as the model's values.
      for (const [k, v] of Object.entries(full.defaults)) {
        if (hasRef(v)) return refuse(`The input ${k} holds a reference (ref:) as its package default. References to other configurations are not allowed.`);
      }
      await fenced(() => checkGroupInputs(full.defaults, groups));
      const inputs = full.inputs;
      const inputSet = full.set;
      // Projects wants text for an input the catalog types as text, so a list or object for one is sent as JSON text. The stored inputs stay data.
      const asProjects = (all: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v !== null && typeof v === 'object' && flavor.inputs.find((i) => i.name === k)?.type === 'string' ? JSON.stringify(v) : v]));
      if (full.missing.length > 0) return refuse(`These required inputs are missing: ${full.missing.join(', ')}.`, full.missing);

      const { projects } = this.deps;
      if (existing && existing.state !== 'planning') {
        // The same config and id: the designs already written stay, but none matches the new config version, so a new one is needed.
        const { project_id: pid, config_id: cid } = existing;
        let version: number;
        try {
          // Projects may merge the new inputs into the old ones: clear any value an older plan left there that this set no longer has.
          const stale = Object.fromEntries(Object.keys(existing.inputs).filter((k) => !(k in inputs)).map((k) => [k, null]));
          version = (await projects.updateInputs(pid!, cid!, { ...stale, ...asProjects(inputs) })).version;
        } catch (e) {
          const why = e instanceof Error && e.message ? e.message : 'IBM Cloud Projects failed.';
          return refuse(`IBM Cloud Projects could not change the deployment: ${why}`);
        }
        // Projects now holds the new inputs. Record that first, so an old card is stale even if the validation cannot be started.
        const { error: _e, preview: _p, approved: _a, ...kept } = existing;
        const changed: Deployment = { ...kept, region: input.region, inputs, input_set: inputSet, config_version: version, state: 'validating', validating_since: this.now() };
        try {
          await this.deps.store.putDeployment(changed);
          await projects.validate(pid!, cid!);
        } catch (e) {
          const why = e instanceof Error && e.message ? e.message : 'IBM Cloud Projects failed.';
          // The inputs are changed but validation did not start: do not leave it validating for ever.
          await this.deps.store.putDeployment({ ...changed, state: 'validation_failed', error: VALIDATION_NOT_STARTED }).catch(() => undefined);
          return refuse(`IBM Cloud Projects could not start validating the change: ${why}`);
        }
        return changed;
      }

      const planned: Deployment = {
        id,
        iam_id: iamId,
        account_id: accountId,
        created: existing?.created ?? this.now(),
        model: existing?.model ?? ctx.changes?.model,
        entry_id: entry.id,
        flavor: flavor.name,
        locator: flavor.version_locator,
        name: input.name,
        region: input.region,
        resource_group: group,
        ...(groups.length > 1 ? { resource_groups: groups } : {}),
        ...(requested.length > 0 ? { requested_groups: requested } : {}),
        ...(existing?.created_groups ? { created_groups: existing.created_groups } : {}),
        ...(existing?.created_group_ids ? { created_group_ids: existing.created_group_ids } : {}),
        inputs,
        input_set: inputSet,
        state: 'planning',
      };
      const ready = await this.groupReady(planned, existing);
      if (ready !== true) return ready;
      const rights = await this.groupsRightsRefusal(ctx, iamId, accountId, groups, ['is', 'project', 'schematics']);
      if (rights) return refuse(rights);

      // Each build has its own project in its own group: Projects holds the user's key in the config, and the project goes with the build.
      let projectId: string | undefined;
      let configId: string | undefined;
      try {
        projectId = (await projects.createProject({ name: `aa-${id}`, description: input.name, resourceGroup: group })).id;
        const cfg = await projects.createConfig(projectId, {
          name: `aa-${id}`,
          description: input.name,
          locator: flavor.version_locator,
          inputs: asProjects(inputs),
          apiKey: this.deps.auth.apiKey(),
        });
        configId = cfg.id;
        await projects.validate(projectId, cfg.id);
        const d: Deployment = { ...planned, project_id: projectId, config_id: cfg.id, config_version: cfg.version, state: 'validating', validating_since: this.now() };
        await this.deps.store.putDeployment(d);
        return d;
      } catch (e) {
        // Best effort: do not leave an untracked config or project (which holds the key) behind. A failed delete must not hide the real error.
        if (projectId && configId) await projects.deleteConfig(projectId, configId).catch(() => undefined);
        if (projectId) await projects.deleteProject(projectId).catch(() => undefined);
        const why = e instanceof Error && e.message ? e.message : 'IBM Cloud Projects failed.';
        return refuse(`IBM Cloud Projects could not start the deployment: ${why}`);
      }
    };

    if (!existing || existing.state === 'planning') return rest();
    // A change takes the same guard as deploy and remove, then reads the state again: a deploy may have been approved meanwhile.
    const key = `${iamId}/${existing.id}`;
    if (inflight.has(key)) return refuse(BUSY);
    inflight.add(key);
    try {
      const fresh = await this.get(iamId, existing.id);
      if (!fresh) return await refuse(`No deployment ${existing.id} was found.`);
      if (fresh.state !== 'validated' && fresh.state !== 'validation_failed') return await refuse(`This deployment is ${fresh.state}; it cannot be changed now.`);
      existing = fresh;
      return await rest();
    } finally {
      inflight.delete(key);
    }
  }

  /**
   * The extra groups a design asks for, checked as names. Refuses names that are not plain names, and a list that differs from
   * the one stored when the build was first planned; with none given, a re-plan keeps the stored list. Asking does not approve:
   * a group is approved only when the user approves its own card. Internal: also used by deploy/custom/*.
   */
  requestedGroups(extra: string[] | undefined, existing: Deployment | undefined, main: string): string[] {
    const stored = existing?.requested_groups ?? [];
    if (extra === undefined) return stored;
    const names = checkGroupNames(extra, main);
    const secret = secretRefusal({ extra_resource_groups: names });
    if (secret) throw new DeployRefusal(secret);
    if (existing && (stored.length !== names.length || stored.some((g, i) => g !== names[i]))) {
      throw new DeployRefusal('The resource groups of a build are fixed when the build is first planned. Plan a new build to use other groups.');
    }
    return names;
  }

  /**
   * Whether the build can go on: its main group exists and every extra group the design asked for has been approved by the
   * user's approval of its card. Otherwise the build is stored as `planning` with the groups that need a card listed, each marked
   * as to create or to use as it is (nothing is created or approved in IBM Cloud), and returned.
   * Internal: also used by deploy/custom/*.
   */
  async groupReady(planned: Deployment, existing: Deployment | undefined): Promise<true | Deployment> {
    const { platform } = this.deps;
    if (!platform) throw new DeployRefusal(DEPLOY_NOT_SET_UP);
    const approved = groupsOf(planned);
    const pending: { name: string; exists: boolean }[] = [];
    for (const g of [planned.resource_group, ...(planned.requested_groups ?? [])]) {
      const exists = Boolean(await platform.groupId(g));
      if (g === planned.resource_group ? !exists : !approved.includes(g)) pending.push({ name: g, exists });
    }
    if (pending.length === 0) return true;
    if (existing?.state === 'planning') {
      if (JSON.stringify(existing.pending_groups) === JSON.stringify(pending)) return existing;
      const updated = { ...existing, pending_groups: pending };
      await this.deps.store.putDeployment(updated);
      return updated;
    }
    const stored = { ...planned, pending_groups: pending };
    await this.deps.store.putDeployment(stored);
    return stored;
  }

  /** The first right the user lacks in the group, in words that name it, or undefined. Internal: also used by deploy/cluster/* and deploy/custom/*. */
  async rightsRefusal(ctx: ToolContext, iamId: string, accountId: string, group: string, services: CreateService[]): Promise<string | undefined> {
    const canCreate = this.deps.canCreate ?? realCanCreate;
    for (const service of services) {
      const can = await canCreate(ctx.client, iamId, group, accountId, service);
      if (!can.ok) return can.reason;
    }
    return undefined;
  }

  /**
   * Creates one group of a build that is being planned, for an approved create-group card, and approves it for the build.
   * The main group may already exist. An extra group must not: one that exists is approved only by its own use-group card.
   * Internal: used by deploy/actions.
   */
  async createGroup(d: Deployment, accountId: string, name: string): Promise<void> {
    const { platform } = this.deps;
    if (!platform) throw new DeployRefusal(DEPLOY_NOT_SET_UP);
    const extra = name !== d.resource_group;
    if (extra && !d.requested_groups?.includes(name)) throw new DeployRefusal('That group is not in the design.');
    const exists = Boolean(await platform.groupId(name));
    if (exists && extra) throw new DeployRefusal(`The resource group ${name} already exists. Ask for a card to use it instead.`);
    if (!exists) await platform.createGroup(name, accountId);
    // The ID of a group this build made is kept, so that only that group is ever deleted, never one that later takes its name.
    // IBM Cloud may not list a group for a moment after it is created, so the lookup is tried up to 5 times.
    let id: string | undefined;
    for (let tries = 0; !exists && !id && tries < GROUP_LOOKUPS; tries++) {
      if (tries > 0) await this.stepSettle();
      id = await platform.groupId(name);
    }
    if (!exists && !id) throw new DeployRefusal(`The resource group ${name} was made, but IBM Cloud did not list it yet, so the app could not record it. Ask for the card again in a moment: the app will use the group that now exists.`);
    if (extra) await this.save(approving(d, name, id));
    // The main group is approved with the design, but a build that made it still made it: it is deleted with the build.
    else if (id) await this.save({ ...d, created_groups: [...(d.created_groups ?? []), name], created_group_ids: { ...d.created_group_ids, [name]: id } });
  }

  /**
   * Deletes one resource group a removed build created, for an approved delete-group card. The group is found by the ID stored
   * when the build created it, never by name. It is deleted only when: the build and the card are of the same account; the removal
   * has finished; the group is in `created_groups` with a stored ID (an older record without one is never deleted); that ID still
   * has that name; no other build of the user lists the group; and the group holds nothing now, read to the last page with the
   * user's key. IBM Cloud also refuses to delete a group that still holds anything the listing cannot show (VPC resources, buckets).
   * A stored record of the user's builds that cannot be read also refuses the delete, because the other-build check could not see it.
   * A group that is already gone is dropped from the record and nothing is deleted; the returned note says so.
   * Internal: used by deploy/actions.
   */
  async deleteGroup(d: Deployment, name: string, accountId: string): Promise<{ note?: string }> {
    const { platform } = this.deps;
    if (!platform) throw new DeployRefusal(DEPLOY_NOT_SET_UP);
    if (!d.account_id || d.account_id !== accountId) throw new DeployRefusal(`The resource group ${name} is not deleted: this build belongs to another account than the one you are signed in to.`);
    if (d.state !== 'removed') throw new DeployRefusal(`The removal of ${d.name} is not finished (it is ${d.state}), so no resource group is deleted yet.`);
    if (!d.created_groups?.includes(name)) throw new DeployRefusal(`The resource group ${name} is not deleted: this build did not create it, or it was already deleted.`);
    const id = d.created_group_ids?.[name];
    if (!id) throw new DeployRefusal(`The resource group ${name} is not deleted: this build was recorded before the app kept the group's ID, so the app cannot be sure which group it is. Delete it in the IBM Cloud console if it is yours to remove.`);
    if ((await this.deps.store.unreadableDeployments(d.iam_id)) > 0) {
      throw new DeployRefusal(`The resource group ${name} is left in place: a stored record of your builds could not be read, so the app cannot be sure that no other build uses the group.`);
    }
    for (const other of await this.deps.store.listDeployments(d.iam_id)) {
      // A removed build has nothing left in the group, so it does not hold the group.
      if (other.id === d.id || other.state === 'removed') continue;
      if ([other.resource_group, ...(other.resource_groups ?? []), ...(other.requested_groups ?? []), ...(other.created_groups ?? [])].includes(name)) {
        throw new DeployRefusal(`The resource group ${name} is left in place: another build of yours, ${other.name} (${other.id}), also lists it.`);
      }
    }
    const dropped = (): Deployment => {
      const { [name]: _id, ...ids } = d.created_group_ids ?? {};
      return { ...d, created_groups: d.created_groups!.filter((g) => g !== name), created_group_ids: ids };
    };
    const now = await platform.groupName(id);
    if (now === undefined) {
      // The group made by this build is gone. A group that has its name now is another one, and is left alone.
      await this.save(dropped());
      if (await platform.groupId(name)) throw new DeployRefusal(`A resource group named ${name} exists, but it is not the one this build created. It is left in place.`);
      return { note: `The resource group ${name} was already gone, so nothing was deleted by this card. It is no longer listed for this build.` };
    }
    if (now !== name) throw new DeployRefusal(`The resource group ${name} is left in place: the group this build created is now named ${now}.`);
    const held = await platform.listInstances(id);
    if (held.length > 0) {
      const shown = held.slice(0, 10).map((h) => `${h.name} (${h.type}, ${h.state})`).join(', ');
      throw new DeployRefusal(`The resource group ${name} still holds ${held.length} resource${held.length === 1 ? '' : 's'}: ${shown}${held.length > 10 ? ', and more' : ''}. The group is left in place.`);
    }
    await platform.deleteGroup(id);
    await this.save(dropped());
    return {};
  }

  /** Approves an existing extra group for a build that is being planned, for an approved use-group card. Internal: used by deploy/actions. */
  async useGroup(d: Deployment, name: string): Promise<void> {
    const { platform } = this.deps;
    if (!platform) throw new DeployRefusal(DEPLOY_NOT_SET_UP);
    if (!d.requested_groups?.includes(name)) throw new DeployRefusal('That group is not in the design.');
    if (!(await platform.groupId(name))) throw new DeployRefusal(`The resource group ${name} does not exist. Ask for a card to create it instead.`);
    await this.save(approving(d, name, undefined));
  }

  /** The first right the user lacks in any of these groups, or undefined. Internal: also used by deploy/custom/*. */
  async groupsRightsRefusal(ctx: ToolContext, iamId: string, accountId: string, groups: readonly string[], services: CreateService[]): Promise<string | undefined> {
    for (const g of groups) {
      const r = await this.rightsRefusal(ctx, iamId, accountId, g, services);
      if (r) return r;
    }
    return undefined;
  }

  /**
   * Whether the user may still create what the deployment makes: the reason, naming the missing right, when not; otherwise
   * undefined. Every right is asked for in the build's own group: VPC, Projects and Schematics for a catalog build; VPC and
   * Kubernetes Service for a cluster; Transit Gateway and Schematics for a custom build, plus the VPC change right in each
   * joined VPC's group. Asked at card and approval time.
   */
  async createRefusal(ctx: ToolContext, d: Deployment): Promise<string | undefined> {
    if (!ctx.changes) return 'Deployments need a signed-in user.';
    const { iamId, accountId } = await ctx.changes.identity();
    if (!canBuild(accountId, this.deps.appAccount)) return BUILDS_NOT_AVAILABLE;
    if (d.engine === 'custom') {
      const own = await this.groupsRightsRefusal(ctx, iamId, accountId, groupsOf(d), ['transit', 'schematics']);
      if (own) return own;
      for (const group of new Set((d.custom?.vpcs ?? []).map((v) => v.resource_group))) {
        const is = await this.rightsRefusal(ctx, iamId, accountId, group, ['is']);
        if (is) return is;
      }
      return undefined;
    }
    return this.groupsRightsRefusal(ctx, iamId, accountId, groupsOf(d), d.engine === 'cluster' ? ['is', 'containers-kubernetes'] : ['is', 'project', 'schematics']);
  }

  /**
   * The clients a cluster deployment needs, or undefined when the server is not set up for clusters.
   * Internal: used by deploy/cluster/*.
   */
  clusterDeps() {
    const { ks, platform, vpc } = this.deps;
    if (!ks || !platform || !vpc) return undefined;
    return {
      ks,
      platform,
      vpc,
      search: this.deps.search,
      price: this.deps.price ?? readClusterPrice,
      store: this.deps.store,
      canCreate: this.deps.canCreate ?? realCanCreate,
      now: () => new Date(this.now()),
      newId: this.deps.newId ?? (() => `d-${randomBytes(4).toString('hex')}`),
    };
  }

  /**
   * The clients a custom build needs, or undefined when the server is not set up for them.
   * Internal: used by deploy/custom/*.
   */
  customDeps() {
    const { schematics, tgw, platform } = this.deps;
    if (!schematics || !tgw || !platform) return undefined;
    return {
      schematics,
      tgw,
      platform,
      vpc: this.deps.vpc,
      price: this.deps.tgwPrice ?? readTgwPrice,
      fixer: this.deps.fixer ?? noFixer,
      faults: this.deps.faults,
      store: this.deps.store,
      canCreate: this.deps.canCreate ?? realCanCreate,
      now: () => new Date(this.now()),
      newId: this.deps.newId ?? (() => `d-${randomBytes(4).toString('hex')}`),
      /** The error lines of a Schematics job, or undefined. Never throws. */
      jobError: async (jobId: string): Promise<string | undefined> => {
        try {
          return await readSchematicsJobError(this.deps.fetch ?? fetch, await this.deps.auth.token(), jobId, WORKSPACE_LOCATION);
        } catch {
          return undefined;
        }
      },
    };
  }

  /**
   * The refusal to remove a VPC deployment while one of the user's ROVS clusters is built on it, or undefined.
   * Only a deployment made with Projects can be a VPC deployment.
   */
  async vpcInUse(d: Deployment): Promise<string | undefined> {
    if (d.engine === 'cluster') return undefined;
    const busy = new Set<Deployment['state']>(['deploying', 'deployed', 'deploy_failed', 'removing', 'remove_failed']);
    const on = (await this.list(d.iam_id)).find((c) => c.engine === 'cluster' && c.cluster?.vpc_deployment_id === d.id && busy.has(c.state));
    return on ? `Remove the ROVS cluster deployment ${on.name} (${on.id}) first; it is built on this VPC.` : undefined;
  }

  /** The Projects client, which acts with the user's own key. */
  get projects(): ProjectsClient {
    return this.deps.projects;
  }

  /** Stores a changed deployment. */
  async save(d: Deployment): Promise<void> {
    await this.deps.store.putDeployment(d);
  }

  /** The current time as the service reads it. */
  timestamp(): string {
    return this.now();
  }

  /** Whether the server has a deployer credential. */
  configured(): boolean {
    return this.deps.auth.configured();
  }

  async list(iamId: string): Promise<Deployment[]> {
    if (!SAFE_ID.test(iamId)) return [];
    return (await this.deps.store.listDeployments(iamId)).map(upgradeDeployment);
  }

  /** The same list with the states that move on their own refreshed from Projects; one that cannot be refreshed stays as stored. */
  async listLive(iamId: string): Promise<Deployment[]> {
    const all = await this.list(iamId);
    return Promise.all(all.map(async (d) => {
      if (!['validating', 'deploying', 'removing'].includes(d.state)) return d;
      try {
        return await this.refresh(iamId, d.id);
      } catch {
        return d;
      }
    }));
  }

  async get(iamId: string, id: string): Promise<Deployment | undefined> {
    if (!SAFE_ID.test(id) || id.includes('..') || !SAFE_ID.test(iamId)) return undefined;
    const d = await this.deps.store.getDeployment(iamId, id);
    return d && upgradeDeployment(d);
  }

  /**
   * Stores a new design version on a validated (or validation-failed) deployment, with the config version it was written for.
   * The state is refreshed first; if IBM Cloud Projects cannot be read, the stored state is used.
   */
  async saveDesign(iamId: string, id: string, design: Design): Promise<number> {
    // The model's tool calls run in parallel, so two designs for one deployment must not read the same version number.
    const key = `${iamId}/${id}`;
    if (!(await acquire(key, this.deps.busyWaitMs))) throw new DeployRefusal(BUSY, undefined, 'busy');
    try {
      let d: Deployment;
      try {
        d = await this.refresh(iamId, id);
      } catch (e) {
        if (e instanceof DeployRefusal) throw e;
        const stored = await this.get(iamId, id);
        if (!stored) throw new DeployRefusal(`No deployment ${id} was found.`, undefined, 'not_found');
        d = stored;
      }
      if (d.state !== 'validated' && d.state !== 'validation_failed') {
        throw new DeployRefusal(`A design can be written only after the plan has been checked; this deployment is ${d.state}.`);
      }
      const { comment_replies: replies = [], ...stored } = design;
      const comments = d.comments ?? [];
      const open = comments.filter((c) => c.status === 'open');
      const byId = new Map(replies.map((r) => [r.comment_id, r.reply.trim()]));
      if (new Set(replies.map((r) => r.comment_id)).size !== replies.length) throw new DeployRefusal('comment_replies names the same comment more than once.');
      if (replies.some((r) => r.reply.trim() === '')) throw new DeployRefusal('Every reply in comment_replies needs some text.');
      for (const r of replies) {
        const c = comments.find((x) => x.id === r.comment_id);
        if (!c) throw new DeployRefusal(`comment_replies names ${r.comment_id}, which is not a comment on this deployment.`);
        if (c.status !== 'open') throw new DeployRefusal(`The comment ${r.comment_id} was already answered.`);
      }
      const unanswered = open.filter((c) => !byId.has(c.id));
      if (unanswered.length > 0) {
        const lines = unanswered.map((c) => `${c.id} (${c.section}): "${c.text.slice(0, 120)}"`).join('; ');
        throw new DeployRefusal(`Answer these open comments in comment_replies before writing a new version: ${lines}`);
      }
      const version = (d.sdd?.length ?? 0) + 1;
      const time = this.now();
      const answered = comments.map((c): Comment => (c.status === 'open' ? { ...c, status: 'answered', answered: { version, reply: byId.get(c.id)!, time } } : c));
      const next: Deployment = {
        ...d,
        ...(d.comments ? { comments: answered } : {}),
        sdd: [...(d.sdd ?? []), { version, config_version: d.config_version ?? 0, written: time, design: stored, plan: planNow(d) }],
      };
      await this.deps.store.putDeployment(next);
      return version;
    } finally {
      inflight.delete(key);
    }
  }

  /** Adds a comment from the user on a section of a design version. The text is never logged. */
  async addComment(iamId: string, id: string, input: { sdd_version: number; section: string; text: string }, sections: string[]): Promise<Comment> {
    const key = `${iamId}/${id}`;
    if (!(await acquire(key, this.deps.busyWaitMs))) throw new DeployRefusal(BUSY, undefined, 'busy');
    try {
      const d = await this.get(iamId, id);
      if (!d) throw new DeployRefusal(`No deployment ${id} was found.`, undefined, 'not_found');
      if (!['validating', 'validated', 'validation_failed'].includes(d.state)) throw new DeployRefusal(COMMENTS_CLOSED, undefined, 'state');
      if (!d.sdd?.some((s) => s.version === input.sdd_version)) throw new DeployRefusal(`This deployment has no design version ${input.sdd_version}.`);
      if (!sections.includes(input.section)) throw new DeployRefusal('That is not a section of this design.');
      const text = input.text.trim();
      if (text.length < 1 || text.length > 1000) throw new DeployRefusal('The comment text must be 1 to 1000 characters.');
      const comments = d.comments ?? [];
      if (comments.filter((c) => c.status === 'open').length >= 100) throw new DeployRefusal('A deployment can hold at most 100 open comments; wait for the next design version to answer them.');
      if (comments.length >= 1000) throw new DeployRefusal('A deployment can hold at most 1000 comments in all.');
      const comment: Comment = { id: `c-${randomBytes(4).toString('hex')}`, sdd_version: input.sdd_version, section: input.section, text, time: this.now(), status: 'open' };
      await this.deps.store.putDeployment({ ...d, comments: [...comments, comment] });
      return comment;
    } finally {
      inflight.delete(key);
    }
  }

  /**
   * Writes a record that was read before a slow call (Projects, the read-back). Comments and designs are added at any time,
   * so the stored ones are read again just before the write and win; none is ever dropped. `readState` is the state the caller read; if the stored state differs, nothing is written and the stored record is returned. The store has no compare-and-set,
   * so this narrows the window to one round trip rather than closing it. `changeComments`, when given, is applied to the stored comments
   * (the ones just read again), so an approval can close them without dropping any added meanwhile. Internal: also used by deploy/cluster/*.
   */
  async persist(next: Deployment, readState: Deployment['state'], changeComments?: (stored: Comment[]) => Comment[]): Promise<Deployment> {
    const stored = await this.get(next.iam_id, next.id);
    // A state change made while this caller was reading (an approval, a removal) is never written over.
    if (stored && stored.state !== readState) return stored;
    // Refresh and removal never change the designs, so the stored list always wins too.
    // A regenerated as-built version may have been added meanwhile; a longer stored list is never replaced by a shorter one.
    const keepBuilt = stored?.as_built && stored.as_built.length > (next.as_built?.length ?? 0);
    const out: Deployment = { ...next, ...(stored?.comments ? { comments: changeComments ? changeComments(stored.comments) : stored.comments } : {}), ...(stored?.sdd ? { sdd: stored.sdd } : {}), ...(keepBuilt ? { as_built: stored.as_built } : {}) };
    // The reason for a new failure is kept on the record (it outlives `error`, which is cleared on retry and removal). The log line names the failure only: IBM error text can echo input values.
    if (out.state !== readState && out.error && (out.state === 'validation_failed' || out.state === 'deploy_failed' || out.state === 'remove_failed')) {
      const reason = redactSecrets(out.error);
      out.last_failure = { state: out.state, reason, time: this.now() };
      logger.error('deployment failed', { id: out.id, state: out.state, entry: out.entry_id });
    }
    await this.deps.store.putDeployment(out);
    return out;
  }

  /**
   * The first as-built record of a cluster that has just been built, read back from IBM Cloud.
   * Internal: called by deploy/cluster/steps.
   */
  async clusterAsBuilt(d: Deployment): Promise<AsBuilt> {
    return (await this.clusterRead(d)).record;
  }

  /** The cluster read-back and whether the live cluster read succeeded. Without clients every read is unknown. */
  private async clusterRead(d: Deployment): Promise<{ record: AsBuilt; live: boolean }> {
    const deps = this.clusterDeps();
    if (!deps) {
      const unknown = async (): Promise<never> => { throw new Error('not set up'); };
      return readBackClusterChecked(d, { ks: { getCluster: unknown, workers: unknown }, platform: { groupId: unknown, getCos: unknown }, now: () => new Date(this.now()) });
    }
    return readBackClusterChecked(d, deps);
  }

  /**
   * Writes the entry's built-for-real mark for the first as-built of a deployment, only when it is deployed and lists a resource.
   * A failure is logged with the deployment id only and never fails the read-back.
   * Internal: called where a first as-built is appended.
   */
  async markBuilt(d: Deployment, first: AsBuilt): Promise<void> {
    if (d.state !== 'deployed' || first.resources.length === 0) return;
    try {
      await this.deps.store.putEntryMark({ entry_id: d.entry_id, date: this.now().slice(0, 10), deployment_id: d.id });
    } catch {
      console.error(`The built-for-real mark could not be written for deployment ${d.id}.`);
    }
  }

  /** Minutes since a stored time; infinity when there is no time to go by. */
  private minutesSince(t: string | undefined): number {
    const then = t ? Date.parse(t) : NaN;
    return Number.isNaN(then) ? Infinity : (Date.parse(this.now()) - then) / 60_000;
  }

  /** The as-built record from a fresh read-back, or undefined when either side cannot be read (unknown is not empty). */
  private async readBack(d: Deployment): Promise<AsBuilt | undefined> {
    if (!this.deps.search || !d.account_id || !d.project_id || !d.config_id) return undefined;
    try {
      const [listed, found] = await Promise.all([this.deps.projects.resources(d.project_id, d.config_id), this.deps.search.byTag(d.account_id, d.id)]);
      const record = buildAsBuilt(d, found, listed.map((r) => r.crn), this.now());
      return await this.withPlacement(d, found, record);
    } catch {
      return undefined;
    }
  }

  /** Adds where each VPC resource sits. A VPC API that cannot be read leaves the record without placement, never without the record. */
  private async withPlacement(d: Deployment, found: Found[], record: AsBuilt): Promise<AsBuilt> {
    if (!this.deps.vpc) return record;
    try {
      const inv = await this.deps.vpc.inventory(d.region);
      const placed = placeResources(found, inv);
      return {
        ...record,
        resources: record.resources.map((r) => (placed.has(r.crn) ? { ...r, placement: placed.get(r.crn) } : r)),
        placement: { read: inv.failed.length === 0, failed: inv.failed },
      };
    } catch {
      return { ...record, placement: { read: false, failed: [] } };
    }
  }

  /**
   * Reads the account again and appends a new as-built version with its changes since version 1. Version 1 is never touched.
   * Nothing is added when the account cannot be read, or when the read is empty but version 1 had resources.
   */
  async regenerateAsBuilt(iamId: string, id: string): Promise<Deployment & { reused?: true }> {
    const key = `${iamId}/${id}`;
    if (!(await acquire(key, this.deps.busyWaitMs))) throw new DeployRefusal(BUSY, undefined, 'busy');
    try {
      const d = await this.get(iamId, id);
      if (!d) throw new DeployRefusal(`No deployment ${id} was found.`, undefined, 'not_found');
      if (d.state !== 'deployed') throw new DeployRefusal(`Only a deployed deployment can be regenerated; this one is ${d.state}.`, undefined, 'state');
      const first = d.as_built?.[0];
      const latest = d.as_built?.[d.as_built.length - 1];
      // A double click: the latest version was written under a minute ago, so it is returned as it is. An unreadable time counts as old.
      const age = latest ? Date.parse(this.now()) - Date.parse(latest.written) : NaN;
      if (latest && age >= 0 && age < 60_000) return { ...d, reused: true };
      let read: AsBuilt | undefined;
      if (d.engine === 'cluster') {
        const r = await this.clusterRead(d);
        read = r.live ? r.record : undefined;
      } else if (d.engine === 'custom') {
        const r = await readCustom(this, d);
        read = r.live ? r.record : undefined;
      } else {
        read = await this.readBack(d);
      }
      if (!read) throw new DeployRefusal('IBM Cloud could not be read, so no new version was added.', undefined, 'unavailable');
      if (first && first.resources.length > 0 && read.resources.length === 0) {
        throw new DeployRefusal('IBM Cloud returned nothing for this deployment, so no new version was added. Nothing is recorded as removed on an empty read.', undefined, 'unavailable');
      }
      if (!first) await this.markBuilt(d, read);
      const entry: AsBuilt = first ? { ...read, changes: diffAsBuilt(first, read) } : read;
      const next: Deployment = { ...d, as_built: [...(d.as_built ?? []), entry] };
      return await this.persist(next, d.state);
    } finally {
      inflight.delete(key);
    }
  }

  /** Reads the config from Projects and moves the state, for the states that wait on Projects. */
  async refresh(iamId: string, id: string): Promise<Deployment> {
    const d = await this.get(iamId, id);
    if (!d) throw new DeployRefusal(`No deployment ${id} was found.`, undefined, 'not_found');
    // A custom build is moved by its Schematics plan job, not by Projects.
    if (d.engine === 'custom') return d.state === 'validating' ? refreshCustom(this, d) : d.state === 'deploying' || d.state === 'removing' ? stepCustom(this, iamId, id) : d;
    // A cluster deployment is moved by its own steps, not by Projects.
    if (d.engine === 'cluster') return d.state === 'deploying' || d.state === 'removing' ? stepCluster(this, iamId, id) : d;
    if ((d.state === 'deployed' || d.state === 'deploy_failed') && !d.as_built?.length) {
      const as_built = await this.readBack(d);
      if (!as_built) return d;
      await this.markBuilt(d, as_built);
      return this.persist({ ...d, as_built: [...(d.as_built ?? []), as_built] }, d.state);
    }
    if (d.state === 'removing' && d.undeployed_at) return this.finishRemoval(d);
    if (!['validating', 'deploying', 'removing'].includes(d.state) || !d.project_id || !d.config_id) return d;
    const view = await this.deps.projects.getConfig(d.project_id, d.config_id);
    const next: Deployment = { ...d, config_version: view.version };
    if (d.state === 'validating') {
      if (view.state === 'validated') {
        if (view.preview) next.preview = view.preview;
        const failed = view.preview?.compliance?.failed ?? 0;
        if (failed > 0) {
          next.state = 'validation_failed';
          next.error = `the compliance scan failed ${failed} checks; this needs an administrator's review in IBM Cloud Projects`;
        } else {
          next.state = 'validated';
          delete next.error;
        }
      } else if (view.state === 'validating_failed') {
        next.state = 'validation_failed';
        next.error = view.error ? redactSecrets(view.error) : 'Validation failed.';
        if (view.preview) next.preview = view.preview;
      } else if (view.state !== 'validating' && this.minutesSince(d.validating_since ?? d.created) > SETTLE_MINUTES) {
        // Projects shows no validation under way long after it was asked to start one.
        next.state = 'validation_failed';
        next.error = VALIDATION_NOT_STARTED;
      } else {
        return d;
      }
    } else if (d.state === 'deploying') {
      if (view.state === 'deployed') {
        next.state = 'deployed';
        delete next.error;
        const as_built = await this.readBack(next);
        if (as_built) {
          if (!next.as_built?.length) await this.markBuilt(next, as_built);
          next.as_built = [...(next.as_built ?? []), as_built];
        }
      } else if (view.state === 'deploying_failed') {
        next.state = 'deploy_failed';
        next.error = view.error ? redactSecrets(view.error) : 'The deployment failed.';
        const as_built = await this.readBack(next);
        if (as_built) {
          if (!next.as_built?.length) await this.markBuilt(next, as_built);
          next.as_built = [...(next.as_built ?? []), as_built];
        }
      } else if ((view.state === 'validated' || view.state === 'approved') && this.minutesSince(d.approved?.time) >= SETTLE_MINUTES) {
        // The approval was recorded but no deploy ever started.
        next.state = 'validated';
        delete next.approved;
      } else {
        return d;
      }
    } else {
      if (view.state === 'undeploying_failed') {
        next.state = 'remove_failed';
        next.error = view.error ? redactSecrets(view.error) : 'The removal failed.';
        delete next.note;
      } else if (view.state === 'deployed') {
        if (this.minutesSince(d.removing_since) < SETTLE_MINUTES) return d;
        next.state = 'deployed';
        delete next.removing_since;
      } else if (UNDEPLOY_OK.has(view.undeployed?.result ?? '') && view.state !== 'undeploying' && view.state !== 'deploying') {
        // Only a succeeded undeploy job counts as finished; any other state, known or not, keeps waiting.
        next.undeployed_at = this.now();
        const kept = await this.persist(next, d.state);
        return kept.state === next.state ? this.finishRemoval(next) : kept;
      } else if (this.minutesSince(d.removing_since) >= REMOVAL_CEILING_MINUTES) {
        next.state = 'remove_failed';
        next.error = 'IBM Cloud Projects has not finished removing this after 2 hours.';
        delete next.note;
      } else {
        return d;
      }
    }
    return this.persist(next, d.state);
  }

  /**
   * After a succeeded undeploy: checks that nothing is left, and only then deletes the config and then the build's own project.
   * The project goes too because Projects keeps the user's key in it; the removal is not finished while it is there.
   * `removed` rests on both the config's own resource list and the tag search, and both must be readable and empty.
   * While anything is left the config is kept, so a retried removal can still undeploy. Safe to repeat.
   */
  private async finishRemoval(d: Deployment): Promise<Deployment> {
    const { projects, search } = this.deps;
    const left = new Set<string>();
    let unknown = false;
    try {
      for (const r of await projects.resources(d.project_id!, d.config_id!)) if (!NOT_LEFTOVERS.has(r.type)) left.add(r.crn || r.id);
    } catch (e) {
      if (!(e instanceof ProjectsError && e.status === 404)) unknown = true;
    }
    let searchLeft = 0;
    try {
      if (!search || !d.account_id) throw new Error('no search');
      for (const f of await search.byTag(d.account_id, d.id)) {
        left.add(f.crn);
        searchLeft++;
      }
    } catch {
      unknown = true;
    }

    const next: Deployment = { ...d };
    if (unknown || left.size > 0) {
      if (this.minutesSince(d.undeployed_at) >= REMOVAL_WAIT_MINUTES) {
        next.state = 'remove_failed';
        const parts: string[] = [];
        if (left.size > 0) parts.push(`These are still there: ${[...left].join(', ')}.`);
        if (unknown) parts.push('IBM Cloud could not be read to confirm that nothing is left.');
        next.error = redactSecrets(parts.join(' '));
        delete next.note;
      } else {
        next.note = left.size > 0 && !unknown && searchLeft === left.size ? "Waiting for IBM Cloud's search to catch up." : unknown ? 'Waiting to confirm that nothing is left.' : 'Waiting for IBM Cloud to finish removing everything.';
      }
      return this.persist(next, d.state);
    }

    // Both checks are empty: delete the config. A 404 means it is already gone.
    const tryDelete = async (what: string, call: () => Promise<unknown>): Promise<string | undefined> => {
      try {
        await call();
        return undefined;
      } catch (e) {
        if (e instanceof ProjectsError && e.status === 404) return undefined;
        return redactSecrets(`The ${what} could not be deleted: ${e instanceof Error && e.message ? e.message : 'IBM Cloud Projects failed.'}`);
      }
    };
    // Only a build in its own group made its own project. One made before that shares a project with other builds' configs.
    const ownProject = d.resource_group === groupFor(d.id);
    const failed =
      (await tryDelete('plan', () => projects.deleteConfig(d.project_id!, d.config_id!))) ??
      (ownProject ? await tryDelete('project', () => projects.deleteProject(d.project_id!)) : undefined);
    if (!failed) {
      next.state = 'removed';
      next.removed = this.now();
      delete next.error;
      delete next.note;
      delete next.delete_failures;
    } else {
      next.delete_failures = (d.delete_failures ?? 0) + 1;
      if (next.delete_failures >= DELETE_ATTEMPTS) {
        next.state = 'remove_failed';
        next.error = failed;
        delete next.note;
      } else {
        next.note = failed;
      }
    }
    return this.persist(next, d.state);
  }
}

/** A copy of the plan as it stands, kept with the design version written for it. */
function planNow(d: Deployment): NonNullable<Deployment['sdd']>[number]['plan'] {
  const plan = { preview: d.preview, cluster: d.cluster, cluster_preview: d.cluster_preview };
  return structuredClone(Object.fromEntries(Object.entries(plan).filter(([, v]) => v !== undefined)));
}

/** The build with one more approved group, no longer waiting for its card; `createdId` is the ID of a group this build made. */
function approving(d: Deployment, name: string, createdId: string | undefined): Deployment {
  const groups = groupsOf(d);
  const pending = d.pending_groups?.filter((p) => p.name !== name);
  const { pending_groups: _p, ...rest } = d;
  return {
    ...rest,
    resource_groups: groups.includes(name) ? groups : [...groups, name],
    ...(createdId ? { created_groups: [...(d.created_groups ?? []), name], created_group_ids: { ...d.created_group_ids, [name]: createdId } } : {}),
    ...(pending?.length ? { pending_groups: pending } : {}),
  };
}
