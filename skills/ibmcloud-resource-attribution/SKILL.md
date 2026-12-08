---
name: ibmcloud-resource-attribution
description: >
  Use when working out who owns IBM Cloud resources, decluttering an account,
  finding orphaned or broken resources, auditing or applying owner/project tags,
  or building an inventory across accounts. Keyword triggers:
  "who owns this resource", "orphaned resources", "unused resources",
  "tag resources", "owner tag", "resource inventory", "declutter account",
  "what breaks if I delete", "review account N", "assess account N",
  "report on account N", "attribution", "created_by", "resource controller",
  "global search index", "dangling reference". Also use BEFORE writing any
  script that reads IBM Cloud resource metadata — it records which API is
  authoritative and which give a confident wrong answer.
---

# IBM Cloud resource attribution and decluttering

Establishing who deployed what, what is safe to delete, and what is already broken.

## The iron rule

**Never state a claim without stating how you know it.** Label every claim with one of these five levels, and put the label in the sentence you say to the human — not in a footnote, not in a file they have to open.

| level | meaning |
|---|---|
| **VERIFIED** | read from an authoritative API this session — **settled, and the only level that justifies a destructive action** |
| **STATED** | a human dictated it, recorded with who and when — **settled** (stop asking) but **NOT actionable**: never delete or retag on it alone. Never overwritten by a refresh. |
| **INFERRED** | reasoned from verified facts; could be wrong |
| **INHERITED** | from a document or earlier session, **not checked** |
| **UNKNOWN** | no evidence exists — say so rather than guess |

- Never put an INFERRED or INHERITED item in a list of options the human picks from. Verify it first, or say plainly that the option is unchecked.
- Never mix confidence levels in one sentence without saying which is which. When corrected, name the level you got wrong, not just the fact.

`scripts/evidence.py` enforces this, and keeps *settled* and *actionable* apart on purpose: `Claim.is_settled` is VERIFIED or STATED, but `Claim.is_safe_to_act_on` — and so `ClaimSet.actionable` — is **VERIFIED only**. A human's answer stops you asking; it does not license you to delete.

## Source of truth — which API to believe

Run `~/.claude/skills/ibmcloud-resource-attribution/ic truth` for the full table. The rows that cost the most:

| Fact | Authority | What lies |
|---|---|---|
| **Resource creator** | resource controller `GET /v2/resource_instances/<url-encoded id>`, field `created_by` | "VPC resources record no creator" is **FALSE** — `is.vpc`, `is.subnet`, `is.security-group` all carry `created_by`. Never fall back to a name rule. |
| **Service ID / access group creator** | **NOBODY** — IAM returns `created_by_id: NOT RECORDED` | Global search `doc.created_by` for a service ID returns the **policy creator**, not the creator. Reporting it names an innocent person. |
| **Tags** | tagging API `GET /v3/tags?attached_to=<url-encoded CRN>` | `POST /v3/resources/search` returns an **empty `tags` field unless `tags` is named in `fields`** — reads as "everything is untagged". The index also lags tens of minutes after a write. |
| **Existence / deletion** | resource controller, read `state` | **soft delete: a removed resource returns HTTP 200 with `state: "removed"`**, not 404. Testing for 404 reports successful deletions as failures. |
| **Full resource list** | **BOTH** global search AND the resource controller, merged on CRN | **Neither is complete alone.** Search misses VMware Solutions and Container Registry entirely; the controller misses IAM objects, classic infrastructure and VPC objects. |
| **Classic infrastructure** | SLAPI `https://api.softlayer.com/rest/v3.1/` | HTTP Basic, username is the literal string `apikey`. Brackets in `objectMask` are glob-expanded by curl — use `-g` or `--data-urlencode`. |
| **Account users** | `GET /v2/accounts/<id>/users?limit=100` | **`limit` caps at 100.** Above it returns HTTP 412 and an **empty list**, after which every lookup reports "not an account member" — indistinguishable from a departed user. |
| **Metrics Router settings** | **`PATCH`** `/api/v3/settings` | **`PUT` returns 404 in every region**, which reads as a wrong endpoint rather than a wrong verb. A target registered as a default target cannot be deleted until cleared here. |
| **Support cases** | `https://support-center.cloud.ibm.com/case-management/v1` | `support.cloud.ibm.com` has **no DNS record** — calls fail as HTTP 000, which looks like a VPN fault. Offerings endpoints 404; copy the `offering` block from an existing case. |
| **Schematics workspace freeze** | the individual workspace GET, field **`workspace_status.frozen`** | The **top-level** `frozen`, `frozen_by`, `frozen_at` exist and are **all null on a frozen workspace**. |
| **IBM Cloud Projects** | **`https://projects.api.cloud.ibm.com/v1/projects`** — GLOBAL, not regional | Regional hosts like `us-east.projects.cloud.ibm.com` **do not resolve** and fail as HTTP 000, indistinguishable from an empty result. |
| **Clusters** | `GET https://containers.cloud.ibm.com/global/v2/vpc/getClusters` | `/global/v2/getClusters` returns "Not found"; `v1/clusters` is classic only. |
| **Project** | **NOBODY** — IBM records no project attribute | Name rules are not evidence. Ask a human. |

