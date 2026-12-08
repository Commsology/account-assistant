# RackWare on Windows

Measured on RMM `7.7.4.19` against Windows Server 2022 Standard Evaluation
`10.0.20348`.

## The prerequisite that is not optional

RackWare's Planning guide, under "prerequisites apply to Windows origin servers":

> "The server has the RackWare MSI package installed and running on it"

**This is RackWare's own SSH server**, `RWSSHDService_x64.msi`, and it ships on the RMM:

```
/opt/rackware/utils/winbash/rwsshdservice-msi/amd64/RWSSHDService_x64.msi   (64-bit)
/opt/rackware/utils/winbash/rwsshdservice-msi/x86/RWSSHDService.msi         (32-bit)
```

**Skip it and you get failures that look exactly like product defects.** Against
Microsoft's OpenSSH instead, discovery fails with:

```
Host at <ip> does not appear to be a Windows host:
    ver: 'ver"' is not recognized as an internal or external command
```

and, past that, with a path that does not exist in RackWare's own package. Both look
damning. Both are the missing prerequisite. Two defect reports were written and withdrawn
over exactly this.

## Installing it — the trap that costs the most time

**Run `msiexec` from `cmd.exe`, not from PowerShell.**

Through PowerShell's `Start-Process -ArgumentList` it returns **1639,
`ERROR_INVALID_COMMAND_LINE`**, and — this is the cruel part — **writes no verbose log**,
so `/l*v` produces nothing and there is no clue which argument was rejected. PowerShell's
argument quoting mangles `RMMSSHKEY`, whose value is a ~570-character SSH public key
containing spaces.

The identical arguments from `cmd.exe` succeed first time:

```bat
msiexec /quiet /i C:\Windows\Temp\RWSSHDService_x64.msi ^
    TARGETDIR="C:\Program Files\" PORT="22" RMMSSHKEY="<the RMM public key>" ^
    /l*v C:\Windows\Temp\rw-msi.log
```

**Leave `SVCUSERNAME` and `PASSWORD` out entirely.** The guide writes them as `""`, but
omitting them is what makes the service run as `SYSTEM` — which the guide itself
recommends, and which is what `rw host discover` expects by default. Passing them empty
is one of the things that produces 1639.

Confirm it took:

```powershell
(Get-ItemProperty HKLM:\SOFTWARE\Rackware).Version     # e.g. 2.2.0
Test-Path "C:\Program Files\Rackware-winutil"
```

## The ordering trap

**RackWare's service wants port 22, so Microsoft's OpenSSH has to stop — but stopping it
is how you lose your own way in.**

Do both inside **one script**, run from the machine's console, never as separate commands
over SSH. If you stop `sshd` from an SSH session you will be locked out mid-job, and you
will need console access to recover.

Tell them apart by version banner: Microsoft's reports `OpenSSH_for_Windows_8.1`,
RackWare's reports `OpenSSH_10.4`.

## Ports

**Both 22 and 445 are needed**, inbound from the RMM.

| Port | What for |
|---|---|
| 22 | SSH login |
| **445** | **SMB, to copy `wmi.vbs` onto the host.** Easy to miss. |

Narrowing a firewall to port 22 alone produces:

```
Cannot copy wmi.vbs script onto host because TCP port 445 looks blocked.
```

Also worth knowing: a fresh Windows Server blocks ICMP, so **the machine looks dead to
`ping` while being perfectly healthy**. Do not diagnose from ping alone.

## Once it is installed, discovery is unremarkable

```sh
rw host discover <ip> -n <name> --os windows --type source --ssh-only
```

No `--user`, no password. It defaults to `SYSTEM`, which is correct and documented — if
you see `SYSTEM@<ip>` in an error, that is RackWare working as designed, not a quirk.

A successful discover reads:

```
Deploying management framework to <name>
Management framework deployed to <name>
Examining <name>
<name> examined
Removing management framework from <name>
Management framework removed from <name>
Discovered <name> successfully
```

The framework is deployed and removed **per operation**. It is not a resident agent.

## TNG on Windows

TNG is the optional delta-tracking engine — **Beta**, per RackWare's own support article.
It is a separate installer from the SSHD service and is pushed automatically by the first
sync that asks for it.

| | |
|---|---|
| Service | `rwchangesvc` — check with `sc query rwchangesvc` |
| Status in the CLI | `rw host show` gains a **TNG State** column: `NO_TNG` or `RUNNING` |
| Tracker data | `C:\Windows\RackwareDb\<volume GUID>\`, merged into `rwfstrack.db` |
| ZFS space needed | `(0.15 x Used) x (MaxParallel / TotalServ)` |

**Two things silently turn a TNG sync back into a full sync**, and both matter more
operationally than they sound:

1. **Rebooting the source.** The first sync afterwards is a full sync of every drive. So
   patching a Windows estate resets your RPO on every machine you reboot.
2. **The tracker database being trimmed**, when its files exceed
   `MIN(0.1 x total space, 0.5 x free space)` on the drive holding `RackwareDb`. Look for
   `TNG Log limit reached` in the Windows Application event log. The fix is more space,
   more frequent syncs, or moving `RackwareDb` off the C: drive.

## Building a Windows test machine unattended

If you are cloning a **generalized** golden image and supplying an answer file, the trap
is the filename. **A generalized image resuming into out-of-box setup reads
`unattend.xml`.** `autounattend.xml` is what Windows *Setup* reads, and supplying only
that leaves the machine sitting at the first setup screen — indistinguishable from an
image that was never generalized.

Also: `ComputerName` belongs in the **`specialize`** pass. In `oobeSystem` it is silently
ignored and the machine keeps its random `WIN-XXXXXXXXXXX` name.

**Windows never tells you it ignored the answer file.** There is no log until Windows is
up, by which time setup has been completed by hand.
