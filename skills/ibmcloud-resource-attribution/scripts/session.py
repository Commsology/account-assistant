#!/usr/bin/env python3
"""The controlled cleanup session: start and status, and the walk that answers it.

    python3 session.py start 2 --inventory data/cache/inventory.csv
    python3 session.py start 2 --inventory ... --allow-shrink   # a real mass deletion
    python3 session.py status 2
    python3 session.py migrate 2                                # ** WRITES THE LEDGER **

    python3 session.py next 2                      # the one resource group to answer now
    python3 session.py set 2 all owner=x project=y keep --who sam   # the answer
    python3 session.py park 2 "note" [--crn <crn>] # set something aside, with a reason
    python3 session.py plan 2                      # what an owner has cleared for deletion
    python3 session.py asks 2                      # who has to be messaged, grouped

`start` reconciles the ledger against a freshly built inventory and seeds attribution
from it. `status` prints the one-screen header. Neither writes a tag or deletes anything.

`next`, `set` and `park` write the LEDGER and nothing else; `plan` and `asks` render from
it and persist nothing, because a stored copy is a stale copy. Nothing here calls the
cloud, and no verb in this file deletes or retags anything.

The inventory path is passed in rather than built here on purpose: building it is the
repo's job (it knows where data/ is and which accounts exist), and this file must stay
usable against any IBM Cloud account.
"""
from __future__ import annotations
import argparse, csv, datetime, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger as L
import attribution_worklist as awl
import accounts as _accounts
from inventory_scope import rows_for_account
from ibmcloud_truth import Truth

LEDGER_DIR = os.path.join("data", "current")


def ledger_path(label: str) -> str:
    return os.path.join(LEDGER_DIR, f"ledger-acct{label}.json")


def facts_path() -> str:
    """Where this estate's written-down facts live.

    A FUNCTION, and derived from LEDGER_DIR at call time, exactly like ledger_path(). A
    module constant computed at import would keep pointing at the real repo after a caller
    redirected LEDGER_DIR — which is how a test meant to be offline and deterministic ends
    up reading, and depending on, the estate's own hand-edited prose.
    """
    return os.path.join(LEDGER_DIR, "known-facts.json")


def open_facts() -> list:
    """What this estate has already written down, or a clear exit.

    ONE facts file for the estate, not one per account: `match` selects by service, type,
    resource group or CRN, and every one of those already picks out the resources a fact
    is about. A per-account file would be a second place to say which account something is
    in, and the CRN already says it.

    A FactError exits rather than being swallowed. This file is hand-edited prose, and the
    one thing it must never do is quietly drop a fact somebody typed — least of all the
    one it refuses because it tried to settle a whole class.
    """
    try:
        return L.load_facts(facts_path())
    except L.FactError as e:
        sys.exit(str(e))


def open_ledger(label: str, migrated: list | None = None) -> dict:
    """The ledger for one account, or a clear exit. Never None, and never a fresh one.

    Every verb except `start` reads a ledger that must already exist: the walk answers
    questions about resources reconcile put there, and quietly inventing an empty one
    would turn "this account has not been started yet" into "there is nothing to answer",
    which is the same sentence the finished walk prints.
    """
    try:
        led = L.load(ledger_path(label), migrated)
    except L.LedgerError as e:
        sys.exit(str(e))
    if led is None:
        sys.exit(f"no ledger yet — run: ic session start {label}")
    return led


def rows_for(path: str, label: str, account_id: str) -> list:
    """Inventory rows for one account. The CSV holds all three.

    The selection rule is inventory_scope.belongs_to and is not re-implemented here.
    completeness_check.py certifies the inventory over the SAME population, and when the
    two definitions differed the gate could pass over rows reconcile would never see.
    """
    with open(path, newline="") as fh:
        return rows_for_account(csv.DictReader(fh), label, account_id)


