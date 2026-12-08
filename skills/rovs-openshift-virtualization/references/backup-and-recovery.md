# IBM Cloud Backup and Recovery on a ROVS cluster

Measured on `example-prod-eude` (OpenShift Virtualization 4.21.17, ODF), September to 21 October 2026, against
`premium` instances in `eu-de` and `au-syd`. One cluster, a few runs each. The scripts are in `scripts/`: `brs-connect-cluster.sh`, `brs-register-cluster.sh`,
`brs-unregister-cluster.sh`.

## Setting it up

- The `backup-recovery` CLI plug-in must be **1.5.0 or later**.
- **The instance is billed** from creation until it is deleted. Deleting it moves it to `pending_reclamation`
  for seven days; `ibmcloud resource reclamation-restore` brings it back until then.
- **The tenant ID needs a trailing slash**: `--xibm-tenant-id <tenant>/`. Without it every call fails with
  `Authentication failed: Neither session cookie nor token is present in the request.` The error blames the
  token; the token is fine.
- IBM's connector install command names a VPC Block storage class that ROVS does not have. The pod stays
  `Pending`. Set `volumeClaimTemplate.storageClass=ocs-storagecluster-ceph-rbd`.
- `helm pull oci://icr.io/brs-charts/brs-ds-connector-chart --version <v>` first, then `helm install` from the
  file. The direct install failed once on a flaky pull. Version tested: `7.3.12-release-20260713-2e7241a2`.
  Each connector pod asks for 2 CPU and 5 GiB; the chart runs two.
- **Registration needs a service account bound to `cluster-admin`.** IBM's service then has full control of the
  cluster for as long as the token secret exists. Remove it when you are done (`brs-unregister-cluster.sh`).
  Register with the cluster's **private** service endpoint. It took about three minutes.
- The built-in `Gold`, `Silver`, `Bronze` and `Basic` policies lock each backup for 30 days in `Compliance`
  mode. Nobody can delete a locked backup early. Make your own policy with no lock for tests.

## What a backup reads

- **With CSI snapshots on** (`"leverageCSISnapshot":true`), the data mover reads a snapshot. A VPC File disk needs
  the cluster's trusted profile to have the `Share Snapshot Operator` role in the same policy as `Editor`;
  without it the snapshot fails after the guest was frozen, and the guest takes no writes for IBM's 18-minute
  deadline. With snapshots on and the role, a PostgreSQL VM on two 85 GB VPC File disks restored cleanly
  (one run, 19 October 2026).
- **With CSI snapshots off**, the data mover copies the disk **while the VM runs**. In 5 of 5 runs on 24 GiB and 48 GiB
  VPC File data disks (20 and 21 October 2026), the restored PostgreSQL copy was damaged: it did not
  start (`could not locate a valid checkpoint record`), or started with `invalid page` errors, or the file
  system needed repair. Two September runs on smaller disks restored cleanly; why is not known. **Do not use
  live copy for a database you need back.**
- With snapshots off, only the VPC File disk is backed up when the root disk is on ODF; the restore gives an empty
  root and the VM does not boot. When every disk is on VPC File, the whole VM is restored and boots.
- Velero's `kubevirt` plugin refuses a running VM whose disk objects (`PersistentVolumeClaim`, `DataVolume`) are
  excluded: `VM cannot be safely backed up`.
- Before each backup the guest agent freezes every mounted file system. With SELinux enforcing (RHEL, Fedora),
  set `setsebool -P virt_qemu_ga_read_nonsecurity_files on` **inside the guest**, or the run hangs at 0 bytes.
  IBM's page says to set it on the worker nodes. That is wrong.

## Restoring

- Restore into a new namespace with `renameRecoveredNamespacesParams`. To restore into the original namespace,
  delete the VM and its PVCs first. If the VM still exists the restore reports `Succeeded` and changes nothing.
- Times on 21 October 2026 for a 58 GB two-disk VM on VPC File: backup 18 min, restore 26 min.

## What removing a registration does

- Unregistering the cluster removes the service's `brs-backup-agent-<uuid>` namespace. A leftover one makes a
  later registration fail.
- It also deleted the Velero CRDs that OADP uses, on 3 of 3 removals (28 September, 20 and 21 October 2026), and OLM did not recreate them in 12 hours (OADP stayed
  `Pending`, and ODF Regional DR could not capture kube objects). Restore them by exporting the 13 CRDs from
  another cluster that has OADP and applying them. Which step removed them was not recorded.
- Delete in IBM's order: protection groups (with `--delete-snapshots=true`), registration, data source
  connection, the connector (`helm uninstall`, then delete its namespace), the service account and its binding,
  and last the instance.
