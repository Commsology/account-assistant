#!/usr/bin/env python3
"""The cleanup ledger: owner and project as TRUTH, per account.

    from ledger import load, save, reconcile, render_status

THE INVERSION THIS FILE EXISTS FOR
Tags on cloud resources used to be the source of truth for attribution. They are not
good enough: several resource classes cannot hold a tag at all (a VMware Solutions
instance absent from the global search index returns RESOURCE_DOC_NOT_FOUND on any
attach), the tagging API lags tens of minutes behind a write, and reading 1,249 tags
takes 1,249 calls.

So the ledger holds owner and project, and writing tags is a SYNC step that runs where
the resource accepts one. Attribution becomes a local file read.

WHAT IS STORED VERSUS WHAT IS DERIVED
Stored: things no API can tell you — a human's answer, a disposition, whether you have
looked at something yet, when it was first and last seen.
Derived: closure. A resource is closed because its owner and project are settled and it
has a disposition, evaluated fresh every run. A stored `closed: true` would go stale the
moment somebody retagged something in the console.
"""
from __future__ import annotations
import json, os, sys, tempfile, textwrap

from evidence import VERIFIED, STATED, INHERITED, UNKNOWN

import attribution_worklist as awl

# 1 -> 2: entries gained parked_at, parked_note and history; the ledger-level `parked`
# list was removed and its contents carried onto the entries it named. See migrate().
#
# 2 -> 3: `current_container` became `current_group`. A rename is still a schema change,
# because the key holds which resource group the walk is in and it is the only thing
# `set` checks a target against: code reading `current_group` off a v2 file finds
# nothing, reads it as "no resource group is open", and refuses every `set` on a ledger
# that was mid-walk. The old name was invented while the walk was being designed — IBM
# calls it a resource group, the entries store `resource_group`, and the person answering
# the questions never used that word at all.
#
# Bumping this number is only half a change. Until schema 2, load() refused a ledger
# NEWER than the code but accepted an OLDER one untouched, and save() wrote it back with
# whatever number it arrived carrying. That pairing is harmless at one schema and a
# data-loss machine at two: a v1 ledger would load, be stamped 1 again, never acquire the
# v2 fields, and every later read of them would find nothing. load() now migrates and
# save() now stamps — see both.
SCHEMA = 3

# open        - never looked at, or looked at and undecided
# keep        - belongs to a project that is still live
# confirm-with- queued for its owner's sign-off before deletion
# confirmed   - the owner has agreed; eligible for the deletion plan
# deferred    - deliberately left for the next run
# blocked     - cannot proceed, and why (undeletable, or nobody can confirm)
# deleted     - gone
DISPOSITIONS = ("open", "keep", "confirm-with", "confirmed",
                "deferred", "blocked", "deleted")

# A tag carrying one of these is a placeholder, not an answer. It must not count towards
# closure, or the account reports itself finished while nothing is known.
#
# "-" is in here because it is what build_inventory.py writes for an ABSENT tag, and "-"
# is truthy. Seven account-1 entries were stored with the owner literally "-", and the
# header then reported them as an owner, so the account looked better attributed than it
# was. Absence must read as absence.
#
# "automation" and "ibm-default" are deliberately NOT here. Those are real answers about
# who owns something; dropping them would lose information rather than refuse a guess.
PLACEHOLDERS = {"", "-", "default", "untracked", "iam-defaults",
                "unassigned-user", "unknown", "none"}

# build_inventory.py marks the untaggable-ownership overlay's values "<value> (recorded)"
# in the inventory CSV, so a reader of the CSV cannot mistake an overlay for a real cloud
# tag. That marker is for DISPLAY, and it must not cross into the ledger:
# "bryanbuckland (recorded)" is not a person's name. It never compares equal to
# "bryanbuckland" in awl.owner_mismatch(), counts()["owners"] scores it as a separate
# owner, and stage 3's tag sync would emit `owner:bryanbuckland (recorded)`, which is not
# a valid IBM Cloud tag value. It was live in the committed ledgers: 7 entries stored as
# "bryanbuckland (recorded)" and 7 as "vcfaas (recorded)".
#
# Stripped HERE, in seed_attribution's own module, and not in build_inventory.py or
# session.py. build_inventory.py is where the marker EARNS its keep — the CSV would
# otherwise show an overlay as an ordinary tag. session.py is only one caller;
# seed_attribution is the single seam every inventory value crosses to become stored
# attribution, so stripping here is the version a future second caller cannot bypass.
RECORDED_MARKER = " (recorded)"


def strip_recorded(value):
    """Split an inventory tag value into (bare value, was it the recorded overlay).

    The provenance is not discarded: the caller writes it into the attribution's
    `source`, which is where "how do you know this" belongs.
    """
    if isinstance(value, str) and value.endswith(RECORDED_MARKER):
        return (value[:-len(RECORDED_MARKER)].strip() or None), True
    return value, False


# Identity facts refreshed from the inventory on every run. Attribution and disposition
# are deliberately NOT in this list: the inventory must never overwrite a decision.
#
# created_by and iam_id are BOTH here and are not interchangeable. created_by is the
# human-readable label the inventory resolved ("SAMI KURONEN", "(automation)"); iam_id is
# the raw value IBM recorded ("IBMid-270002FW2C"). Only iam_id can be looked up in the
# account-users map. Looking up created_by there is the defect that made VERIFIED
# unreachable in production for this whole branch.
VOLATILE = ("name", "type", "service", "resource_group", "region",
            "created_by", "iam_id", "created_at")

# How much smaller this run's inventory may be than the last before reconcile refuses to
# call the difference "deleted". BOTH conditions must hold to abort: the drop is a large
# FRACTION of the estate, and it is large in ABSOLUTE terms. Either alone misfires — a
# percentage is meaningless on a five-row ledger, and an absolute count is meaningless on
# a thousand-row one.
#
# Why a guard at all: reconcile reads "absent from the inventory" as "absent from the
# cloud", and nothing proves the inventory is complete. A truncated file therefore marks
# live resources vanished, then deleted, and they drop out of live(), every count, the
# Stage 2 walk, and out of sight of the human answers attached to them — answers that
# exist in no other file.
#
# The other two defences both stop short of this one, so do not read them as making it
# redundant:
#   * audit_inventory_staleness.py proves the opposite direction only — that no row in
#     the file is dead. It is silent about a live resource missing FROM the file.
#   * completeness_check.py --gate does test that direction, but it asks the cloud, and
#     the caller may switch it off with --allow-incomplete. A session started that way
#     reaches reconcile with nothing having checked for a missing row.
# Truncation is not hypothetical: global search misses VMware Solutions and Container
# Registry entirely, so the merged inventory's coverage of those classes rests on the
# resource controller alone, and any source answering thinly loses a whole class at once.
# (build_inventory.py no longer contributes to this: a lost page now raises FetchFailed
# and fails the build rather than returning {} and shortening the file.)
#
# So this guard is the last line that does not depend on the cloud answering correctly:
# it compares this run against the ledger's own record of the last one, using no API at
# all. That is exactly why it is not obsolete.
#
# Why 20%: the observed truncation mode loses a whole source at once — on account 1
# global search returned 4 resource-instances where the controller held 58, which would
# have removed roughly 40% of that account's rows. A day's real deletions are bounded by
# what one human reviews and signs off in one session; no round on this estate has closed
# anything near a fifth of an account in a day. So 20% sits above every real day and well
# below every observed truncation.
MAX_SHRINK = 0.20

# Why also an absolute floor: a session that signs off and deletes a handful of resources
# is the NORMAL working day this tool exists for, and on a small ledger a handful is most
# of it. Five or fewer missing is inside the range of both a real day's deletions and the
# search index's own lag. Truncation does not lose five things, it loses a whole class.
MIN_SHRINK = 5

# The fields a human's decision lands on. Every change to one of these goes through
# record(), which writes the previous value into the entry's `history` before the new one
# lands. Nothing else in this module may assign them — test_traps.py TRAP 24 reads this
# file's syntax tree and fails if a third function starts.
#
# seed_attribution is the ONE deliberate exception, and it is an exception on a ruling,
# not an oversight: it re-derives owner and project from the inventory on every single
# run, so recording those would add ~160 machine entries per run per account and bury the
# handful of human answers `history` exists to protect. reconcile's `deleted` is the
# opposite case and IS recorded — nothing else can reconstruct that a resource left.
TRACKED = ("owner", "project", "disposition")

# What resource_group_of() answers for a resource with no resource group.
#
# This is a GROUPING decision for the Stage 2 walk — it gives the resources IBM files
# under nothing a place to be walked — and it is computed on read, never stored. Writing
# it into an entry's `resource_group` would turn a fact read from the cloud into one this
# code invented, and the next run's refresh_facts would then be unable to tell the two
# apart.
UNASSIGNED = "unassigned"

# A resource group is ABSENT when it is missing, empty, or the literal "-" that
# build_inventory.py writes for a column with no value.
#
# Deliberately NOT PLACEHOLDERS, which is a bigger set and the wrong one here: it holds
# "default", and 59 of account 1's 80 resources sit in a resource group genuinely named
# "Default". Folding those into `unassigned` would empty the account's largest group.
NO_GROUP = ("", "-")


def attribution(value=None, confidence=UNKNOWN, source=None, at=None) -> dict:
    """One attributed fact plus how it is known. Never store a bare string."""
    return {"value": value, "confidence": confidence, "source": source, "at": at}


def new_ledger(account_id: str, label: str) -> dict:
    """A ledger with no ledger-level `parked` list. Parking is a fact ABOUT A RESOURCE
    and now lives on the entry, in `parked_at`/`parked_note`, once. A list here as well
    would be a second home for the same fact, and the two would disagree the first time
    one was updated without the other — the failure this project keeps paying for.

    `notes` is NOT that list coming back. It holds observations that name NO resource —
    the $9,000/month kind — and it never holds a CRN, so it cannot become a second copy
    of anything an entry carries. See park_note().
    """
    return {"schema": SCHEMA, "account": account_id, "label": label,
            "runs": [], "current_group": None, "resources": {}, "notes": []}


def assert_account(led: dict, account_id: str) -> None:
    """Refuse to write a ledger for one account using a token scoped to another.

    Safety-critical: every attribution decision in a ledger is trusted as belonging to
    the account named in it. A mismatch here means the caller minted a token for the
    wrong account (or pointed at the wrong ledger file) and is about to mix the two.
    """
    if led["account"] != account_id:
        raise ValueError(
            f"ledger is for account {led['account']}, token is for {account_id}")


