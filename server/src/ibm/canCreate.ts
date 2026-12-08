import { ApiError } from './errors.js';
import type { IbmClient } from './client.js';

type Attr = { name?: string; value?: string };
type Policy = { roles?: { role_id?: string }[]; resources?: { attributes?: Attr[] }[]; rule?: unknown };

const IAM = 'https://iam.cloud.ibm.com';
const q = encodeURIComponent;

export type CreateService = 'is' | 'containers-kubernetes' | 'transit' | 'project' | 'schematics';

/** Platform roles that let a person create resources in a service, and any service role it needs as well. */
const ROLES: Record<CreateService, { pattern: RegExp; text: string; name: string; service?: { pattern: RegExp; text: string } }> = {
  is: { pattern: /:role:(Editor|Administrator)$/, text: 'Editor or Administrator', name: 'VPC Infrastructure Services' },
  'containers-kubernetes': { pattern: /:role:(Operator|Editor|Administrator)$/, text: 'Operator, Editor or Administrator', name: 'Kubernetes Service' },
  transit: { pattern: /:role:(Editor|Administrator)$/, text: 'Editor or Administrator', name: 'Transit Gateway' },
  project: { pattern: /:role:(Editor|Administrator)$/, text: 'Editor or Administrator', name: 'IBM Cloud Projects' },
  // Schematics also needs Manager to create and run workspaces (IBM Cloud docs: Schematics access roles).
  schematics: { pattern: /:role:(Editor|Administrator)$/, text: 'Editor or Administrator', name: 'Schematics', service: { pattern: /:serviceRole:Manager$/, text: 'Manager service role' } },
};

const hasRole = (p: Policy, pattern: RegExp): boolean => (p.roles ?? []).some((r) => pattern.test(r.role_id ?? ''));

/**
 * Whether a policy's resource scope covers creating the "is" (VPC) resources a deployment makes in
 * the target group. Allowed besides the account: nothing, serviceName the service (default "is") or serviceType "service"
 * (not both), each with or without the target group, or the target group alone. Anything narrower or
 * different (resource type, instance, region, tags, a rule, a sub-service such as is.instance) does not count.
 */
function scopeCovers(p: Policy, groupId: string, service: CreateService): boolean {
  if (p.rule !== undefined) return false;
  const blocks = p.resources ?? [];
  if (blocks.length === 0) return true;
  return blocks.some((b) => {
    const attrs = (b.attributes ?? []).filter((a) => a.name !== 'accountId');
    let named = 0;
    for (const a of attrs) {
      const ok =
        (a.name === 'serviceName' && a.value === service) ||
        (a.name === 'serviceType' && a.value === 'service') ||
        (a.name === 'resourceGroupId' && a.value === groupId);
      if (!ok) return false;
      if (a.name !== 'resourceGroupId') named += 1;
    }
    return named <= 1 && new Set(attrs.map((a) => a.name)).size === attrs.length;
  });
}

/** Whether this user may create resources in the group: a direct policy or one through an access group. Read with the user's own key. */
export async function canCreate(
  client: IbmClient,
  iamId: string,
  group: string,
  accountId: string,
  service: CreateService = 'is',
): Promise<{ ok: boolean; reason: string }> {
  try {
    const acct = q(accountId);
    const groups = await client.getAll<{ id: string; name: string }>(
      `https://resource-controller.cloud.ibm.com/v2/resource_groups?account_id=${acct}`,
      'resources',
    );
    const target = groups.items.find((g) => g.name === group);
    if (!target) return { ok: false, reason: `The resource group ${group} was not found in your account.` };
    const access = await client.getAll<{ id: string }>(`${IAM}/v2/groups?account_id=${acct}&iam_id=${q(iamId)}`, 'groups');
    const policies: Policy[] = [];
    const direct = await client.getAll<Policy>(`${IAM}/v1/policies?account_id=${acct}&iam_id=${q(iamId)}&type=access`, 'policies');
    policies.push(...direct.items);
    for (const g of access.items) {
      const r = await client.getAll<Policy>(`${IAM}/v1/policies?account_id=${acct}&access_group_id=${q(g.id)}&type=access`, 'policies');
      policies.push(...r.items);
    }
    const role = ROLES[service];
    const held = (pattern: RegExp) => policies.some((p) => hasRole(p, pattern) && scopeCovers(p, target.id, service));
    const missing = !held(role.pattern) ? `${role.text} role` : role.service && !held(role.service.pattern) ? role.service.text : undefined;
    if (!missing) return { ok: true, reason: '' };
    return { ok: false, reason: `You do not have the ${missing} on ${role.name} in the resource group ${group}. Ask an administrator for it.` };
  } catch (e) {
    const status = e instanceof ApiError ? `status ${e.status}` : 'the check failed';
    return { ok: false, reason: `Could not check your access: ${status}.` };
  }
}
