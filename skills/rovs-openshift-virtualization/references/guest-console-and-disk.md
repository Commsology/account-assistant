# Looking inside a KubeVirt guest


Two jobs, both of which people do badly: **see what a VM's screen says**, and
**read a VM's disk when the VM will not start**. Neither needs a browser.

---

## Screenshot a VM without opening a browser

There is a VNC screenshot subresource. One call, one PNG:

```bash
oc get --raw \
  "/apis/subresources.kubevirt.io/v1/namespaces/<ns>/virtualmachineinstances/<vm>/vnc/screenshot?moveCursor=false" \
  > screen.png
```

**Poll the file size rather than reading every image.** The size tells you the
screen changed without spending tokens on a picture:

```bash
for i in $(seq 1 10); do
  sleep 25
  oc get --raw ".../vnc/screenshot?moveCursor=false" > "s$i.png" 2>/dev/null
  echo "[$i] $(stat -f%z "s$i.png")b"
done
```

A text console is a few kB. A graphical desktop is a few hundred kB. A jump from
5 kB to 500 kB means the guest reached a desktop. Read the image only when the
size changes.

**Guest agent as a boot signal.** Cheaper than any screenshot, when the guest has
`qemu-guest-agent`:

```bash
oc get vmi <vm> -n <ns> \
  -o jsonpath='{.status.conditions[?(@.type=="AgentConnected")].status}'
```

`True` means the guest is up. It is the fastest "did it boot" check there is.

For vSphere, `govc` has the same idea:

```bash
govc vm.console -capture screen.png <vm>    # note: flags BEFORE the VM name
```

---

## Typing into a guest console

### ⚠️ The trap that produces false bug reports

**Driving a VM console through browser automation mangles what the guest
receives.** Measured against the OpenShift web console on 4.21:

| What was sent | What the guest received |
|---|---|
| `20262026` (digits) | `20262026` — correct |
| `ExamplePass2026` via `type` | `examplepass2026` — **every capital lost** |
| `ExamplePass2026` with a held Shift keydown | `ExamplePass2026` — **correct** |
| `Return` | nothing — silently dropped |
| `KP_Enter` (keypad Enter) | works |

**The console itself is fine.** A human typing the same string at the same
console sees it echoed back correctly, capitals and all — confirmed. This is an
artefact of synthetic key events, so it applies to you whenever you drive a
console, and not to the people you are writing for.

A passphrase prompt does not echo, so this is invisible. The guest rejects the
passphrase, re-prompts **without an error message**, times out, and drops to
emergency mode. **That looks exactly like a corrupt disk or a failed
migration.** It is not.

### Prove your typing before you blame anything

Let the guest reach a **login prompt** and type the string as a *username*. The
username field echoes, so you can read what actually arrived:

```
login: ExamplePass2026      <- what you sent
examplepass2026             <- what the guest got
```

Ten seconds, and it settles the question. Do this before filing a bug, before
writing "the guest does not boot", and before re-running a migration.

### The fix: hold a real Shift key

The widget tracks Shift from **real Shift key events**. It ignores the
`shiftKey` flag on a synthetic event, and it ignores a modifier the automation
layer claims to apply. Send an actual `Shift` keydown, the letter, then the
`Shift` keyup:

```js
const c = document.querySelector('canvas');
const ev = (t,o) => c.dispatchEvent(new KeyboardEvent(t,{bubbles:true,cancelable:true,composed:true,...o}));
const CODE = ch => /[a-zA-Z]/.test(ch) ? 'Key'+ch.toUpperCase()
                 : /[0-9]/.test(ch)    ? 'Digit'+ch : null;

function typeText(s) {
  for (const ch of s) {
    const code = CODE(ch); if (!code) continue;
    const up = ch >= 'A' && ch <= 'Z';
    if (up) ev('keydown', {key:'Shift', code:'ShiftLeft', shiftKey:true});
    ev('keydown', {key:ch, code, shiftKey:up});
    ev('keyup',   {key:ch, code, shiftKey:up});
    if (up) ev('keyup', {key:'Shift', code:'ShiftLeft', shiftKey:false});
  }
}
typeText('ExamplePass2026');
```

**Verified:** `ExamplePass2026` sent this way arrives exactly. Extend `CODE` for
punctuation, which needs the shifted digit or symbol key rather than the
character. `Ctrl+U` clears the line the same way, and `KP_Enter` submits.

**"Paste to console" also works** and carries capitals correctly. It types one
character at a time and is slow enough that a screenshot taken too early looks
truncated — wait and re-check before concluding it failed. Set the clipboard
with `navigator.clipboard.writeText(...)` first.

