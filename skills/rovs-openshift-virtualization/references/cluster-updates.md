# Updating a ROVS cluster

Patch updates and minor version upgrades (4.21 to 4.22) of the master, the bare metal workers
and the add-ons.

**Scope.** The worker steps were measured on `example-prod-eude`, `example-dr-eude` and
`example-test-eude` in September 2026, at 4.21, with **patch** reloads only (same version, or
`4.21.31_1530` to `4.21.33_1532`). **A minor version upgrade has not been run on ROVS yet.**
Where a step below comes only from IBM's documentation, it says so. Times are given where they were measured.

## The order

1. **`bash scripts/worker-gate.sh cluster`** — must say GO. Fix anything it lists first.
2. **Master** (minor upgrade only; IBM applies master patches by itself).
3. **Workers, one at a time**, each through the gate loop below.
4. **Add-ons**: `openshift-virtualization`, then `openshift-data-foundation`.
5. **`bash scripts/worker-gate.sh cluster`** again, and an `oc` client that matches the master.

If the cluster is in a Regional DR pair, do the same on the other site, and check both sites
with the gate. **Not checked:** whether ODF Regional DR works with the two sites on different
minor versions. Plan to upgrade both sites in the same window.

## Wrong turns, and what to do instead

| Trap | What is true |
|---|---|
| `ibmcloud ks worker ls` says *"To update ... run 'ibmcloud ks worker replace'"* | **Not for a routine patch on a ROVS bare metal worker.** `replace` deletes the server and provisions a new one, so that worker's OSDs are gone and Ceph must rebuild a full copy. Use `ibmcloud ks worker reload`. Both baseline agents followed the hint. If you must replace, see "Replacing a worker" below. |
| `ibmcloud ks worker update`, or `worker-pool update` (IBM's ROVS "Managing" page says to use them) | Refused: `VPC worker nodes cannot be reloaded with this command ... (E4d01)`. Measured. |
| `ibmcloud ks worker reload --cluster C ...` (in IBM's docs) | `reload` takes **no** `--cluster` flag. `ibmcloud ks worker reload --worker ID` |
| "The reload cordons and drains, so I do not need to" | **The reload does not wait for live migrations.** Measured: nine VMs, none migrated, all stopped with the worker. Drain it yourself and wait for an empty node. |
| IBM's ODF page says to wipe the NVMe disks before a bare metal reload | **Do not wipe them.** Every reload where it was checked (three) kept every OSD with the same ID and on-disk identity, and Ceph was clean within a minute of the OSDs rejoining. Wiping forces a full rebuild. Not measured: a reload across a minor version. |
| IBM's ODF page says to scale down the worker's `rook-ceph-mon` and `rook-ceph-osd` deployments before the drain | IBM's step, not measured here. The measured reloads did not do it and lost nothing. Doing it is harmless: Rook scales them back up. |
| Worker shows `Ready`, so start the next one | **`Ready` is not the end.** Once, 44 of 58 pods on the node had not started ten minutes after `Ready`, so its OSDs stayed down. One `ibmcloud ks worker reboot --worker ID` cleared it. The `post` gate checks every pod. |
| One worker at a time is a preference | Two workers out on a three-node cluster leaves one copy, and ODF then **blocks I/O**: VMs hang. |
| "Protected=True, so DR is fine" | **The DR status said Protected through 5 hours with no replication.** Read the last sync time and the Submariner tunnel. The gate does. |
| A context-based restriction (CBR) on the cluster API | One of five reloads stuck in `deploying` for five hours: `Worker unable to talk to IKS servers`. Setting the rule to `disabled` let it finish six minutes later. Report mode is not supported for this service. Cause not found. |
| The master upgrade can be undone | It cannot. IBM: no rollback. Minor versions go up one at a time (`n+1`). |
| Patch the virtualization operators through OLM | The add-on owns them. Patches are automatic; a minor upgrade is `ibmcloud ks cluster addon update`, after the master. |

## Before the master upgrade

Read-only, and it settles whether the add-ons survive the new master version:

```bash
ibmcloud ks versions --show-version openshift        # what is offered
ibmcloud ks addon-versions --addon openshift-virtualization   # "Supported OpenShift VS Range"
ibmcloud ks addon-versions --addon openshift-data-foundation
```

Measured 18 October 2026: add-on `openshift-virtualization` 4.21 supports `>=4.21.0 <4.23.0`
and ODF 4.21.0 supports `>=4.21.0 <4.23.0`, so both keep working on a 4.22 master. Also make
every change marked *Update before master* on IBM's
[4.22 version page](https://cloud.ibm.com/docs/openshift?topic=openshift-openshift_versions).

```bash
ibmcloud ks cluster master update --cluster C --version 4.22
```

IBM's general update page says the master stays available during the update. IBM's ROVS page
says the API and console are unavailable for 30 to 60 minutes. **Not measured.** Plan for the
outage, then wait for `worker-gate.sh cluster` to say GO before any worker.

## Each worker: the gate loop

Do this for each worker in turn. **Each `reload` is a destructive command: the owner confirms
each one.** If the worker is the active Submariner gateway, the `pre` gate says so: do it last.

```bash
bash scripts/worker-gate.sh pre NODE          # GO before you touch it
oc adm cordon NODE
oc adm drain NODE --ignore-daemonsets --delete-emptydir-data --pod-selector=kubevirt.io=virt-launcher
bash scripts/worker-gate.sh drained NODE      # GO = no VM left on it
ibmcloud ks worker reload --worker NODE       # on ROVS the node name is the worker ID
ibmcloud ks worker get -c C -w NODE           # wait: deployed, Ready. 25-40 min measured
bash scripts/worker-gate.sh post NODE         # repeat until GO; Ceph can take another 30 min
oc adm uncordon NODE                          # only if post says it is still cordoned
```

While you work through the workers, some are one minor version behind the master. IBM allows
that (`n-1`). `post` fails until the worker is on its target version.

The drain moved seven VMs in 54 seconds, measured. A firmware update during the reload adds
30 minutes or more, with no warning (IBM). If the reload fails with `P4056`, retry it two or
three times (IBM).

**What the gate checks.** `cluster`: master and add-on health, cluster operators,
HyperConverged, every node and worker, Ceph (health, OSDs, monitor quorum, placement groups),
the ODF storage cluster and its pods, Regional DR sync age and tunnel, migrations, every VM's
state, and whether every VM can live-migrate. `pre`: the same health, plus the VMs on that node
and whether the other nodes have the memory to take them. `post`: the worker, the node, every
pod on it, and the same health again. It reads only. Exit 0 is GO, 1 is NO-GO with each reason,
2 means it could not read the state, which is never a GO.

## Replacing a worker (measured 6 November 2026, `example-prod-eude`)

Run once, with `worker replace --update` on the active Submariner gateway (4.21.33 to 4.21.40).
Order: gate `pre`, cordon, drain, `drained` gate, replace, wait, **remove the dead OSDs**, gate `cluster`.

```bash
ibmcloud ks worker replace --cluster C --worker NODE --update -f
# the new worker has a NEW id; the old one is gone
oc -n openshift-storage get pods | grep -E "osd-[0-9]+-"      # old OSD pods stay Pending
oc -n openshift-storage delete job ocs-osd-removal-job        # a finished job from an earlier run blocks the create
oc process -n openshift-storage ocs-osd-removal -p FAILED_OSD_IDS=1,5,7,9 -p FORCE_OSD_REMOVAL=true \
  | oc create -n openshift-storage -f -
```

- **The new worker does not bring storage back by itself.** It was `Ready` about 30 minutes after
  the command, but Ceph stayed at 8 of 12 OSDs: the dead OSDs' pods stayed `Pending` because
  their volumes are local disks tied to the old worker's name. The local volume set had already
  made four `Available` volumes on the new node. After the removal job (about 2 minutes), ODF made
  four new OSDs with the same IDs within 2 minutes; `HEALTH_OK` at +4 minutes, all 97 placement
  groups `active+clean` at +5. Use the IDs from `ceph osd tree`, the ones marked `down`.
- **IBM may fail the provision:** `Insufficient capacity within the selected zone`, worker state
  `provision_failed`, found 70 minutes late because the watcher only looked at Ready nodes. Run
  `worker replace` on the **failed** worker again; the second worker was `Ready` in 30 minutes.
  The cluster runs on two workers meanwhile: ODF at two copies, a second failure blocks I/O.
- **Adding a worker hit the same capacity wall (6 Nov 2026):** `worker-pool resize --size-per-zone 4` returned `OK`, and the new worker was `provision_failed` ("Insufficient capacity") 30 seconds later and stayed so for 12 hours. Adding first, then deleting, does not avoid the problem. `worker rm` on the failed worker removed it but left `Workers per Zone: 4`; `worker-pool resize --size-per-zone 3` fixed that and deleted nothing (check `worker-pool get` shows 3 and 3). A deleted server being held back before reuse is the owner's idea; no IBM page found. Not tested: a resize IBM accepts, what ODF does with a 4th worker's disks, which worker a shrink removes (do not shrink with `resize`; use `worker rm` by ID).
- **Any watcher must stop on `provision_failed`**, not only on success. Read `ibmcloud ks workers`, not just `oc get nodes`.
- **A VM pinned to the worker by a node selector cannot migrate** and holds the drain; stop it first. A source pod left `NotReady` after a finished migration holds the drain too; delete that pod.
- **`cluster addon update openshift-virtualization --version 4.21` at 4.21 is refused** (`E8539`); the only other offered version is 4.22. Without `--version` the command refuses too.
- **The default storage class cannot be moved off Ceph RBD.** Removing the `is-default-class` annotation was reverted by the ODF operator within seconds. Peers who want VPC File must name the class.
- The workstation's public IP changed during the run and `oc` timed out. Add the new address to the CBR zone before anything else.

## When the gate says NO-GO

| Gate output | Fix |
|---|---|
| VMs that cannot live-migrate | Usually a ReadWriteOnce disk. With `LiveMigrate` the drain stalls on it; with `LiveMigrateIfPossible` or `None` the drain shuts it down. Accept the downtime for that VM, or move its disk first (`references/migrations.md`). |
| VMs with eviction strategy None | The drain shuts them down. Set the VM's `evictionStrategy`, or accept it. The cluster default differs between clusters; the gate reads it. |
| migration stuck, held by finalizer | Left by a reload that killed a VM mid-migration; the VM then cannot start (`active migration exists`). `oc -n NS patch vmim M --type merge -p '{"metadata":{"finalizers":null}}'`, then `virtctl stop` and `virtctl start` the VM. |
| pods on the node not running, although the node is `Ready` | `ibmcloud ks worker reboot --worker ID` once, then run `post` again. |
| Ceph `HEALTH_WARN` with `slow ops` on a monitor, all OSDs up | Delete that one monitor's pod: `oc -n openshift-storage delete pod -l app=rook-ceph-mon,ceph_daemon_id=ID`. One monitor at a time, only while the others are in quorum. |
| OSDs on the reloaded node stay down | Not seen here. Re-create the disk links under `/mnt/local-storage/localblock` (see the OSD link step in `SKILL.md`). |
| worker stuck `deploying` with `Worker unable to talk to IKS servers` | The CBR rule on the cluster API. Ask the owner before you set it to `disabled`; set it back once the worker is `deployed`. |
| DR last sync too old, or the tunnel not `connected` | Restart the active gateway pod on each site, then wait for a sync. Measured: that cleared a five-hour stall. Do not reload another worker while DR is not replicating. |

## After the workers: add-ons

```bash
ibmcloud ks cluster addon update openshift-virtualization --cluster C --version 4.22
ibmcloud ks cluster addon update openshift-data-foundation --cluster C --version 4.22.0
```

**Not measured on ROVS.** For a major ODF update, IBM's ODF page also says to set
`ocsUpgrade: true` on the `ocscluster` resource (`ocscluster-auto` on `example-prod-eude`).
Plan an ODF update like a reload: it restarts the storage daemons. Run the `cluster` gate after
each add-on.
