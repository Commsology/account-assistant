---
name: rovs-openshift-virtualization
description: >
  Use when working on Red Hat OpenShift Virtualization Service on IBM Cloud
  (ROVS), or on OpenShift Virtualization / KubeVirt generally. Keyword triggers:
  "ROVS", "openshift-vs", "virtualization add-on", "HyperConverged", "KubeVirt",
  "VirtualMachine", "virtctl", "VM console", "VM will not boot", "MTV",
  "forklift", "migrate from vSphere", "storage migration", "vTPM", "BitLocker",
  "LUKS guest", "live migration", "vmStateStorageClass", "cannot install
  operator", "cluster unreachable". Also covers the networking these VMs run on:
  "UDN", "CUDN", "UserDefinedNetwork", "localnet", "layer2", "primary network",
  "secondary network", "NetworkPolicy", "MultiNetworkPolicy", "EgressIP",
  "EgressFirewall", "NNCP", "NMState", "OVS bridge", "VNI", "VLAN attachment",
  "MTU", "jumbo frames", "preserve static IPs". Also covers updating the
  cluster: "upgrade to 4.22", "master update", "worker reload", "worker
  replace", "fix pack", "patch the workers", "add-on update". Also covers reaching the cluster
  at all: a context-based restriction or CBR zone, the web console refusing to
  sign in with "Authentication error" while oc still works, and anything where
  the cluster or console is unreachable but the operators report healthy. Also
  use BEFORE concluding that ROVS, MTV, OVN-Kubernetes or KubeVirt is broken --
  much of this skill is wrong conclusions that were caught, including two of Red
  Hat's and IBM's own docs. Do not use it for a commercial question that only
  names the product -- licensing, a business case, or whether to move off VMware
  at all -- or for ordinary OpenShift work with no virtual machine in it.
---

# Working on ROVS

Measured behaviour of Red Hat OpenShift Virtualization Service on IBM Cloud,
gathered by running things on a live cluster. Most of it is not in anybody's
documentation, and several entries exist because the documentation is wrong.

**Load a reference file when its subject comes up. Do not read them all.**

| Reference | Read it when |
|---|---|
| `references/platform-constraints.md` | Anything about what you may change on a ROVS cluster, what IBM manages, blocked operators, or the cluster being unreachable |
| `references/guest-console-and-disk.md` | You need to see inside a VM, type into one, or read a VM's disk when it will not boot |
| `references/migrations.md` | Moving VMs in (MTV from vSphere) or moving their storage between classes |
| `references/encrypted-guests.md` | BitLocker, LUKS, vTPM, or a guest that boots to a recovery or passphrase prompt |
| `references/backup-and-recovery.md` | IBM Cloud Backup and Recovery on a ROVS cluster: setting it up, what a backup reads, restoring, removing it. Scripts: `brs-*.sh` |
| `references/windows-unattended.md` | A Windows VM that must set itself up with no one at the console: sysprep, `unattend.xml`, a VM that stops on a region or "Hi there" page |
| `references/networking.md` | UDN/CUDN, primary vs secondary, Layer 2, localnet, VLANs, VNIs, MTU, network policy, EgressIP |
| `references/cluster-updates.md` | Any master, worker or add-on update or upgrade, a worker reload or replace, or a fix pack. Run `bash scripts/worker-gate.sh` from this skill's folder at each step it names |

---

## The rule that matters most

**A reported success is not a result, and a failure is usually yours before it
is the product's.** Both halves have been paid for here.

- An MTV plan's VM phase read `Completed` while the pipeline sat at
  `ImageConversion` and the conversion pod was in `Error`.
- A storage-migration console dialog said success while nothing had moved.
- A completed storage-migration plan reports `READY=False` with a `Critical`
  condition. **That is success**, not failure.
- A migrated guest "would not boot" for a day. The console was dropping the
  Shift key, so the passphrase arrived in lower case.

Check for the **artefact**, never the status: does the target `VirtualMachine`
exist, is the PVC bound and on the class you asked for, did the guest reach a
login prompt, is `AgentConnected` true, and what does the pod's own log say.

