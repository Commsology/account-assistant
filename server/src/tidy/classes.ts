/** The fix each class the finder reports would have (the name of a delete or tag action). Kept for find_tidy_ups' can_propose; it is not a ChangeKind. */
export type TidyKind =
  | 'delete_security_group'
  | 'delete_service_id'
  | 'delete_access_group'
  | 'delete_resource_group'
  | 'delete_volume'
  | 'delete_floating_ip'
  | 'delete_ssh_key'
  | 'delete_vpc'
  | 'delete_public_gateway'
  | 'delete_custom_image'
  | 'delete_subnet'
  | 'delete_file_share'
  | 'delete_dedicated_host'
  | 'delete_load_balancer'
  | 'delete_vpn_gateway'
  | 'delete_endpoint_gateway'
  | 'tag_resource';

export type TidyClass = { kind: TidyKind; reason?: undefined } | { kind: null; reason: string };

const del = (kind: TidyKind): TidyClass => ({ kind });
const none = (reason: string): TidyClass => ({ kind: null, reason });

/** Every class the finder can report: its change kind, or null with the plain reason there is no card. */
export const TIDY_CLASSES: Record<string, TidyClass> = {
  'sg-no-targets': del('delete_security_group'),
  'serviceid-inert': del('delete_service_id'),
  'access-group-empty': del('delete_access_group'),
  'resource-group-empty': del('delete_resource_group'),
  'volume-unattached': del('delete_volume'),
  'floating-ip-unbound': del('delete_floating_ip'),
  'ssh-key-unused': del('delete_ssh_key'),
  vpc: del('delete_vpc'),
  'public-gateway': del('delete_public_gateway'),
  'custom-image': del('delete_custom_image'),
  'subnet-empty': del('delete_subnet'),
  'file-share-unmounted': del('delete_file_share'),
  'dedicated-host-empty': del('delete_dedicated_host'),
  'load-balancer-no-pools': del('delete_load_balancer'),
  'vpn-gateway-no-connections': del('delete_vpn_gateway'),
  'endpoint-gateway-suspect': del('delete_endpoint_gateway'),
  'owner-tag-missing': del('tag_resource'),
  instance: none('The check never approves deleting a server. Decide by hand.'),
  'sg-dead-cluster': none('The check never approves deleting a cluster security group. Decide by hand.'),
  snapshot: none('The check never approves deleting a snapshot. Decide by hand.'),
  'in-default-group': none(
    'IBM Cloud cannot move most resources to another group. Add a project tag, or re-create it in the right group when it is next rebuilt.',
  ),
};

export const kindOf = (cls: string): TidyKind | null => (isTidyClass(cls) ? TIDY_CLASSES[cls].kind : null);

/** True for a class name that is one of ours. Plain `in` would let "constructor" through. */
export const isTidyClass = (cls: string): boolean => Object.hasOwn(TIDY_CLASSES, cls);
