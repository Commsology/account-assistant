#!/usr/bin/env python3
"""Rebuild the full resource inventory across all three accounts.

Repeatable — run it whenever you want a current picture.
Writes data/cache/inventory.csv. Before writing, any existing inventory.csv is rotated to
data/cache/inventory-prev.csv, so the previous run's numbers survive for one generation
without a dated alias to keep in sync.

Sources are BOTH the global search index AND the resource controller, merged and de-duplicated
on CRN. Neither is complete on its own:

  global search      has access groups, service IDs, classic infrastructure, VPC objects, tags
                     but MISSES VMware Solutions and Container Registry instances
  resource controller has those, plus Schematics environments
                     but misses IAM objects, classic infrastructure and VPC objects

Reading only one source understates the estate. Tags are requested in the search `fields` list
so they come back in the same call; resource-controller-only rows get their tags fetched.

  NOTE: `tags` is EMPTY unless you name it in `fields`. Reading `.tags` off a default search
  response reports every resource as untagged. That trap cost a session once already.

Columns: account, type, service, name, resource_group, region, created_by, owner, project,
         flags, created_at, crn, iam_id

TWO CREATOR COLUMNS, AND THEY ARE NOT INTERCHANGEABLE
  created_by  a HUMAN-READABLE label — "SAMI KURONEN", "(automation)", "(not recorded)".
              For reading. Never look it up in anything keyed by IAM id.
  iam_id      the RAW value IBM recorded — "IBMid-270002FW2C" — or empty when IBM
              records none. This is the only column that can be joined against the
              account-users API, and ledger seeding does exactly that.

That distinction is not cosmetic. The ledger once looked `created_by` up in a map keyed
by IAM id; every lookup missed, so every resource came out INHERITED and account 1
reported CLOSED 0/80 with the comparison never once exercised.

`iam_id` is deliberately the LAST column so that positional readers (refresh.sh reads
`awk -F, '$8'` for the owner) keep working when it appears.

Ownership convention: owner is WHO DEPLOYED IT, not who pays for it.
Where `created_by` and `owner` disagree, `~/.claude/skills/ibmcloud-resource-attribution/ic audit` explains why.

Usage:  ~/.claude/skills/ibmcloud-resource-attribution/ic inventory
"""
import csv, json, os, sys, time, urllib.parse, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import accounts as _accounts   # noqa: E402  (path set immediately above)

# THE REPO IS THE WORKING DIRECTORY, never this file's parent.
# This tool lives in the skill now, which is shared across repos and holds no estate data
# of its own. `ic` is run FROM the repo root and asserts it is there, which is the same
# assumption every other tool here already makes (completeness_check.py reads
# data/cache/inventory.csv, session.py writes data/current/, verify_candidates.py walks up
# from the cwd for .env). Deriving the root from __file__ would point at the skill and read
# an accounts.json that is not there — and would do it silently for the .env too. Run from
# the wrong directory and both the account list and .env fail loudly, which is the point.
ROOT = os.getcwd()

# WHICH accounts is data, not code: data/current/accounts.json. The label in each tuple
# is written into the CSV's `account` column and inventory_scope.belongs_to() matches on
# it, so it is passed through exactly as the file spells it. load() raises if the file is
# missing rather than handing back an empty list — a run over zero accounts would rotate
# the previous inventory away and write an empty one, and exit 0 doing it.
ACCOUNTS = _accounts.as_tuples(
    _accounts.load(os.path.join(ROOT, "data", "current", "accounts.json")))
SEARCH = "https://api.global-search-tagging.cloud.ibm.com/v3/resources/search"
TAGAPI = "https://tags.global-search-tagging.cloud.ibm.com/v3/tags"
FIELDS = ["type", "name", "crn", "tags", "doc.created_by", "service_name",
          "region", "resource_group_id", "doc.created_at"]

# THE inventory CSV shape. Defined once, here, so a consumer can import it and build a
# row that is genuinely the shape this producer emits. Tests that hand-build a row
# instead are how the created_by/iam_id contract broke unnoticed for a whole branch.
# APPEND-ONLY: refresh.sh reads fields positionally.
COLUMNS = ["account", "type", "service", "name", "resource_group", "region",
           "created_by", "owner", "project", "flags", "created_at", "crn", "iam_id"]

# Classes for which IAM records NO creator, ever. Global search answers doc.created_by
# for these with the POLICY creator — whoever granted the permissions, not whoever made
# the object — which names an innocent person. Observed live: a service ID tagged
# owner:asmith whose policy was created by someone else. So these get NO iam_id:
# an empty column is the honest answer, and it keeps the ledger from stamping a
# bystander's name VERIFIED.
NO_CREATOR_TYPES = ("serviceid", "groups")