def blank_entry(row: dict, today: str) -> dict:
    """A resource the ledger has never seen. Attribution is UNKNOWN on purpose —
    seeding it from the inventory's tag columns is a separate, guarded step."""
    e = {k: row.get(k, "") for k in VOLATILE}
    e.update({
        "owner": attribution(), "project": attribution(),
        "disposition": "open", "blocked_reason": None, "confirm_with": None,
        "taggable": "unknown", "tag_rejection": None, "sync": "n/a",
        "first_seen": today, "last_seen": today,
        "walked_at": None, "vanished_at": None,
        # Parking is a fact about THIS resource, held here and nowhere else.
        "parked_at": None, "parked_note": None,
        # Every change to a TRACKED field, oldest first. Append-only: the previous value
        # is the point, so nothing in this module may shorten or replace it.
        "history": [],
    })
    return e


def refresh_facts(entry: dict, row: dict) -> None:
    """Update identity from the inventory. Touches nothing that was decided."""
    for k in VOLATILE:
        if row.get(k):
            entry[k] = row[k]


def resource_group_of(entry: dict) -> str:
    """Which resource group the walk should visit this resource under.

    Computed on read and NEVER written back. `resource_group` is a fact read from the
    cloud; UNASSIGNED is this code's answer to "where do I walk the things IBM files
    under nothing". Storing the answer as the fact would make a resource that genuinely
    has no group indistinguishable from one in a group called "unassigned", and
    refresh_facts would then have nothing to correct it with.
    """
    rg = entry.get("resource_group")
    if not isinstance(rg, str) or rg.strip() in NO_GROUP:
        return UNASSIGNED
    return rg


def record(entry: dict, field: str, to, at: str, note=None) -> None:
    """Change a TRACKED field, keeping what it was.

    The single seam through which `owner`, `project` and `disposition` change. It appends
    to `history` FIRST and writes the value second, so a crash between the two leaves a
    record of an intention rather than a change nobody can explain.

    `history` is append-only on purpose. Its whole value is that the previous answer
    survives: a human's decision about a resource exists in no other file, and an
    overwrite here is indistinguishable afterwards from the decision never having been
    made.
    """
    if field not in TRACKED:
        raise ValueError(
            f"record() tracks {TRACKED}, not {field!r}. Identity fields are refreshed "
            "from the inventory every run and have no history worth keeping; adding one "
            "here would fill history with noise. Assign it directly if it is identity.")
    if not isinstance(entry.get("history"), list):
        # Creating history here would let an unmigrated entry look migrated, and the
        # changes it made before this moment would be gone with nothing to show for it.
        raise ValueError(
            f"this entry has no history list, so it was never migrated to schema "
            f"{SCHEMA}. Load it through load(), which migrates, rather than recording "
            "onto it and hiding that the migration never ran.")
    entry["history"].append({"field": field, "from": entry.get(field), "to": to,
                             "at": at, "note": note})
    entry[field] = to


class LedgerError(Exception):
    """A ledger file exists but must not be used. Never swallow this: the alternative
    to stopping is overwriting the one file that cannot be rebuilt from the cloud."""


def _v1_to_v2(led: dict) -> list:
    """Give every entry the schema-2 fields, and empty the ledger-level `parked` list
    onto the entries it named.

    The list is REMOVED rather than kept beside the new per-entry fields. Two homes for
    one fact is what this project keeps paying for; the migration's job is to leave one.
    Its contents are carried first, and anything in it that names no resource in this
    ledger is neither carried nor thrown away — see below.
    """
    notes = []
    res = led.get("resources") or {}
    for e in res.values():
        e.setdefault("parked_at", None)
        e.setdefault("parked_note", None)
        if not isinstance(e.get("history"), list):
            e["history"] = []
    notes.append(f"gave {len(res)} entries parked_at, parked_note and an empty history")

    parked = led.pop("parked", None)
    if parked is None:
        return notes

    # Schema 1 recorded WHICH resources were parked and never WHEN. The last run's date is
    # the most recent moment the fact is known to have been true, and parked_note says so
    # rather than letting a made-up date read like a real one.
    when = led["runs"][-1]["at"] if led.get("runs") else "unknown"
    carried, unmatched = 0, []
    for item in parked:
        e = res.get(item) if isinstance(item, str) else None
        if e is None:
            unmatched.append(item)
            continue
        if not e["parked_at"]:
            e["parked_at"] = when
            e["parked_note"] = (
                "carried from the ledger-level parked list when this ledger moved to "
                "schema 2. Schema 1 recorded no park date, so this is the date of the "
                f"last run before the migration ({when}), not the date it was parked.")
        carried += 1
    notes.append(f"removed the ledger-level parked list: carried {carried} of "
                 f"{len(parked)} onto the entries they named")

    if unmatched:
        # Reported AND kept. Discarding it would destroy the only copy of something a
        # human put there, and the whole reason this file is handled the way it is.
        led["parked_unmatched"] = unmatched
        notes.append(
            f"{len(unmatched)} item(s) in the parked list name no resource in this "
            f"ledger, so they could not be carried onto one. They have NOT been "
            f"discarded — they are at the ledger's `parked_unmatched` key for a human "
            f"to resolve: {unmatched!r}")
    return notes


def _v2_to_v3(led: dict) -> list:
    """Rename the walk's scope key from `current_container` to `current_group`.

    ONE KEY, and nothing else in the file is read or written. This ledger holds human
    answers and the history behind them, and it is the one file here that cannot be
    rebuilt from the cloud, so a rename migration that touches an entry is a rename
    migration with a bug in it.

    POPPED, not copied. Leaving the old key beside the new one is two homes for one fact
    — the failure schema 2 existed to remove — and the day something writes one without
    the other, no reader can say which of them the walk is actually in.

    A v2 file with no such key at all still comes out with `current_group`, holding None.
    The walk reads the key with .get(), so an absent key and a None both mean "no group
    is open"; writing it explicitly means a v3 ledger has one shape rather than two.
    """
    was = led.pop("current_container", None)
    led["current_group"] = was
    return [f"renamed current_container to current_group (it held {was!r}): the walk is "
            f"in a resource group, which is what IBM and the inventory call it"]


def migrate(led: dict):
    """Bring a ledger to the current schema. Returns (led, notes).

    A pure function of the dict — no file, no clock, no I/O — so the migration can be
    tested exhaustively without going near the one file in this project that cannot be
    rebuilt from the cloud.

    Idempotent: a ledger already at SCHEMA is returned untouched with no notes. That is
    what makes it safe to call on every load.
    """
    notes = []
    if led.get("schema") == SCHEMA:
        return led, notes
    # Each step is its own `if`, so a ledger two schemas behind runs both in order rather
    # than stopping at the first one that matches. A v1 file must arrive at v3.
    if led.get("schema") == 1:
        notes.extend(_v1_to_v2(led))
        led["schema"] = 2
    if led.get("schema") == 2:
        notes.extend(_v2_to_v3(led))
        led["schema"] = 3
    if led.get("schema") != SCHEMA:
        # Silence here is the original defect wearing a new hat: an older schema this
        # code has no steps for would otherwise pass through, be stamped by save(), and
        # claim to hold fields nothing ever added.
        raise LedgerError(
            f"this ledger is at schema {led.get('schema')!r} and there is no migration "
            f"path from it to {SCHEMA}. Refusing to use it — loading it would claim "
            "fields the file does not have.")
    return led, notes


def load(path: str, migrated: list | None = None):
    """Read a ledger, migrating it to the current schema. Returns None ONLY when the
    file does not exist.

    Anything else that is not a ledger this code can safely write RAISES. It must not
    return a falsy value, because the caller's natural `load(...) or new_ledger(...)`
    then mints an empty ledger over the top of it and the next save destroys every human
    answer in the file, silently. A file holding `{}` or `null` is falsy exactly like a
    missing one; from here on only a missing file is missing.

    The schema check runs in BOTH directions, and it used to run in only one.

    NEWER than this code: refuse. An older checkout that loaded a newer file would keep
    the fields it understands and drop the rest on the next save.

    OLDER than this code: migrate, here, on read. Accepting it unchanged was the other
    half of the same defect and the more dangerous half, because it was silent — the file
    would come back through save() stamped at its old number and never gain the fields
    later code goes looking for.

    Migrating does not write. The file on disk is unchanged until something saves it,
    which is a deliberate act on the one file that cannot be rebuilt. The notes are handed
    back through `migrated` if the caller passes a list, and printed to stderr if not —
    a ledger changing shape is not something to do silently.
    """
    if not os.path.isfile(path):
        return None
    with open(path) as fh:
        try:
            led = json.load(fh)
        except ValueError as e:
            raise LedgerError(f"{path} exists but is not valid JSON ({e}). "
                              "Refusing to overwrite it — restore it from git or move "
                              "it aside deliberately.") from e
    if not isinstance(led, dict) or "schema" not in led:
        raise LedgerError(
            f"{path} exists but is not a ledger (no schema key). Refusing to overwrite "
            "it — restore it from git or move it aside deliberately.")
    schema = led["schema"]
    if not isinstance(schema, int) or schema > SCHEMA:
        raise LedgerError(
            f"{path} was written with schema {schema!r}; this code understands "
            f"{SCHEMA}. Refusing to load it — a newer ledger loaded by older code loses "
            "whatever the older code does not know about, on the next save.")
    led, notes = migrate(led)
    if notes:
        if migrated is not None:
            migrated.extend(notes)
        else:
            for n in notes:
                print(f"ledger migration ({path}): {n}", file=sys.stderr)
    return led


def save(path: str, led: dict) -> None:
    """Atomic, and always stamped with the CURRENT schema.

    The stamp is here, at the last gate, rather than in migrate() alone. save() is the
    only place a ledger becomes bytes on disk, so it is the only place that can promise
    the number in the file describes the shape of the file. Writing back whatever number
    the caller happened to be holding is exactly how a migrated ledger gets saved as v1
    and then never migrates again.

    A half-written ledger is the one file in this project that cannot be rebuilt from the
    cloud — every human answer in it exists nowhere else — so the write is atomic.
    """
    led["schema"] = SCHEMA
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)),
                               suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as fh:
            json.dump(led, fh, indent=1, sort_keys=True)
            fh.write("\n")
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


class InventoryTruncated(Exception):
    """This run's inventory is too much smaller than the last to be believed.

    Raised BEFORE the ledger is touched, so the caller can abort with nothing written.
    """