Before writing "the vendor is at fault":

1. Did your control run the **identical operation**? Opening a LUKS volume with
   a key file says nothing about a passphrase typed at a console.
2. If input passed through a channel you did not verify — a console, a form, a
   paste — **verify the channel before the subject**.
3. Read the component's own log, not the surfaced error. They often name
   different resources, and the first failure is the actionable one.

### Say where a thing was measured, and say when it was not

Almost everything here was seen once, on a 4.21 ROVS cluster. That is worth far
more than the documentation, which is wrong in several of these places — but it
is not the same as a property of the product, and the difference decides whether
someone builds on it.

**Put the scope in the same sentence as the finding**, not in a closing caveat,
because a reader quotes the bold sentence and loses the footnote. And when you
reach past what is written down here — a version you have not seen, a
neighbouring resource, a count of how often something has happened — **say that
you are reasoning rather than reporting.** An invented specific is worse than a
stated gap, because it cannot be checked and it will be repeated.

**Then hand over the check.** Wherever the reference gives a way to read a value
off the cluster, pass it on with the value. A number stated flatly is something
the reader has to take on trust; the same number with the command that prints it
is something they can settle in a minute, on their own cluster, at their own
version. That is the difference between being believed and being useful.

---

## Things that are true cluster-wide

**The Kubernetes API may be behind a context-based restriction.** If `oc` hangs
or times out from a new network or machine, that is the cause. It is not
credentials and not a dead cluster. Check your public IP against the CBR network
zone before anything else.

**ROKS has no in-cluster OAuth.** There is no `oauth-openshift` route and the
login hostname does not exist. A 503 there is not a fault.

**The kubeconfig is shared between concurrent sessions on one machine.** Give
each session its own file and confirm the cluster before every write:

```bash
export KUBECONFIG="$SCRATCHPAD/kubeconfig-<cluster>"
ibmcloud ks cluster config --cluster <cluster> --admin
oc config current-context | cut -d/ -f1     # FIRST field is the cluster
```

Taking the last field gives you `admin` and tells you nothing.

**Signing in (the app).** In the Account Assistant app, run `ibmcloud oc cluster config -c <cluster>` once for the
cluster, then use `oc`. The app signs `oc` in for you with the user's own identity. Never ask for or type a key or
token, and do not run `oc login`. If `oc` says Forbidden as `system:anonymous`, run the config command again and say so.