def cmd_start(args):
    # The credential's env var NAME comes from accounts.json's key_var, never composed
    # from the label — see accounts.py's module docstring for why that broke every
    # estate but one. Truth.__init__ already gives a clear error if key_var itself is
    # not set in .env; this just stops guessing what key_var is.
    try:
        rec = _accounts.by_number_full(_accounts.load())[args.label]
    except KeyError:
        sys.exit(f"account {args.label!r} is not in data/current/accounts.json")
    t = Truth.from_env(rec["key_var"])
    account_id = t.account
    today = args.today or datetime.date.today().isoformat()

    # `is None`, never `or`. A ledger file holding {} or null is falsy, and `load(...) or
    # new_ledger(...)` would replace it with an empty one and then save over it — every
    # human answer gone, no message. load() now raises on anything that is not a usable
    # ledger, and returns None only when the file genuinely does not exist.
    try:
        led = L.load(ledger_path(args.label))
    except L.LedgerError as e:
        sys.exit(str(e))
    if led is None:
        led = L.new_ledger(account_id, args.label)

    try:
        L.assert_account(led, account_id)
    except ValueError as e:
        sys.exit(str(e))

    rows = rows_for(args.inventory, args.label, account_id)
    if not rows:
        sys.exit(f"no rows for account {account_id} in {args.inventory}")

    users, orgs = awl.account_users(t.tok, account_id)
    # account_users() returns {} on ANY non-200 — the documented HTTP 412 when limit
    # exceeds 100, an expired token, a network blip. With an empty map every creator is
    # unresolvable, so seeding rewrites every non-STATED owner down to INHERITED or
    # UNKNOWN and saves it. One transient error would silently downgrade a whole
    # account's verified attribution. There is no safe way to seed without this map.
    if not users:
        sys.exit(f"the account-users API returned no members for account {account_id}. "
                 "Seeding attribution against an empty user map would rewrite every "
                 "owner in this ledger as unverified. Refusing to run — check the token "
                 "has not expired, then re-run.")

    try:
        counts = L.reconcile(led, rows, today, allow_shrink=args.allow_shrink)
    except L.InventoryTruncated as e:
        sys.exit(str(e))

    for row in rows:
        L.seed_attribution(led["resources"][row["crn"]],
                           row.get("owner") or None, row.get("project") or None,
                           users, orgs, today, row.get("iam_id"))

    # Facts are applied HERE and nowhere else. `start` is the verb that brings the ledger
    # up to date from every source it has, and a document is a source; `next` only shows
    # what is known, so a walk in progress cannot have a resource settled out from under
    # the question being asked. Only a fact naming explicit CRNs can settle anything —
    # ledger.check_fact() refuses a class-wide fact that tries.
    try:
        settled = L.apply_facts(led, open_facts(), today)
    except L.FactError as e:
        sys.exit(str(e))

    L.save(ledger_path(args.label), led)
    line = (f"reconciled {counts['seen']} resources: {counts['new']} new, "
            f"{counts['vanished']} vanished, {counts['deleted']} closed as deleted")
    if counts["reopened"]:
        # Said out loud. These are resources a human deferred on an earlier run, and this
        # run is the "next run" they deferred them to. A resource quietly becoming
        # answerable again is a question that arrives with no explanation.
        line += f", {counts['reopened']} deferred earlier and open again"
    if settled:
        # Said out loud, with the file, because a disposition that arrived from a document
        # rather than from a person is exactly the kind of change that should never be
        # noticed for the first time three screens later.
        line += (f", {len(settled)} settled by facts named in {facts_path()}")
    print(line + "\n")
    print(L.render_status(led))


def cmd_status(args):
    print(L.render_status(open_ledger(args.label)))


def cmd_migrate(args):
    """Write a ledger back at the current schema, and say what changed.

    load() migrates on read, so every command already sees a current-schema ledger and
    the next `start` would persist it. This exists so the file can be brought up to date
    as its own act, without a cloud round trip and without reconciling anything — the
    ledger is the one file that cannot be rebuilt, and "it will be fixed as a side effect
    of the next thing you run" is not how it should be handled.

    Nothing but the schema shape changes: no attribution is re-derived, no disposition is
    touched, the cloud is not called.
    """
    path = ledger_path(args.label)
    notes = []
    led = open_ledger(args.label, notes)
    if not notes:
        print(f"{path} is already at schema {L.SCHEMA} — nothing to do")
        return
    for n in notes:
        print(f"  {n}")
    L.save(path, led)
    print(f"\n{path} written at schema {L.SCHEMA}")
    print(L.render_status(led))


