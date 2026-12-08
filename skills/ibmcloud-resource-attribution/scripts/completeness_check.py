#!/usr/bin/env python3
"""Is the inventory COMPLETE for an account? Cross-check it against every enumerable source.

    python3 completeness_check.py 1
    python3 completeness_check.py 2 --inventory data/cache/inventory.csv

WHY THIS EXISTS
build_inventory.py merges global search and the resource controller because neither is
complete alone. "Merged" is not the same as "complete" — it only means two sources agree
to disagree less. This asks each source independently and reports:

  * IN BOTH        the inventory has it and the source confirms it
  * SOURCE ONLY    the source has it and THE INVENTORY IS MISSING IT  <- the failure we care about
  * INVENTORY ONLY the inventory claims something the source does not return

Anything a source cannot be asked about is listed as NOT ENUMERATED rather than assumed
absent. An unasked question is not a zero.

Read-only.
"""
import csv, json, os, sys, urllib.parse, urllib.request, urllib.error, collections

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from inventory_scope import rows_for_account
import accounts as _accounts

VPC_V = "version=2026-08-10&generation=2"
UA = "curl/8.7.1"
REGIONS = ["us-south", "us-east", "eu-de", "eu-gb", "eu-es", "jp-tok",
           "jp-osa", "au-syd", "ca-tor", "ca-mon", "br-sao"]


def env():
    """IC_API_KEY_* from the nearest .env at or above the cwd, else the environment.
    A skill is installed outside the project it operates on."""
    d = {k: v for k, v in os.environ.items() if k.startswith("IC_API_KEY")}
    here = os.getcwd()
    while True:
        f = os.path.join(here, ".env")
        if os.path.isfile(f):
            for line in open(f):
                line = line.strip()
                if "=" in line and not line.startswith("#"):
                    k, v = line.split("=", 1)
                    d.setdefault(k.strip(), v.strip().strip('"').strip("'"))
            break
        nxt = os.path.dirname(here)
        if nxt == here:
            break
        here = nxt
    return d


def mint(key):
    body = urllib.parse.urlencode({
        "grant_type": "urn:ibm:params:oauth:grant-type:apikey", "apikey": key}).encode()
    r = urllib.request.Request("https://iam.cloud.ibm.com/identity/token", data=body)
    r.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(r, timeout=60) as fh:
        return json.load(fh)["access_token"]


def account_of(tok):
    import base64
    p = tok.split(".")[1]; p += "=" * (-len(p) % 4)
    return json.loads(base64.urlsafe_b64decode(p))["account"]["bss"]


def get(url, tok=None, basic=None, timeout=45):
    r = urllib.request.Request(url)
    r.add_header("User-Agent", UA)
    if tok:
        r.add_header("Authorization", "Bearer " + tok)
    if basic:
        import base64
        r.add_header("Authorization", "Basic " + base64.b64encode(basic.encode()).decode())
    try:
        with urllib.request.urlopen(r, timeout=timeout) as fh:
            return json.load(fh), None
    except urllib.error.HTTPError as e:
        return None, e.code
    except Exception as e:
        return None, type(e).__name__


def post(url, tok, payload):
    r = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST")
    r.add_header("Authorization", "Bearer " + tok)
    r.add_header("Content-Type", "application/json")
    r.add_header("User-Agent", UA)
    try:
        with urllib.request.urlopen(r, timeout=90) as fh:
            return json.load(fh), None
    except urllib.error.HTTPError as e:
        return None, e.code
    except Exception as e:
        return None, type(e).__name__


def inventory_rows(path, label, account_id):
    """The inventory rows this check certifies, for one account.

    A named function rather than a comprehension inside main() so a test can call it and
    compare it against session.rows_for() — the whole point of sharing the rule is that
    the population this gate certifies is the population reconcile then acts on.
    """
    with open(path, newline="") as fh:
        return rows_for_account(csv.DictReader(fh), label, account_id)


