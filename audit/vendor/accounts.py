#!/usr/bin/env python3
"""THE account list. One file, read by every tool that needs to know an account.

    from accounts import load, as_tuples, by_number
    ACCOUNTS = as_tuples(load("data/current/accounts.json"))

    python3 accounts.py --json     # the list, as JSON
    python3 accounts.py --tuples   # n<TAB>label<TAB>account_id<TAB>key_var, for bash

WHY THIS FILE EXISTS
One estate's three accounts were written out by hand in four different shapes, in four
different files: a list of `(label, id, key_var)` tuples in build_inventory.py, a
`{"1": id}` dict in audit_owner_tags.py, a *different* list of tuples using `acct1`
labels in orphan_sweep2.py, and a bash associative array in apply-retag.sh (and again in
delete-access-groups.sh). Four spellings of the same fact, none of them agreeing on the
shape, all of them agreeing on the IDs by luck.

Two things that cost:

  1. The tools could not be pointed at anybody else's account. The only tool that builds
     an inventory carried one estate's IDs inside it, so the skill that is supposed to
     work against ANY IBM Cloud account worked against exactly three.
  2. Adding or removing an account meant finding all four. Missing one gives no error —
     the tool that still has the old list simply reports about a different estate than
     its neighbour, and both exit 0.

The list is now data. `data/current/accounts.json` in the repo being worked on; the tools
carry none of it.

WHAT IS DELIBERATELY NOT IN THE FILE
The API keys. Only the NAME of the environment variable holding each key (`key_var`),
which is read from `.env` at the point of use. A file that is safe to read is a file
people will actually keep current.

WHY A MISSING FILE RAISES
`load()` never returns `[]`. Not for a missing file, not for an unreadable one, not for a
file that genuinely contains an empty list. Every caller here loops over the accounts and
does its work per account, so an empty list is indistinguishable from "there was nothing
to do" — the tool processes nothing, prints a clean summary and exits 0. That is the
exact defect class this branch has spent its time removing: a silent zero that reads as
success. So the failure is loud, names the path it tried, and stops the tool.
"""
from __future__ import annotations

import json
import re
import sys

DEFAULT_PATH = "data/current/accounts.json"

# The four fields, exactly. Extra keys are rejected rather than ignored: a typo'd field
# name that is silently dropped is how a tool ends up reading a default it never saw.
FIELDS = ("n", "label", "account_id", "key_var")

_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class AccountListError(RuntimeError):
    """The account list could not be read, or is not usable as one.

    Raised — never swallowed into an empty list. See the module docstring: a tool that
    loops over zero accounts finishes cleanly and reports nothing, which is the failure
    mode this whole module exists to remove.
    """


def load(path: str = DEFAULT_PATH) -> list[dict]:
    """The account list, in file order. Raises AccountListError rather than returning [].

    `path` is taken as given (the tools pass an absolute path built from their own repo
    root; the CLI defaults to the repo-root-relative one above).
    """
    try:
        with open(path) as fh:
            raw = fh.read()
    except OSError as e:
        raise AccountListError(
            f"cannot read the account list at {path!r}: {e}.\n"
            "Every tool here works per account, so there is no safe way to carry on with "
            "none: doing nothing would be reported as success. Create the file (a list of "
            '{"n", "label", "account_id", "key_var"} objects) or pass the right path.'
        ) from e

    try:
        data = json.loads(raw)
    except ValueError as e:
        raise AccountListError(f"the account list at {path!r} is not valid JSON: {e}") from e

    if not isinstance(data, list):
        raise AccountListError(
            f"the account list at {path!r} must be a JSON list, got {type(data).__name__}")
    if not data:
        raise AccountListError(
            f"the account list at {path!r} is empty. An empty list would read as "
            '"no accounts to process" and every tool would exit 0 having done nothing.')

    for i, acct in enumerate(data):
        where = f"{path!r} entry {i}"
        if not isinstance(acct, dict):
            raise AccountListError(f"{where} is not an object")
        got = tuple(sorted(acct))
        if got != tuple(sorted(FIELDS)):
            raise AccountListError(
                f"{where} must carry exactly {sorted(FIELDS)}, got {list(got)}")
        for k in FIELDS:
            if not isinstance(acct[k], str) or not acct[k].strip():
                raise AccountListError(f"{where} field {k!r} must be a non-empty string")
        if not _ENV_NAME.match(acct["key_var"]):
            raise AccountListError(
                f"{where} field 'key_var' must be the NAME of an environment variable "
                f"(e.g. IC_API_KEY_1), not its value — got {acct['key_var']!r}")

    ns = [a["n"] for a in data]
    if len(set(ns)) != len(ns):
        raise AccountListError(f"the account list at {path!r} repeats an 'n': {ns}")
    return data


def as_tuples(accounts: list[dict]) -> list[tuple]:
    """`(label, account_id, key_var)` per account, in file order.

    The shape build_inventory.py iterates. The label goes into the inventory CSV's
    `account` column and inventory_scope.belongs_to() matches on it, so it is passed
    through byte-for-byte — never rebuilt, reformatted or renumbered here.
    """
    return [(a["label"], a["account_id"], a["key_var"]) for a in accounts]


def by_number(accounts: list[dict]) -> dict:
    """`{"1": "<account guid>"}` — the shape audit_owner_tags.py and the shell use."""
    return {a["n"]: a["account_id"] for a in accounts}


def by_number_full(accounts: list[dict]) -> dict[str, dict]:
    """`{"1": {"n", "label", "account_id", "key_var"}}` — the WHOLE record, keyed by `n`.

    `by_number()` only carries the account_id, so a caller that also needs the
    credential's variable name (or the label, for an error message) cannot get it from
    that shape without re-walking the original list. This is the shape for that: every
    caller resolves its credential from the record rather than composing a variable name
    from the number.
    """
    return {a["n"]: a for a in accounts}


def api_key(record: dict, env: dict) -> str:
    """The API key value for one account, read out of `env` by the NAME in
    `record['key_var']` — never composed from `record['n']`.

    Raises AccountListError naming the account and the variable when `key_var` names a
    variable that is not actually set, rather than letting a bare KeyError surface a
    variable name the user never chose.
    """
    var = record["key_var"]
    try:
        return env[var]
    except KeyError:
        raise AccountListError(
            f"account {record['n']} ({record['label']}) names credential variable "
            f"{var!r} (accounts.json 'key_var'), but {var} is not set in the "
            "environment. Set it in .env, or fix 'key_var' for this account in "
            "accounts.json."
        ) from None


def main(argv: list[str]) -> int:
    args = [a for a in argv if a not in ("--json", "--tuples")]
    mode = "--tuples" if "--tuples" in argv else "--json" if "--json" in argv else None
    if mode is None or len(args) > 1:
        print("usage: accounts.py --json|--tuples [path]", file=sys.stderr)
        return 2
    accounts = load(args[0] if args else DEFAULT_PATH)
    if mode == "--json":
        print(json.dumps(accounts, indent=2))
    else:
        # Tab-separated so bash can read it with `read`/awk and no jq. `n` is first
        # because the shell callers look an account up by its number.
        for a in accounts:
            print("\t".join(a[k] for k in FIELDS))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except AccountListError as e:
        print(f"accounts.py: {e}", file=sys.stderr)
        sys.exit(1)
