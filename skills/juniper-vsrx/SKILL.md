---
name: juniper-vsrx
description: Use when running a Juniper vSRX (vSRX 3.0, Junos, junos-vsrx3 qcow2) as a VM on OpenShift Virtualization, KubeVirt or ROVS, or on any KVM host; when a vSRX boots as "Amnesiac" with the factory configuration; when choosing how to give a vSRX its first configuration (juniper.conf, bootstrap ISO, config drive, cloud-init, "#junos-config"); when mapping VM NICs to fxp0 and ge-0/0/x; or before blaming the vSRX image, the volume label or KubeVirt for a configuration that did not load.
---

# Running a Juniper vSRX as a VM

Measured on ROVS (KubeVirt v1.7.4) with Junos 25.2R1.9, UEFI image, 17 October 2026. Other releases were not tested. Say so when you reach past this.

## The first configuration: one way works

**Put `juniper.conf` (full Junos config, curly-brace syntax, no `#junos-config` line) in a Secret. Mount the Secret as a CD-ROM. Boot a disk that has never booted.**

```yaml
# oc create secret generic vsrx-bootstrap --from-file=juniper.conf=juniper.conf
disks:
- {name: root, disk: {bus: virtio}, bootOrder: 1}
- {name: config, cdrom: {bus: sata}}
volumes:
- {name: config, secret: {secretName: vsrx-bootstrap}}
```

No volume label is needed. The file name must be `juniper.conf` (or `juniper.conf.gz`) in the root.

| Tried | Result | Why (read in `/etc/rc.conf.d/vmguest.compat.rc`) |
|---|---|---|
| `cloudInitConfigDrive` with `#junos-config` user data | **Ignored** | A drive with an `openstack/` folder sends the vSRX to `/etc/rc.cumulus`, a vMX parser that reads `meta_data.json` only. No `/var/log/cloud-init.log` is written. |
| `juniper.conf` ISO, VM restarted after a first boot | **Ignored** | On a vSRX the ISO branch runs only if `/config/juniper.conf.gz` does not exist. The first boot creates it. |
| `juniper.conf` ISO as CD-ROM, new disk | **Loaded** | |

If the config did not load, **delete the VM and its root DataVolume and boot a new disk.** A restart never helps.

Inline `cloudInitConfigDrive.userData` is capped at 2048 bytes by KubeVirt. A vSRX config passes that quickly.

## Checks

| Question | How |
|---|---|
| Did the bootstrap load? | Hostname in the console prompt is not `Amnesiac`; `show system commit` lists `by root via other` with your content in `show configuration` |
| Is a later change kept? | It was, across a restart with the ISO still attached. Juniper's KVM page says it is overwritten; not seen on 25.2R1.9. Remove the ISO anyway |
| Licence | A 60-day evaluation installs itself at first boot (`show system license`). NAT and policies worked under it. What stops at expiry: not known |

## NIC order

VM interface 1 = `fxp0` (management), 2 = `ge-0/0/0`, 3 = `ge-0/0/1`, and so on (Juniper KVM requirements, Table 8). Put the pod network first, `masquerade`, for `fxp0`; add `set system management-instance` so its DHCP default route goes into `mgmt_junos`, not `inet.0`. Then `virtctl ssh root@vmi/<vm> -i <key> --local-ssh-opts="-o IdentitiesOnly=yes"` works with `root-authentication ssh-ed25519` and `services ssh root-login allow`. **`IdentitiesOnly=yes` is needed when your ssh agent holds several keys** (19 Oct 2026: six keys): the agent offers them all first, the vSRX closes the connection after six tries, and `virtctl` prints only `Disconnected from UNKNOWN port 65535`. A throwaway VM has new host keys each time, so add `--local-ssh-opts="-o StrictHostKeyChecking=no" --local-ssh-opts="-o UserKnownHostsFile=/dev/null"` for it, and never for a VM whose keys you pin. Put a pipe inside the quotes of `cli -c '...'`: outside them, it ends with `cli: remote side unexpectedly closed connection`. Data NICs: `bridge`, `virtio`; on a VPC localnet NIC pin the VNI's MAC.

## Sizing and behaviour seen

- 2 vCPU / 4 GiB, `efi: {secureBoot: false}` ran. Juniper's KVM table lists 2/4 against "vSRX", not "vSRX 3.0".
- Live migration: succeeded; 3 of 900 pings at 0.2 s lost, about 0.7 s.
- Boot to bootstrap commit: about 90 seconds.

## High availability on ROVS

**OVN port security lets each VM port send only from its own MAC**, even on a Layer 2 network with IPAM disabled (`ovn-nbctl ... find logical_switch_port` shows `port_security: ["<vm mac>"]`). The VPC side only accepts each VNI's MAC. So any design that moves a **virtual MAC** fails.