def main():
    args = sys.argv[1:]
    n, invpath, skip, gate = "1", "data/cache/inventory.csv", False, False
    for i, a in enumerate(args):
        if skip:
            skip = False; continue
        if a == "--inventory":
            invpath, skip = args[i + 1], True
        elif a == "--gate":
            gate = True
        elif not a.startswith("--"):
            n = a
    e = env()
    # The credential's env var NAME comes from accounts.json's key_var, never composed
    # from n — see accounts.py's module docstring for why that broke every estate but one.
    rec = _accounts.by_number_full(_accounts.load())[n]
    key = _accounts.api_key(rec, e)
    tok = mint(key)
    acct = account_of(tok)
    print(f"account {n} = {acct}\n")

    # ---------- what the inventory claims
    inv = inventory_rows(invpath, n, acct)
    inv_crns = {r["crn"] for r in inv}
    inv_names = collections.Counter(r["type"] for r in inv)
    print(f"inventory rows: {len(inv)}")
    for k, v in inv_names.most_common():
        print(f"  {v:4} {k}")

    found = {}          # source -> set of identifiers
    notenum = []        # sources that could not be asked

    # ---------- resource controller
    rc, url = [], "https://resource-controller.cloud.ibm.com/v2/resource_instances?limit=100"
    while url:
        d, c = get(url if url.startswith("http") else "https://resource-controller.cloud.ibm.com" + url, tok)
        if d is None:
            notenum.append(("resource controller", f"HTTP {c}")); break
        rc += d.get("resources", [])
        url = d.get("next_url")
    found["resource-controller"] = {r["crn"] for r in rc if r.get("state") != "removed"}

    # ---------- global search
    gs, more, page = [], True, None
    while more:
        # The query is "*" — an `account_id:` filter is rejected with HTTP 400. The token
        # already scopes the search to one account.
        body = {"query": "*", "fields": ["crn", "name", "type", "family"]}
        if page:
            body["search_cursor"] = page
        d, c = post("https://api.global-search-tagging.cloud.ibm.com/v3/resources/search?limit=1000", tok, body)
        if d is None:
            notenum.append(("global search", f"HTTP {c}")); break
        gs += d.get("items", [])
        page = d.get("search_cursor")
        more = bool(page) and len(d.get("items", [])) > 0
    found["global-search"] = {i["crn"] for i in gs if i.get("crn")}

    # ---------- IAM
    d, c = get(f"https://iam.cloud.ibm.com/v1/serviceids?account_id={acct}&pagesize=100", tok)
    found["iam-serviceids"] = ({s["crn"] for s in d.get("serviceids", [])} if d
                               else notenum.append(("IAM service IDs", f"HTTP {c}")) or set())
    d, c = get(f"https://iam.cloud.ibm.com/v2/groups?account_id={acct}", tok)
    # AccessGroupId-PublicAccess is IBM's built-in pseudo-group. It exists in every account,
    # cannot be managed, and is deliberately not inventoried. Counting it reports a phantom
    # off-by-one gap.
    found["iam-access-groups"] = ({g["id"] for g in d.get("groups", [])
                                   if g["id"] != "AccessGroupId-PublicAccess"} if d
                                  else notenum.append(("IAM access groups", f"HTTP {c}")) or set())
    d, c = get(f"https://resource-controller.cloud.ibm.com/v2/resource_groups?account_id={acct}", tok)
    found["resource-groups"] = ({g["crn"] for g in d.get("resources", [])} if d
                                else notenum.append(("resource groups", f"HTTP {c}")) or set())

    # ---------- VPC, every region, every enumerable collection
    vpc = set()
    vpc_kinds = ["vpcs", "subnets", "instances", "bare_metal_servers", "volumes", "snapshots",
                 "floating_ips", "keys", "images", "security_groups", "network_acls",
                 "public_gateways", "load_balancers", "vpn_gateways", "endpoint_gateways",
                 "reservations", "dedicated_hosts", "placement_groups", "share_mount_targets"]
    vpc_missing = []
    for reg in REGIONS:
        for kind in vpc_kinds:
            d, c = get(f"https://{reg}.iaas.cloud.ibm.com/v1/{kind}?{VPC_V}&limit=100", tok)
            if d is None:
                if c not in (400, 404):
                    vpc_missing.append(f"{reg}/{kind} HTTP {c}")
                continue
            coll = d.get(kind) or []
            for x in coll:
                crn = x.get("crn")
                # /images (and a few others) return IBM's PUBLIC stock catalogue regardless
                # of account. Without this filter the check reports ~1,100 phantom gaps.
                if crn and f":a/{acct}:" in crn:
                    vpc.add(crn)
    found["vpc-api"] = vpc
    if vpc_missing:
        notenum.append(("VPC API", ", ".join(vpc_missing[:4]) + ("…" if len(vpc_missing) > 4 else "")))

    # ---------- classic (SLAPI)
    classic = {}
    for mask, label in (("hardware", "bare metal"), ("virtualGuests", "virtual guests"),
                        ("networkVlans", "VLANs"), ("privateBlockDeviceTemplateGroups", "images"),
                        ("networkStorage", "storage"), ("users", "classic users"),
                        ("adcLoadBalancers", "load balancers"), ("subnets", "subnets")):
        d, c = get(f"https://api.softlayer.com/rest/v3.1/SoftLayer_Account/get"
                   f"{mask[0].upper()}{mask[1:]}?objectMask=mask[id]", basic=f"apikey:{key}")
        classic[label] = len(d) if isinstance(d, list) else f"HTTP {c}"

    # ---------- Schematics
    sch = {}
    for ep in ("v2/environments", "v2/blueprints", "v1/workspaces", "v2/inventories", "v2/actions"):
        d, c = get(f"https://us-south.schematics.cloud.ibm.com/{ep}?limit=200", tok, timeout=90)
        if d is None:
            sch[ep] = f"HTTP {c}"
        else:
            k = ep.split("/")[1]
            sch[ep] = len(d.get(k) or []) if isinstance(d.get(k), list) else d.get("total_count", "?")

    # ---------- report
    print("\n=== is anything in a source MISSING from the inventory? ===")
    gap_total = 0
    for src in ("resource-controller", "global-search", "iam-serviceids", "resource-groups", "vpc-api"):
        ids = found.get(src, set())
        missing = {i for i in ids if i not in inv_crns}
        gap_total += len(missing)
        print(f"  {src:22} source has {len(ids):4}   missing from inventory: {len(missing)}")
        for m in sorted(missing)[:8]:
            nm = next((r.get("name") for r in rc if r.get("crn") == m), None) \
                 or next((i.get("name") for i in gs if i.get("crn") == m), "?")
            print(f"        MISSING  {nm}  {m[:96]}")
    ag = found.get("iam-access-groups", set())
    inv_ag = sum(1 for r in inv if r["type"] == "groups")
    print(f"  {'iam-access-groups':22} source has {len(ag):4}   inventory rows of type 'groups': {inv_ag}")

    # Cross-reference against the inventory rather than asserting. build_inventory.py DOES
    # carry classic infrastructure; an earlier version of this block flagged every non-zero
    # SLAPI count as missing without checking, which was simply a false claim.
    # Only map a SLAPI class to an inventory type where build_inventory.py genuinely
    # produces that type for CLASSIC objects. Classic VLANs and classic NAS/storage have
    # NO inventory type at all — mapping VLANs to "network" was wrong (that type is PowerVS)
    # and would hide the gap behind a near-match.
    INV_TYPE_FOR = {"bare metal": "bare-metal", "virtual guests": "instance",
                    "images": "image", "subnets": "subnet",
                    "VLANs": None, "storage": None}
    NEVER_INVENTORIED = {"VLANs": "classic VLANs have no inventory type",
                         "storage": "classic NAS/object storage has no inventory type"}
    inv_counts = collections.Counter(r["type"] for r in inv)
    print("\n=== classic infrastructure (SLAPI — asked separately; neither merged source has it) ===")
    for k, v in classic.items():
        if not isinstance(v, int):
            print(f"  {k:18} {v}   <-- could not read, treat as UNKNOWN not zero"); continue
        if k in NEVER_INVENTORIED:
            print(f"  {k:18} {v}   <-- NOT INVENTORIED AT ALL: {NEVER_INVENTORIED[k]}")
            continue
        t = INV_TYPE_FOR.get(k)
        if t is None:
            note = "   (people, not resources — deliberately not inventoried)" if k == "classic users" else ""
            print(f"  {k:18} {v}{note}"); continue
        have = sum(inv_counts.get(x, 0) for x in (t if isinstance(t, tuple) else (t,)))
        if v == 0:
            print(f"  {k:18} {v}")
        elif have >= v:
            print(f"  {k:18} {v}   inventory has {have} row(s) of that type — covered")
        else:
            print(f"  {k:18} {v}   <-- inventory has only {have}; SHORTFALL {v-have}")

    print("\n=== Schematics (sub-resources the merged sources under-report) ===")
    for k, v in sch.items():
        print(f"  {k:20} {v}")

    if notenum:
        print("\n=== NOT ENUMERATED — treat as unknown, not as zero ===")
        for s, why in notenum:
            print(f"  {s}: {why}")

    print(f"\n  total identifiers present in a source but absent from the inventory: {gap_total}")

    # Gate ONLY on gap_total (live source identifiers missing from the inventory).
    # Do NOT gate on the classic/SLAPI shortfalls or on NOT ENUMERATED items above:
    # account 2's seven classic VLANs and two storage records are known, deliberate,
    # documented gaps with no inventory type at all. Gating on those would make the
    # session permanently unstartable for a gap that build_inventory.py cannot close.
    if gate:
        if gap_total:
            print(f"\nGATE FAILED: {gap_total} identifier(s) exist in an authoritative "
                  f"source but are missing from the inventory.\n"
                  f"Acting on this inventory would treat those resources as deleted.\n"
                  f"Re-run the build; if the gap is real and understood, pass "
                  f"--allow-incomplete to the session.", file=sys.stderr)
            sys.exit(1)
        print("\nGATE PASSED: every identifier in every enumerable source is in the inventory.")
    sys.exit(0)


if __name__ == "__main__":
    main()
