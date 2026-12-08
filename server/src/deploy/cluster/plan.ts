import { flavorOf, type Entry } from '../../corpus/types.js';
import type { ToolContext } from '../../tools/types.js';
import { DEPLOY_NOT_SET_UP } from '../credential.js';
import { secretRefusal } from '../secretInput.js';
import { DeployRefusal, type DeployService, type PlanInput } from '../service.js';
import type { ClusterSpec, Deployment } from '../types.js';
import { NO_VPC, checkCluster, isVpcBuild, type ClusterRequest } from './check.js';
import { groupsOf, pickGroup } from '../fence.js';
import { ROVS } from './rovs-values.js';

const KNOWN = ['vpc_deployment_id', 'zones', 'worker_flavor', 'workers_per_zone', 'openshift_version', 'storage', 'subnets'];

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** The corpus inputs of the ROVS cluster, with their defaults, as a check request. A wrong type is told as such. */
function fromInputs(given: Record<string, unknown>): Omit<ClusterRequest, 'vpc_deployment' | 'region' | 'cluster_name' | 'allowed_regions' | 'rg_id'> & { vpc_deployment_id: string } {
  const text = (name: string, fallback: string): string => {
    const v = given[name];
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'string') throw new DeployRefusal(`The input ${name} must be text.`);
    return v;
  };
  const list = (name: string, fallback: string[]): string[] => {
    const v = given[name];
    if (v === undefined || v === null) return fallback;
    if (!isStrings(v)) throw new DeployRefusal(`The input ${name} must be a list of text values.`);
    return v;
  };
  const workers = given.workers_per_zone ?? 3;
  if (typeof workers !== 'number') throw new DeployRefusal('The input workers_per_zone must be a number.');
  return {
    vpc_deployment_id: text('vpc_deployment_id', ''),
    zones: list('zones', []),
    worker_flavor: text('worker_flavor', ''),
    workers_per_zone: workers,
    openshift_version: text('openshift_version', ''),
    storage: text('storage', 'odf'),
    subnets: list('subnets', []),
  };
}

/**
 * Plans a ROVS cluster in its VPC build's resource group: rights on both services there, then the read-only check. On success the
 * deployment is stored as `validated`. A re-plan (`existing`) keeps the id, designs and comments, clears the approval
 * and raises `config_version`, so every card and design made for the old settings is stale.
 * Internal: called by DeployService.plan; refusals are thrown as DeployRefusal.
 */
