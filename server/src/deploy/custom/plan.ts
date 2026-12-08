import { randomBytes } from 'node:crypto';
import { flavorOf, type Entry } from '../../corpus/types.js';
import type { ToolContext } from '../../tools/types.js';
import { DEPLOY_NOT_SET_UP } from '../credential.js';
import { redactSecrets } from '../redact.js';
import { secretRefusal } from '../secretInput.js';
import { DeployRefusal, type DeployService, type PlanInput } from '../service.js';
import type { CustomSpec, Deployment, TfFiles } from '../types.js';
import { checkTransitGateway } from './check.js';
import { readPlan } from './planread.js';
import { releaseLease, takeLease } from './steps.js';
import { GROUP_REASON, checkTerraform } from './tfcheck.js';
import { OUTSIDE_GROUP, groupFor, groupsOf } from '../fence.js';

/** Where Schematics workspaces are made; the client talks to the same location. */
export const WORKSPACE_LOCATION = 'eu-de';
/** The longest a plan job may run before the deployment is called failed. */
export const PLAN_DEADLINE_MINUTES = 30;
/** How long a re-plan holds the deployment's lease: longer than its slow Schematics calls. */
const REPLAN_LEASE_MINUTES = 15;
/** Inputs the model may give. Everything else (the workspace variables above all) is set by the server. */
const KNOWN = ['name', 'vpc_crns', 'routing', 'terraform'];
const ROUTING = ['auto', 'local', 'global'] as const;

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A Transit Gateway name: lower case letters, digits and hyphens, starting with a letter. */
export function gatewayName(name: string): string {
  let n = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
  if (!/^[a-z]/.test(n)) n = `aa-${n}`.slice(0, 40);
  return n;
}

const reasonOf = (e: unknown, fallback: string): string => (e instanceof Error && e.message ? redactSecrets(e.message) : fallback);

const blocks = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isPlainObject) : isPlainObject(v) ? [v] : []);

/** The `location` value of every gateway body in the files, in either Terraform JSON shape (one object or a list of objects). */
function gatewayLocations(files: TfFiles): unknown[] {
  const out: unknown[] = [];
  for (const tf of Object.values(files)) {
    if (!isPlainObject(tf)) continue;
    for (const resource of blocks(tf.resource)) {
      for (const named of blocks(resource.ibm_tg_gateway)) {
        for (const body of Object.values(named).flatMap(blocks)) out.push(body.location);
      }
    }
  }
  return out;
}

/** Where the gateway is created: the plain location written in the files, or else the entry's first region. Refuses a location that is an expression. */
function gatewayLocation(files: TfFiles, entry: Entry): string | undefined {
  const written = gatewayLocations(files).filter((l) => l !== undefined);
  if (written.some((l) => typeof l !== 'string' || l.includes('${') || l.includes('%{'))) {
    throw new DeployRefusal('The gateway location must be written in the Terraform as a plain region, such as eu-de.');
  }
  return (written[0] as string | undefined) ?? entry.regions?.[0];
}

/**
 * Plans a custom Transit Gateway build: rights, read-only checks with the person's own rights, the Terraform check, then
 * a Schematics plan job. The deployment is stored as `validating`; `refreshCustom` moves it to `validated` or
 * `validation_failed` once the plan job ends. A re-plan (`existing`) keeps the id, designs and comments, clears the
 * approval and raises `config_version`.
 * Internal: called by DeployService.plan; refusals are thrown as DeployRefusal.
 */
