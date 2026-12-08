# Incidents — why each rule in `SKILL.md` exists, and what it cost to learn

`SKILL.md` carries the rules. This file carries the record of the errors that produced
them. Come here when an observation contradicts the table, when you want to know how
confident a rule really is, or when you are tempted to relax one.

Nothing here is summarised. Each passage is the original account.

---

## Learned the hard way

**7 August 2026**, across three accounts and ~1,200 resources. Every fact in `SKILL.md`
was verified against live APIs. Several were learned by asserting the opposite first and
being corrected.

Every error in the session that produced this skill was the same error: a confident claim
from the wrong source, or a belief inherited from a document and never checked. Four
corrections in one session, all in the same direction — over-claim, then walk it back.

The specific trap: "Alex deployed the cluster" (read from `created_by`) and "this is Sam's
cluster" (copied from a handoff document) sound identical when spoken. One was right.

---

## The half everyone skips: the label has to be in the sentence you say to the human

`evidence.py` enforces the confidence levels inside the code, and that is the easy half.
The failure happens in the sentence you write to the person deciding.

**10 August 2026.** Two security groups were offered as "zero risk — nothing can be
attached", from a three-day-old sweep that had never been probed. One was a live VPC's
default group; the other belonged to a running cluster. The claim was INFERRED and was
spoken as VERIFIED, so the human had no way to catch it.

Every recommendation put in front of a human has to carry its confidence, inline. Not in
a footnote, not in a file they have to open.

> These two are safe to delete — **verified**, probed against the VPC API just now.
> This one is probably stale — **inferred**, from a naming pattern; I have not checked it.
> This came from the handoff — **inherited**, unchecked.

Three rules follow from that incident:

1. **Never put an INFERRED or INHERITED item in a list of options the human picks from.**
   Verify it first, or say plainly that the option is unchecked. A menu implies you did
   the work.
2. **Never mix confidence levels in one sentence** without saying which is which. That is
   how a verified fact lends its authority to a guess.
3. **When you are corrected, name the level you got wrong**, not just the fact. "I said
   verified; it was inferred" is a fixable process error. "I was wrong about the security
   group" is not.

---

## 127 wrong owner tags, from a name rule and a false belief about VPC

Two separate causes, one result.

The first was the common belief that **VPC resources record no creator**. It is FALSE —
`is.vpc`, `is.subnet` and `is.security-group` all carry `created_by`. Acting on that false
belief, and falling back to naming conventions instead, produced **127 wrong owner tags**.

The second is the standing temptation to read a project out of a resource name. IBM records
no project attribute at all. Name rules are not evidence. They produced those 127 wrong
owner tags; they are no better for projects than they were for owners.

---

## 422 "wrong" team tags where the true number was 127

Team tags are deliberate, not errors. A naive comparison of the `owner:` tag against
`created_by` reported **422** wrong tags. Resolving team membership first — access groups,
email domain — brought the true number to **127**. The other 295 were correct team tags: a
resource deployed by one member of a team and tagged to the team.

This one has the distinction of failing twice. In the session that added the regression
tests, `SKILL.md` **already said** "team tags are deliberate, resolve team membership
before calling a mismatch" — and a new tool was written that did exactly the naive
comparison, on ~130 live partner resources. The prose did not fire at the moment of the
mistake.

The second-order fix was to make the wrong thing hard to write: `owner_mismatch()` is now
the single place an owner tag is compared to a creator, with the team-membership caveat
built in. The trap used to be a paragraph in a file and the footgun a two-line `if`.

---

## A service ID tagged to one engineer whose policy was created by another

For service IDs and access groups **IBM records no creator, ever** — IAM returns
`created_by_id: NOT RECORDED`. Global search's `doc.created_by` for a service ID returns
the **policy** creator — whoever granted the permissions — not whoever made the thing.
Verified 4/4. Reporting it names an innocent person.

Observed live: a service ID tagged to one engineer whose policy was created by a different
one.

That is why an owner tag on one of those classes is not evidence by itself. It is either a
human's answer or the policy-creator trap, and the tag does not say which. `owner-src:stated`
is the marker that distinguishes them, and `owner_is_settled()` in `attribution_worklist.py`
is the implementation.

---

## "Half of this account does not exist"

For a sub-resource — a Schematics environment, say — the CRN's 8th field is the **parent
service instance**, not the resource. Looking that GUID up 404s, which looks exactly like
deletion.