- **Plain IPsec ESP between VMs on different workers is mostly dropped** (bare metal workers: the VPC data path drops ESP, also inside Geneve; SPI and inner destination decide which). Same worker works. ESP in UDP 4500 crosses, and so does ESP inside GRE (20/20 SPIs; the vSRX MNHA encrypted ICL works this way, see `juniper-vsrx`). Do not blame OVN or the guest. IBM text: VPC security group limitations.
- **A worker reboot freezes ODF Ceph RBD disks of VMs on the other workers** until Ceph marks the dead worker's OSDs down: about 16 s in testing, 3 workers, 4 OSDs per worker (`osd_heartbeat_grace` 20). During that time, new processes in those guests wait on disk; running ones keep going. A forced VM stop or `virtctl pause` does not show this, so test worker failure with a real `ibmcloud ks worker reboot`. A VM disk on VPC File (`ibmc-vpc-file-1000-iops`) did not freeze. Measured with a vSRX pair: 13–14 s outage on Ceph, 6–7.5 s on VPC File (chapter 75, PR #183/#185/#186).
- **VPC File gotchas (18-19 Oct 2026):** the `ibmc-vpc-file-ocpvirt-*` classes (round-up setting from add-on 2.0.54, named in no IBM page; IBM labels VPC File snapshots Beta) fail with `dp2 profile bands were not loaded at driver startup` unless the cluster trusted profile has `Viewer` on `containers-kubernetes` **account-wide** (cluster or RG scope still got `A0007`; no Global Catalog VPE needed). Restart the file CSI controller after the change. Snapshots need `Share Snapshot Operator` in the same `is` policy as `Editor`; without it a `VirtualMachineSnapshot` just times out, and old failed snapshots pile up. With it: VM snapshot 53 s, in-place restore 85 s and booted, CDI file-to-file clone 202 s and booted (chapter 35). Check with `ibmcloud iam trusted-profile-policies <profile>`. A CDI clone from Ceph into VPC File was `OOMKilled` once (upload pod limit 600 MB, 18 Oct) and could not resume (`disk.img: file exists`); five later clones of 20 GiB (19 Oct) finished with the same limit, so the cause is not known. A `dd ... oflag=direct` pod copied 20 GiB in about 2 min. **IBM Backup and Recovery of a database VM on VPC File: turn CSI snapshots on.** Live-copy backups (snapshots off) of PostgreSQL on two 85 GB shares gave a database that would not start, 4 of 4 runs; with snapshots on (needs the role above), one run (19 Oct) restored a clean database: backup 24 min, restore 52 min, recovery 39 s, `pg_amcheck` clean (chapter 43).
- **A worker reboot takes a `runStrategy: Always` VM down for about 3.5 min** (19 Oct 2026: 213 s and 229 s). The VMI keeps reading `Running` on the rebooting node, and restarts on another worker only about 30 s after that node is `Ready` again. Node Health Check v0.11.0 plus Self Node Remediation v0.12.1 (separate subscription; no hardware watchdog, so it uses `softdog`) install and run on ROVS. At a 60 s threshold they tainted the node but did not shorten a reboot. A worker that stays down was not tested (chapter 50).
- **OpenShift GitOps managing VMs (1.22.2 / Argo CD 3.5.5, 19 Oct 2026):** the default instance cannot create VMs until the namespace has `argocd.argoproj.io/managed-by: openshift-gitops`. It cannot create cluster-scoped kinds (CUDNs) until you bind a `ClusterRole` to `openshift-gitops-argocd-application-controller`. Every VM reads `OutOfSync` with an empty diff until the Application has `argocd.argoproj.io/compare-options: ServerSideDiff=true`. Deleting an `Application`, or an `ApplicationSet` (its apps get `resources-finalizer`), deleted the namespaces and VMs, even a VM with `Prune=false`. Use `applications.argoproj.io`, because Kasten also has `applications`.
- **Inline cloud-init user data has a 2048-byte limit.** KubeVirt's admission webhook refuses a VM whose `cloudInitNoCloud.userData` is longer: `userdata exceeds 2048 byte limit. Should use UserDataSecretRef for larger data.` The refusal lands on whatever made the VM. A `VPCVirtualMachine` then shows phase `Failed` with this message, but it still gets its VNI and IP, so a check that waits only for an IP passes. The real symptom shows up later as "the service on the VM does not answer". This was hit several times (roks_vpc_cni_lite e2e scripts, 25 Oct 2026). Fix: keep the inline data small, or move it to a Secret. The error names `UserDataSecretRef`, but the YAML key under `cloudInitNoCloud` is `secretRef` (`oc explain` on 4.21; `userDataSecretRef` does not exist there). In test scripts, wait for the VM to be Ready, not just for its IP.
- **Floating IPs on cluster VNIs:** a floating (cluster-scoped) VNI attachment cannot have its floating IP changed in place (IBM known issue). Use worker-pinned VNIs (`ks vni attach baremetal --worker`) and pin the VM to that worker. With infrastructure NAT off, the VM itself answers for the floating IP's public address.
- **Regional DR with a protected VM (21 Oct 2026):** (1) A disk cloned from a golden image by CDI's default snapshot clone **cannot be protected**: the Ceph CSI log says `parent image ... is not enabled for mirroring`, and the DRPC stays `Protected=False`. CDI also replaces the `app` label on that claim. A disk imported from a registry was protected within two minutes. Not tested: a full-copy clone. (2) At Failover and at Relocate the DRPC waits until **you delete the VM on the cluster you are leaving**. A Relocate left alone for 20 minutes finished 2 minutes after that delete. (3) Protect a VM only after its first boot has settled and the guest has run `sync`. (4) A stuck delete of a DRPC whose volume group never started can only be freed by removing finalizers by hand; that skips Ramen's clean-up. (5) `ibmcloud ks clusters --output json` printed `[]` here; the table form lists the clusters of the **targeted resource group** only.
- **A per-site address chosen at boot survived a failover and a relocate back (21 Oct 2026):** a VM with its own MAC and no address in its definition read the cluster's SMBIOS `family` value (`/sys/class/dmi/id/product_family`) from a NetworkManager dispatcher script and wrote the address for that site. The same /26 existed in both VPCs. On each start the interface had no IPv4 for about two minutes (NetworkManager tried DHCP on it first; cause not investigated). One VM, one run each way. The `family` value is set per cluster with the `kubevirt.kubevirt.io/jsonpatch` annotation on `HyperConverged`, which marks the cluster `TaintedConfiguration`; the annotation is shared, so read the array and append, never overwrite.

