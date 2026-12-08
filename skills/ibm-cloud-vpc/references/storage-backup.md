# Storage and backup

Labels: **tested**, **cited** (IBM page or CLI help), **reported** (not re-tested). Short form `docs:` = `https://cloud.ibm.com/docs/`.

## Block storage

### S1. Two generations of block volume do not mix. [cited]
- Looks right: `sdp` is newer, so use it everywhere.
- Actually: profiles `general-purpose`, `5iops-tier`, `10iops-tier` and `custom` are first generation. `sdp` is second generation. You cannot make a volume from the other generation's snapshot, or one consistency group across both. `sdp` cannot yet import or create encrypted custom images. `docs:vpc?topic=vpc-storage-overview`, `vpc-block-storage-profiles`.
- Do: pick one generation per workload. Use a first-generation boot volume if you need encrypted images, secure boot, or consistency groups.
- Snapshot caps per region: 750 first generation, 512 `sdp` [cited, same pages]. A figure of 100 per volume is sometimes quoted; it is wrong [reported].

### S2. IBM's `sdp` pages contradict each other. [cited]
- Both pages say `sdp` is allowlist-only. A read-only `ibmcloud is volume-profiles` in us-east, us-south and eu-gb on 28 October 2026 listed `sdp` for the lab account with no action taken. Whether the account is allowlisted is not known.
- `vpc-block-storage-profiles` gives `sdp` IOPS as "100 - 64,000" and "3000 - 64,000", and boot size as 250 GB and 32,000 GB.
- Do: run `ibmcloud is volume-profiles` in your region and test on a fresh account before you write anything.

### S3. A slow tier caps the disk, not the product under test. [reported]
- A 1 TB `general-purpose` volume capped at about 3,000 IOPS and 49 MB/s. `volume-update --profile 10iops-tier` worked while attached, in about a minute, and writes rose to 204 MB/s. An `sdp` boot disk gave no recovery gain; an `sdp` data disk on a larger server did. Not re-tested.
- First-generation resize or IOPS change works only on an attached running instance; `sdp` works attached or not [cited].

## File storage

### S4. VPC access control mode is deprecated. [cited]
- Looks right: create a share in VPC mode, because it is simpler.
- Actually: end of support is 6 May 2027. VPC mode has no backup snapshots, no encryption in transit, no cross-zone mount. Migration needs the share unmounted, every mount target deleted, replicas split. `docs:vpc?topic=vpc-fs-migrate-access-mode`.
- Do: create shares in security group mode from the start.

### S5. Profiles and scope. [cited]
- The only profile the research saw was `dp2` (zonal, NFS 4, ipsec or no transit encryption) in us-east, us-south, eu-gb, ca-mon. The regional `rfs` profile is preview and allowlisted. You cannot convert one to the other. No Windows clients.
- The storage overview says first-generation shares reach "32 TB" in the prose and "16,000 GB" in the table.

## Encryption

### S6. Key service choices. [cited]
- Hyper Protect Crypto Services and Unified Key Orchestrator are deprecated (see `current-vs-retired.md`). Key Protect Standard or Dedicated is the replacement. Snapshots inherit the source's encryption. A cross-region copy of a customer-key snapshot needs a key in the target region. Block and File Storage each need an authorization to the key service. Do not filter the authorization by resource group. `docs:vpc?topic=vpc-vpc-encryption-planning`.

## Backup

### S7. "Backup" means four different things. [cited]
- "Backup for VPC", "Backup service", "backup policies" and the IAM role "Regional Backup as a Service for VPC" are one thing: scheduled snapshots of tagged volumes or shares. Crash-consistent.
- "IBM Cloud Backup and Recovery" (also BRS, BaaS, CLI plug-in `backup-recovery`) is a different product: agent-based, with a Data Source Connector VM, application-consistent. That BRS names the second product is inferred from plug-in and URL names.
- Veeam is not in the IBM catalogue and its server must run on Windows. Cohesity is listed only as bring-your-own licence. `docs:backup-recovery?topic=backup-recovery-baas_comp_chart` lost its tick marks.
- Do: say which one you mean. Do not expect Backup for VPC to give a consistent database restore, or Backup and Recovery to image a whole volume.