**Never parse a GUID out of a CRN.** For a sub-resource — a Schematics environment, say — the CRN's 8th field is the **parent service instance**, not the resource. Looking it up 404s, which looks like deletion. Use the resource's own `id`, URL-encoded: `GET /v2/resource_instances/<url-encoded full CRN>`.

## Environment traps

- **zsh does not word-split unquoted variables.** `for r in $REGIONS` iterates **once** with the whole string; every URL is malformed and every call silently returns nothing. It looks like a clean empty result. Use arrays: `REGIONS=(...)` then `"${REGIONS[@]}"`.
- **The `ibmcloud` CLI's targeted account is shared mutable state** and can drift mid-session if anything else touches `~/.bluemix/config.json`. Mint an IAM token from the API key and call REST directly; the token's `account.bss` claim proves which account you are in.
- **The VPC API 403s urllib's default User-Agent** (WAF). Send one.
- **All 11 VPC regions:** `us-south us-east eu-de eu-gb eu-es jp-tok jp-osa au-syd ca-tor ca-mon br-sao`. Six-region sweeps miss real resources.
- **Global Tagging caps `resources` at 100 per call.** A rejected call returns HTTP 400 with **no `results` array**, so counting errors inside `.results` returns 0 and reads as success. Assert `results|length == input length`.

## "Review account N" — the standing procedure

Run the whole thing. Do not offer a quick version: a half-interrogated account produces confident wrong answers, which is worse than none.

**1. Interrogate, in this order.** Run every `ic` command below **from the root of the repo that holds the estate** — the working directory is how you choose which estate to act on, so `ic` refuses to run anywhere without an `.env` and a `data/current/accounts.json`. Each step feeds the next; merge both sources and de-duplicate on CRN. **Never report a number from a file the staleness probe has not passed.**

```bash
~/.claude/skills/ibmcloud-resource-attribution/ic refresh                         # rebuild inventory, audit, candidates
~/.claude/skills/ibmcloud-resource-attribution/ic complete <n>                    # is the inventory COMPLETE? 0 gaps or explain
~/.claude/skills/ibmcloud-resource-attribution/ic stale --account <n>             # is it still TRUE?
~/.claude/skills/ibmcloud-resource-attribution/ic verify data/cache/orphans.tsv   # candidates -> findings
~/.claude/skills/ibmcloud-resource-attribution/ic verify data/cache/orphans2.tsv
~/.claude/skills/ibmcloud-resource-attribution/ic graph IC_API_KEY_<n> --dangling  # what is already broken
~/.claude/skills/ibmcloud-resource-attribution/ic worklist IC_API_KEY_<n>          # what a human must answer
```

