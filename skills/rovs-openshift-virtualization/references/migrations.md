# Migrations: VMs in, and storage between classes

Two unrelated things that share a word. **MTV** brings VMs in from vSphere.
**Storage migration** moves an existing VM's disk between storage classes.

---

## MTV (Forklift) from vSphere

MTV is **not** installed on ROVS. Installing it and owning its lifecycle is your
job. It installs cleanly from OperatorHub.

### The trap that silently loses your settings

**A hand-written `Plan` ignores `spec.vms[].luks` unless `spec.type` is set.**
The CRD says `type` *"Supersedes the `warm` boolean if set"*. With `type` empty,
the controller never reaches the branch that copies the decryption secret into
the target namespace, and **logs nothing about it**:

```yaml
spec:
  warm: false          # NOT enough on its own
  type: cold           # <-- required
  vms:
  - id: vm-4010
    name: my-vm
    luks: { name: my-luks-secret }
  ```

The only tell is a missing log line:

```bash
oc logs -n openshift-mtv deploy/forklift-controller -c main | grep "Conversion secret created"
```

The web console always sets `type`, so this only bites YAML. Verified on both a
Windows and a Linux guest.

### Storage map: pick the virtualization class

**Do not map datastores to `ocs-storagecluster-ceph-rbd`.** The generic class
has no `mapOptions: krbd:rxbounce` and IBM states it is not validated for VM
workloads. It is **not** distinguishable by access mode — MTV asks for RWX and
the generic class grants it, so nothing fails and nothing warns. Choose the
`-virtualization` class **in the map**, and re-read any map you inherited.

### Cold versus warm

| | Cold (default) | Warm |
|---|---|---|
| Source during copy | Shut down | Running, precopy |
| Downtime | Proportional to data | Cutover only |
| Conversion timing | **Before** transfer — fails fast | After final snapshot, at cutover |

Cold runs conversion first, so a conversion problem stops it immediately rather
than after an hour of copying. Prefer it when a window exists.

**Warm migration requires a VDDK image.** "Optional" is true for cold only.

### Other things that bite

- **Preserve static IPs does not work with secondary networks**, and warns about
  Pod networking. It also needs VMware Tools running to read the guest IPs.
- **A MAC address conflict blocks a re-run.** Migrating the same source VM twice
  fails with `Critical` until the first target VM is deleted or moved.
- **Disable vMotion, svMotion and relocation** for VMs being imported.
- **Remove CD drives from the source** before migrating.
- **Conversion mounts and modifies the guest.** An encrypted disk is not copied
  opaquely — `virt-v2v` opens it to install VirtIO drivers. That is what the
  plan's passphrase is for.
- MTV sets `tpm: {persistent: true}` and EFI Secure Boot on the target by
  itself when the source had them. You do not add those.

---

## Storage migration between classes

Built in, already installed. IBM's own page documents a tool you cannot use on
ROVS; use the `VirtualMachineStorageMigrationPlan` CRDs instead.

### ⚠️ Console and CLI ship opposite defaults, and the console's destroys data

The CRD defaults `retentionPolicy: keepSource`. **The console wizard leaves
"Keep original volumes" unticked**, so clicking through accepting the defaults
**decommissions the source volume on success**. That removes your only rollback.

### Success does not look like success

- A completed plan reports **`READY=False` with a `Critical` condition**. That
  is normal completion.
- The console's success dialog has been observed while **nothing moved**.
- A plan naming the correct storage class but `accessModes: [ReadWriteOnce]`
  reports `Completed` and leaves a VM that **cannot be evacuated**. Nothing about
  it looks like a failure. Always ask for RWX for VM disks.

Verify by reading the PVC: its class, its `volumeMode`, and its access modes.

### "Multi-namespace" is not what it sounds like

`MultiNamespaceVirtualMachineStorageMigrationPlan` lets **one plan cover VMs in
several namespaces**. It does **not** move storage *into* another namespace —
`destinationPVC` has no namespace field at all.

### Order of operations

The VM's disk reference is switched **before** the new disk exists. Plan for
that window.

### Throttling

There is no field on ROVS you are allowed to set for this. Use a
`MigrationPolicy` — see `platform-constraints.md`. It applies to the storage
copy, not just memory transfer, and the copy is the **whole volume**, not the
used space.

## Preserve static IPs, measured (8 Nov 2026, `example-prod-eude`, MTV 2.12.10)

- **It works on a Layer 2 primary UDN.** A warm migration of an Ubuntu 22.04 VM (static `10.200.43.10`, `open-vm-tools` running, powered on) onto a `UserDefinedNetwork` (Layer2, role Primary, `10.200.43.0/24`, `ipam.lifecycle: Persistent`; the namespace needs the label `k8s.ovn.org/primary-user-defined-network`) came up as `10.200.43.10`. MTV set the template annotation `network.kubevirt.io/addresses` and created an `IPAMClaim`. The same plan with `preserveStaticIPs: false` gave `10.200.43.11`. Network map destination is `{type: pod}`.
- **A source address that does not fit the target network leaves the VM stuck while MTV says `Succeeded` (8 Nov 2026):** `10.200.50.10` into a `10.200.43.0/24` UDN: plan warning `VMIpNotMatchingUdnSubnet` (category `Warn`, plan still Ready), VM pod stuck in `Init`, event `timed out waiting for annotations`, `IPAMClaim` `ips: []`. `10.200.43.1` (the network's gateway): `ErrorAllocatingPod ... provided IP is already allocated`. Fix for both: remove the template annotation `network.kubevirt.io/addresses` (`oc patch vm N --type json -p '[{"op":"remove","path":"/spec/template/metadata/annotations/network.kubevirt.io~1addresses"}]'`) and delete the stuck VMI; it starts with a pool address. Create the UDN around the addresses to keep. Not tested: `.2` and other reserved addresses, `reservedSubnets`.
- **A second plan for the same source VM is blocked by `MacConflicts`** while the first migrated VM exists (same MAC). Delete the first VM, not the plan.
- **Building the VDDK image on an Apple Silicon Mac:** `podman build --platform linux/amd64`, or the image is arm64 and the worker cannot run it.
- **A source VM you own without a download:** `govc library.deploy` of an OVF in the vCenter content library (here `/OS images/jammy-server-cloudimg-amd64`), a NoCloud ISO (`hdiutil makehybrid -iso -joliet -default-volume-name cidata`) with a `network-config` for the static address, `-e ctkEnabled=TRUE -e scsi0:0.ctkEnabled=TRUE` for a warm run.
- **A vCenter that resolves only over a VPN profile needs the VPN connected first.** OpenVPN Connect has no command to connect a profile; connect it by hand.
