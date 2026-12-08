# How RackWare rewrites a disk

Measured on RMM `7.7.4.19` by reading its job logs, its files, and the state it leaves on
a recovered machine. **None of this is in RackWare's manuals** — the word `neoramfs` does
not appear in them.

It matters because **which path RackWare takes determines which DR patterns are possible
on a given platform.** A platform problem in one path leaves the other completely
unaffected.

## The problem being solved

RackWare overwrites a disk **from outside**. The filesystems must not be in use, so it
needs a second, small operating system on the target that touches none of the target's
own disks.

It has two ways to get one, and it chooses by whether the target already runs an OS.

## Path 1 — `neoramfs`, when the target already runs Linux

**Built on the spot from the target's own kernel.** RackWare reads the target's kernel,
works out which modules it needs for that machine's disks and network, builds a small
in-memory root filesystem, and installs it beside the machine's own kernel:

```
install-initramfs: Installing neoramfs to /boot/neoramfs
grub.sh: Adding RackWare neoramfs entry to GRUB 2 configuration
```

The GRUB entry it writes:

```
menuentry 'RackWare neoramfs' --unrestricted {
    linux /neoramfs/vmlinuz-<the machine's own kernel> root=UUID=... \
        net.ifnames=0 loglevel=3 panic=30 selinux=1 enforcing=0
    initrd /neoramfs/initramfs-rackware.img
}
```

`net.ifnames=0` so RackWare knows what the cards will be called; `panic=30` so a panic
reboots rather than hangs.

Then it reboots into it, writes the disk, rebuilds the real initramfs with `dracut`, and
reboots back.

**Measured timings**, for a ~3 GB RHEL 9 machine:

| Step | Time |
|---|---|
| Build and install `neoramfs`, write the GRUB entry | ~6s |
| **Reboot into it** | **6 to 7s** |
| Write the disk | ~12s for a small delta |
| Rebuild initramfs, fix the bootloader | ~55s |
| Reboot back into the real system | ~20s |

**The reboot into `neoramfs` is the fragile step** — the environment must come up with a
working network before RackWare can reach it again. It held at 6 to 7 seconds on every
machine tested, including one whose address came from an SDN rather than from inside the
guest.

**Nothing is uploaded anywhere.** Delivered over SSH into a directory on the target's own
disk. No image upload, no certificate check, no storage provisioning.

**What it leaves behind:** `/boot/neoramfs` and the GRUB entry are removed, but
`/boot/grub2/grub.cfg.rw_backup` and `/etc/default/grub.rw_backup` stay. A machine with
those files has been recovered onto at least once — a useful tell. **Their timestamps are
misleading**, because the copy preserves the original files' times.

**The environment's `init` is a compiled `rwsh` script**, not readable text, so what it
does once booted cannot be inspected — only its effects.

## Path 2 — the rescue image, when the target is empty

A machine RackWare has just created has no kernel to borrow. So RackWare uploads a
**SystemRescue CD image** into the platform, attaches it, and boots from it.

RackWare's Installation Guide confirms when this is needed — the rescue CD ISO is
required "when autoprovisioning Linux machines into a vCenter, OCVS, OLVM, Openshift".

**This is the path that breaks on awkward platforms**, because it depends on the
platform's image upload working, on its certificates, and on its storage.

## Path 3 — WinPE, for Windows

Windows uses a different mechanism again: **WinPE**, shipped with the product under a
Windows ADK licence, plus **VSS** for a consistent copy and **BCD** editing instead of
GRUB. Drivers are injected rather than gathered from the target's kernel.

On the RMM:

```
/opt/rackware/utils/winbash/winpe/amd64/winpe5.1/     ~1.4 GB, UEFI capable
/opt/rackware/utils/capture/capture-windows-vss.sh
/opt/rackware/utils/common/windows-bcd-edit.sh
/opt/rackware/utils/common/windows-copy-drivers.sh
```

**Nothing established for Linux carries over to Windows.** Not the timings, not the
failure modes, not the six-second reboot.

## Telling them apart in a log

```sh
grep -a 'SyncState change' /var/log/rackware/by-jobid/<jobid>.log
```

| What you see | Which path |
|---|---|
| `SYNC_STATE_DEPLOYING_MICROKERNEL` then `REBOOTING_TO_MICROKERNEL` | `neoramfs` |
| `booted_os = OS_NEORAMFS` | `neoramfs`, confirmed running |
| An upload error naming a `.iso` | the rescue image |

## Why this decides the architecture

| | Target you built | Target RackWare creates |
|---|---|---|
| Boot environment | `neoramfs` or WinPE | **rescue image, uploaded** |
| Platform image upload involved | **No** | Yes |
| Steps during a recovery | one command | provision, upload, boot, write |
| Measured failover | ~2 minutes | ~5½ minutes and more moving parts |

**So if a platform's image upload is broken, the pattern that looks cheapest — letting
RackWare build the target — is the one that fails, while pre-built targets work fine.**
That is the opposite of what most reference architectures assume, and it is worth
checking early on any new platform rather than late.