2. **Write the tags you already know, without asking.** `worklist` prints a TAG WITHOUT ASKING section: resources where IBM records a creator but the owner tag is missing or disagrees. Apply it with `~/.claude/skills/ibmcloud-resource-attribution/ic retag`. Never write anything merely inferred; that stays a question.
3. **Ask about human-created resources only.** `worklist` splits every resource into ATTRIBUTED / ASK / PLATFORM. Only ASK reaches the human. PLATFORM records — created by a service ID, IAM defaults, auto-provisioned regional shells — have no human owner and never will; tag them `owner:automation` or `owner:ibm-default` and say nothing. **Read the classifier's split every run**: a wrong PLATFORM call means the human is never asked and the thing is silently mis-tagged.
4. **Then WALK the account — `ic session` is the procedure from here on.** `session start <n>` reconciles a ledger against the fresh inventory and gates on staleness and completeness; `next` prints ONE resource group, states what the majority of it carries, names every resource that disagrees, and puts that resource group in scope; the human answers with `set`, which **refuses any resource outside the open resource group** — if you wander onto something interesting you physically cannot act on it. Attribution is recall, not a decision, so `set <n> all` covers a whole resource group at once, and **never the disagreeing ones** — they are listed individually precisely so they are answered individually. `defer` puts the question back on the next run; `park` takes something out of the walk with a reason recorded. Whatever else you notice — a cost figure, a resource in another resource group — is a `park` note, never the thread you follow. **The human answers; you record.** An answer nobody gave is the one failure this whole loop exists to prevent.
5. **The outputs are `plan` and `asks`, rendered from the ledger on demand. Do not write a dated report** — a stored copy is a stale copy, and the six-section essay nobody could act on is what this replaced. `plan` lists only what its owner has actually signed off: `confirm-with` is the question, `confirmed` is the answer, there is no flag that widens it, and anything unreachable is `blocked`, which is an answer and not a deletion. `asks` groups everything outstanding by person, so one message covers all of theirs. **Done is computed, never judged** — every live resource closed, parked or deferred, and no resource group still holding an open one. A striking finding outside the project's goal is a parked note, not the recommendation.
6. **When a human answer conflicts with `created_by`, the recorded creator wins for `owner:` and the human answer becomes `project:`.** Owner is who deployed it, not who pays and not whose work it serves. Where an engineer stands infrastructure up for a partner, `owner:` names the engineer and `project:` names the partner's work.
7. **Record where an owner tag came from — write `owner-src:stated` when a human dictates one.** Without that marker the tag does not count as settled and the resource is asked about again, however confident it looks. `owner_is_settled()` in `attribution_worklist.py` is the implementation: settled when `created_by` is an IBMid matching the tag (verified), or when the resource carries `owner-src:stated` (a human said so); **a service ID or access group with neither is NOT settled — re-ask, and show the tag as UNVERIFIED**.
8. **Team tags are deliberate, not errors. Resolve team membership (access groups, email domain) before calling a mismatch.** `owner_mismatch()` is the single place an owner tag may be compared to a creator and has that caveat built in. Do not hand-roll the comparison.
9. **Probe, never assume.** `~/.claude/skills/ibmcloud-resource-attribution/ic graph <key> --dangling` sweeps twelve edge types (containment, VPC topology, boot keys, volume attachment, cluster membership, encryption, log routing, transit connections, IAM grants) for references whose target is gone. A target missing from your graph is **not** evidence of deletion — the graph does not enumerate every resource type. Fetch each one and classify it: DELETED, cross-account, exists, or unverified.
10. **Projects — ask a human, but earn the right to ask.** Propagate project along *verified reference edges* (cluster→its objects, volume→instance, snapshot→source). Do **not** propagate along `in-resource-group` or `in-vpc` — both are routinely multi-project. Then ask only about components with no project or a conflict, and give enough context to recognise the work: **who deployed it, when, which resource group and region, and what it connects to.**
11. **Verify, then verify differently.** After a bulk change: does each resource match its evidence; is the tagging well-formed (duplicate `owner:` tags are a real failure mode); was anything stripped that should have survived.

## Candidates are not findings

A sweep answers *"what looks unattached?"*. That is a reason to **look**, never a reason to act — "attached to nothing" is the normal, healthy state of several resource types.

* **A sweep writes every row `verified=unverified` and has no code path that can write anything else** — stamped in one place at write time, so no future edit to a filter can promote a row by accident. `verify_candidates.py` is the **only** thing that may write `yes` or `no`, and **only rows marked `yes` may be offered to a human as deletable**.
* **A class with no prober stays `unverified` forever.** Absence of a check is never a pass. When you add a class to a sweep, add its prober in the same change — TRAP 7 reads the classes out of both sweeps' own source and fails if any has no entry in `PROBERS`. All 19 have one as of 14 August 2026; the eleven that did not were 108 of the 131 rows in a full run, parked at "unverified" with no verdict a human could read.
* Each prober's job is **to find a reason to say no**. Silence is not a yes: an unreachable API or an ambiguous answer returns `unverified` and the row is not offered. **Some can never say `yes`, and that is finished work** — an instance and a snapshot have no state meaning "done with", so those probers produce the verdict a human answers from (*running*, *worker node of THIS live cluster*, *retained by THAT backup plan*) and leave the decision where it belongs.
* **Four ways a probe turns "I could not check" into "nothing objected".** Each fails closed, each has a test proved able to fail. **A short list read** — every VPC collection caps at 100 a page, and one empty page is what "nothing depends on this" and "I was shown nothing" both look like, so `list_all()` follows `next` and checks itself against `total_count`. **An unreadable cluster list** — `live_clusters()` and `cluster_vpcs()` return **`None`**, never `{}`, because `{}` is indistinguishable from an account with no clusters and every `kube-<id>` resource then reads as a leftover. **A field this code has never seen** — `.get("replication_role")` on a body without the key returns `None` and the branch that rejects a replica share silently never fires, so `missing()` asserts the keys a prober decides on. **A discarded HTTP status** — `v, _ = get(...)` then `if v and …` makes "the read failed" and "the answer is no" one branch; one transient 5xx on the VPC read once put a live VPC's default security group back on the deletion list.
* **Re-read the sweep's own condition first, and ask BOTH sources about emptiness.** Re-checking the condition is the whole job, and the security-group prober was the one that never did it — its verdict said "no targets" on a sweep that had run minutes or days earlier, so a group attached since was still offered. And "is anything in this resource group?" asked only the resource controller, which the table above records as blind to VPC objects, so a resource group holding nothing but subnets and SSH keys answered "no live resources". A resource group also matches its own `resource_group_id:` search — count that hit and the class can never come back `yes` again.

