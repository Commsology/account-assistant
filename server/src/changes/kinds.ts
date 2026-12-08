export type Risk = 'low' | 'medium' | 'high';

/**
 * The only cards the service signs and approves: creating a build's resource group, allowing it to use an existing one, deleting one the build created once its build is removed, and starting or removing a deployment.
 * Every other change is a command card, signed and run on the laptop (plan 8, Task 20). A signed card of any other kind is refused.
 */
export type ChangeKind = 'create_resource_group' | 'use_resource_group' | 'deploy_package' | 'remove_deployment' | 'delete_resource_group';

/** The risk of each kind is fixed here, in code. The model never sets it. */
export const KINDS: Record<ChangeKind, { label: string; risk: Risk }> = {
  create_resource_group: { label: "Create a build's own resource group", risk: 'medium' },
  use_resource_group: { label: 'Allow a build to use an existing resource group', risk: 'medium' },
  deploy_package: { label: 'Deploy an IBM package', risk: 'high' },
  remove_deployment: { label: 'Remove a deployment and everything it created', risk: 'high' },
  delete_resource_group: { label: 'Delete a resource group a removed build created', risk: 'high' },
};

/** The kinds that make, start or remove a build. They run with the user's own key, inside the build's resource group. */
export const DEPLOY_KINDS: readonly ChangeKind[] = ['create_resource_group', 'use_resource_group', 'deploy_package', 'remove_deployment', 'delete_resource_group'];