export async function planCustom(service: DeployService, ctx: ToolContext, input: PlanInput, existing: Deployment | undefined, entry: Entry): Promise<Deployment> {
  const secretReason = secretRefusal(input.inputs);
  if (secretReason) throw new DeployRefusal(secretReason);
  const deps = service.customDeps();
  if (!deps) throw new DeployRefusal(DEPLOY_NOT_SET_UP);
  const { iamId, accountId } = await ctx.changes!.identity();

  const flavor = flavorOf(entry, input.flavor);
  if (!flavor) {
    const names = (entry.flavors ?? []).map((f) => f.name).join(', ') || 'none';
    throw new DeployRefusal(`${entry.title} has no flavor ${input.flavor}. Its flavors are: ${names}.`);
  }
  const unknown = Object.keys(input.inputs).filter((k) => !KNOWN.includes(k));
  if (unknown.length > 0) throw new DeployRefusal(`The flavor ${flavor.name} has no input named ${unknown.join(', ')}. Known inputs: ${KNOWN.join(', ')}.`);
  const given = input.inputs;
  const missing = flavor.inputs.filter((i) => i.required && i.name !== 'name' && (given[i.name] === undefined || given[i.name] === null || given[i.name] === '' || (Array.isArray(given[i.name]) && (given[i.name] as unknown[]).length === 0))).map((i) => i.name);
  if (missing.length > 0) throw new DeployRefusal(`These required inputs are missing: ${missing.join(', ')}.`, missing);
  if (!isStrings(given.vpc_crns)) throw new DeployRefusal('The input vpc_crns must be a list of text values.');
  const routingAsked = given.routing ?? 'auto';
  if (typeof routingAsked !== 'string' || !(ROUTING as readonly string[]).includes(routingAsked)) throw new DeployRefusal('The input routing must be auto, local or global.');
  if (given.name !== undefined && typeof given.name !== 'string') throw new DeployRefusal('The input name must be text.');
  const name = gatewayName(given.name || input.name);

  let files: TfFiles;
  if (given.terraform === undefined || given.terraform === null) {
    if (!isPlainObject(entry.terraform) || !entry.terraform_file) throw new DeployRefusal(`${entry.title} has no Terraform to use.`);
    files = { [entry.terraform_file.split('/').pop()!]: entry.terraform };
  } else if (isPlainObject(given.terraform)) {
    files = given.terraform;
  } else {
    throw new DeployRefusal('The input terraform must be an object of file names and their JSON content.');
  }
  // What is checked is a copy made once, and that copy is what is stored and uploaded.
  try {
    files = JSON.parse(JSON.stringify(files)) as TfFiles;
  } catch {
    throw new DeployRefusal('The Terraform given is not plain JSON.');
  }

  // The gateway is created where the deployment says, so the card, the design and the price all name the right region.
  const location = gatewayLocation(files, entry);
  if (location !== input.region) throw new DeployRefusal(`The gateway would be created in ${location ?? 'no known region'}, not ${input.region}.`);

  // A build still waiting for its group to be created is planned as a new one, with the id and group it was given.
  const planning = existing?.state === 'planning' ? existing : undefined;
  if (planning) existing = undefined;
  const id = planning?.id ?? existing?.id ?? deps.newId();
  const group = (planning ?? existing)?.resource_group ?? groupFor(id);
  const requested = service.requestedGroups(input.extra_groups, planning ?? existing, group);
  // Only groups whose own card the user approved count: what the model asked for is never enough.
  const groups = (planning ?? existing) ? groupsOf((planning ?? existing)!) : [group];
  const inputs = { name: given.name ?? input.name, vpc_crns: given.vpc_crns, routing: routingAsked };
  const firstSeen = planning ?? existing;

  // The Terraform may put the gateway only in the build's own group: anything else is told as the group.
  const tf = checkTerraform(files, { kind: 'transit-gateway', deploymentId: id, outsideCrns: [] });
  if (!tf.ok && tf.reasons.includes(GROUP_REASON)) throw new DeployRefusal(OUTSIDE_GROUP);

  const ready = await service.groupReady({
    id, iam_id: iamId, account_id: accountId, created: firstSeen?.created ?? deps.now().toISOString(), model: firstSeen?.model ?? ctx.changes?.model,
    entry_id: entry.id, flavor: flavor.name, locator: flavor.version_locator, name: input.name, region: input.region,
    resource_group: group, ...(groups.length > 1 ? { resource_groups: groups } : {}), ...(requested.length > 0 ? { requested_groups: requested } : {}),
    ...(firstSeen?.created_groups ? { created_groups: firstSeen.created_groups } : {}), ...(firstSeen?.created_group_ids ? { created_group_ids: firstSeen.created_group_ids } : {}), inputs, state: 'planning', engine: 'custom',
  }, planning);
  if (ready !== true) return ready;
  const rights = await service.groupsRightsRefusal(ctx, iamId, accountId, groups, ['transit', 'schematics']);
  if (rights) throw new DeployRefusal(rights);
  const rgId = await deps.platform.groupId(group);
  if (!rgId) throw new DeployRefusal(`The resource group ${group} was not found.`);

  const checked = await checkTransitGateway({ vpc_crns: given.vpc_crns, routing: routingAsked as (typeof ROUTING)[number] }, ctx, {
    tgw: deps.tgw,
    groups,
    canChange: (resourceGroup) => deps.canCreate(ctx.client, iamId, resourceGroup, accountId, 'is'),
    location,
  });
  if (!checked.ok) throw new DeployRefusal(checked.reason);

  const tfChecked = checkTerraform(files, { kind: 'transit-gateway', deploymentId: id, outsideCrns: checked.outside.map((o) => o.crn) });
  if (!tfChecked.ok) throw new DeployRefusal(`The Terraform was refused: ${tfChecked.reasons.join('; ')}.`);

  // A re-plan changes the workspace, so it takes the same lease as the build steps and re-reads the record under it.
  const owner = `${service.stepOwner}:plan:${randomBytes(4).toString('hex')}`;
  const changeable = (d: Deployment) => (d.state === 'validated' || d.state === 'validation_failed') && !d.approved;
  /** Before each Schematics call of a re-plan: the lease must still be ours and the deployment still unapproved. */
  const stillOurs = async (): Promise<void> => {
    if (!existing) return;
    const cur = await service.get(existing.iam_id, existing.id);
    if (!cur || cur.custom?.lease?.owner !== owner || !changeable(cur)) throw new DeployRefusal('This deployment was approved; it cannot be changed now.', undefined, 'state');
  };
  if (existing) {
    const got = await takeLease(service, existing.iam_id, existing.id, owner, deps.now().toISOString(), changeable, REPLAN_LEASE_MINUTES);
    if (!got.ok) {
      throw new DeployRefusal(got.why === 'held' ? 'This deployment is being changed right now; try again shortly.' : 'This deployment was approved; it cannot be changed now.', undefined, got.why === 'held' ? 'busy' : 'state');
    }
    existing = got.record;
  }
  try {
    const { schematics } = deps;
    const prior = existing?.custom;
    let workspace = prior?.workspace_id && prior.template_id ? { id: prior.workspace_id, template_id: prior.template_id } : undefined;
    const created = !workspace;
    let jobId: string;
    try {
      if (workspace) {
        await stillOurs();
        if (await schematics.busy(workspace.id)) throw new DeployRefusal('The Schematics workspace is still running a job; try again when it has finished.', undefined, 'busy');
      } else {
        workspace = await schematics.createWorkspace(`aa-${id}`, group, WORKSPACE_LOCATION);
      }
      await stillOurs();
      await schematics.upload(workspace.id, workspace.template_id, files);
      await stillOurs();
      await schematics.setVariables(workspace.id, workspace.template_id, {
        resource_group_id: rgId,
        deployment_tag: `aa-deployment:${id}`,
        vpc_crns: JSON.stringify(checked.vpcs.map((v) => v.crn)),
        global: checked.routing === 'global' ? 'true' : 'false',
        name,
      }, files);
      await stillOurs();
      jobId = (await schematics.plan(workspace.id)).job_id;
    } catch (e) {
      if (created && workspace) await schematics.deleteWorkspace(workspace.id).catch(() => undefined);
      if (e instanceof DeployRefusal) throw e;
      throw new DeployRefusal(`IBM Cloud Schematics could not plan the build: ${reasonOf(e, 'IBM Cloud Schematics failed.')}`, undefined, 'unavailable');
    }

    const now = deps.now().toISOString();
    const price = await deps.price(checked.routing, checked.vpcs.length);
    const custom: CustomSpec = {
      kind: 'transit-gateway',
      files,
      files_versions: prior ? (JSON.stringify(prior.files) === JSON.stringify(files) ? prior.files_versions : [...prior.files_versions, prior.files]) : [],
      outside: checked.outside,
      routing: checked.routing,
      location,
      vpcs: checked.vpcs,
      workspace_id: workspace.id,
      template_id: workspace.template_id,
      job: { id: jobId, kind: 'plan', started: now },
      ledger: prior?.ledger ?? [],
      attempts: [],
      ...(prior?.applied_once ? { applied_once: true as const } : {}),
      ...(price ? { price } : {}),
    };
    const next: Deployment = {
      ...(existing ? (({ approved: _a, error: _e, preview: _p, ...kept }) => kept)(existing) : {}),
      id,
      iam_id: iamId,
      account_id: accountId,
      created: firstSeen?.created ?? now,
      model: firstSeen?.model ?? ctx.changes?.model,
      entry_id: entry.id,
      flavor: flavor.name,
      locator: flavor.version_locator,
      name: input.name,
      region: input.region,
      resource_group: group,
      ...(groups.length > 1 ? { resource_groups: groups } : {}),
      ...(requested.length > 0 ? { requested_groups: requested } : {}),
      inputs,
      config_version: (existing?.config_version ?? 0) + 1,
      state: 'validating',
      validating_since: now,
      engine: 'custom',
      custom,
    };
    try {
      if (!existing) {
        await deps.store.putDeployment(next);
        return next;
      }
      const out = await service.persist(next, existing.state);
      if (out.state !== 'validating' || out.config_version !== next.config_version) {
        throw new DeployRefusal(`This deployment is ${out.state}; it cannot be changed now.`, undefined, 'state');
      }
      return out;
    } catch (e) {
      if (created) await schematics.deleteWorkspace(workspace.id).catch(() => undefined);
      throw e;
    }
  } finally {
    if (existing) await releaseLease(service, existing.iam_id, existing.id, owner).catch(() => undefined);
  }
}