Input is TSV with header `account, region, class, name, detail, id, verified`. Output adds a `verdict` column saying *why*, which is what you quote to the human. `ic verify <file>` also takes `--account <n>` to probe one account, and `--actionable-only` to print just the rows that came back `yes`.

## Before acting

- **Snapshot first.** Deleting an SSH key is only reversible if you kept the public key.
- **Re-check the precondition immediately before each delete**, not once at the start, and abort that item if it changed.
- **Detach `owner:*` as it actually exists**, not just the one tag you expect. A resource can carry two owner tags; attaching without detaching the real one leaves both. **Assert result counts on every tagging call** — see the silent-400 trap above.

## Scripts

`~/.claude/skills/ibmcloud-resource-attribution/ic` dispatches to this skill's `scripts/`. **Every tool lives here, and so does `ic` — no repo holds any code** — `ic` is only the door. Run it from the repo root: the working directory is the choice of estate, and `ic` asserts that repo's `.env` and `data/current/accounts.json` are present before dispatching, so the tools read them and write into that repo's `data/`. Which accounts they touch is `data/current/accounts.json`, never a list inside a tool. Where a tool takes an API key directly, the account ID comes from the token's `account.bss` claim, so nothing is hardcoded either way. Expects an `.env` with the `IC_API_KEY_*` names that file's `key_var` fields give. Never print them. The procedure above is the common path; below is the rest, plus the four steps `ic refresh` runs.

```bash
~/.claude/skills/ibmcloud-resource-attribution/ic                                # every verb with its usage — always current
~/.claude/skills/ibmcloud-resource-attribution/ic inventory                      # refresh step 1 -> data/cache/inventory.csv
~/.claude/skills/ibmcloud-resource-attribution/ic audit                          # step 2: owner tags vs IBM's recorded creator
~/.claude/skills/ibmcloud-resource-attribution/ic sweep > data/cache/orphans.tsv # step 3: orphan candidates, written to STDOUT
~/.claude/skills/ibmcloud-resource-attribution/ic sweep2                         # step 4: the classes the first sweep misses
~/.claude/skills/ibmcloud-resource-attribution/ic truth [--selftest IC_API_KEY_2]  # which API to believe; selftest proves it
~/.claude/skills/ibmcloud-resource-attribution/ic graph IC_API_KEY_2 [--dangling | --impact <crn>]   # references; what breaks
~/.claude/skills/ibmcloud-resource-attribution/ic questions IC_API_KEY_3         # the short list of human questions
~/.claude/skills/ibmcloud-resource-attribution/ic complete 1 [--gate]            # is the inventory COMPLETE? --gate = pass/fail
~/.claude/skills/ibmcloud-resource-attribution/ic session start 2                # rebuild, probe, gate, reconcile the ledger
~/.claude/skills/ibmcloud-resource-attribution/ic session start 2 --allow-incomplete   # SKIP the completeness gate — see below
~/.claude/skills/ibmcloud-resource-attribution/ic session start 2 --allow-shrink       # ACCEPT a collapsed inventory — see below
~/.claude/skills/ibmcloud-resource-attribution/ic session status 2               # the one-screen header
~/.claude/skills/ibmcloud-resource-attribution/ic session migrate 2              # bring the ledger to the current schema ** WRITES THE LEDGER **
~/.claude/skills/ibmcloud-resource-attribution/ic session next 2                 # THE WALK: the one resource group to answer now, put in scope for `set`
~/.claude/skills/ibmcloud-resource-attribution/ic session set 2 all owner=<h> project=<p> keep --who <h>  # ** WRITES THE LEDGER ** 'all' = only what agrees; or a number from the block, or a CRN
~/.claude/skills/ibmcloud-resource-attribution/ic session park 2 "<what you saw>" [--crn <crn>]           # ** WRITES THE LEDGER ** out of the walk, with the reason recorded
~/.claude/skills/ibmcloud-resource-attribution/ic session plan 2                 # what an owner SIGNED OFF for deletion; `session asks 2` = who to message, by person. Both rendered fresh, stored nowhere
~/.claude/skills/ibmcloud-resource-attribution/ic retag <plan.json> 2            # apply a retag plan  ** THE ONLY ONE THAT WRITES TO THE CLOUD **
~/.claude/skills/ibmcloud-resource-attribution/ic test                           # regression tests for every documented trap
```