RETRIES = 3
RETRY_SLEEP = 1.0        # seconds; set to 0 in tests


class FetchFailed(RuntimeError):
    """A read that could not be completed.

    This is raised rather than swallowed because the caller cannot tell an empty
    result from a lost one. Returning {} here once ended resource-controller
    pagination early and produced a short inventory that exited 0, which
    reconcile then read as resources having been deleted.
    """


def env():
    out = {}
    for line in open(os.path.join(ROOT, ".env")):
        line = line.strip()
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            out[k] = v
    return out


def _fetch(req, url, what):
    last = None
    for attempt in range(RETRIES):
        try:
            with urllib.request.urlopen(req, timeout=90) as fh:
                return json.load(fh)
        except Exception as ex:
            last = ex
            if attempt + 1 < RETRIES:
                time.sleep(RETRY_SLEEP)
    # `from last` on purpose: this is the loudest failure path in the build, and the
    # underlying exception (an HTTPError's status, a socket timeout) is what tells you
    # whether to retry or to fix a credential. Without it the traceback stops here.
    raise FetchFailed(f"{what} failed after {RETRIES} attempts: {url}: {last}") from last


def post(url, token, payload):
    r = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST")
    r.add_header("Authorization", "Bearer " + token)
    r.add_header("Content-Type", "application/json")
    r.add_header("Accept", "application/json")
    r.add_header("User-Agent", "curl/8.7.1")
    return _fetch(r, url, "search")


def get(url, token):
    r = urllib.request.Request(url)
    r.add_header("Authorization", "Bearer " + token)
    r.add_header("Accept", "application/json")
    r.add_header("User-Agent", "curl/8.7.1")
    return _fetch(r, url, "get")


def token(apikey):
    body = urllib.parse.urlencode({
        "grant_type": "urn:ibm:params:oauth:grant-type:apikey", "apikey": apikey}).encode()
    r = urllib.request.Request("https://iam.cloud.ibm.com/identity/token", data=body)
    r.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(r, timeout=60) as fh:
        return json.load(fh)["access_token"]


def csv_row(label, i, who, groups):
    """One search/controller item -> one inventory row, in COLUMNS order.

    Pulled out of main() so it can be driven offline. It is the only place the CSV's
    column VALUES are decided, and the ledger's attribution depends on getting the
    created_by / iam_id split right, so it needs to be testable without credentials.
    """
    tags = i.get("tags") or []
    owner = ";".join(t.split(":", 1)[1] for t in tags if t.startswith("owner:")) or "-"
    proj = ";".join(t.split(":", 1)[1] for t in tags if t.startswith("project:")) or "-"
    flags = ";".join(t for t in tags if t.startswith(("shared:", "orphan:"))) or "-"
    doc = i.get("doc") or {}
    cb = doc.get("created_by") or i.get("created_by") or ""

    # The raw IAM id, for machine lookups. Suppressed for the classes where the value
    # IBM returns is the policy creator rather than the creator — see NO_CREATOR_TYPES.
    iam_id = "" if i.get("type") in NO_CREATOR_TYPES else cb

    creator = who.get(cb, cb) if cb else "-"
    if creator.startswith("iam-ServiceId") or creator.startswith("crn-"):
        creator = "(automation)"
    # IAM records no creator for service IDs or access groups. For those the search
    # index reports the POLICY creator instead - whoever granted the permissions, not
    # whoever made the object. Reporting it as the creator mis-attributes them.
    if i.get("type") in NO_CREATOR_TYPES:
        creator = f"(not recorded; policy by {creator})" if creator != "-" else "(not recorded)"
    created = (doc.get("created_at") or "")[:10] or "-"
    return [label, i.get("type", "-"), i.get("service_name", "-"),
            i.get("name", "-"),
            groups.get(i.get("resource_group_id", ""), "-"),
            i.get("region") or "global",
            creator or "-", owner, proj, flags, created, i.get("crn", ""), iam_id]