/**
 * Moves a custom deployment that is `validating` on: reads the plan job, and when it is done reads its log into a plan
 * summary. Anything not understood, and any job still running after the deadline, ends as `validation_failed` with a plain reason.
 * Internal: called by DeployService.refresh.
 */
export async function refreshCustom(service: DeployService, d: Deployment): Promise<Deployment> {
  const deps = service.customDeps();
  const job = d.custom?.job;
  if (!deps || !d.custom || !job || job.kind !== 'plan') return d;
  /** Writes only while the stored record still waits on this job: a re-plan that started another job meanwhile is never overwritten. */
  const save = async (next: Deployment): Promise<Deployment> => {
    const stored = await service.get(d.iam_id, d.id);
    if (!stored || stored.custom?.job?.id !== job.id) return stored ?? d;
    return service.persist(next, d.state);
  };
  const failWith = (error: string): Promise<Deployment> => save({ ...d, state: 'validation_failed', error: redactSecrets(error), custom: { ...d.custom!, job: undefined } });
  const late = deps.now().getTime() - Date.parse(job.started) >= PLAN_DEADLINE_MINUTES * 60_000;
  const timedOut = `IBM Cloud Schematics did not finish the plan in ${PLAN_DEADLINE_MINUTES} minutes. Change the deployment again to retry.`;

  let status: Awaited<ReturnType<typeof deps.schematics.job>>['status'];
  try {
    status = (await deps.schematics.job(job.id)).status;
  } catch {
    return late ? failWith(timedOut) : d;
  }
  // Only an explicit finish reads the log; any other status that is not a failure counts as still running.
  if (status !== 'done' && status !== 'failed') return late ? failWith(timedOut) : d;
  if (status === 'failed') {
    const lines = await deps.jobError(job.id);
    return failWith(lines ? `The Schematics plan failed:\n${lines}` : 'The Schematics plan job failed.');
  }

  let log: string;
  try {
    log = await deps.schematics.log(job.id);
  } catch {
    return late ? failWith(timedOut) : d;
  }
  const summary = readPlan(log, job.id, deps.now().toISOString());
  if (summary.unreadable.length > 0) {
    return failWith(`Part of the plan could not be read (${summary.unreadable.length} lines), so it cannot be approved.`);
  }
  if (summary.resources.length === 0) return failWith('The plan does not create anything.');
  const { error: _e, ...rest } = d;
  return save({ ...rest, state: 'validated', custom: { ...d.custom, last_plan: summary, job: undefined } });
}