export async function planCluster(service: DeployService, ctx: ToolContext, input: PlanInput, existing: Deployment | undefined, entry: Entry): Promise<Deployment> {
  const secretReason = secretRefusal(input.inputs);
  if (secretReason) throw new DeployRefusal(secretReason);
  if (input.extra_groups?.length) throw new DeployRefusal('A ROVS cluster is built in the main group of its VPC build, so it takes no extra resource groups.');
  const deps = service.clusterDeps();
  if (!deps) throw new DeployRefusal(DEPLOY_NOT_SET_UP);
  const { iamId, accountId } = await ctx.changes!.identity();

  const flavor = flavorOf(entry, input.flavor);
  if (!flavor) {
    const names = (entry.flavors ?? []).map((f) => f.name).join(', ') || 'none';
    throw new DeployRefusal(`${entry.title} has no flavor ${input.flavor}. Its flavors are: ${names}.`);
  }
  const unknown = Object.keys(input.inputs).filter((k) => !KNOWN.includes(k));
  if (unknown.length > 0) throw new DeployRefusal(`The flavor ${flavor.name} has no input named ${unknown.join(', ')}. Known inputs: ${KNOWN.join(', ')}.`);
  const missing = flavor.inputs.filter((i) => i.required && (input.inputs[i.name] === undefined || input.inputs[i.name] === null || input.inputs[i.name] === '' || (Array.isArray(input.inputs[i.name]) && (input.inputs[i.name] as unknown[]).length === 0))).map((i) => i.name);
  if (missing.length > 0) throw new DeployRefusal(`These required inputs are missing: ${missing.join(', ')}.`, missing);
  const wanted = fromInputs(input.inputs);

  // A cluster extends a VPC build: it goes in that build's own group, read from the stored record (loaded for this user only,
  // so another user's deployment is never found), so that nothing it makes or uses is outside one group.
  const vpcDeployment = await service.get(iamId, wanted.vpc_deployment_id);
  if (!vpcDeployment || !isVpcBuild(vpcDeployment)) throw new DeployRefusal(NO_VPC);
  const group = vpcDeployment.resource_group;
  if (existing) pickGroup(group, groupsOf(existing));

  // The user's key needs rights on both services in that group.
  const rights = await service.rightsRefusal(ctx, iamId, accountId, group, ['is', 'containers-kubernetes']);
  if (rights) throw new DeployRefusal(rights);

  const rgId = await deps.platform.groupId(group);
  if (!rgId) throw new DeployRefusal(`The resource group ${group} was not found.`);

  const result = await checkCluster(
    {
      vpc_deployment: vpcDeployment,
      zones: wanted.zones,
      worker_flavor: wanted.worker_flavor,
      workers_per_zone: wanted.workers_per_zone,
      openshift_version: wanted.openshift_version,
      storage: wanted.storage,
      subnets: wanted.subnets,
      region: input.region,
      cluster_name: input.name,
      allowed_regions: [...ROVS.regions],
      rg_id: rgId,
    },
    { ks: deps.ks, vpc: deps.vpc, price: deps.price, now: deps.now },
  );
  if (!result.ok) throw new DeployRefusal(result.reason, undefined, 'invalid', result.kind);

  const next: Deployment = {
    ...(existing ? (({ approved: _a, error: _e, ...kept }) => kept)(existing) : {}),
    id: existing?.id ?? deps.newId(),
    iam_id: iamId,
    account_id: accountId,
    created: existing?.created ?? deps.now().toISOString(),
    model: existing?.model ?? ctx.changes?.model,
    entry_id: entry.id,
    flavor: flavor.name,
    locator: flavor.version_locator,
    name: input.name,
    region: input.region,
    resource_group: group,
    inputs: input.inputs,
    config_version: (existing?.config_version ?? 0) + 1,
    state: 'validated',
    engine: 'cluster',
    cluster: result.spec,
    cluster_preview: result.preview,
  };
  if (!existing) {
    await deps.store.putDeployment(next);
    return next;
  }
  // The checks above are slow. An approval, a comment or a design may have landed meanwhile: persist keeps the stored
  // comments and designs, and writes nothing when the state moved on.
  const out = await service.persist(next, existing.state);
  if (out.state !== 'validated' || out.config_version !== next.config_version) {
    throw new DeployRefusal(`This deployment is ${out.state}; it cannot be changed now.`, undefined, 'state');
  }
  return out;
}

/**
 * Checks a planned cluster again, with the choices it was planned with: the VPC deployment must still be deployed and
 * its subnets must still exist. Returns the reason it can no longer be built, or undefined.
 * Internal: called before a cluster deploy is approved.
 */
export async function recheckCluster(service: DeployService, d: Deployment): Promise<string | undefined> {
  const deps = service.clusterDeps();
  const spec: ClusterSpec | undefined = d.cluster;
  if (!deps || !spec) return DEPLOY_NOT_SET_UP;
  const rgId = await deps.platform.groupId(d.resource_group);
  if (!rgId) return DEPLOY_NOT_SET_UP;
  const result = await checkCluster(
    {
      vpc_deployment: await service.get(d.iam_id, spec.vpc_deployment_id),
      zones: spec.zones.map((z) => z.zone),
      worker_flavor: spec.flavor,
      workers_per_zone: spec.workers_per_zone,
      openshift_version: spec.version,
      storage: spec.storage,
      subnets: spec.zones.map((z) => z.subnet_id),
      region: d.region,
      cluster_name: d.name,
      allowed_regions: [...ROVS.regions],
      rg_id: rgId,
    },
    { ks: deps.ks, vpc: deps.vpc, price: deps.price, now: deps.now },
  );
  return result.ok ? undefined : result.reason;
}