### S8. Only user tags drive backup policies. [cited]
- An access tag on a volume does not put it in a backup policy. A service authorization limited to specific resources can silently skip newly tagged ones. `docs:vpc?topic=vpc-backup-service-about`. Details in `security-identity.md`.
- A share backup is tied to its share unless the share has a replica; the page contradicts itself on whether backups survive share deletion.

### S9. Backup and Recovery (BRS) failures that look like success. [reported]
Reported faults in IBM or vendor behaviour, not re-tested:
- `KStatusUnauthorized` or "Nothing to show" came from a tenant ID with no trailing `/`, or a `service-url` naming another instance. It was not a token problem.
- IBM's migration tool finds an existing private endpoint by name only. A VPC that already has one gets HTTP 409.
- The helper printed "registered successfully" while BRS showed "not connected". The private endpoint's own security group blocked ports 443 and 29991.
- Agent 7.3.12 on RHEL 9.6 minimal also needs `lsof` and `wget`. IBM's page does not list them.
- After a reboot the Linux Connector Agent did not start. Backups waited with 0 bytes and no alert.
- A protected database that was dropped and restored silently left its protection group. A stopped agent gave "SucceededWithWarning" with one file missing and not named.
- Check the artefact (bytes backed up, restored file), not the status line. See also the `cohesity-ibm` skill.

## Custom images and Object Storage

### S1. Custom images. [tested]
- An image from a stopped server's boot volume took about 9 minutes (`pending`, `partially_available`, `available`). An export job to a bucket finished in about 20 seconds (2.61 GiB). The object is named `<image>-<job name>.qcow2`. An import from that object took about 8 minutes. The image service needs an authorization to Object Storage; two account-wide ones already existed in the shared account, so a new instance-scoped one cannot be shown to be enough.
- `resource service-instance-create ... cloud-object-storage standard global` asks for a deployment when there is more than one and fails without a terminal: pass `-d premium-global-deployment-iam` (the catalogue lists `premium-global-deployment` and `-iam` for the standard plan).

## Storage and backup

All [tested] in the lab, us-east, unless marked.

### B1. Block volumes and snapshots.
- On the Ubuntu 26.04 image the data disk of a server with one new volume is `/dev/vdd`. `vdb` (366K) and `vdc` (44K) are configuration disks; do not format them. `general-purpose` shows 3000 IOPS at 10 GB and at 20 GB. Growing an attached volume works, and `resize2fs` grows the mounted file system online.
- A consistency group of a boot and a data volume was `stable` in about 51 seconds. A cross-region copy needs the target region set and the source snapshot's CRN. A restore from a snapshot taken after a grow gives the grown size. Deleting a group deletes its member snapshots (`Delete snapshot on delete true`).
- `ibmcloud kp` uses the region in its own plug-in config, not the CLI target: run `ibmcloud kp region-set us-east` or key create fails with `Unauthorized`. A `server-protect` to `kms` rule scoped to one instance does not conflict with an existing resource-group rule.

### B2. Backup for VPC.
- **A backup job starts up to 90 minutes after the cron time** (IBM: `vpc-create-backup-policy-and-plan`). Seen: 42 and 15 minutes. Until then `backup-policy-jobs` says `No jobs were found`. A wait of 35 minutes is not a result.
- The authorization JSON needs `"subjects"` (an array), not `"subject"`. A policy on a server with a boot and a data volume made one job, one consistency group and two snapshots. The snapshot names (`<plan>-<hex>-<hex>`) do not name the volume: match on `source_volume.name`.
- The job showed `auto_delete_after 30` although the plan had delete-after 1. Unexplained. A snapshot made by that plan was alive at 23 hours and gone by 37 (tested, 2 to 4 November 2026; deletion time not seen), so the plan's one day governs, not the 30.
- Deleting the policy keeps the backups. Delete their consistency group to remove them.