def main():
    e = env()
    rows = []

    for label, acct, keyname in ACCOUNTS:
        tok = token(e[keyname])

        who = {u["iam_id"]: f'{u.get("firstname","")} {u.get("lastname","")}'.strip()
               for u in get(f"https://user-management.cloud.ibm.com/v2/accounts/{acct}/users?limit=100",
                            tok).get("resources", [])}
        groups = {g["id"]: g["name"] for g in get(
            f"https://resource-controller.cloud.ibm.com/v2/resource_groups?account_id={acct}",
            tok).get("resources", [])}

        items, cursor, page = [], None, 0
        while True:
            payload = {"query": "*", "fields": FIELDS}
            if cursor:
                payload["search_cursor"] = cursor
            d = post(SEARCH + "?limit=1000", tok, payload)
            batch = d.get("items", [])
            items += batch
            cursor = d.get("search_cursor")
            page += 1
            if not batch or not cursor or page > 40:
                break
        # --- merge in the resource controller, which search does not fully cover ---
        seen = {i.get("crn") for i in items}
        rc, url = [], "https://resource-controller.cloud.ibm.com/v2/resource_instances?limit=100"
        while url:
            d = get(url if url.startswith("http") else "https://resource-controller.cloud.ibm.com" + url, tok)
            rc += d.get("resources", [])
            url = d.get("next_url")
        extra = [r for r in rc if r.get("crn") and r["crn"] not in seen]
        for r in extra:
            enc = urllib.parse.quote(r["crn"], safe="")
            tg = [t["name"] for t in get(f"{TAGAPI}?attached_to={enc}", tok).get("items", [])]
            items.append({"type": "resource-instance", "name": r.get("name"), "crn": r["crn"],
                          "tags": tg, "service_name": r.get("resource_id"),
                          "region": r.get("region_id") or (r["crn"].split(":")[5] if len(r["crn"].split(":")) > 5 else None),
                          "resource_group_id": r.get("resource_group_id"),
                          "doc": {"created_by": r.get("created_by"), "created_at": r.get("created_at")}})
        print(f"{label}: {len(items)} resources "
              f"({len(items)-len(extra)} from search + {len(extra)} only in resource controller)",
              file=sys.stderr)

        for i in items:
            rows.append(csv_row(label, i, who, groups))

    # Overlay ownership for resources IBM Cloud cannot tag. The tagging service is backed
    # by the search index; a resource absent from it returns RESOURCE_DOC_NOT_FOUND on any
    # attach, so the decision can only live here. Marked (recorded) so a reader of this CSV
    # never mistakes an overlay for a real tag.
    #
    # That marker is for DISPLAY ONLY and must not reach stored attribution — it is not
    # part of the owner's or the project's name. ledger.strip_recorded() takes it off at
    # the seam where inventory values become ledger attributions and moves what it meant
    # into the attribution's `source`. Do not strip it here: the CSV would then show an
    # untaggable resource's owner exactly as it shows a tagged one's.
    # Column positions read from COLUMNS rather than written as literals: appending a
    # column must never silently re-point one of these at the wrong field.
    C_ACC, C_TYPE, C_NAME = (COLUMNS.index(c) for c in ("account", "type", "name"))
    C_OWNER, C_PROJ, C_FLAGS, C_CRN = (
        COLUMNS.index(c) for c in ("owner", "project", "flags", "crn"))

    ov = os.path.join(ROOT, "data", "current", "untaggable-ownership.json")
    if os.path.exists(ov):
        byc = {e["crn"]: e for e in json.load(open(ov)).get("entries", [])}
        n_ov = 0
        for r in rows:
            e = byc.get(r[C_CRN])
            if e:
                if r[C_OWNER] == "-": r[C_OWNER] = e["owner"] + " (recorded)"
                if r[C_PROJ] == "-": r[C_PROJ] = e["project"] + " (recorded)"
                if r[C_FLAGS] == "-": r[C_FLAGS] = "cleanup:" + e["cleanup"]
                n_ov += 1
        print(f"  overlaid ownership for {n_ov} untaggable resources", file=sys.stderr)

    rows.sort(key=lambda r: (r[C_ACC], r[C_OWNER], r[C_TYPE], r[C_NAME]))

    cache_dir = os.path.join(ROOT, "data", "cache")
    os.makedirs(cache_dir, exist_ok=True)
    out = os.path.join(cache_dir, "inventory.csv")
    prev = os.path.join(cache_dir, "inventory-prev.csv")
    # Rotate before writing, not after: if the write below fails partway, the last
    # known-good file is still at inventory-prev.csv rather than lost.
    if os.path.exists(out):
        os.replace(out, prev)
    with open(out, "w", newline="") as fh:
        w = csv.writer(fh); w.writerow(COLUMNS); w.writerows(rows)

    from collections import Counter
    print(f"\nwrote {os.path.relpath(out, ROOT)}  ({len(rows)} resources)")
    print("\n  by account:")
    for k, v in sorted(Counter(r[C_ACC] for r in rows).items()):
        print(f"    {v:>4}  {k}")
    print(f"\n  no owner tag: {sum(1 for r in rows if r[C_OWNER]=='-')}"
          f"    owner:unknown: {sum(1 for r in rows if r[C_OWNER]=='unknown')}")
    print("\n  top owners:")
    for k, v in Counter(r[C_OWNER] for r in rows
                        if r[C_OWNER] not in ("-", "unknown")).most_common(10):
        print(f"    {v:>4}  {k}")


if __name__ == "__main__":
    main()
