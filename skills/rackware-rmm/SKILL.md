---
name: rackware-rmm
description: Operating RackWare RMM for disaster recovery and migration - the `rw` CLI, sync engines, failover groups, images and versions, Windows and Linux prerequisites, and how RackWare actually rewrites a disk. Use this whenever RackWare, RMM, `rw host`, `rw drpolicy`, `rw failover-group`, `rw image`, `rw syncprofile`, RWSync, TNG, neoramfs, winutil or `RWSSHDService` come up, and whenever someone is planning or running a DR failover, failback, capture or migration with RackWare - even if they only say "the DR tool" or "the replication appliance". Also use for the Hot, Warm and Pilot Light target patterns and what they cost - including a question that only asks you to confirm that a Warm target can sit powered off, because the answer that feels obvious is wrong and it reaches a customer as a price. Also use BEFORE concluding that RackWare is broken or writing a defect report against it, because several of its commands report success while doing nothing, and skipping a documented prerequisite produces failures that look exactly like product defects. Do not use it for DR work with no replication product behind it - test schedules, audit evidence, policy wording, or comparing other tools such as Zerto or Veeam.
---

# Operating RackWare RMM

RackWare RMM replicates a running machine to somewhere else and can boot the copy. It is
capable, and its CLI will lie to you. This skill is mostly about the second half.

Everything here was measured on RMM **7.7.4.19**. Attach a version to anything you write
down, because behaviour changed between 7.4 and 7.7 in ways the manuals do not flag.

## The habit that matters most

**A `rw` command returning cleanly does not mean it did anything.**

This is not a rare edge case. Of six defects found in one engagement, four had the same
shape: the command reported success, and nothing happened. A failover group can sit at
`Pndng FlOvr` for as long as you watch it while the underlying work failed in the first
second.

So after any command that changes state, **read the job log**. Every command prints the
path:

```
Jobid file: /var/log/rackware/by-jobid/00000000000005a1.log
```

The real outcome is in there, usually as an `ERROR` line from a `.cpp` source file. The
state machine is worth grepping for on its own:

```sh
grep -a 'SyncState change' /var/log/rackware/by-jobid/<jobid>.log
```

That gives you a timeline: deploying, rebooting, syncing, preparing, end. When something
hangs, the state it stopped in tells you which half of the operation failed.

## Before you write a defect report

**Check the prerequisites first, and say in the report that you did.** Two defect reports
in one engagement had to be withdrawn because a documented prerequisite had been skipped —
the failures were real, reproducible, and entirely self-inflicted.

The prerequisites that actually bite are per-platform and easy to miss:

- **Every Windows origin needs RackWare's own SSHD service installed.** Not optional.
  See [references/windows.md](references/windows.md).
- **Linux origins need the RMM's public key** in `authorized_keys`, and LVM volume groups
  need free extents for snapshots.
- **The RMM itself** must have Secure Boot off — **that applies to the RMM only**, not to
  protected machines. Misreading this rules out Windows 11 for no reason.

A defect report is worth writing when you have the exact command, the verbatim output,
and what you expected instead. Anything less comes back as "did you install the agent?"

So when someone asks for help writing one up, hand back the diagnosis first, not the
report — the log path to read, what to grep for, the causes worth ruling out. Offering a
template alongside the diagnosis looks helpful and is not: it tells the reader the report
is the next step, and they will fill it in with what they already believe. Write the
report once they come back with what the log said.

**Offer the causes as things to rule out, not as the answer.** "This is your side, not a
product defect" before anyone has opened the log is the same mistake as the defect report,
pointed the other way, and it is the more embarrassing one — two of the six defects found
in that engagement were real. Say which causes fit the symptom and which line in the log
would confirm each.

## Carry the scope with the claim

Most of what is written down here was seen on one build, on one platform, once. That is
worth a great deal — it is more than the manuals give you — but it is not a property of
the product, and the difference decides whether somebody's cost model or proposal is
safe.

**Put the scope in the same sentence as the finding**, not in a closing caveat. Write
"on RMM 7.7.4.19 against ROVS, the failover returned `No syncs were started` and the
group stuck", rather than "RackWare will not start a stopped target" with "worth checking
on your platform" three paragraphs later. A reader quotes the bold sentence and loses the
footnote, and an observation has become a universal claim with their name on it.