| Design | Result on OpenShift 4.21 |
|---|---|
| One vSRX | Restart = 228 s outage. Worker failure needs a person |
| VRRP between two vSRX | **Blocked**: answers from `00:00:5e:00:01:xx`; client ARP `FAILED` |
| Chassis cluster | **Blocked**: control heartbeats are multicast (`224.255.255.250`) and OVN `mcast_snoop` is on by default; fabric and `reth` use Juniper MACs |
| **MNHA, `deployment-type hybrid`** | **Works**: ~7 s on forced stop, lossless fail-back. Open connections lost |

MNHA recipe: inside `virtual-ip` **without `use-virtual-mac`**; outside each VM keeps its own VNI address (no VIP). `switching` needs two VIPs; `hybrid` needs `active-signal-route`/`backup-signal-route` (placeholders work). Allow `protocols bfd` in the ICL zone or `Conn State` stays `DOWN`. For an encrypted ICL, install `junos-ike` and carry the ICL over GRE (below). Restart both VMs after the first HA commit. Cluster mode also demands a root `encrypted-password`.

**ICL encryption needs `junos-ike` first:** `request system software add optional://junos-ike.tgz`, then restart the VM (`iked` replaces `kmd`). Without it, `ha-link-encryption` is refused outside FIPS mode, only AES-CBC/HMAC-SHA1 are allowed, and in FIPS mode `kmd` crashes on every start — none of that is a FIPS rule. With it, Juniper's pattern (PSK outside FIPS; CA-issued `node-local` certs in FIPS) brings the IKE/IPsec SA up and both vSRX encrypt (ignore `Encrypted packets: 0`, it does not count ICL traffic), but on ROVS some ESP-in-Geneve flows between workers never arrive, varying with each new SA; the ICL came fully up once and failed after later re-commits. **Cause found (17 Oct 2026):** the IBM VPC data path on bare metal workers drops ESP inside Geneve for about 4 SPI/destination pairs in 5; IBM documents ESP as always dropped on bare metal. ESP in UDP 4500 and ESP inside GRE cross.

**Fix (18 Oct 2026): carry the ICL over GRE.** ESP inside GRE crosses between workers; plain ESP does not.

```
set interfaces gr-0/0/0 unit 0 tunnel source 10.22.0.11        # own ge-0/0/2 address
set interfaces gr-0/0/0 unit 0 tunnel destination 10.22.0.12   # peer's ge-0/0/2 address
set interfaces gr-0/0/0 unit 0 family inet address 10.24.0.1/30
set security zones security-zone halink interfaces gr-0/0/0.0
set chassis high-availability local-id local-ip 10.24.0.1
set chassis high-availability peer-id 2 peer-ip 10.24.0.2
set chassis high-availability peer-id 2 interface gr-0/0/0.0
```

| Run (ICL over GRE, workers differ) | Result |
|---|---|
| PSK, outside FIPS | Encrypted UP; 8/8 forced re-keys UP; failover ~6.8 s; fail-back 0 loss |
| Natural re-key at SA lifetime end | UP throughout, 61 checks |
| 50,000-session sync and cold sync | all sessions received; cold sync ~15 s, 0 receive errors; GRE MTU 1476 |
| Worker reboot under the active vSRX | B active 5 s after ICL down; A restarted elsewhere, ICL back encrypted, 0 loss on preemption |
| FIPS mode, node-local ECDSA certs | Encrypted UP; 8/8 re-keys UP; failover ~6.4 s; fail-back 0 loss. Not repeated in FIPS: natural re-key, cold sync, worker reboot |

IPsec settings that worked: IKE `aes-256-cbc`, `sha-256`, `group14` (PSK, or `ecdsa-signatures-256` with `certificate local-certificate` + `trusted-ca ca-profile` in FIPS); IPsec `aes-256-gcm`; `security ipsec vpn ... ha-link-encryption`; `chassis high-availability peer-id N vpn-profile <vpn>`. **Set `ike gateway <gw> version v2-only`**: in FIPS the commit refused IKEv1 ("IKE version 1 cannot be configured in IKE gateway which is associated with 'HA Link Encryption enabled' VPN"). Re-key the ICL with `clear security ike security-associations ha-link-encryption` (without `ha-link-encryption` it does nothing to the ICL). Check with `show security ike|ipsec security-associations ha-link-encryption detail`.

**Open connections through a failover (18 Oct 2026).** Both vSRX source-NAT to one shared reserved IP (`source-nat pool` + `proxy-arp` on the outside unit). Bind it as a second IP on the active vSRX's VNI: `ibmcloud is virtual-network-interface-reserved-ip-bind|unbind <vni> <rip>`. This works on floating (cluster-scoped) VNIs, and one move (unbind + bind) took 12-17 s. The backup holds each session `Warm` with the same NAT port. With the IP moved by hand at failover, a download from inside the VPC survived failover and fail-back, with a 17-110 s stall. A download from the internet through the public gateway was reset after 62 s, whether or not the IP moved.