def reconcile(led: dict, rows, today: str, allow_shrink: bool = False) -> dict:
    """Bring the ledger up to date against a freshly built inventory.

    Identity is refreshed. Attribution and dispositions are NOT — the inventory is
    derived data and must never overwrite a decision. The ONE exception is a deferral,
    and it is not the inventory overwriting anything: `defer` means "look at it next run",
    and the start of a run is the only place that can be. See the reopen below.

    A CRN in the ledger but not the inventory is marked vanished and held until a
    later calendar day before being closed as `deleted`. The search index lags tens
    of minutes to hours, so an absence within the same day proves nothing.

    Absence is only evidence if the inventory is complete, and it is not always. So a
    run whose row count has collapsed against the previous run raises InventoryTruncated
    and writes nothing — see MAX_SHRINK. Pass allow_shrink=True when the deletion is
    real; that is a deliberate human act, not a default.
    """
    rows = list(rows)
    res = led["resources"]

    # Before anything is mutated: is this inventory believable at all?
    prev = led["runs"][-1]["seen"] if led["runs"] else 0
    now = len({row["crn"] for row in rows})
    if (not allow_shrink and prev - now > MIN_SHRINK
            and now < prev * (1 - MAX_SHRINK)):
        raise InventoryTruncated(
            f"this inventory has {now} resources for this account; the previous run saw "
            f"{prev}. A drop of more than {int(MAX_SHRINK * 100)}% is far more likely a "
            f"truncated inventory than a day's deletions, and reconciling it would mark "
            f"{prev - now} live resources vanished and then deleted. Rebuild the "
            f"inventory and re-run. If this deletion is real, re-run with --allow-shrink.")

    seen, new, reopened = set(), 0, 0

    for row in rows:
        crn = row["crn"]
        seen.add(crn)
        e = res.get(crn)
        if e is None:
            res[crn] = e = blank_entry(row, today)
            new += 1
        else:
            refresh_facts(e, row)
            e["vanished_at"] = None          # it is here; it never left
            if e["disposition"] == "deleted":
                # It came back: reopen, do not guess. Through record(), because a
                # resurrection is a state change nothing else can reconstruct — and
                # because without it the history would show a deletion that never ended.
                record(e, "disposition", "open", today,
                       "present in this run's inventory after being closed as deleted")
            elif e["disposition"] == "deferred" and deferred_at(e) != today:
                # `defer` means "look at it NEXT RUN", and this is the next run. The walk
                # stops offering a deferral for the rest of the session it was given in;
                # the start of a run is the boundary where it comes back, or "next run"
                # would mean nothing and the resource would sit deferred for ever.
                #
                # `!= today`, exactly like the vanished handling below and for the same
                # reason: a second `session start` on the same calendar day must not undo
                # the answer the human gave an hour ago. Through record(), because a
                # resource becoming answerable again is a real state change and the
                # history is the only place that can ever say it happened.
                reopened += 1
                record(e, "disposition", "open", today,
                       f"deferred on {deferred_at(e) or 'an earlier run'}; reopened at "
                       f"the start of this run, which is the 'next run' defer meant")
        e["last_seen"] = today

    vanished = deleted = 0
    for crn, e in res.items():
        if crn in seen or e["disposition"] == "deleted":
            continue
        if e["vanished_at"] is None:
            e["vanished_at"] = today
            vanished += 1
        elif e["vanished_at"] != today:
            # Through record(). This is real history: after this line the resource is
            # gone from the cloud and gone from the inventory, so nothing outside this
            # file can ever say it existed, when it left, or why the ledger believes so.
            record(e, "disposition", "deleted", today,
                   f"absent from the inventory on {e['vanished_at']} and again on {today}")
            deleted += 1

    counts = {"seen": len(seen), "new": new, "vanished": vanished, "deleted": deleted,
              "reopened": reopened}
    led["runs"].append(dict(counts, at=today))
    return counts


def seed_attribution(entry: dict, owner_tag, project_tag, users: dict,
                     orgs: dict, today: str, iam_id) -> None:
    """Turn the inventory's tag columns into ledger attributions, with honest confidence.

    A STATED value is never overwritten. That is the whole reason the ledger exists:
    a human's answer must survive a refresh, and the cloud has no field to put it in.

    THE ONE PLACE THAT WRITES `owner` AND `project` WITHOUT record(), deliberately.
    Seeding is not history. It re-derives both fields from the inventory on every single
    run, so routing it through record() would append roughly one entry per resource per
    run — thousands of machine entries burying the handful of human answers `history`
    exists to protect, and no reader could tell the two apart. reconcile's `deleted` is
    the opposite case and IS recorded: nothing outside this file can reconstruct it.
    Re-derivation is reconstructible by definition; that is the test.

    The owner comparison goes through awl.owner_mismatch() and nowhere else. Team tags
    are deliberate; a naive comparison once reported 422 wrong tags against a real 127.

    `iam_id` is the RAW created_by IBM recorded and is the only value that may be looked
    up in `users`. It is a required argument, not read off the entry, so that a caller
    cannot reach the comparison without having decided what to compare. The entry's own
    `created_by` is a resolved display name and is used for MESSAGES only — looking
    THAT up in `users` missed every time, made both VERIFIED branches dead code, and
    left owner_mismatch() unexercised against real data for a whole branch.

    The inventory's " (recorded)" display marker is stripped here before anything
    compares or stores the value, and what it meant is written into `source`. See
    RECORDED_MARKER for why the strip lives at this seam and not upstream.
    """
    iam = iam_id or ""                          # machine identity: lookups only
    cb = entry.get("created_by") or ""          # human label: messages only
    said = cb or iam or "(none recorded)"       # what to call the creator in a message

    # The display marker comes off before anything compares, counts or stores the value.
    # What it told you moves into `source` — see RECORDED_MARKER.
    owner_tag, owner_recorded = strip_recorded(owner_tag)
    project_tag, project_recorded = strip_recorded(project_tag)

    owner_tag = None if (owner_tag or "").strip() in PLACEHOLDERS else owner_tag
    origin = ("recorded ownership overlay (data/current/untaggable-ownership.json) — "
              "this resource cannot hold a tag" if owner_recorded else "owner tag")

    if entry["owner"]["confidence"] != STATED:
        tags = [f"owner:{owner_tag}"] if owner_tag else []
        why = awl.owner_mismatch(tags, iam, users, orgs)
        if owner_tag and why is None and iam and users.get(iam):
            entry["owner"] = attribution(
                owner_tag, VERIFIED,
                f"{origin} agrees with created_by {said}", today)
        elif owner_tag:
            entry["owner"] = attribution(
                owner_tag, INHERITED,
                why or f"{origin}, not checked: created_by {said} does not resolve to a person in this account", today)
        elif iam.startswith("IBMid-") and users.get(iam):
            # awl.normalise_name, not a local .lower().replace(): this STORES the value
            # that owner_mismatch() later COMPARES. Two normalisers drift silently.
            entry["owner"] = attribution(
                awl.normalise_name(users[iam]), VERIFIED,
                f"created_by {said}", today)
        else:
            entry["owner"] = attribution(None, UNKNOWN, None, today)

    if entry["project"]["confidence"] != STATED:
        if project_tag and project_tag.strip() not in PLACEHOLDERS:
            # IBM records no project attribute for any resource, so an ordinary project
            # tag was typed by a person or guessed by a script and nothing says which.
            # The recorded overlay is the one case where the provenance IS known, so it
            # is named rather than shrugged at.
            entry["project"] = attribution(
                project_tag, INHERITED,
                "recorded project overlay (data/current/untaggable-ownership.json) — "
                "this resource cannot hold a tag" if project_recorded
                else "project tag, provenance unknown", today)
        else:
            entry["project"] = attribution(None, UNKNOWN, None, today)


def owner_settled(e: dict) -> bool:
    o = e["owner"]
    return (bool(o["value"])
            and o["value"] not in PLACEHOLDERS
            and o["confidence"] in (VERIFIED, STATED))


def project_settled(e: dict) -> bool:
    p = e["project"]
    return (bool(p["value"])
            and p["value"] not in PLACEHOLDERS
            and p["confidence"] in (VERIFIED, STATED))


def is_closed(e: dict) -> bool:
    """Closed = there is nothing left to ask about this resource.

    Computed every time, never stored. A stored flag would go stale the moment
    somebody retagged a resource in the console.
    """
    d = e["disposition"]
    if d in ("deleted", "blocked", "confirmed"):
        return True
    if d == "keep":
        # keep MEANS "belongs to a live project", so it is not keep until the
        # project is actually settled.
        return owner_settled(e) and project_settled(e)
    return False


def deferred_at(e: dict):
    """The day this resource was last deferred, or None if that cannot be told.

    Read out of `history`, which is where record() already wrote it. A `deferred_at`
    field beside it would be a second copy of a fact the entry already holds, and the two
    would disagree the first time one was written without the other — the same defect as
    the v1 parked list. History is append-only, so reading it backwards is exact.

    None when the most recent disposition change was not a deferral (so whatever set
    `deferred` did not go through record(), e.g. a hand-built fixture or a pre-v2 file).
    reconcile() treats None as "an earlier run", which reopens it: the walk asking a
    question again is recoverable, a resource stuck deferred forever with nothing ever
    asking again is not.
    """
    for h in reversed(e.get("history") or []):
        if h.get("field") == "disposition":
            return h.get("at") if h.get("to") == "deferred" else None
    return None


def is_parked(e: dict) -> bool:
    """Set aside during the walk, with a note saying why.

    NOT the same as closed, and deliberately not folded into is_closed(): closed means
    somebody decided, parked means somebody decided not to decide THIS one now. Counting
    a park as a closure would let the account report itself finished on the strength of
    the questions nobody answered.
    """
    return bool(e.get("parked_at"))


def needs_answer(e: dict) -> bool:
    """Is this resource still waiting for a human to say something about it?

    THE ONE PREDICATE THE WALK IS BUILT ON — `next`, `is_done()` and `remaining()` all
    read it, so they cannot disagree about whether there is work left. Three things end
    the wait, and each is a decision somebody made:
      * closed   — answered, and the answer settles it.
      * parked   — deliberately set aside, with a note and a date.
      * deferred — a human said "look at it NEXT RUN", recorded through record() with who
        and when. It is an ANSWER, so it stops being offered for the rest of this session
        and comes back at the start of the next run, where reconcile() reopens it. A walk
        that cannot finish while anything is deferred is a walk that never finishes; a
        walk that keeps re-offering a deferral has not accepted the answer it was given.
    `open` is the opposite of all three: nobody has said anything, so it always blocks.
    """
    return not (is_closed(e) or is_parked(e) or e["disposition"] == "deferred")


def live(led: dict) -> dict:
    return {c: e for c, e in led["resources"].items()
            if e["disposition"] != "deleted"}


def counts(led: dict) -> dict:
    ls = live(led)
    projects = {e["project"]["value"] for e in ls.values() if project_settled(e)}
    unresolved = {e["project"]["value"] for e in ls.values()
                  if e["project"]["value"] and not project_settled(e)}
    return {
        "resources": len(ls),
        "groups": len({e["resource_group"] for e in ls.values() if e["resource_group"]}),
        # A placeholder is not an owner. Counting "-" as one made account 1 report 7
        # owners when it knew of 6, and the header is what a human reads as progress.
        "owners": len({e["owner"]["value"] for e in ls.values()
                       if e["owner"]["value"] and e["owner"]["value"] not in PLACEHOLDERS}),
        "projects": len(projects),
        "unresolved_projects": len(unresolved),
        "no_project": sum(1 for e in ls.values() if not e["project"]["value"]),
        "closed": sum(1 for e in ls.values() if is_closed(e)),
        "blocked": sum(1 for e in ls.values() if e["disposition"] == "blocked"),
        "awaiting": sum(1 for e in ls.values() if e["disposition"] == "confirm-with"),
        "walked": sum(1 for e in ls.values() if e["walked_at"]),
        # Counted from the entries. There is no ledger-level parked list any more, and a
        # count taken from a second copy is the first thing to disagree with the truth.
        "parked": sum(1 for e in ls.values() if e.get("parked_at")),
        "new": led["runs"][-1]["new"] if led["runs"] else 0,
        "vanished": sum(1 for e in ls.values() if e["vanished_at"]),
    }