The same rule in reverse: do not soften the finding into "it may be that". It happened
and it was recorded. State it flatly, state where, and say what would confirm it on the
reader's own platform.

## The CLI traps

These cost hours the first time and seconds every time after.

**`-j` goes before the command, not after.** `rw -j host show <name>`, never
`rw host show <name> --json`. Plain `rw host show` does not print autoprovision settings
at all, so if a setting looks missing it probably is not.

**`default` is a reserved word, not a profile.** A profile that genuinely was deleted,
while a failover group still names it, makes every failover fail in under a second while
reporting success. **Check every profile a group names except `default`** — and when you
tell someone to run that check, tell them the false positive in the same breath, because
they will hit it first: `rw syncprofile show default` answers
`SYNC_PROFILE_ERROR_NOT_FOUND` and nothing is wrong. Saying only "`default` is fine"
leaves them staring at an error that looks exactly like the fault they are hunting.

**Option names are inconsistent between commands.** `rw failover-group modify-host` takes
`--origin`, not `--host`. `--event-script-arguments` works on `host config-stage2` and is
rejected by `syncprofile create`, which documents it.

**A failover group must be `Idle` before its hosts can be changed**, or you get
`not in valid state for adding a host`. Run `complete-failover` first.

**`complete-failover` leaves the recovered machine running.** It ends the failover
without reverse syncs. Deleting the machine is your job. The other way out is `fallback`,
which does run reverse syncs and **will disrupt the original**.

**A hanging failover cannot be cancelled.** Both documented routes are refused, and it
clears itself after 25 to 30 minutes. Do not wait it out — read the log and work out why.

## The model: origin, image, target

RackWare does not copy machine to machine by default. It goes through an **image** on the
RMM's ZFS pool.

| | |
|---|---|
| **Stage 1** | Origin to image. The capture. |
| **Stage 2** | Image to target. The write. Also called an **Assign**. |
| **Version** | One point-in-time copy inside an image. These are the recovery points. |

**A DR policy schedules syncs. A failover group performs failovers.** They are different
objects and people conflate them constantly. `rw drpolicy failover` does not work on a
flex policy — failover belongs to the group.

**Failback reverses it**: stage 1 from the recovered machine into the image, stage 2 back
onto the original. **It reuses the same image**, so the image ends up holding the
recovered machine's content. Anyone treating versions as recovery points should know
that.

## How RackWare rewrites a disk, and why it decides everything

To overwrite a disk, RackWare must boot the target into something that is not the
target's own operating system. **Which one it picks depends on whether the target already
has an OS, and that single fact determines which DR patterns are possible on a given
platform.**

| Target | Boot environment | Needs |
|---|---|---|
| Already runs Linux | **`neoramfs`** — built on the spot from the target's own kernel, installed into its `/boot` | SSH only. Nothing uploaded anywhere. |
| Already runs Windows | **WinPE**, shipped with the product | SSH and SMB |
| **Empty** — one RackWare just created | A **rescue CD image uploaded into the hypervisor or cloud** | Whatever the platform's image upload needs |

**The third row is where platform problems live.** If a platform's image upload is
awkward, every pattern that has RackWare create the target is blocked, while patterns
using a pre-built target work fine. That inverts the usual cost story: the pattern that
looks cheapest on paper is the one that breaks.

So when a recovery fails, **first establish which of the three paths it took**. The
answer is in the job log — `DEPLOYING_MICROKERNEL` means neoramfs, an upload error means
the rescue image.

Full detail, including what it leaves behind:
[references/disk-write-mechanisms.md](references/disk-write-mechanisms.md).

## Target states, and the one that is usually wrong

| Pattern | What it means |
|---|---|
| **Hot** | Target built in advance, kept in sync |
| **Warm** | Target built in advance |
| **Pilot Light** | RackWare creates the target during the failover |

**"Warm" is usually sold as a target that sits powered off, so the customer pays only for
its storage. That is the assumption to check, because where it fails the whole cost model
fails with it.**