- **Deleting a worker's Node object breaks its IBM cloud labels (7 Nov 2026, `example-prod-eude`):** after `oc delete node` and `ibmcloud ks worker reboot`, the worker registered again as a new Node with only 9 labels (no `topology.kubernetes.io/*`, no `ibm-cloud.kubernetes.io/*`, no instance type) and the taint `node.cloudprovider.kubernetes.io/uninitialized`. IBM still showed the worker `normal`/`deployed`. After 30 minutes its 4 OSD pods were `Pending` and Ceph ran on 8 of 12 OSDs. Copying those labels from a healthy worker (own `ibm-cloud.kubernetes.io/worker-id`) brought 12 of 12 OSDs up in under a minute. Not tested: whether `worker reload` or `replace` restores them. Rook also replaced the Ceph monitor that had run on the node. Before deleting a Node object, copy the node's labels first: `oc get node N -o json > node-N.json`.
- **Node Health Check + Self Node Remediation on a stopped kubelet (7 Nov 2026):** NotReady 11:45:30, `SelfNodeRemediation` 61 s later (60 s threshold), the node rebooted itself (softdog), the VM answered again after 3 m 33 s. `oc adm drain --force` on an unreachable node never finishes (use `--timeout`); `oc delete node` made the VM start elsewhere about a minute later. Install: `node-healthcheck-operator.v0.11.0` and `self-node-remediation.v0.12.1`, both from `redhat-operators`, in `openshift-workload-availability` (an OperatorGroup with an empty spec). Stop a kubelet without losing the debug pod: `oc debug node/N -- chroot /host systemd-run --on-active=5 systemctl stop kubelet`.
- **OSD pod stuck after a disk link is lost (7 Nov 2026):** removing `/mnt/local-storage/localblock/nvme-eui.<id>` and restarting that OSD pod gives `Init:0/5` and `MapVolume.EvalHostSymlinks failed ... no such file or directory`. Nothing re-creates the link. After `ln -s /dev/disk/by-id/nvme-eui.<id> nvme-eui.<id>` the pod started by itself 66 s later; deleting it was not needed.

- **ODF failure domain on ROVS (read 6 Nov 2026, `example-prod-eude` and `example-dr-eude`, one zone):** the `StorageCluster` has `flexibleScaling: true` and failure domain `host` (key `kubernetes.io/hostname`), no `topology.rook.io/rack` label on any node, and the IBM `ocscluster-auto` resource has `autoDetectFlexibleScaling: true`. Prod was built 15 Sep and DR 24 Sep 2026. **Managed single-zone ROKS ODF clusters measured in Feb-Mar 2026 were different:** failure domain `rack` with synthetic racks, flexible scaling not set, capacity in triples; multi-zone was `zone`. Whether ROVS is built differently or IBM changed the add-on between March and September is not known. So on these two clusters a worker can be added alone, but ODF does not use a new worker's disks until the device set count is raised (not tested). Check any other cluster: `oc -n openshift-storage get storagecluster -o jsonpath='{.items[0].spec.flexibleScaling} {.items[0].status.failureDomain}'`.