def render_status(led: dict) -> str:
    c = counts(led)
    n = len(notes(led))
    # An observation attached to no resource has no entry to surface it, so the header is
    # where it becomes visible. Stored and never shown is the same as lost.
    tail = ("" if not n else
            f"\n{n} observation{'' if n == 1 else 's'} attached to no resource — read "
            f"them with `remaining`")
    return _status_body(led, c) + tail


def _status_body(led: dict, c: dict) -> str:
    return (
        f"ACCOUNT {led['label']} · {c['resources']} resources · {c['groups']} groups · "
        f"{c['owners']} owners\n"
        f"{c['projects']} projects · {c['unresolved_projects']} unresolved · "
        f"{c['no_project']} resources with no project\n"
        f"CLOSED {c['closed']}/{c['resources']}   ·   awaiting sign-off {c['awaiting']}   ·   "
        f"blocked {c['blocked']}   ·   parked {c['parked']}\n"
        # "held one run" was wrong and invited a wasted afternoon: the hold is on the
        # CALENDAR DAY, so re-running the same day never closes anything.
        f"new since last run {c['new']}   ·   vanished, held until a later day {c['vanished']}"
    )


# ---------------------------------------------------------------------------
# THE WALK — one resource group at a time.
#
# The complaint this answers: the old output was a 267-line essay with the actionable
# items spread across six sections, and nothing persisted between runs. `next` emits ONE
# resource group. Everything below exists to decide which one, and what the block
# about it may contain.
# ---------------------------------------------------------------------------

# How many disagreeing resources the block names before it stops and counts the rest.
#
# The remainder is COUNTED, never dropped. A truncated list that does not say it was
# truncated is how a resource quietly stops being asked about with nobody having decided
# it — the same failure as the essay, in less space.
LIST_CAP = 12


def attr_value(entry: dict, field: str):
    """What a resource CARRIES in `owner` or `project`, with placeholders read as absence.

    The walk groups by this, so it has to agree with owner_settled/project_settled about
    what counts as a value at all: "-" is the inventory's absent marker and is truthy, and
    offering it as a resource group's majority owner would ask a human to confirm nothing.

    Confidence is deliberately NOT considered here, and that is the difference from
    owner_settled(). Settledness answers "is this decided"; this answers "what does it say
    on the tin". The block's whole job is to show the human what the resources carry and
    ask whether it is right, so an INHERITED tag must still group.
    """
    v = (entry.get(field) or {}).get("value")
    if not isinstance(v, str) or v.strip() in PLACEHOLDERS:
        return None
    return v


def _tally(values) -> list:
    """[(value, count)] — most first, ties by name, absence last.

    Absence sorts last among equals so a resource group where half the resources carry
    an owner and half carry nothing offers the owner as the majority, not the hole.
    """
    seen = {}
    for v in values:
        seen[v] = seen.get(v, 0) + 1
    return sorted(seen.items(), key=lambda kv: (-kv[1], kv[0] is None, kv[0] or ""))


def _summarise(name: str, items: list) -> dict:
    """One resource group, from its live entries as (crn, entry) pairs.

    THE COUNTS DESCRIBE TWO DIFFERENT POPULATIONS, on purpose:
      * `total` and `closed` are over every live resource in the resource group,
        because that is how big it really is and a human needs to see it.
      * `owners`, `projects`, the majority and both name lists are over the OPEN ones
        only. The block is a question, and a question about resources that are already
        answered is noise that moves the majority away from the work left to do.

    OPEN MEANS needs_answer() AND NOTHING ELSE. That identity is the whole point: `next`,
    `is_done()` and `remaining()` all read the one predicate, so they agree by
    construction rather than by three functions being kept in step by hand. They did not,
    once: a deferred resource made is_done() true while next_group() went on handing
    back its resource group, so the walk declared itself finished and offered work in
    the same breath. Two homes for one fact, which is the failure v2 exists to have removed.

    So neither a parked nor a deferred resource is open. Both have been ANSWERED — one
    "not this, it is off-scope", the other "not now" — and re-offering an answer inside
    the same session is the same as not having accepted it. A deferral comes back at the
    START OF THE NEXT RUN, where reconcile() reopens it. That is what "next run" means.

    The four buckets are DISJOINT and sum to `total`, unlike remaining()'s counts, which
    are independent predicates. This one is arithmetic a human reads off a block and
    checks; overlapping numbers there look like a fault in the tool.
    """
    closed = [ce for ce in items if is_closed(ce[1])]
    rest = [ce for ce in items if not is_closed(ce[1])]
    parked = [ce for ce in rest if is_parked(ce[1])]
    deferred = [ce for ce in rest
                if not is_parked(ce[1]) and ce[1]["disposition"] == "deferred"]
    opens = [ce for ce in items if needs_answer(ce[1])]

    owners = _tally(attr_value(e, "owner") for _, e in opens)
    projects = _tally(attr_value(e, "project") for _, e in opens)
    majority_owner = owners[0][0] if owners else None
    majority_project = projects[0][0] if projects else None

    # Named in a fixed order so two runs over the same ledger ask in the same sequence.
    # By name first because that is what the human reads; the CRN breaks the tie, because
    # two resources may share a name and a list that reorders itself is a list whose
    # numbering cannot be answered against.
    agreeing, disagreeing = [], []
    for crn, e in sorted(opens, key=lambda ce: (ce[1].get("name") or "", ce[0])):
        agrees = (attr_value(e, "owner") == majority_owner
                  and attr_value(e, "project") == majority_project)
        (agreeing if agrees else disagreeing).append(crn)

    return {
        "name": name,
        "total": len(items),
        "closed": len(closed),
        # Carried so the block can say where the difference between `total` and
        # `closed + open` went. Arithmetic a human cannot check reads as a bug.
        "parked": len(parked),
        "deferred": len(deferred),
        # By construction the two lists partition the open resources. Counted from them
        # rather than from len(opens) so the number and the lists cannot disagree.
        "open": len(agreeing) + len(disagreeing),
        "owners": owners,
        "projects": projects,
        "majority_owner": majority_owner,
        "majority_project": majority_project,
        "owner_count": dict(owners).get(majority_owner, 0),
        "project_count": dict(projects).get(majority_project, 0),
        # The set a group-wide answer may cover, and the set it may never touch.
        # Held as data rather than re-derived by the caller: Task 2's guardrail is only
        # as good as the two agreeing on who is in which list.
        "agreeing": agreeing,
        "disagreeing": disagreeing,
    }


def resource_groups(led: dict) -> list:
    """Every resource group in the ledger, in the order the walk visits them.

    OVER live() — never led["resources"]. A deleted resource is gone from the cloud, and
    putting it back in front of a human is asking a question about something that cannot
    be answered, in the one place where the human's attention is the scarce resource.

    THE ORDER: most open first, ties by name, and UNASSIGNED always last.

    Most-open-first front-loads the answers that close the most, so the walk gets shorter
    fastest. Ties by name so the order is a property of the ledger's contents and not of
    the order a dict happened to be built in — two runs over the same ledger must ask the
    same question in the same sequence, or a half-finished walk cannot be resumed.

    UNASSIGNED is last even when it holds the most open resources, which is the one rule
    that looks like a mistake from the outside. It is last because it is not a resource
    group: it is the pile of resources whose group could not be determined, so it is the
    least answerable group in the account, and opening the walk on it spends the human's
    first and best attention on the questions least likely to have an answer.
    """
    by_name = {}
    for crn, e in live(led).items():
        by_name.setdefault(resource_group_of(e), []).append((crn, e))
    out = [_summarise(name, items) for name, items in by_name.items()]
    out.sort(key=lambda c: (c["name"] == UNASSIGNED, -c["open"], c["name"]))
    return out


def next_group(led: dict):
    """The one resource group to ask about now, or None when the walk is done.

    A resource group whose resources are all closed is skipped rather than re-offered:
    it has already been answered, and re-asking is how a walk stops terminating.
    """
    for c in resource_groups(led):
        if c["open"]:
            return c
    return None


# ---------------------------------------------------------------------------
# WHAT IS ALREADY KNOWN — the repo's own writing, put in front of the question.
#
# The incident: the walk's first block asked who owns the 41 `owner:automation` resources
# in account 1's `Default` resource group. README.md:360 already said "The 41 Schematics
# rows are 38 orphaned records + 3 live environments, and the 38 are undeletable". The
# human had written it down and was asked anyway.
#
# THE HONESTY RULE, and the reason this is a loader rather than a json.load(): **which**
# 38 of the 41 are orphaned is recorded NOWHERE. The ledger holds 41 rows of type
# `environment` and nothing distinguishes them. Seeding a disposition from that fact would
# invent an attribution for 38 unidentified resources.
#
# So: A FACT MAY ONLY SETTLE A DISPOSITION WHEN IT NAMES, BY CRN, THE RESOURCES IT
# SETTLES. A fact that matches a whole CLASS is context shown beside the question and
# nothing more, and check_fact() REFUSES one that carries `settles`.
#
# That refusal is the point of the whole feature. A file called "things we already know"
# is exactly where a plausible-sounding claim gets laundered into a settled fact, and a
# citable source plus this guard are what keep it a record rather than a wishlist.
# ---------------------------------------------------------------------------

# How a fact selects resources. `crns` is the only SPECIFIC one — it names them. The other
# three select a CLASS: every resource that happens to be of that service, type or
# resource group, including ones the source never looked at.
CLASS_MATCH = ("service", "type", "resource_group")
MATCH_KEYS = CLASS_MATCH + ("crns",)

# Everything a fact may say. A closed set, checked on the way in: a key this code does not
# read is a claim somebody wrote down believing it had an effect.
FACT_KEYS = ("match", "fact", "source", "settles")
SETTLES_KEYS = ("disposition", "reason")

# Where the file explains itself. untaggable-ownership.json is the model: a hand-edited
# file whose first key tells the next editor what it is for. A bare JSON list has nowhere
# to put that, which is why the loader refuses one — the rule above has to be legible in
# the file, not only in this module.
FACTS_ENTRIES = "entries"
FACTS_WHY = "_why"