**Internet connections through a failover (18 Oct 2026): use a floating IP and a controller.** Give each vSRX a new outside VNI with `--enable-infrastructure-nat false` (it cannot be changed in place on a floating VNI). Reserve a floating IP on A's VNI, and set the NAT pool on both vSRX to the floating IP's public address (no proxy-arp). A controller pod reads each vSRX's SRG 1 state over SSH twice a second, one thread per node. It PATCHes the floating IP to the VNI of the only `ACTIVE` node. Result: an internet upload survived failover (14.8 s pause, about 7 s of pings lost) and fail-back (1.2 s pause). Gotchas: the VPC API answers Python's default User-Agent with 403 "error code: 1010", so set your own. Polling both nodes in one loop let the dead node's SSH timeout delay B's state by 8.5 s. The service ID needs VPC Infrastructure `Editor` on the resource group. Pin the vSRX host keys: in FIPS mode they are `/etc/ssh/fips_ssh_host_*.pub`. Read them through `virtctl ssh` into a `known_hosts` file and use `StrictHostKeyChecking=yes`, so that a pod copying the VM label cannot answer `ACTIVE`. **Run two controller copies:** use required `podAntiAffinity` on hostname and `imagePullPolicy: IfNotPresent`. With one copy on the active vSRX's worker, a worker reboot cut internet traffic for 3 min 51 s. The pod waits for its own worker (no eviction before Ready), then a rebooted node throttles image pulls (`pull QPS exceeded`). With two copies, the cut was about 15 s. Add SSH `ServerAliveInterval=1`/`ServerAliveCountMax=2` with `ControlMaster`, or a copy keeps a dead connection and never sees the restarted VM. Two copies moving at once: one gets HTTP 409, which does no harm; re-read the floating IP's target every 5 s. Fixed-worker VNIs are needed (a floating attachment's floating IP cannot change in place), so each vSRX VM has a `nodeSelector` for its VNI's worker. To move one, set the VNI's `--auto-delete false`, `ks vni detach`, then `ks vni attach baremetal --worker`. The MAC stays the same. **A worker reboot costs about 15 s, not 7 s:** the vSRX root disks on ODF Ceph RBD freeze until Ceph marks the dead worker's OSDs down (about 16 s). During that time, new programs on the surviving vSRX (`cli`, in state `ufs`) do not start, and its takeover traffic waits too. SSH, `echo` and reading `/var/log/jsrpd` keep working. A forced stop or `virtctl pause` does not show this, so test worker failure with a real reboot. The controller falls back to the last `HA STATE CHANGE` line in `/var/log/jsrpd` after a 1.5 s `cli` timeout; that fallback was not exercised yet. **Fix: put the vSRX disks on VPC File** (`ibmc-vpc-file-1000-iops`). The same reboot then cut traffic for 6–7.5 s (ICL down to traffic back; two runs), against 13–14 s on Ceph, and an open upload was kept. Do not use the `ocpvirt` classes, which failed in testing (driver could not load its dp2 size table). A CDI clone to VPC File was OOMKilled at 600 MB and could not resume ("file exists"). Copy with your own pod instead: `dd if=/dev/src of=/data/disk.img bs=4M oflag=direct conv=sparse`, with the source as `volumeDevices` (VM stopped), then `chmod 666`. When repointing the VM, remove `dataVolumeTemplates` in the same patch.

UDP 4500 (NAT-T) is not reachable on vSRX: `packet-encapsulation` is "unsupported platform (vsrx)", NAT tricks fail (own 4500 traffic bypasses own source NAT), `responder-only` is refused with `ha-link-encryption`.

**FIPS mode:** `set system fips level 2` is refused while any key is stored; rebuild on a new disk with a key-free first-boot `juniper.conf` holding `fips { level 2; }` and a root password hash. In FIPS mode `ssh-ed25519` is refused (use `ssh-ecdsa`) and `pre-shared-key` has `No valid completions`. Never type a secret into a scripted console without masking the console log afterwards.

A `macSecurityMode` setting exists upstream (openshift/ovn-kubernetes `5551f93`, July 2026) but was in no release branch up to 4.23 on 17 October 2026. Re-check before saying VRRP is blocked on a newer cluster.

## Reading the console

The launcher pod keeps the serial log: `oc logs -f <virt-launcher-pod> -c guest-console-log`. To type into the console from a script, send lines with `expect` and `sleep`, then read the output from that log. Prompt-matching `expect` hangs on Junos output. Root logs in to a `csh` shell: run `sh` first for POSIX redirects.

## Common mistakes

- Guessing a volume label (`config-2`, `JUNOS_CONFIG`). The ISO path needs none; the config-drive path is the wrong path.
- Restarting to "retry" the bootstrap. It only runs on a first boot.
- Copying real addresses or a pre-shared key into a published document. Use placeholders.