**On RMM 7.7.4.19 against ROVS, RackWare did not start a stopped target**: the failover
returned `No syncs were started`, never contacted the machine, and left the group stuck.
Where that behaviour holds, Warm and Hot are the same build and differ only in sync
frequency — so the saving the proposal is counting on does not exist.

Whether it holds elsewhere is unknown, and it is cheap to find out: build one target,
stop it, run one failover, and read the job log. Say that in the answer. Confirming a
powered-off Warm pattern without that test is how the wrong number reaches a customer.

There is also a fourth option the documentation does not name: a target **you** build,
which RackWare calls an **Existing System**. It is found by its address and needs no
cloud credentials. **This is not the same as `--target-ap-type pre`**, which still has
RackWare create the machine and therefore still hits any provisioning problem.

## Sync engines

**RWSync** is the default and agentless. It finds changes by scanning the filesystem.

**TNG** is optional, Beta, and Windows in practice. An agent records writes as they
happen so a sync ships the recorded delta instead of scanning for one. Three things about
it are routinely got wrong:

- It shortens a **delta** sync only, never an initial one.
- It **never** applies to stage 2, whatever the GUI shows.
- **It cannot beat the schedule.** RackWare does not replicate continuously, so
  RPO = sync period + sync duration. TNG lowers the duration, which lowers the floor. It
  is not continuous replication.

Two things silently turn a TNG sync back into a full one: **rebooting the source**, and
the tracker database being trimmed when it outgrows its threshold. Both matter
operationally — patch a server and the next cycle is a full sync of every drive.

## Measuring RPO honestly

Vendor RPO figures are claims about **data volume and change rate**, not properties of
the software.

**Where the well-known figures come from matters, because it is not the manuals.** The
pair usually quoted — RWSync 30-60 minutes, TNG 10-15 — comes from a conversation with
RackWare. It is in none of the product documentation and nowhere in the support knowledge
base. Quote it as vendor guidance, with that provenance attached, never as a documented
number. Anyone whose procurement team goes looking for it in the manuals will not find
it, and it is far better that you said so first.

To check a figure:

1. Grow the source to a realistic size. A 2 GB machine syncs so fast that every
   measurement reads "about a minute" and proves nothing.
2. Change a known number of megabytes, run one stage 1, record duration and bytes sent.
   `rw image sync` prints a per-volume transfer summary — use it.
3. **Include a zero-change sync.** It isolates the fixed cost of scanning, which is
   exactly what TNG removes, and it is the row everyone skips.
4. Then run at the period your table suggests and check version timestamps do not drift.
   Drifting timestamps mean the period is too short. That is the real answer.

### RPO decides how many RMMs you buy

The 7.4 planning guide sizes appliances **by RPO**, and the number falls as the RPO
tightens:

| RPO | Servers per RMM |
|---|---|
| 1 hour | ~20 |
| 2 hours | ~25 |
| 3 hours | ~30 |
| 4 hours | ~33 |

Each RMM is 4 vCPU, 32 GB RAM, 70 GB boot, plus a ZFS volume sized to the total Used
Space of everything it protects. On file servers that volume is the dominant cost.

**The table stops at 1 hour.** Anyone asking for less than that is asking for a number
RackWare has not published, so 40 servers at a 15 minute RPO is not "two appliances" —
two is the 1-hour answer. Say plainly that the figure is an extrapolation, give the
number you are assuming, and name the test that settles it: run the full host count
against one RMM at once and watch per-host sync time inflate. Single-host measurements
flatter the result and will not size a deployment.

## Platform references

Read these when the platform is relevant, not before:

- [references/windows.md](references/windows.md) — the SSHD service, the ports, the
  install trap that produces a useless error, and the three things called "the agent"
- [references/kubevirt-openshift.md](references/kubevirt-openshift.md) — running RackWare
  against OpenShift Virtualization, where the rescue-image path is the problem

## When someone says "the agent"

Ask which one. RackWare installs three different things on a Windows host and they are
unrelated:

| | What it is |
|---|---|
| **RackWare SSHD service** | A prerequisite on every Windows origin. Takes port 22. |
| **Management framework** (`winutil`) | Copied per operation and removed afterwards. Needs SMB. |
| **TNG delta tracker** | The change-tracking agent, from a different installer entirely. |

Confusing them sends you looking in the wrong place for an hour.