`session start` refuses to run on an inventory that is stale, incomplete, or far smaller than the last run's. It has exactly two overrides and **they are not equivalent — one widens what the session ACCEPTS, the other lets it CLOSE live resources.** **`--allow-incomplete` turns off only the completeness gate** — the check that nothing live is missing *from* the file. Using it means the session's counts are a floor, not a total; say so in anything you report from that session. **`--allow-shrink` turns off the shrink guard**, the last check that does not depend on the cloud answering correctly: with it off, reconcile reads a collapsed row count as real deletions, marks those resources vanished and then `deleted`, and they drop out of `live()`, every count, and out of sight of the human answers attached to them — answers that exist nowhere else. Pass it only when you already know the mass deletion is real. Neither flag turns off the staleness probe, which has no override.

**The ledger has a schema, and a bump without a migration strips the file.** `load()` refuses a ledger NEWER than the code and MIGRATES one that is older; `save()` always stamps the current `SCHEMA`. Both halves are needed — accepting an older ledger and writing it back at its old number is silent, and the fields later code reads are then simply never there. Migrating does not write; `ic session migrate <n>` persists it as a deliberate act. Schema 2 removed the ledger-level `parked` list and moved parking onto the entry (`parked_at`, `parked_note`), and added `history`. Schema 3 renamed the walk's scope key to `current_group` — a rename still needs a number, because code reading the new name off an older file finds nothing, reads it as "no resource group is open", and refuses every `set` on a ledger that was mid-walk. Every change to `owner`, `project` or `disposition` goes through `ledger.record()`, which keeps the previous value — **except `seed_attribution`, which re-derives from the inventory every run and would bury the human answers under machine entries.** `resource_group_of()` answers `"unassigned"` for a resource with no resource group: a grouping answer for the walk, never written back into `resource_group`, which is a fact read from the cloud. Repo data: `data/current/ledger-acct<n>.json` is the ledger — the one file that cannot be rebuilt from the cloud. `data/cache/` is rebuilt every run (`inventory.csv`, `audit.tsv`, `orphans.tsv`, `orphans2.tsv`). `data/history/` is dated and never overwritten. Nothing is written to the top level of `data/`.

```python
from ibmcloud_truth import Truth
t = Truth.from_env("IC_API_KEY_3")
t.creator_of(crn)                  # Claim, verified, with the IBMid it read
t.tags_of(crn)                     # Claim, from the tagging API
t.exists(crn)                      # Claim, understands soft delete
t.owner_tag_matches_creator(crn)   # the only comparison that justifies a retag
```

## Completeness, staleness, and tests

- **"Merged from two sources" is not "complete".** `~/.claude/skills/ibmcloud-resource-attribution/ic complete <n>` asks each source independently. Anything a source cannot be asked about is reported as NOT ENUMERATED, never as zero. **Classic infrastructure is in neither merged source** — SLAPI must be asked separately.
- **A fresh file is not a true one.** The global search index drops deleted objects **tens of minutes to hours late** (the figure `ic`'s session gate is written against); run the staleness probe before trusting any count.
- **Say what IBM says, not a word invented while designing the tool.** It is a **resource group** — that is IBM's name for it, the inventory column, and the ledger's. Nothing in the walk calls it a container. `Container Registry` and `containers.cloud.ibm.com` are IBM's own names and stay. `unassigned` stays too: it is not a resource group, it is the absence of one.
- **A documented trap that is not tested is not prevented.** When you add a trap here, add its test in the same change, name it after the incident it prevents, and prove it can fail by breaking the guard and watching it go red.
- These API behaviours were verified **7–11 August 2026**. IBM changes them. If something here contradicts what you observe, believe the API and update this file. Run `~/.claude/skills/ibmcloud-resource-attribution/ic truth --selftest <KEY_VAR>` before relying on the prose.

Why each of these rules exists, and what it cost to learn: `references/incidents.md`