# ---------------------------------------------------------------------------
# The walk: next, set, park, plan, asks.
#
# `next` and `set` are two halves of one thing. `next` chooses the resource group, puts
# it in scope by writing `current_group`, and prints the block; `set` acts only inside what
# `next` wrote. That is why `next` SAVES even though it answers nothing — the scope has to
# survive between two runs of this file, or the wall `set` enforces is not there when the
# next process starts.
# ---------------------------------------------------------------------------

# The verbs that carry a value, so `owner` alone is refused rather than stored as True.
# The flag verbs are DERIVED from ledger.VERBS rather than listed again, so a verb added
# there is reachable here the same day. A new verb that takes a VALUE must be named here
# too — otherwise it is accepted as a bare flag, which ledger's own _answer() then rejects.
VALUE_VERBS = ("owner", "project", "confirm_with", "blocked")
FLAG_VERBS = tuple(v for v in L.VERBS if v not in VALUE_VERBS)


def _spelling(verb: str) -> str:
    """How a verb is typed on the command line. `confirm_with` is `confirm-with`."""
    return verb.replace("_", "-")


def parse_change(tokens: list) -> dict:
    """The human's answer as `set` keywords, or a refusal naming what was not understood.

    STRICT ON THE WAY IN, because these arguments reach here from a human through an
    agent: a verb this function does not recognise and quietly drops is an answer the
    human believes they gave and nobody recorded. ledger.VERBS is already a closed set and
    is the only authority for what may be said; nothing here adds to it.

    Every refusal exits. None of them warns and carries on with the rest of the line — a
    half-understood answer is worse than a rejected one, because the part that landed
    reads afterwards like a decision somebody made.
    """
    change = {}
    for tok in tokens:
        name, eq, value = tok.partition("=")
        verb = name.strip().replace("-", "_")
        spelt = [_spelling(v) for v in L.VERBS]
        if verb not in L.VERBS:
            sys.exit(f"`set` has no verb {name!r}. It takes {spelt} and nothing else. "
                     f"Refusing rather than ignoring it: a verb nobody records is an "
                     f"answer the person believes they gave.")
        if verb in change:
            sys.exit(f"{_spelling(verb)} was given twice in one `set`. Say it once — "
                     f"there is no way to tell which of the two was meant.")
        if verb in VALUE_VERBS:
            if not eq:
                sys.exit(f"{_spelling(verb)} needs a value: {_spelling(verb)}=<value>.")
            change[verb] = value
        else:
            if eq:
                sys.exit(f"{_spelling(verb)} takes no value, and {tok!r} gives it one. "
                         f"It is either said or not said.")
            change[verb] = True
    if not change:
        sys.exit(f"`set` was given no answer to record. Name at least one of "
                 f"{[_spelling(v) for v in L.VERBS]}.")
    return change


def _at(args) -> str:
    return args.today or datetime.date.today().isoformat()


def cmd_next(args):
    """Print the one resource group being asked about, and put it in scope for `set`."""
    led = open_ledger(args.label)
    group = L.open_group(led)
    # Saved either way. When the walk is finished open_group() stores None, and a
    # finished walk that still has a resource group in scope is a `set` that can land on
    # a resource nobody is being asked about.
    L.save(ledger_path(args.label), led)
    print(L.render_resource_group(led, group, open_facts()) if group
          else L.render_remaining(led))


