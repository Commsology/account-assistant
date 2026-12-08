/** Read-only questions the acceptance suites (tests/acceptance) show the app answers well. */
export const EXAMPLE_QUESTIONS: string[] = [
  // 01-list-eu-de-vpcs, 05-resource-groups, 08-unattached-floating-ips, 09-unattached-block-volumes, 10-object-storage-buckets, 04-clusters-in-every-region. Wording is the question in each script.
  'List the VPCs in eu-de with their resource group.',
  'List all resource groups in this account and give the total count.',
  'List the floating IPs in the eu-de region that are not attached to any network interface or resource.',
  'List the block storage volumes in the eu-de region that are not attached to any virtual server instance.',
  'List the Cloud Object Storage instances in this account and how many buckets each one has.',
  'List every OpenShift and Kubernetes cluster in this account across all regions, with its region, type and version.',
];
