---
name: cohesity-ibm
description: Use when Cohesity, DataProtect, Helios, IBM Storage Defender, Defender Data Protect, IBM Cloud Backup and Recovery, BRS, BARS, "backup-recovery", Data Source Connector, Hybrid Extender (HyEx), iris_cli, Cohesity Virtual Edition, ROBO, kvm_install.sh, or backing up workloads on IBM Cloud with Cohesity come up. Also use before answering whether a Cohesity or Defender cluster is supported on IBM Cloud, before registering IBM Cloud Object Storage as a Cohesity target, and before installing Cohesity backup on an OpenShift or ROVS cluster.
---

# Cohesity as IBM uses it

## Overview

IBM uses Cohesity in two ways. **Checked facts beat recall here**: the baseline answer to each item below was confidently wrong.

| Name | What it is |
|---|---|
| IBM Storage Defender **Data Protect** | IBM Storage (the business unit) resells Cohesity DataProtect in the Defender family. The images are **byte-identical** to Cohesity's: the 7.4.1 ROBO KVM file has the same SHA-256 from both vendors. Defender 2.2.1 = DataProtect 7.4.1. |
| IBM Cloud Backup and Recovery ("BRS"; older material says "BARS" or "BaaS") | An IBM-managed SaaS, with Cohesity underneath, in IBM Cloud regions. Cohesity documents never name it. For IBM-specific facts, use IBM docs (`cloud.ibm.com/docs/backup-recovery`). |

## Facts that are easy to get wrong

- **A cluster on VPC virtual servers (VSIs) is not supported.** Cloud Edition exists only for AWS, Azure, GCP and OCI. There is no IBM Cloud image and no IBM Cloud deployable architecture for Data Protect.
  - Supported on IBM Cloud: a VE on RHEL KVM on a **VPC bare metal** server, or a VE on **VMware** (VCF on Classic or on VPC, or vCenter Server).
  - A multi-node VE needs floating VIPs and mDNS multicast, and VPC does not provide either natively.
  - **Unsupported by Cohesity, tested (7.4.1, Sep 2026):** Cohesity's OCI qcow2 imported as a VPC custom image boots on a VSI and forms a single-node cluster, but only through `POST /irisservices/api/v1/public/clusters/cloudEdition`; `iris_cli` refuses. Never present this as supported.
- **For COS with object lock, register the bucket as "S3 Compatible – Standard".** The "IBM Cloud" storage type does not offer archive object lock.
  - Never put a default retention period on a bucket used for incremental-forever archive.
  - The COS Cyber Vault DA sets a 1-year default retention when object lock is on.
- **On OpenShift, Cohesity's Kubernetes backup installs Red Hat's OADP operator (stable-1.4) in its own namespace.** Cohesity documents a second OADP on the cluster as **not supported**, and its fix is to delete the existing Velero CRDs. That breaks ODF Regional DR, which uses OADP. **Never register a cluster that already runs OADP.** KubeVirt VM backup is supported on OpenShift 4.17 to 4.22.
- **BRS backup of OpenShift Virtualization VMs is not GA.** It is a test and proof-of-concept feature, in AU-SYD only. ROKS and IKS container backup has been GA since Apr 2026.
- **IBM's Defender download links work from any IP address**, including an IBM Cloud VSI.
  - Only the DSW page that creates the link needs IBM sign-in. Choose the HTTP method, not Download Director, then copy the link.
  - Cohesity's artifact links are public CloudFront addresses; no sign-in is needed.
  - Pull 45 GB images on a VSI in the bucket's region, not on a laptop.