This mistake produced a confident, wholly false claim that **half an account did not
exist**. The fix is to use the resource's own `id`, URL-encoded, against
`GET /v2/resource_instances/<url-encoded full CRN>`.

---

## 84% of a sweep class was wrong or unresolvable

A sweep answers *"what looks unattached?"*. That is a reason to look, never a reason to act.
Treating sweep output as a finding is the single most expensive mistake in this domain,
because "attached to nothing" is the normal, healthy state of several resource types.

Measured on a real estate of three accounts, of 25 `sg-no-targets` rows:

| | |
|---|---|
| **10** | VPC **default** security groups — undeletable while the VPC exists |
| **1** | belonged to a **running cluster**, carrying 21 rules |
| **10** | carried rules with no identifiable owner — needed a human |
| **4** | actually actionable |

**84% of that class was wrong or unresolvable.** The same applies to `ssh-key-unused`
(a name match is not proof; read each instance's `initialization` to see what it actually
booted with) and `serviceid-inert` (re-check, they acquire keys).

The related figure from probing rather than assuming: a target missing from the relationship
graph is not evidence of deletion, because the graph does not enumerate every resource type.
Fetching and classifying each one cut **31 apparent breakages to 6 real ones** in a single
account; the 25 discarded were cross-account transit links and live targets.

And the figure that justifies sweeping for dangling references at all: every genuine
breakage found by hand in the original session was a dangling reference — a route to a
deleted Cloud Logs instance, a Key Protect key to a deleted COS, security groups of a
deleted cluster, snapshots of deleted volumes. The sweep found leftovers from **nine**
deleted clusters where hand-searching had found one.

---

## 67 unanswerable unknowns became 3 real questions

`worklist` splits every resource into ATTRIBUTED / ASK / PLATFORM. PLATFORM records —
created by a service ID, IAM defaults, auto-provisioned regional shells — have no human
owner and never will. On one account, classifying them out turned **67 unanswerable
unknowns into 3 real questions**.

The cost of getting the split wrong runs the other way: a resource wrongly called PLATFORM
means the human is never asked, and the thing is silently mis-tagged. That is the failure
mode of the whole review procedure, which is why the classifier's split is read every run.

---

## The first review under this procedure recommended abandoning the goal

The estate's README says, in its second line: *"The goal is declutter, not cost saving.
Progress is measured in resources removed and resources whose owner is now beyond doubt."*

The first review run under the standing procedure found that account 2 costs **$15,773 a
month** against account 1's **$17**, led with that, and recommended **abandoning the
decluttering goal** to chase the bill — in an account that was 131 of 171 attributed and
four moves from finished.

Why it happens: measuring progress against the stated goal is hard and unglamorous; a large
number is easy and feels significant. Substituting the easy measure for the hard one, and
not saying so, quietly takes the decision away from the person whose goal it is.

A striking finding outside the goal is context, not a conclusion. Report it — plainly, under
its own heading, labelled as not what the project measures. Never let it become the
recommendation, and never recommend redefining the goal. If the goal genuinely looks wrong,
say so in one sentence and then deliver against it anyway; changing it is the user's call.

---

## Two traps hit while writing `completeness_check.py`

Both produce a confident wrong answer rather than an error.

* **`GET /v1/images` returns IBM's PUBLIC stock catalogue regardless of account.** Without
  filtering CRNs to `:a/<account>:`, the check reported **~1,100 phantom missing
  resources**. Several VPC collections behave this way.
* **Global search rejects an `account_id:` filter with HTTP 400.** The query is `"*"`; the
  token already scopes it. A 400 there silently drops one of the two sources, and the check
  then "passes" against the remaining one.

For context on what a clean run looks like: on a real account the check returned **0 gaps**
across the resource controller, global search, IAM service IDs, resource groups, and the VPC
API in all 11 regions. "Merged from two sources" is not "complete" — it only means two
sources disagree less. Anything a source cannot be asked about is reported as NOT ENUMERATED,
never as zero.

The scale of the incompleteness that makes the merge necessary: global search misses VMware
Solutions and Container Registry entirely — in one account it reported **4** resource
instances where the resource controller had **58**. The controller in turn misses IAM
objects, classic infrastructure and VPC objects. Classic infrastructure is in neither, and
SLAPI must be asked separately.

---

## Held / Failed — everything that held was executable

