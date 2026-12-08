#!/usr/bin/env python3
"""ONE definition of "this inventory row belongs to this account".

    from inventory_scope import rows_for_account

WHY THIS FILE EXISTS
The inventory CSV holds every account at once, so every consumer has to select its own
account's rows, and for a while two of them selected differently:

  completeness_check.py   the CSV's "account" LABEL column starts with "<n> "
  session.py              the account GUID appears in the "crn" column

The counts agreed (80 / 215 / 896, delta 0), which is exactly what made it safe to leave
alone and wrong to. The completeness gate certifies "nothing live is missing from the
file" over one population; reconcile then acts on another. A row type whose CRN carries
no `a/<guid>` — classic infrastructure is the obvious candidate, and it is already known
to be absent from both merged sources — would be certified by the gate and then never
enter the ledger at all. Nothing would report that; it would simply not be there.

So both call sites import this, and the test asserts they still agree.

WHY THE UNION AND NOT ONE OR THE OTHER
Neither column is sound alone. A CRN can omit `a/<guid>` (classic infrastructure records
are not CRN-shaped in the same way). The label column is written by build_inventory.py
from its own ACCOUNTS table and is absent from any row a future producer forgets to
label. Taking either as the definition silently drops rows; taking the union drops none,
and a row that satisfies either test is genuinely this account's — the label and the GUID
are two spellings of the same account, never two different accounts.
"""
from __future__ import annotations


def belongs_to(row, label, account_id) -> bool:
    """Is this inventory row this account's?

    `label` is the short account label the CSV's "account" column starts with ("1", "2").
    `account_id` is the account GUID from the token's `account.bss` claim. Either may be
    empty; a caller that only knows one still gets a usable answer from the other.
    """
    if account_id and f"a/{account_id}" in (row.get("crn") or ""):
        return True
    return bool(label) and (row.get("account") or "").startswith(f"{label} ")


def rows_for_account(rows, label, account_id) -> list:
    """The subset of `rows` belonging to one account, in file order.

    Takes any iterable of dict rows — a csv.DictReader included — so a caller never has
    to decide whether to materialise the file first.
    """
    return [r for r in rows if belongs_to(r, label, account_id)]