- **Support ends differ by vendor.** IBM ended Data Protect 7.1.2 and 7.2.x on 8 Jun 2026, while Cohesity still lists 7.1 as LTS. For Defender, IBM's dates apply.
- **Archive to COS, tested on 7.4.1 (Sep 2026).**
  - Register targets through the API using the SDK **`7.3` branch** models.
  - The "S3 Compatible" type with `enableObjectLock: true` reports COS object lock `isWormCapable: true`. It must use incremental forever, so the bucket must have no default retention.
  - A native "IBM" type uses IAM (API key or trusted profile), not HMAC. **With `enableObjectLock` it still reported `isWormCapable: false`, so for a locked COS archive use S3 Compatible with HMAC keys.**
  - COS supports both lock modes like AWS. Governance can be bypassed by a privileged key; compliance cannot (tested). **Use compliance mode (`wormLockInComplianceMode: true`) for a cyber vault.**
  - **Start archive runs with the v1 `protectionJobs/run/<id>` and explicit `copyRunTargets`.** v2 run triggers silently skipped the archive.
  - `GET /v2/data-protect/external-targets` with no parameters returns `null`. Use `?ids=` or v1 `vaults`.
  - **Cohesity locks archived data chunks far beyond the retention** (6 to 28 days seen with a 1-day retention, incremental forever); only the metadata follows the retention. Read the real dates from COS before planning cleanup. Compliance mode on COS refused early delete even with the bypass header (tested). **Restores prefer the local copy**: delete the local snapshot to test a real restore from COS.
- **Db2 on a Linux VPC server with BRS needs two RPMs, not one. [tested, 7 Nov 2026]** The Linux agent (`agent-download --platform kLinux --linux-params-package-type kRPM`) is not enough: registration fails with `kScriptNotFound` for `/opt/cohesity/db2/scripts/discover-source.sh`. Install the Db2 connector RPM (`cohesity-db2-connector-7.3.13-1.x86_64.rpm`, 260 MB) too, with Java 1.8.0_382 or later.
  - **Only the console can download the Db2 connector.** Register Db2, step 2, **Download Backup Agent**, agent DB2, type RPM. `agent-download --platform kDB2` fails with a 500 ("Failed to get installer filename for host: DB2"). The console calls `/irisservices/api/v1/public/physicalAgents/download?hostType=kDB2&pkgType=kRPM&agentType=kLegacy`, which accepts only the console session cookie, not an IAM token.
  - The minimal Red Hat image has no `lsof` or `wget`; the agent RPM needs both.
  - With connection type External Data Source, the data channel needs TCP 11117 into the connector's security group from the Db2 server. Without it a backup fails with `kTransportError` ("Failed exists check for path").
  - The backup stores the snapshot against the source host object (`kDB2Cluster`), not the database object. The console's Recover search for Db2 finds nothing (its `search/indexed-objects` call returns `null`), and the CLI's `recovery create` has no Db2 parameters. **The API restores it:** `POST /v2/data-protect/recoveries` with `snapshotEnvironment: kDB2`, `db2Params.recoveryAction: RecoverObjects`, `recoverDB2Params.recoverToNewSource: false` and `snapshots[{snapshotId, protectionGroupId, protectionGroupName, objectInfo:{id:<host object id>}, objects:[{objectName:"VPCTDB", overwrite:true}]}]`, no `pointInTimeUsecs`. [tested, 8 Nov 2026, row count 600 back to 1000] Without `overwrite` it fails ("already exits and overwrite is false"); with a point in time it asks for a log backup run.
  - To find an undocumented request shape, post empty or partial bodies and read the validation messages.
  - Db2 Community Edition 12.1.5 installs on Red Hat 9.6 with `db2setup -r` and a response file; Db2's own prerequisite check refuses CentOS.
- **CST (Storware) is for OpenStack only.** It is not for OpenShift.

## Where to look

| Question | Where |
|---|---|
| Commands | `references/cli.md` |
| REST APIs | `references/api.md` |
| BRS on a ROVS cluster: connector, registration, what a backup reads, restore, removal | the `rovs-openshift-virtualization` skill, `references/backup-and-recovery.md` and its `scripts/brs-*.sh` |
| BRS regions, keys, endpoints, pricing, workloads | IBM docs, `cloud.ibm.com/docs/backup-recovery` |
| Defender versions and lifecycle | IBM Storage Defender documentation |

Each example in the references is labelled "Tested" or "From docs, not run".

## Common mistakes

- Answering from memory without saying so. If this skill does not cover a point, say "not checked".
- Treating "supported on KVM" as "supported on a VPC VSI". A VSI is not a KVM host you control.
- Putting real credentials into a command. Use the placeholders in `references/` and take secrets from the environment.
- Trusting Cohesity's pages when they contradict each other, for example on OpenShift VM incremental backup and file restore. Say that they conflict.