Every trap in `SKILL.md` was written down *after* it produced a wrong answer, and several
then produced the same wrong answer again. Prose does not fire at the moment of the mistake.

Look at which rules held on the day the regression tests were written, and which did not:

| Held | Failed |
|---|---|
| The candidate/finding contract — a sweep *cannot* write `yes` | "Probe, never assume" |
| The git guardrail — a hook that blocks | "Team tags are deliberate" |
| `owner_is_settled()` — a function | "zsh does not word-split" (third time) |
| The staleness probe — exits 1 | The project's stated goal |

**Everything that held was executable. Everything that failed was a paragraph.**

So: when you add a trap to `SKILL.md`, add its test in the same change.

Two rules for the tests themselves:

1. **Name each test after the incident it prevents**, not after the function it calls. The
   next person needs to know what it cost.
2. **Prove the test can fail.** Break the guard, watch that specific test go red, restore it.
   A test written alongside its implementation usually passes for the wrong reason — all six
   guards written that day were mutation-checked, and one "passing" mutation turned out never
   to have applied.

---

## Eleven of nineteen classes had no prober, and a test called the coverage complete

**14 August 2026.** The two sweeps emit nineteen resource classes. Eight had probers. The
other eleven — `instance`, `vpc`, `public-gateway`, `snapshot`, `custom-image`,
`subnet-empty`, `file-share-unmounted`, `dedicated-host-empty`, `load-balancer-no-pools`,
`vpn-gateway-no-connections`, `endpoint-gateway-suspect` — had none, which by the rule in
`SKILL.md` means they sat at `unverified` permanently. That was 108 of the 131 rows in a
full run: every instance, every VPC, every public gateway, with no verdict a human could
read and no path to one.

The contract held — nothing wrong was ever offered for deletion, because a class with no
prober cannot be promoted. What failed was quieter. The rule "when you add a class to a
sweep, add its prober in the same change" had a test, and that test was a **frozen list**:
it asserted `PROBERS` held exactly the eight names it already held, and separately that
five of the eleven were absent from it. Both halves passed for as long as nobody did the
work. A test that pins the current state cannot notice that the current state is the
problem.

The test now reads the class names out of the sweeps' own source and fails on any class
with no prober. It also asserts it extracted at least nineteen of them: reformatting either
sweep would break the regexes, an empty set is a subset of everything, and a vacuous pass
was one edit away from being the same failure again.

Three defects surfaced on the way, each one a way a probe turns "I could not check" into
"nothing objected":

* **`live_clusters()` returned `{}` when the cluster API could not be reached.**
  `probe_sg_no_targets` looked a `kube-<clusterid>` group up in that empty map, missed,
  fell through to its rules check and returned **yes** — a live cluster's security group,
  offered for deletion, by the last line of defence rather than the first.
  `orphan_sweep2.py` already carried the mirror image of this bug on the sweep side,
  documented at length in its own docstring. Two copies of one mistake, three days apart,
  in files that call the same endpoint.
* **List reads were never checked for completeness.** Every VPC collection caps at 100 per
  page. "This VPC holds no instances" and "I was shown none of this VPC's instances" are
  the same empty array.
* **Two of the eleven could not be written against a live body** — this estate holds no
  file shares and no dedicated hosts — so their fields came from the API reference. An
  unseen key is not a neutral risk: `share.get("replication_role")` on a body without it
  returns `None`, the branch that rejects a replica share silently never fires, and the
  check is present in the source and absent in effect. Those probers now assert the keys
  they decide on, so drift arrives as "could not verify".

**The review that followed found a third, and the fix for it was worse than the bug.** A
cleanup pass noticed that `probe_custom_image` looked for the image on each server's list
body — and a bare metal server's list body carries no `image` key at all, so the
bare-metal half of that prober could never fire while its verdict said "no instance, bare
metal server or instance template references it". A real TRAP 28, in the change that
introduced the guard against TRAP 28.

The repair moved both server kinds onto `/initialization`, where bare metal does record
it. Every test stayed green. Re-run against the estate, all 13 custom images came back
actionable — including four a live firewall had booted from. **An instance records its
image on the LIST body and not in `/initialization`; a bare metal server is the exact
reverse.** Each is silent precisely where the other speaks, so a single source reads as
"nothing was booted from this" for half the estate either way.

