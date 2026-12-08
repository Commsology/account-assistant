/**
 * Every value that only a real ROVS build can confirm, in one place.
 * Each value says where it came from:
 *  - seen: present in a real response captured on 2026-11-02 from a ROVS cluster.
 *  - logs: taken from IBM build logs, not from an API response.
 *  - reference only: taken from IBM's API reference, never seen in a real answer.
 */
export const ROVS = {
  /** reference only (public swagger, basePath /global). */
  base: 'https://containers.cloud.ibm.com/global',
  /** seen: `provider` on the cluster. */
  provider: 'vpc-gen2',
  /** seen: `offering` on the cluster. */
  offering: 'openshift-vs',
  /** seen: `desiredOperatingSystem` on the workers. */
  operatingSystem: 'RHCOS',
  /** reference only: the create call takes the version with this suffix. */
  kubeVersion: (v: string): string => `${v}_openshift`,
  /** reference only (IBM ROVS docs: openshift-rovs-cluster-create): the regions where IBM allows ROVS. */
  regions: ['us-south', 'us-east', 'ca-tor', 'ca-mon', 'eu-de'],
  /** reference only (IBM ROVS docs: openshift-rovs-cluster-create): a subnet must not overlap these. */
  reservedRanges: ['172.16.0.0/16', '172.18.0.0/16', '172.19.0.0/16', '172.20.0.0/16'],
  /** reference only (IBM ROVS docs: 4.21 and later): the oldest OpenShift version ROVS runs. */
  minVersion: '4.21',
  /** seen: the tag on ROVS server types in the flavor list. */
  flavorTag: 'openshift-vs',
  addons: {
    /** seen */
    odf: 'openshift-data-foundation',
    /** seen */
    'vpc-file': 'vpc-file-csi-driver',
    /** seen */
    virtualization: 'openshift-virtualization',
  },
  /** seen: OpenShift 4.21 runs add-on version 4.21.0. */
  odfAddonVersion: (v: string): string => `${v}.0`,
  /** seen */
  vpcFileAddonVersion: '2.0',
  /** seen: the values of a cluster that is ready. */
  ready: { clusterState: 'normal', workerHealth: 'normal', masterState: 'deployed', addonHealth: 'normal' },
  /** logs: worker states that mean the server was not supplied. */
  failedWorkerStates: ['provision_failed'],
  /** logs: wording of a worker message when bare metal is short. */
  capacityPattern: /capacit|insufficient|out of stock/i,
  /** reference only: a create option. */
  disableOutboundTrafficProtection: true,
} as const;
