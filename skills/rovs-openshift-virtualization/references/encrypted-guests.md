# Encrypted guests: vTPM, BitLocker and LUKS

Everything here was run on a live ROVS cluster with shipped MTV 2.12.8.
**Both encrypted guest types migrate and boot.**

---

## The distinction that makes the rest make sense

An encrypted disk is unlocked **twice**, at two different times, by two
different things. Conflating them is what makes a normal recovery prompt look
like a product defect.

| | Who needs the key | When | Where it comes from |
|---|---|---|---|
| **Conversion** | `virt-v2v`, on the OpenShift node | while the plan runs | the plan's decryption passphrase |
| **First boot** | the guest itself | after migration | its own TPM, or a person |

`virt-v2v` must open the disk to install drivers, so an encrypted disk is not
passed through opaquely. **That is all the plan's passphrase does.** It has no
effect on the guest at boot.

---

## vTPM on ROVS

Persistent vTPM works, and needs **no IBM-managed object edited**:

```yaml
devices:
  tpm: { persistent: true }
firmware:
  bootloader:
    efi: { secureBoot: true }
```

KubeVirt creates a state PVC, and it really does persist — the running instance
was deleted outright and the same PV came back.

`HyperConverged.spec.vmStateStorageClass` is **empty** and does not need setting.
See `platform-constraints.md` for why that combination misleads people.

---

## BitLocker (Windows)

**Migrates and boots.** MTV sets persistent vTPM and Secure Boot on the target
by itself.

**It boots to the recovery prompt**, saying *"Secure Boot policy has
unexpectedly changed"*, with a `Details` line starting `7_1_` — that is **PCR 7**.
vSphere and ROVS present different Secure Boot keys, so the measurement the key
was sealed against no longer matches. **No MTV setting changes this.** MTV
cannot seal a key into a TPM it did not create.

**You type the recovery key twice, then never again.** MTV reboots the guest
once after conversion to finish driver setup, and that reboot returns to the
prompt — the first entry looks like it failed and did not. After the second,
Windows re-seals against the new platform and later restarts are clean.

**To avoid the prompt entirely, suspend before migrating:**

```powershell
Suspend-BitLocker -MountPoint C: -RebootCount 2   # on the source, before
Resume-BitLocker  -MountPoint C:                  # on the target, after
```

Suspending writes a clear key to disk, so the first boot needs no TPM.

---

## LUKS (Linux)

**Migrates and boots**, to a login prompt with the guest agent connected.
Nothing inside the guest has to be changed. A LUKS passphrase is not tied to the
machine, so there is no second problem as there is with BitLocker.

Remember `spec.type: cold` — see `migrations.md`. The same field gates the LUKS
secret for Linux and Windows alike; MTV does not branch on guest OS.

Which protectors survive:

| How the volume is unlocked | After migration |
|---|---|
| Passphrase at boot | Works |
| Keyfile on unencrypted `/boot` | Works |
| TPM2 (`systemd-cryptenroll --tpm2-device`) | Breaks, same reason as BitLocker |
| Clevis / NBDE to a Tang server | Breaks if the VM cannot reach Tang from ROVS |

⚠️ The last two rows are how LUKS works, **not measured here**.

---

## ⚠️ The failure that is not a failure

A migrated LUKS guest appeared broken four times:

```
Warning: /dev/<vg>/root does not exist
Entering emergency mode.
```

That is what a corrupt disk looks like. It was **the keyboard** — specifically,
browser automation delivering synthetic key events. A human at the same console
types correctly. Every capital letter was arriving as lower case, so the passphrase was silently wrong,
`cryptsetup` re-prompted **without an error**, and dracut timed out.

Proved by typing it at the guest's own login prompt, which echoes:

```
sent:     ExamplePass2026
received: examplepass2026
```

A digits-only passphrase unlocked and booted it first time. **This is why the
BitLocker test never hit it** — a recovery key is 48 digits and needs no Shift.

**Before you conclude an encrypted guest failed to migrate, prove you can type
its passphrase.** See `guest-console-and-disk.md` for the echo test and the
`KP_Enter` trap.