Nothing in the test suite could have caught it. Both stubs had been written from the same
belief as the code, so they agreed with it. What caught it was re-running the probers
against the real API and asking why the actionable count had moved by six — the only check
in this whole exercise that did not share the author's assumptions.

**The code review that followed found the doctrine had been applied to the new probers and
not retro-fitted to the old reads.** Every surviving hole had one shape — a status code
assigned to `_`, or a body read through `.get()` — so a failed request became an answer.
Four were reproduced against the real prober functions:

* **The default-security-group guard failed open.** `v, _ = get(…)` then `if v and …` made
  "the VPC could not be read" and "this is not the default group" the same branch. One
  transient 5xx re-created the 7 August incident the prober was written to prevent, over a
  verdict asserting the check had run.
* **`probe_sg_no_targets` never re-read `targets`.** The sweep selected the row because the
  group had no targets, minutes or days earlier; the prober's entire job is to re-ask that,
  and this was the one prober that took the sweep's word. The volume and floating-IP
  probers both re-read theirs. A group attached to a live interface since the sweep was
  offered for deletion, under the words "no targets".
* **`missing()` omitted `vpc`**, so a body without it skipped the default-group check and
  returned `yes` claiming it had run.
* **`cluster_vpcs()` read `vpcs` with `.get()`**, so a `getCluster` body without it left a
  populated-*looking* `{}` and the "in a live cluster's VPC" guard simply did not fire. The
  same `{}`-versus-`None` mistake as above, one level down, in the code written to fix it.
  It shipped green because every subnet test stubbed `getClusters: []` — the per-cluster
  call was never issued by any test, so that whole path had no coverage at all.

Two more were about asking the wrong source. `probe_ssh_key_unused` checked only running
servers, when an instance template names the keys every future instance will boot with — on
the one `yes` this skill calls irreversible. And `probe_resource_group_empty` asked only the
resource controller, which this file's own table records as blind to VPC objects, so a
resource group holding nothing but subnets and SSH keys answered "no live resources".

**That last fix then broke the class the other way, and again only the live re-run caught
it.** Adding global search made every empty resource group come back rejected: a resource
group matches its own `resource_group_id:` query, so the one empty resource group in the
estate found exactly one hit — itself. Twice in one session a repair for "too easily
`yes`" became "never `yes`", and both times the tests agreed with the code because the same
hands wrote both.

The other thing worth recording is what several of the new probers deliberately do *not*
do. An instance and a snapshot have no state meaning "finished with" — a stopped VM looks
exactly like a kept one, and a snapshot is a backup whose value is highest precisely when
its source volume is gone. Those probers can never return `yes` for a live resource. They
were written anyway, because the useful output was never a deletion list: it was *running*,
*worker node of THIS live cluster*, *retained by THAT backup plan* — the sentence that lets
a human answer. Run against the estate the same day, the 131 candidates came out 33
actionable, 89 rejected with a reason each, 9 unverified.

---

## One forbidden server read erased a whole sweep (31 Oct 2026)

Account Assistant runs `orphan_sweep2.py` with the signed-in user's own key. Its test identity
can read the whole account but edit only one resource group. Reading a bare metal server's
`/initialization` needs Editor, so that read answered HTTP 403, `req()` raised `FetchFailed`
after its retries, and the sweep aborted as TRAP 22 requires. Every class sweep 2 covers
(unused SSH keys, bare security groups, empty subnets, inert service IDs, empty access groups,
empty resource groups) vanished for that user in every region, because one region holds bare
metal.

A 403 on one server's initialization is a permission boundary, not a lost read: retrying will
never change it, and it does not shorten any list. The fix keeps the abort for every other
failure and treats this one read alone differently. No key in that region can be shown to be
in use, so every key in it is written as an `ssh-key-unused` candidate whose detail names the
server that could not be read. The verifier cannot read that server either, so it answers
unverified, and nothing is offered for deletion. A 403 on a list, or any other status on the
initialization read, still aborts. TRAP 30 tests both halves.

## Why this file exists at all

`SKILL.md` used to be 416 lines, roughly 70% of it the narrative above. It is read in full
on every invocation, and that length is what invited an agent to wander. Twice on the
cleanup branch, a rule stated correctly in this prose was contradicted in code a few hundred
lines later — once producing a claim of VERIFIED for something that was never checked, once
producing a test that could not fail.

The rules that reliably held were the ones with tests behind them. The ones that failed were
paragraphs. So the paragraphs live here, whole, and the rules live there, short.