# A fact is somebody's answer written into a document. STATED is exactly that: settled
# enough to stop the question being re-asked, never enough to act on destructively.
# VERIFIED is unreachable from here on purpose — it means "read from an authoritative API
# THIS SESSION", and `Claim.is_safe_to_act_on` is VERIFIED-only, so a document that could
# mint VERIFIED would make a written-down claim deletable.
FACT_CONFIDENCE = STATED

# A fact may not settle these. `deleted` because nothing in the walk deletes anything, and
# `open` because settling something as unanswered settles nothing while writing a history
# entry that says a decision was made.
UNSETTLEABLE = ("deleted", "open")


class FactError(Exception):
    """A known-facts file exists but must not be used.

    Deliberately NOT a LedgerError: the two are caught in different places and mean
    different things. A LedgerError is "the file holding the human answers is unsafe to
    write". This is "the file of things we already know says something it is not allowed
    to say", and it must reach the person editing that file with its own message.
    """


def _text(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def check_fact(fact, where: str) -> None:
    """Refuse a fact this code cannot honestly apply. Raises FactError.

    Every refusal names `where` — the file and which entry — because this file is edited
    by hand and a message that does not say which of six entries is wrong is a message
    that gets fixed by deleting the guard.
    """
    if not isinstance(fact, dict):
        raise FactError(f"{where} is {type(fact).__name__}, not an object with "
                        f"{list(FACT_KEYS)}.")
    unknown = sorted(k for k in fact if k not in FACT_KEYS)
    if unknown:
        raise FactError(
            f"{where} has key(s) {unknown}, and this code reads only {list(FACT_KEYS)}. "
            f"Refusing rather than ignoring them: a key nothing reads is a claim somebody "
            f"wrote down believing it had an effect.")
    if not _text(fact.get("source")):
        raise FactError(
            f"{where} has no `source`. A fact with nowhere to check it is a guess, and "
            f"this file is exactly where a guess gets laundered into something settled. "
            f"Cite the file and line that establishes it, e.g. \"README.md:360\".")
    src = fact["source"]
    if not _text(fact.get("fact")):
        raise FactError(f"{where} ({src}) has no `fact` text. Say in plain words what is "
                        f"established — the block prints this to a human.")
    match = fact.get("match")
    if not isinstance(match, dict) or not match:
        raise FactError(
            f"{where} ({src}) has no `match`, so it selects every resource in the "
            f"account. Name what it is about: any of {list(MATCH_KEYS)}.")
    bad = sorted(k for k in match if k not in MATCH_KEYS)
    if bad:
        raise FactError(
            f"{where} ({src}) matches on {bad}, which nothing here can match on. A match "
            f"key this code does not read selects NOTHING, and a fact that silently "
            f"applies to nothing is worse than no fact. Use {list(MATCH_KEYS)}.")
    for k in CLASS_MATCH:
        if k in match and not _text(match[k]):
            raise FactError(f"{where} ({src}) matches {k}={match[k]!r}, which is not a "
                            f"value any resource carries.")
    if "crns" in match:
        crns = match["crns"]
        if not isinstance(crns, list) or not crns or not all(_text(c) for c in crns):
            raise FactError(
                f"{where} ({src}) has a `crns` match that is not a non-empty list of "
                f"CRNs. This is the one match that names specific resources, so it is "
                f"the one that must be exact.")

    if "settles" not in fact:
        return

    # ---- THE HONESTY RULE ----
    wide = sorted(k for k in CLASS_MATCH if k in match)
    if wide or "crns" not in match:
        raise FactError(
            f"{where} ({src}) matches a whole class ({wide or 'nothing specific'}) and "
            f"also carries `settles`, which is refused.\n\n"
            f"A class match selects EVERY resource of that kind, including the ones the "
            f"source never looked at, so settling a disposition from it writes onto all "
            f"of them something the source establishes about only some. That is the exact "
            f"case this guard exists for: README.md:360 says 38 of account 1's 41 "
            f"Schematics rows are orphaned, and NOTHING anywhere records WHICH 38 — "
            f"settling from it would invent an attribution for 38 unidentified "
            f"resources.\n\n"
            f"A fact may only settle what it NAMES. Either give `match` an explicit "
            f"`crns` list and nothing else, or drop `settles` and let the fact stand as "
            f"context beside the question, which is where a class-wide fact belongs.")

    settles = fact["settles"]
    if not isinstance(settles, dict):
        raise FactError(f"{where} ({src}) has a `settles` that is not an object with "
                        f"{list(SETTLES_KEYS)}.")
    unknown = sorted(k for k in settles if k not in SETTLES_KEYS)
    if unknown:
        raise FactError(f"{where} ({src}) has `settles` key(s) {unknown}; it carries "
                        f"{list(SETTLES_KEYS)} and nothing else.")
    disposition = settles.get("disposition")
    if disposition not in DISPOSITIONS:
        raise FactError(
            f"{where} ({src}) settles disposition {disposition!r}, which is not one of "
            f"{list(DISPOSITIONS)}.")
    if disposition in UNSETTLEABLE:
        raise FactError(
            f"{where} ({src}) settles {disposition!r}. `deleted` is reachable only from "
            f"reconcile, because nothing in the walk deletes anything; `open` settles "
            f"nothing while writing a history entry that says a decision was made.")
    if not _text(settles.get("reason")):
        raise FactError(
            f"{where} ({src}) settles {disposition!r} with no `reason`. The reason is "
            f"what the ledger's history and `asks` print to a human; a disposition with "
            f"no why cannot be argued with or undone.")


def load_facts(path: str) -> list:
    """The facts written down about this estate, checked. Returns [] when there is none.

    An ABSENT file is legitimately no facts — an estate nobody has written anything down
    about is the normal starting state — so this returns [] rather than raising. That is
    the opposite of load(), and deliberately: a missing ledger means human answers have
    vanished, a missing facts file means nobody has typed any yet.

    Everything the file DOES say is checked here, at the single point it enters the
    program, so no caller can hold a fact that check_fact() would have refused.
    """
    if not os.path.isfile(path):
        return []
    with open(path) as fh:
        try:
            doc = json.load(fh)
        except ValueError as e:
            raise FactError(f"{path} is not valid JSON ({e}).") from e
    if not isinstance(doc, dict) or FACTS_ENTRIES not in doc:
        raise FactError(
            f"{path} must be an object with an {FACTS_ENTRIES!r} list, not a bare "
            f"{type(doc).__name__}. The object is where {FACTS_WHY!r} lives, and this "
            f"file has to explain to the next person editing it that a fact matching a "
            f"whole class may never settle a disposition — see "
            f"data/current/untaggable-ownership.json for the same shape.")
    entries = doc[FACTS_ENTRIES]
    if not isinstance(entries, list):
        raise FactError(f"{path}: {FACTS_ENTRIES!r} is "
                        f"{type(entries).__name__}, not a list.")
    for i, fact in enumerate(entries):
        check_fact(fact, f"{os.path.basename(path)} {FACTS_ENTRIES}[{i}]")
    return entries


def facts_for(facts, entry: dict, crn: str | None = None) -> list:
    """Every fact that applies to ONE resource, in the order the file lists them.

    `crn` is a separate argument because a ledger entry does not carry its own CRN — the
    CRN is the key it is stored under — and `crns` is the only match that names specific
    resources. Without it a CRN-matched fact simply does not apply, which is the safe
    direction: a fact is never shown against a resource that cannot be shown to be one it
    names.

    Keys within one `match` are ANDed. `resource_group` is compared against
    resource_group_of(), not the raw field, so the walk and the facts agree about where a
    resource with no group lives — otherwise a fact about `unassigned` would match nothing
    while the walk showed a resource group full of them.
    """
    out = []
    for f in facts:
        match = f["match"]
        if "crns" in match and (crn is None or crn not in match["crns"]):
            continue
        if any(entry.get(k) != match[k] for k in ("service", "type") if k in match):
            continue
        if "resource_group" in match and resource_group_of(entry) != match["resource_group"]:
            continue
        out.append(f)
    return out


def answered_by_a_human(entry: dict) -> bool:
    """Has a person already decided this one?

    A fact must not overwrite one. The documents are notes towards the human's answer, not
    an authority over it, and a file of prose that silently overturns something somebody
    said is the worst thing this feature could do — the answer exists in no other file.

    Parked counts as answered. "Not this, it is off-scope" is a decision, and re-settling
    a parked resource from a document is the same as not having accepted it.
    """
    if entry.get("disposition") != "open":
        return True
    if is_parked(entry):
        return True
    return any((entry.get(f) or {}).get("confidence") == STATED
               for f in ("owner", "project"))


def fact_note(fact: dict) -> str:
    """What goes in the ledger's history when a fact settles something.

    Names the confidence level and the source, in that order, so a later reader of the
    history can see BOTH that this was a document rather than an API read AND which line
    of which document to go and check.
    """
    return f"{FACT_CONFIDENCE} from {fact['source']}: {fact['settles']['reason']}"


def apply_facts(led: dict, facts, at: str) -> list:
    """Settle the resources that facts NAME. Returns the CRNs changed.

    Only a fact carrying `settles` does anything here, and check_fact() has already made
    sure that means a fact matching an explicit `crns` list. Everything else in the file is
    context for the block to print.

    Idempotent by construction rather than by a flag: the first pass leaves the resource
    with a disposition that is no longer `open`, which answered_by_a_human() then reads as
    answered. A fact re-settling the same resource every run would fill `history` with
    machine entries and bury the handful of human answers it exists to protect.
    """
    changed = []
    for crn, e in live(led).items():
        settling = [f for f in facts_for(facts, e, crn) if f.get("settles")]
        if not settling:
            continue
        if len(settling) > 1:
            raise FactError(
                f"{[f['source'] for f in settling]} each settle {crn} with a different "
                f"disposition, and a resource has one. Refusing rather than letting the "
                f"first one win quietly — two documents disagreeing about a resource is "
                f"something a human has to resolve, not something to pick from.")
        if answered_by_a_human(e):
            continue
        f = settling[0]
        record(e, "disposition", f["settles"]["disposition"], at, fact_note(f))
        if f["settles"]["disposition"] == "blocked":
            e["blocked_reason"] = f["settles"]["reason"]
        changed.append(crn)
    return changed


def group_facts(led: dict, group: dict, facts) -> list:
    """[(fact, [crns it covers])] for one resource group, file order.

    Over every LIVE resource in the group, not just the open ones: a fact about resources
    that are already answered is still true, and the count printed beside it has to
    describe the resource group the human is looking at.
    """
    here = [(crn, e) for crn, e in live(led).items()
            if resource_group_of(e) == group["name"]]
    out = []
    for f in facts:
        covers = [crn for crn, e in here if facts_for([f], e, crn)]
        if covers:
            out.append((f, covers))
    return out


def _label(value) -> str:
    """How an absent owner or project is written in the block. Never blank: a gap in a
    column reads as a rendering fault, and "(none)" is the answer being asked about."""
    return value if value else "(none)"


def _fit(text, width: int) -> str:
    text = text or "(unnamed)"
    return text if len(text) <= width else text[:width - 3] + "..."


KNOWN_HEADING = "WHAT IS ALREADY KNOWN"


def render_facts(led: dict, group: dict, facts) -> list:
    """The `WHAT IS ALREADY KNOWN` lines, or nothing at all.

    Nothing at all when no fact touches this resource group: an empty heading is a screen
    line spent saying nothing, in the one output whose whole complaint was that it was a
    267-line essay.

    Each fact prints WITH its source and WITH how many of the resources here it covers.
    Both matter. Without the source it is an assertion by the tool; without the count, a
    fact about 2 of 41 rows reads as a fact about all 41 — the same laundering the loader
    refuses, done in the renderer instead.
    """
    applying = group_facts(led, group, facts or ())
    if not applying:
        return []
    out = ["", KNOWN_HEADING]
    for f, covers in applying:
        out.append(textwrap.fill(f["fact"], width=88,
                                 initial_indent="  · ", subsequent_indent="    "))
        out.append(f"    {f['source']} · applies to {len(covers)} of the "
                   f"{group['total']} here")
    return out


def render_resource_group(led: dict, group: dict, facts=()) -> str:
    """The block a human reads and answers. One resource group, one screen.

    It states the group's size and how much of it is already closed, what the majority
    of the resources still open carry, how many carry exactly that, and then names every
    resource that carries something else — because those are the ones a single answer must
    never cover, and a resource nobody can see is a resource nobody answers.

    Reads the entries out of `led` rather than carrying names in the summary dict: the
    ledger is where a resource's name lives, and a copy in the summary would be a second
    home for it. Reads only — walking a resource group writes nothing, least of all
    resource_group_of()'s answer back into `resource_group`.
    """
    res = led["resources"]
    n_open, n_dis = group["open"], len(group["disagreeing"])
    n_agree = len(group["agreeing"])
    mo, mp = _label(group["majority_owner"]), _label(group["majority_project"])

    size = (f"{group['total']} resources · {group['closed']} already closed · "
            f"{n_open} still to answer")
    # Named rather than left as the gap between the numbers: these are resources a human
    # took out of the walk, and it should be visible that they did. The four numbers add
    # up to the total, so the line can be checked by reading it.
    if group.get("parked"):
        size += f" · {group['parked']} parked"
    if group.get("deferred"):
        size += f" · {group['deferred']} deferred to the next run"
    out = [f"RESOURCE GROUP  {group['name']}", size, ""]

    if n_agree:
        out.append(f"Most carry owner={mo} ({group['owner_count']} of {n_open}) "
                   f"and project={mp} ({group['project_count']} of {n_open}).")
        out.append(f"{n_agree} of the {n_open} carry both, so one answer covers "
                   f"all {n_agree}.")
    else:
        out.append(f"No two of the {n_open} carry the same owner and project, so there "
                   f"is no single answer to give here.")

    if n_dis:
        shown = group["disagreeing"][:LIST_CAP]
        out += ["", f"{n_dis} carry something else and are answered one at a time:"]
        for i, crn in enumerate(shown, 1):
            e = res[crn]
            # Name AND region. Names are not unique — account 1 holds five Container
            # Registry instances, one per region — and five identical rows are one
            # question asked five times, not five questions a human can answer.
            # `service` is deliberately not shown: for VMware resources it is a service-id
            # GUID, which tells a reader nothing and costs the width region needs.
            out.append(f"{i:>4}  {_fit(e.get('name'), 28):<28} "
                       f"{_fit(e.get('region'), 9):<9} "
                       f"owner={_fit(_label(attr_value(e, 'owner')), 18):<19}"
                       f"project={_label(attr_value(e, 'project'))}")
        if n_dis > len(shown):
            out.append(f"      ... and {n_dis - len(shown)} more not shown "
                       f"({n_dis} disagree in total)")

    # ABOVE the question, never below it. Shown after, it is a footnote nobody reads back
    # up to; shown before, it is the context the person answers with. This block exists
    # because the walk asked who owned 41 Schematics rows that README.md:360 had already
    # described in writing.
    out += render_facts(led, group, facts)

    if n_agree:
        question = (f"QUESTION  For the {n_agree} resources in {group['name']} "
                    f"carrying owner={mo} and project={mp} — who owns them, which live "
                    f"project are they for, and should they be kept, queued for their "
                    f"owner's sign-off, or blocked?")
        if n_dis:
            question += f" Then answer the {n_dis} listed above, one at a time."
    else:
        question = (f"QUESTION  {group['name']} has no majority to answer in one go. "
                    f"Answer the {n_dis} listed above, one at a time.")
    out += ["", textwrap.fill(question, width=88, subsequent_indent=" " * 10)]
    return "\n".join(out)


# ---------------------------------------------------------------------------
# `set` — the human's answer, and the wall around it.
#
# THE WALL IS THE POINT. This walk is driven by an agent talking to a human, so the
# agent's discretion is the weak link: the account 2 review recorded four tooling defects
# and noted that "every one of them pulled in something outside the thing being reviewed".
# `set` acting only inside `led["current_group"]` is what turns that from a habit to
# be discouraged into something that cannot happen. Every guard below RAISES. None of them
# warns, and none of them skips the offending resource and carries on with the rest —
# a set that half-happened is an answer nobody gave.
# ---------------------------------------------------------------------------


class OutOfScope(Exception):
    """`set` was pointed at something outside the resource group the walk is in.

    Deliberately NOT a subclass of LedgerError: a caller wrapping `load()` in
    `except LedgerError` must not accidentally swallow this. Wandering out of the
    resource group is the failure this whole stage exists to prevent, and it has to be loud.
    """


# The target that means "everything in this resource group that agrees with the majority".
ALL = "all"

# Everything `set` accepts. A CLOSED SET, checked on the way in: a verb that is silently
# ignored is an answer the human believes they gave and nobody recorded.
VERBS = ("owner", "project", "keep", "confirm_with", "confirmed", "blocked", "defer")

# The verbs that land on a disposition, and what each one lands on.
#
# `deleted` is deliberately NOT reachable from here. Nothing in the walk deletes anything;
# `plan` emits a list and applying it is a separate, later decision by a human.
DISPOSITION_VERBS = {"keep": "keep", "confirm_with": "confirm-with",
                     "confirmed": "confirmed", "blocked": "blocked",
                     "defer": "deferred"}


def open_group(led: dict, name: str | None = None):
    """Put one resource group in scope and return it, or None when the walk is done.

    THE ONLY THING THAT WRITES `current_group`, so there is exactly one answer to
    "what may `set` touch right now". `next` calls this; `set` reads what it wrote.

    When the walk is finished this stores None rather than leaving the last resource
    group in scope. A finished walk with something still in scope is a `set` that can
    still land on a resource nobody is being asked about.
    """
    if name is None:
        c = next_group(led)
    else:
        c = next((x for x in resource_groups(led) if x["name"] == name), None)
        if c is None:
            raise OutOfScope(
                f"this ledger has no resource group named {name!r}. The walk can only "
                f"open a group that holds live resources; run `next` to be given one.")
    led["current_group"] = c["name"] if c else None
    return c


def current_group(led: dict) -> dict:
    """The resource group `set` is allowed to act inside. Raises when there is not one.

    Recomputed from the ledger on every call rather than cached on the ledger. The
    membership question `set` asks is "does this resource agree with the majority NOW",
    and a snapshot taken when the block was rendered would answer it as of some earlier
    moment — which is precisely how a resource that has since been answered gets answered
    again by a group-wide set.
    """
    name = led.get("current_group")
    if not name:
        raise OutOfScope(
            "no resource group is open, so there is nothing `set` may act on — with "
            "nothing in scope, everything is out of scope. Run `next` first: it chooses "
            "the resource group, puts it in scope, and prints the block being answered.")
    for c in resource_groups(led):
        if c["name"] == name:
            return c
    raise OutOfScope(
        f"resource group {name!r} was in scope but no live resource is in it any more, so "
        f"there is nothing here to answer. Run `next` to be given the next resource group.")


def _answer(value, field: str) -> str:
    """A value a human gave, or a refusal. Never a placeholder.

    `owner_settled`, `project_settled`, `attr_value` and the block all read PLACEHOLDERS
    as absence. Storing one here as a STATED answer would be the one place in the file
    where absence counts as a decision — and `keep` would then close a resource on it.
    """
    if not isinstance(value, str) or not value.strip() or value.strip() in PLACEHOLDERS:
        raise ValueError(
            f"{field}={value!r} is not an answer. Everything else in this file reads "
            f"{sorted(PLACEHOLDERS)} and blanks as ABSENCE, so storing one as a human's "
            f"stated answer would let a resource close on a non-answer. Give a real "
            f"{field}, or leave the field unanswered.")
    return value.strip()


def _targets(led: dict, group: dict, crn_or_index) -> tuple:
    """Which resources this `set` may touch. Returns (crns, group_wide).

    Three ways to name a target, and every one of them is checked against the resource
    group in scope:
      * ALL (or None) — the group-wide answer. It resolves to the resource group's
        `agreeing` list and NOTHING else. The disagreeing resources are listed
        individually in the block precisely so they are answered individually, and this
        is the line that makes "never touches them" true rather than intended.
      * a number — the row the block printed, 1-based. Only rows the block actually
        printed can be named: it stops at LIST_CAP, so a higher number refers to a
        resource the human has not seen.
      * a CRN — anything live in this resource group, including something already
        answered, because correcting an answer is legitimate. Anything else raises.
    """
    res = led["resources"]

    if crn_or_index is None or crn_or_index == ALL:
        if not group["agreeing"]:
            raise ValueError(
                f"no two open resources in {group['name']} carry the same owner and "
                f"project, so a group-wide answer would cover nobody. Answer them "
                f"one at a time by number or CRN. (Refusing rather than returning "
                f"quietly: a silent no-op reads as an answer that was recorded.)")
        return list(group["agreeing"]), True

    if isinstance(crn_or_index, bool):
        raise ValueError(f"{crn_or_index!r} is not a resource to answer")
    if isinstance(crn_or_index, int) or (isinstance(crn_or_index, str)
                                         and crn_or_index.strip().isdigit()):
        i = int(crn_or_index)
        shown = group["disagreeing"][:LIST_CAP]
        if not 1 <= i <= len(shown):
            raise OutOfScope(
                f"the block for {group['name']} listed {len(shown)} resource(s) to "
                f"answer individually, numbered 1 to {len(shown)}, and there is no "
                f"{i}. "
                + (f"{len(group['disagreeing'])} disagree in total; the rest are not "
                   f"shown yet and cannot be answered by a number nobody has seen. "
                   if len(group["disagreeing"]) > len(shown) else "")
                + "Run `next` to re-read the block, or name the resource by CRN.")
        return [shown[i - 1]], False

    crn = crn_or_index
    e = res.get(crn)
    if e is None:
        raise OutOfScope(
            f"{crn!r} is not in this ledger, so it is in no resource group and the walk "
            f"cannot act on it. The walk is in {group['name']!r}.")
    if e["disposition"] == "deleted":
        raise OutOfScope(
            f"{crn!r} is closed as deleted — it is gone from the cloud and the walk "
            f"never offered it. Answering it would decide nothing.")
    here = resource_group_of(e)
    if here != group["name"]:
        raise OutOfScope(
            f"{crn!r} is in resource group {here!r} and the walk is in "
            f"{group['name']!r}. `set` acts only inside the resource group being "
            f"walked, so this is refused rather than done. Finish {group['name']!r}, or "
            f"`park` this one to come back to it — every defect in the last review came "
            f"from pulling in something outside the thing being reviewed.")
    return [crn], False


def set_disposition(led: dict, crn_or_index, who: str, at: str, **change) -> list:
    """Record a human's answer about one resource, or about a whole resource group.

    Returns the CRNs it changed. Raises rather than warning, and validates the WHOLE
    change against EVERY target before writing anything, so a refusal leaves the ledger
    exactly as it was. A half-applied answer is one nobody gave, and it is unreadable
    afterwards: the fields that landed look like a decision.

    Verbs: owner=, project=, keep=True, confirm_with=, confirmed=True, blocked=<reason>,
    defer=True. At most one of them may set a disposition.

    Everything a human says is STATED, with who and when. Never VERIFIED — only an API
    produces that, and `Claim.is_safe_to_act_on` stays VERIFIED-only on purpose, so
    settling an owner here makes the resource ASKABLE, never deletable.
    """
    unknown = sorted(k for k in change if k not in VERBS)
    if unknown:
        raise ValueError(
            f"`set` has no verb {unknown!r}. It takes {list(VERBS)} and nothing else — "
            f"an unrecognised verb is ignored silently otherwise, which records nothing "
            f"while the human believes they answered.")
    if not change:
        raise ValueError("`set` was given no answer to record. Name at least one of "
                         f"{list(VERBS)}.")
    if not (isinstance(who, str) and who.strip()):
        raise ValueError(
            "a human's answer is stored as STATED, which means WHO said it and WHEN. "
            "Without a name it is a guess wearing a confidence level. Pass who=.")
    if not (isinstance(at, str) and at.strip()):
        raise ValueError("pass at=<date>: a STATED answer records when it was given.")

    verbs = sorted(k for k in change if k in DISPOSITION_VERBS)
    if len(verbs) > 1:
        raise ValueError(
            f"{verbs} each set a different disposition and a resource has one. Refusing "
            f"rather than letting one of them win silently — say which you mean.")
    verb = verbs[0] if verbs else None
    disposition = DISPOSITION_VERBS[verb] if verb else None

    owner = _answer(change["owner"], "owner") if "owner" in change else None
    project = _answer(change["project"], "project") if "project" in change else None
    if verb == "confirm_with":
        confirm_with = _answer(change["confirm_with"], "confirm-with")
    else:
        confirm_with = None
    if verb == "blocked":
        reason = _answer(change["blocked"], "blocked")
    else:
        reason = None

    group = current_group(led)
    crns, wide = _targets(led, group, crn_or_index)
    res = led["resources"]

    # ---- validate every target before touching any of them ----
    for crn in crns:
        e = res[crn]
        if disposition == "keep":
            after = {"project": (attribution(project, STATED, who, at) if project
                                 else e["project"])}
            if not project_settled(after):
                raise ValueError(
                    f"`keep` MEANS this resource belongs to a live project, so it is "
                    f"refused without one: {e.get('name') or crn} has no settled "
                    f"project. A tag is not an answer — somebody has to say which live "
                    f"project it is for. Re-run with project=<name>, or use "
                    f"blocked=<reason> if nobody can say.")
        if disposition == "confirmed" and not e.get("confirm_with"):
            raise ValueError(
                f"`confirmed` records that the person queued for sign-off agreed, and "
                f"nobody is queued on {e.get('name') or crn}. You cannot record a "
                f"sign-off from nobody — that is how an unowned resource reaches a "
                f"deletion plan. Run `confirm-with=<handle>` first.")

    # ---- apply ----
    scope = (("the whole resource group " + group["name"]) if wide
             else "this resource")
    note = f"{who} answered {scope} during the walk"
    for crn in crns:
        e = res[crn]
        if owner:
            record(e, "owner", attribution(owner, STATED, who, at), at, note)
        if project:
            record(e, "project", attribution(project, STATED, who, at), at, note)
        if confirm_with:
            e["confirm_with"] = confirm_with
        if reason:
            e["blocked_reason"] = reason
        if disposition:
            record(e, "disposition", disposition, at,
                   f"{note}: {reason}" if reason else note)
        e["walked_at"] = at
    return crns


# ---------------------------------------------------------------------------
# `park` — the outlet, and the stop condition.
#
# The account 2 review recorded four tooling defects and noted that "every one of them
# pulled in something outside the thing being reviewed", plus a $9,000/month cost tangent
# this project does not measure. `set` refuses to act outside the open resource group; that
# refusal only works if the interesting thing has somewhere else to go. This is it.
#
# BOTH PARK FUNCTIONS RETURN NOTHING. That is the design, not an oversight: a return value
# is a result to act on, and a result to act on is the thread that pulls the walk off the
# resource group it is in. Parking writes the note and the walk moves on.
# ---------------------------------------------------------------------------


def _observation(note, at) -> tuple:
    """A note somebody wrote and the day they wrote it, or a refusal.

    Both are required. Parking takes a resource OUT of `next`, so a park with no note is
    a resource that stops being asked about with nobody recording why — the same failure
    as the essay nobody could act on, in less space. And an undated note cannot be read
    back in the order things were seen.
    """
    if not isinstance(note, str) or not note.strip():
        raise ValueError(
            "park was given no note. Parking removes a resource from `next`, so a park "
            "with no reason recorded is a resource that quietly stops being asked about. "
            "Say what you saw, in one line.")
    if not isinstance(at, str) or not at.strip():
        raise ValueError(
            "pass at=<date>: a park records WHEN something was set aside, and an undated "
            "note cannot be read back in the order it was seen.")
    return note.strip(), at.strip()


def park(led: dict, crn: str, note: str, at: str) -> None:
    """Set one resource aside, with a note, and RETURN NOTHING.

    Not restricted to the open resource group, and that is deliberate — it is the only
    thing in the walk that is not. `set` refuses anything outside the resource group
    being walked, so without an outlet that reaches further, an off-scope discovery has
    nowhere to go but the agent's attention.

    Parking is NOT an answer: the disposition is untouched, and is_closed() stays false.
    The resource simply stops being offered, which is what stops the same off-scope
    discovery re-asking itself every time its resource group comes round.
    """
    note, at = _observation(note, at)
    e = led["resources"].get(crn)
    if e is None:
        raise ValueError(
            f"{crn!r} is not in this ledger, so there is no entry to hold this note and "
            f"accepting it would lose it. If the observation is about no resource — a "
            f"cost figure, a worry about the whole estate — use park_note(), which keeps "
            f"it on the ledger.")
    if e["disposition"] == "deleted":
        raise ValueError(
            f"{crn!r} is closed as deleted: it is gone from the cloud and already out of "
            f"the walk, so a note on it is one nothing will ever surface again. Use "
            f"park_note() if the observation still matters.")
    if e["parked_at"]:
        # Already parked. The FIRST date stands — that is when it left the walk — and the
        # new note is APPENDED. Overwriting would discard something a human wrote, which
        # is what history exists to prevent everywhere else in this file. Idempotent by
        # construction, so the count cannot drift: one entry, one parked_at.
        e["parked_note"] = f"{e['parked_note']}\n{at}: {note}"
        return
    e["parked_at"] = at
    e["parked_note"] = note


def notes(led: dict) -> list:
    """Observations attached to no resource, oldest first.

    Read with .get: `notes` is an additive key, so a ledger written before it existed has
    none rather than being unreadable. That is why it needed no schema bump.
    """
    return led.get("notes") or []


def park_note(led: dict, note: str, at: str) -> None:
    """Park an observation that is about NO resource. Returns nothing.

    The $9,000/month case: a real thing somebody noticed, attached to nothing the walk
    holds, and a thing this project does not measure.

    WHY IT LIVES AT THE LEDGER'S TOP LEVEL, in `notes`:

    Schema 2 deleted the ledger-level `parked` list because it held CRNs — the same fact
    the entry carried in `parked_at`, in a second place, and the two disagree the first
    time one is updated without the other. This is not that list under a new name. An item
    here holds no resource identity at all, only the text and the date, so there is no
    entry anywhere holding the same fact for it to disagree with. That is structural, not
    a promise: park() is the only way to attach an observation to a resource, and it is
    the only thing that writes parked_at.

    The alternative considered was the current run record in `led["runs"]`. Rejected: runs
    is empty until reconcile() has been called, so a walk on a hand-built or freshly
    resumed ledger would have nowhere to put a note, and counts() reads runs[-1] for a
    different purpose. Each note carries its own `at`, which gives it the "when" a run
    record would have given it, without depending on a run existing.

    Durable because the ledger is saved atomically and never rebuilt from the cloud; and
    surfaced because render_status() counts them and render_remaining() prints them in
    full at the end of the walk. Stored and never shown is the same as lost.
    """
    note, at = _observation(note, at)
    led.setdefault("notes", []).append({"note": note, "at": at})


def remaining(led: dict) -> dict:
    """What is left, and where. The stop condition, with its working shown.

    The four counts are PREDICATES OVER THE SAME POPULATION, not a partition of it: a
    resource can be parked and deferred at once, so they do not sum to `total`, on
    purpose. Only `open` blocks the walk from finishing — see needs_answer().

    `resource_groups` names only the groups still holding something open, so a "not
    done" answer says WHERE rather than only how many. It is built from
    resource_group_of() over the same live entries, so it and the `open` total cannot
    disagree.
    """
    ls = live(led)
    per = {}
    for e in ls.values():
        if needs_answer(e):
            name = resource_group_of(e)
            per[name] = per.get(name, 0) + 1
    return {
        "total": len(ls),
        "open": sum(per.values()),
        "closed": sum(1 for e in ls.values() if is_closed(e)),
        "parked": sum(1 for e in ls.values() if is_parked(e)),
        "deferred": sum(1 for e in ls.values() if e["disposition"] == "deferred"),
        "resource_groups": per,
        "notes": notes(led),
        "done": not per,
    }


def is_done(led: dict) -> bool:
    """Is the walk finished? COMPUTED, never a judgement.

    Neither the agent nor the human decides it feels done. It is done when every live
    resource is closed, parked or deferred, and no resource group is left holding one that
    nobody has answered.

    Read straight off remaining() so the boolean and the report that explains it cannot
    disagree — one home for one fact, which is the rule the rest of this file is built on.
    """
    return remaining(led)["done"]


def render_remaining(led: dict) -> str:
    """What is left, for a human, and every observation attached to no resource.

    This is where a parked note stops being storage and becomes something somebody reads.
    A walk that reports DONE while a $9,000/month observation sits unread in the file has
    reproduced the original complaint exactly.
    """
    r = remaining(led)
    head = "WALK DONE" if r["done"] else f"WALK NOT DONE · {r['open']} still to answer"
    out = [f"{head} · {r['total']} live · {r['closed']} closed · {r['parked']} parked · "
           f"{r['deferred']} deferred"]
    for name, n in sorted(r["resource_groups"].items(), key=lambda kv: (-kv[1], kv[0])):
        out.append(f"  {name:<24} {n} still to answer")
    if r["deferred"]:
        # Said out loud so DONE never reads as "nothing left to do".
        out.append(f"{r['deferred']} deferred — answered 'not now', and offered again on "
                   f"the next run.")
    if r["notes"]:
        out += ["", f"OBSERVATIONS attached to no resource ({len(r['notes'])}):"]
        for n in r["notes"]:
            out.append(f"  {n['at']}  {n['note']}")
    return "\n".join(out)


# ---------------------------------------------------------------------------
# `plan` and `asks` — the two outputs of the walk.
#
# `plan` is the list of resources cleared for deletion. `asks` is the list of people who
# have to be messaged. Both are COMPUTED FROM THE LEDGER ON DEMAND and neither writes
# anything: a stored copy is a stale copy, which is exactly why the dated markdown reports
# were retired.
#
# THE CONTRACT THAT MATTERS MOST. A resource reaches `plan` only when its owner's sign-off
# has actually been RECORDED — disposition `confirmed`, with the handle of the person who
# gave it. `confirm-with` means the ask went out and nothing came back; that is not an
# answer, and there is no flag, no override and no second entry point that lets one
# through. `plan()` takes the ledger and nothing else, and cleared_for_deletion() is the
# single predicate every path goes through, so there is one place to read the rule and one
# place a widening would have to happen.
#
# Same shape as the estate's candidate/finding contract (test_traps TRAP 8): a sweep may
# write nothing but `unverified`, and only a probe may promote a row. Same reason, too —
# this estate has already offered live resources as safe to delete on the strength of an
# unprobed three-day-old sweep. A resource whose owner cannot be reached is `blocked`,
# which IS an answer, and nothing here turns it into a deletion.
#
# THE TWO OUTPUTS LEAN IN OPPOSITE DIRECTIONS, deliberately:
#   * `plan` drives a destructive action, so every doubt SUBTRACTS. Parked, unsigned,
#     deleted, anything short of `confirmed` — out.
#   * `asks` drives a message to a person, so every doubt ADDS. A parked resource still
#     appears, and one queued for sign-off from nobody is surfaced rather than dropped,
#     because a resource missing from `asks` is one nobody ever chases.
# ---------------------------------------------------------------------------

# Who `asks` files a resource under when it is queued for sign-off and no handle was ever
# recorded. It is not a person and no message can reach it — which is the point of naming
# it rather than skipping the resource.
NOBODY = "(nobody)"


def signed_off_at(e: dict):
    """The day the sign-off was recorded, or None if that cannot be told.

    Read out of `history`, exactly like deferred_at() and for the same reason: record()
    already wrote it, and a `confirmed_at` field beside it would be a second home for one
    fact. Only the most recent disposition change is consulted, so a resource that was
    confirmed, reopened and confirmed again never reports the older date, and one that is
    no longer confirmed reports nothing at all.
    """
    for h in reversed(e.get("history") or []):
        if h.get("field") == "disposition":
            return h.get("at") if h.get("to") == "confirmed" else None
    return None


def cleared_for_deletion(e: dict) -> bool:
    """THE GATE. One predicate, one place to read it, and it clears `confirmed` alone.

    Three conditions, and every one of them subtracts:
      * `confirmed` — the owner answered. `confirm-with` is the question, not the answer.
      * a recorded `confirm_with` — WHO signed off. set_disposition already refuses to
        record a sign-off from nobody; reading one back would reopen the same hole from
        the other end, for a hand-built or pre-v2 entry.
      * not parked — a park is a human saying "stop, not this one now". Deleting the one
        resource somebody put their hand up about is the worst thing this file could do.

    Deliberately NOT a `disposition in (...)` membership test: a set is a thing somebody
    adds to. A single `==` is a thing somebody has to argue with.
    """
    return (e["disposition"] == "confirmed"
            and bool(e.get("confirm_with"))
            and not is_parked(e))


def plan(led: dict) -> list:
    """Every resource cleared for deletion, with the evidence that cleared it.

    ONE PARAMETER, and it is the ledger. There is no `include_unconfirmed`, no `--force`
    and no second function that skips the gate: an override parameter IS the code path
    that must not exist, and the test asserting this signature is there to keep it that
    way.

    Over live() — a resource already closed as deleted is gone, and offering it again is
    a deletion plan proposing to delete nothing.

    Ordered by resource group, then name, then CRN, so two reads of the same ledger
    produce the same list. A deletion list that reshuffles between reads cannot be
    checked by a human against the one they read last time.
    """
    rows = [{"crn": crn,
             "name": e.get("name"),
             "region": e.get("region"),
             "type": e.get("type"),
             "resource_group": resource_group_of(e),
             "owner": attr_value(e, "owner"),
             "project": attr_value(e, "project"),
             # WHO cleared it and WHEN. Without both, the plan is an assertion with no
             # evidence behind it — the shape of output this project exists to stop.
             "confirm_with": e.get("confirm_with"),
             "signed_off_at": signed_off_at(e)}
            for crn, e in live(led).items() if cleared_for_deletion(e)]
    rows.sort(key=lambda r: (r["resource_group"], r["name"] or "", r["crn"]))
    return rows


def awaiting(led: dict) -> int:
    """How many live resources are queued for a sign-off nobody has given yet.

    The gap between what was asked and what was answered, and the number `plan` quotes so
    an empty plan reads as "nobody has answered yet" rather than "there is nothing here".
    """
    return sum(1 for e in live(led).values() if e["disposition"] == "confirm-with")


def render_plan(led: dict) -> str:
    """The deletion plan, for a human, rendered fresh every time.

    States what cleared each row, and states that nothing has been deleted. Applying the
    list is a separate decision taken by a person after reading it — nothing in this file
    calls the cloud.
    """
    rows, waiting = plan(led), awaiting(led)
    tail = (f"  ·  {waiting} still waiting on an answer — see `asks`") if waiting else ""
    if not rows:
        return (f"DELETION PLAN  ·  nothing is cleared for deletion{tail}\n\n"
                "No owner has signed anything off yet, so there is nothing to delete. "
                "Asking is not an answer: a resource reaches this list only once the "
                "person it was queued with has actually replied.")
    out = [f"DELETION PLAN  ·  {len(rows)} resource{'' if len(rows) == 1 else 's'} "
           f"cleared by their owner{tail}", ""]
    for i, r in enumerate(rows, 1):
        out.append(f"{i:>4}  {_fit(r['name'], 28):<28} {_fit(r['region'], 9):<9} "
                   f"{_fit(r['resource_group'], 16):<16} "
                   f"signed off by {r['confirm_with']} on "
                   f"{r['signed_off_at'] or '(date not recorded)'}")
    out += ["", "Nothing here has been deleted. Applying this list is a separate decision, "
                "taken by a human, after reading it."]
    return "\n".join(out)


def asks(led: dict) -> list:
    """Everyone waiting to sign something off, and everything they are waiting on.

    One entry per person, so ONE MESSAGE COVERS ALL OF THAT PERSON'S RESOURCES. A person
    with nothing outstanding does not appear at all — chasing somebody for an answer they
    already gave is how a walk loses the attention it depends on.

    Every doubt ADDS here, which is the opposite of plan() and is the whole reason the two
    are separate functions rather than one with a flag:
      * a PARKED resource still appears, flagged. Parking takes a resource out of the
        walk's questions; it does not un-send a request already made of somebody.
      * a resource with no handle recorded is filed under NOBODY rather than skipped. It
        is waiting on an answer no message can request, and dropping it is how it sits at
        `confirm-with` for ever with nobody noticing.

    Ordered most-outstanding first, ties by handle, NOBODY last — the same rule as
    UNASSIGNED in resource_groups(), for the same reason: it is not a person, so it must not
    take the top of a list of people.
    """
    by_who = {}
    for crn, e in live(led).items():
        if e["disposition"] != "confirm-with":
            continue
        by_who.setdefault(e.get("confirm_with") or NOBODY, []).append(
            {"crn": crn, "name": e.get("name"), "region": e.get("region"),
             "resource_group": resource_group_of(e), "project": attr_value(e, "project"),
             "parked": is_parked(e)})
    out = []
    for who, items in by_who.items():
        items.sort(key=lambda r: (r["name"] or "", r["crn"]))
        out.append({"who": who, "count": len(items), "resources": items})
    out.sort(key=lambda a: (a["who"] == NOBODY, -a["count"], a["who"]))
    return out


def render_asks(led: dict) -> str:
    """The messages to send, one block per person.

    EVERY resource is named, with NO cap. LIST_CAP exists because a resource group
    block has to stay one screen; this is one message to one person, and a resource left
    out of it is one they are never asked about. If the list is long, that is the ask.
    """
    groups = asks(led)
    if not groups:
        return ("ASKS  ·  nobody is waiting on an answer\n\n"
                "No resource is queued for sign-off. Anything still open is a question "
                "for the walk, not a message to a person.")
    total = sum(g["count"] for g in groups)
    out = [f"ASKS  ·  {len(groups)} {'person' if len(groups) == 1 else 'people'}  ·  "
           f"{total} resource{'' if total == 1 else 's'} awaiting sign-off", ""]
    for g in groups:
        out.append(f"{g['who']} — {g['count']} "
                   f"resource{'' if g['count'] == 1 else 's'}")
        for i, r in enumerate(g["resources"], 1):
            line = (f"{i:>4}  {_fit(r['name'], 28):<28} {_fit(r['region'], 9):<9} "
                    f"{_fit(r['resource_group'], 16):<16} project={_label(r['project'])}")
            if r["parked"]:
                # Said out loud: it is out of the walk but not out of this list, and a
                # reader who knows it was parked would otherwise think it a mistake.
                line += "  (parked — the answer is still outstanding)"
            out.append(line)
        out.append("")
    if any(g["who"] == NOBODY for g in groups):
        out.append(f"{NOBODY}: queued for sign-off with no handle recorded, so no message "
                   f"can be sent. Give each one `confirm-with=<handle>`, or "
                   f"`blocked=<reason>` if nobody can answer for it.")
    return "\n".join(out).rstrip()