### Other workarounds

- Ask a person to type it. They were never affected.
- On the vSphere side, `govc vm.keystrokes` sends scancodes and is not affected.
- Always send `KP_Enter`, never `Return`.
- In vSphere, `govc vm.keystrokes` sends scancodes and is not affected:
  ```bash
  govc vm.keystrokes -vm <vm> -s "some text"
  govc vm.keystrokes -vm <vm> -c 0x28        # Enter
  ```

⚠️ **Do not report this as a product defect.** It was checked: a human at the
same console types correctly. The fault is in the automation, not the console.

---

## Read a VM's disk without booting it

When the guest will not start, stop guessing and mount its disk. Attach the PVC
to an ordinary pod as a **raw block device**:

```yaml
apiVersion: v1
kind: Pod
metadata: { name: disk-inspect, namespace: <ns> }
spec:
  restartPolicy: Never
  containers:
  - name: shell
    image: registry.access.redhat.com/ubi9/ubi:latest
    command: ["sleep","3600"]
    securityContext: { privileged: true }
    volumeDevices:
    - { name: disk, devicePath: /dev/vmdisk }
  volumes:
  - name: disk
    persistentVolumeClaim: { claimName: <pvc> }
```

Stop the VM first, or the PVC is in use.

### Partitions: there is no udev in a container

`losetup -P` does **not** create `/dev/loopNpX` in a pod. Mount by byte offset
instead, taking the start sector from `fdisk -l` and multiplying by 512:

```bash
fdisk -l /dev/vmdisk          # read the Start and Sectors columns
mount -o ro,loop,offset=$((1230848*512)),sizelimit=$((2097152*512)) \
      /dev/vmdisk /mnt/boot
```

### LUKS and LVM in a pod

```bash
L=$(losetup -f --show --offset $((3328000*512)) /dev/vmdisk)
printf "%s" "passphrase" | cryptsetup luksOpen --key-file=- "$L" test
lvm vgchange -ay <vgname>
dmsetup ls                    # get major:minor -- no /dev/mapper node is made
mknod /dev/rootlv b 253 1
mount -o ro /dev/rootlv /mnt/root
```

`--readonly` on `luksOpen` blocks `vgchange`, so open it writable and mount the
filesystem read-only instead.

### Unpack the guest's initramfs

Where the answer usually is when a guest cannot find its root device:

```bash
dnf install -y dracut cpio
/usr/lib/dracut/skipcpio /mnt/boot/initramfs-<ver>.img | gzip -dc | cpio -id
cat etc/crypttab
grep -E "^[[:space:]]*(filter|global_filter|use_devicesfile)" etc/lvm/lvm.conf
grep -oE "Including module: [a-z0-9_-]+" <log>      # from the build log
```

Check the boot arguments too — they live in `/boot/loader/entries/*.conf`.

---

## Getting a shell in the initramfs

`rd.break` alone is **not enough on Fedora and RHEL**. It lands in
`dracut-emergency.service`, which runs `sulogin`, which refuses because the
initramfs has no root password. You get "Give root password for maintenance"
and every answer fails.

Add the override:

```
rd.shell rd.break=pre-mount systemd.setenv=SYSTEMD_SULOGIN_FORCE=1
```

Break points: `cmdline`, `pre-udev`, `pre-mount`, `mount`, `pre-pivot`.
**`pre-udev` is misleading** — nothing has been probed yet, so everything looks
missing. Use `pre-mount` when you want to know why the root device did not
appear.

Edit the entry by mounting `/boot` from the pod above, and **put it back
afterwards** so the artefact still reflects what the tool produced.

---

## Before you blame the product

This skill exists because a migration was written up as broken when it was not.
The check that would have caught it, in order of cost:

0. **Does the status actually mean anything?** On MTV a plan's VM phase read
   `Completed` while the pipeline sat at `ImageConversion` and the conversion pod
   was in `Error`. A reported success is not evidence. Check for the artefact
   itself — the target `VirtualMachine`, the PVC, a login prompt, an
   `AgentConnected` condition — and read the pod's log.
1. **Did your test run the same operation that failed?** Opening a LUKS volume
   with `cryptsetup --key-file` proves the disk is fine. It proves nothing about
   a passphrase typed at a console. Different operation, different answer.
2. **Can you type?** Echo test at a login prompt. Ten seconds.
3. **Does a control work?** Same build, same path, one variable changed.
4. **What does the component's own log say**, rather than the surfaced error.

A silent re-prompt is a rejection. A timeout after a prompt is usually a
rejection you could not see. A green status is not a result.