### B3. File shares.
- On Ubuntu 26.04 the NFS client mounted with `sec=null` and every write failed with `Permission denied`, even as root. `mount -t nfs4 -o sec=sys` fixed it. `--initial-owner-uid/gid` on `share-create` gives the top folder to a user.
- `share-mount-target-create` with `--subnet` also needs `--vpc`. The mount path stays empty while the target is `pending` (about 20 seconds).
- **A source share can have only one replica** (`shares_replica_cannot_be_created`). A failover swaps the roles in about 25 seconds: the old source becomes a replica of the new source. After the old source is deleted, wait for `Replication role none` before adding a cross-region replica; right after the delete it still reads `source`. Deleting a replica is asynchronous: the source cannot be deleted until its role reads `none` (`shares_with_replica_cannot_be_deleted`).
- The cross-region replica needs the source's CRN, looked up in the source's region before the target is switched.

### B4. Object Storage.
- `ibmcloud cos bucket-create --region us-geo` makes a bucket in the `us` cross-region location. Every later command on it needs `--region us` (the plug-in's default region otherwise says the bucket is not found), except `bucket-location-get`, which rejects `--region`. A deleted bucket's name is reusable after 15 minutes.
- From a VPC server with no public address: the public and direct endpoints answered (HTTP 403 unsigned); the private endpoint resolved and timed out.
- A flow log collector on a cross-region bucket was accepted and reached `stable`. No object arrived in 17 minutes. Not a result either way.

### B5. Backup and Recovery (BRS).
- Ordering in us-east timed out four times (`RC-NetworkConnError`) and then worked on a later try; eu-de worked at once. Deleting an instance can return a 504 and still delete it: check before retrying.
- **A new security group allows nothing outbound.** A connector in one failed its claim with a DNS `i/o timeout` to `161.26.0.8`. It needs outbound TCP 443 and 29991, DNS, UDP 123 and 323, and TCP 50051 to the agents. A stateless ACL needs the matching rules, and inbound 443 for the claim page.
- The connector version CRN is the `crn` field of the offering's version (`version_locator_crn` is null; on 3 November the `crn` was populated). The Ubuntu agent package type is `kDEB`; the agent listened on 50051 and 59999.
- A file-based backup read 3.4 MB for 106 files; a run with no changes read 0 bytes; an incremental run after 6 new files read 3.2 MB. A restore of a deleted folder matched 100 of 100 checksums.
- The connector's `isConnected` read `false` for a short time after the claim and after network changes, then `true`.
- This confirms, as [tested], the S9 item that "registered" can appear while the connector cannot reach the service because a security group blocks it.
- [tested, 3 November 2026] The instance was active about 70 seconds after the order was accepted. A connector stayed connected for 27 minutes with no UDP 123 and 323 rule in the group or the ACL (the rules stay in the steps because IBM lists them). A second connector joined the same connection. A connector in a subnet with no public gateway rejoined after a reboot in about 5 minutes, with and without a private endpoint; its traffic to Object Storage was not tested.
- [tested, 4 November 2026] SQL Server on a Windows VSI behind a VSI connector. The agent connects out to the connector: a backup failed after about 6 minutes (SQL error 3041/18210, OS error 995) until the connector's security group allowed inbound TCP 11117 from the server. Registration alone worked with only 50051 open into the server; 445 and 11113 were not needed. `NT AUTHORITY\SYSTEM` was not a sysadmin on IBM's SQL Server image, so `kCheckServiceLoginsConfig` failed until it was made one. A SQL group with a policy that has no periodic full ends the host as `SucceededWithWarning` ("VDI backups require a periodic full"); a policy with a weekly full removed it. After a drop and restore the source tree kept the old database ID until `POST .../protectionSources/refresh/<source-id>` (204). `protection-source list --output json` failed with an unmarshalling error in plug-in 1.5.0.
- [tested, 4 November 2026] A bastion whose security group allows outbound SSH only to a maintenance group reaches nothing else: every port on a new server read closed until the server's VNI was added to that group (`security-group-target-add <group> <vni-id>`). The server's own firewall was not the cause. IBM's Windows 2019 SQL image runs a `#ps1_sysnative` user data script (CRLF) that installed OpenSSH and a key in `administrators_authorized_keys`.