def cmd_set(args):
    """Record the human's answer, inside the open resource group and nowhere else."""
    change = parse_change(args.answer)
    led = open_ledger(args.label)
    at = _at(args)
    try:
        crns = L.set_disposition(led, args.target, who=args.who, at=at, **change)
    except (L.OutOfScope, ValueError) as e:
        # OutOfScope is deliberately not a LedgerError, and is caught here by name for
        # that reason: it must reach the human as its own message, not as a load failure.
        sys.exit(str(e))
    L.save(ledger_path(args.label), led)
    said = " ".join(_spelling(k) if v is True else f"{_spelling(k)}={v}"
                    for k, v in change.items())
    print(f"recorded {said} on {len(crns)} resource{'' if len(crns) == 1 else 's'}, "
          f"stated by {args.who} on {at}\n")
    print(L.render_remaining(led))


def cmd_park(args):
    """Set a resource, or an observation about nothing in particular, aside with a note."""
    led = open_ledger(args.label)
    at = _at(args)
    try:
        if args.crn:
            L.park(led, args.crn, args.note, at)
        else:
            L.park_note(led, args.note, at)
    except ValueError as e:
        sys.exit(str(e))
    L.save(ledger_path(args.label), led)
    if args.crn:
        print(f"parked {args.crn}\nIt is out of the walk and will not be offered again. "
              f"Parking is not an answer: its disposition is untouched.")
    else:
        print("noted. It is attached to no resource, and it is printed in full at the "
              "end of the walk rather than left in the file.")


def cmd_plan(args):
    """What an owner has actually cleared for deletion. Renders; writes nothing."""
    print(L.render_plan(open_ledger(args.label)))


def cmd_asks(args):
    """Who has to be messaged, and what about. Renders; writes nothing."""
    print(L.render_asks(open_ledger(args.label)))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("start", help="reconcile the ledger against an inventory")
    s.add_argument("label", help="account n from data/current/accounts.json, e.g. 2")
    s.add_argument("--inventory", required=True, help="path to the inventory CSV")
    s.add_argument("--today", help="override today's date, for testing")
    s.add_argument("--allow-shrink", action="store_true",
                   help="accept an inventory far smaller than the last run's. Only when "
                        "you know the deletion is real — the default assumes a collapse "
                        "in row count is a truncated inventory, not a vanished estate.")
    s.set_defaults(fn=cmd_start)

    s = sub.add_parser("status", help="print the one-screen header")
    s.add_argument("label")
    s.set_defaults(fn=cmd_status)

    s = sub.add_parser("migrate",
                       help="bring the ledger to the current schema and write it back")
    s.add_argument("label")
    s.set_defaults(fn=cmd_migrate)

    s = sub.add_parser("next", help="the one resource group to answer now, as one block")
    s.add_argument("label")
    s.set_defaults(fn=cmd_next)

    s = sub.add_parser("set", help="record a human's answer inside the open resource group")
    s.add_argument("label")
    s.add_argument("target", help="'all' for everything in the resource group that agrees "
                                  "with the majority, a number from the block, or a CRN")
    s.add_argument("answer", nargs="+",
                   help="one or more of: owner=<handle> project=<name> keep "
                        "confirm-with=<handle> confirmed blocked=<reason> defer")
    s.add_argument("--who", required=True,
                   help="who gave this answer. A human's answer is stored as STATED, "
                        "which means who said it and when — without a name it is a guess "
                        "wearing a confidence level.")
    s.add_argument("--today", help="override today's date, for testing")
    s.set_defaults(fn=cmd_set)

    s = sub.add_parser("park", help="set something aside with a note, and move on")
    s.add_argument("label")
    s.add_argument("note", help="what you saw, in one line. Required: parking with no "
                                "reason is a resource that quietly stops being asked "
                                "about.")
    s.add_argument("--crn", help="the resource to park. Without it the note is an "
                                 "observation attached to no resource, kept on the "
                                 "ledger and printed at the end of the walk.")
    s.add_argument("--today", help="override today's date, for testing")
    s.set_defaults(fn=cmd_park)

    s = sub.add_parser("plan", help="resources an owner has signed off for deletion")
    s.add_argument("label")
    s.set_defaults(fn=cmd_plan)

    s = sub.add_parser("asks", help="who is waiting to sign something off, by person")
    s.add_argument("label")
    s.set_defaults(fn=cmd_asks)

    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
