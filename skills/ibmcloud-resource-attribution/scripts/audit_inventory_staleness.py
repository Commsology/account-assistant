#!/usr/bin/env python3
"""Prove whether an inventory file is still true.

    ~/.claude/skills/ibmcloud-resource-attribution/ic stale                  # all accounts
    ~/.claude/skills/ibmcloud-resource-attribution/ic stale --account 2
    ~/.claude/skills/ibmcloud-resource-attribution/ic stale --account 2 --dead-only

WHY THIS EXISTS
`build_inventory.py` merges the global search index with the resource controller and
records no `state` column. Two consequences:

  * The resource controller soft-deletes: a removed resource returns HTTP 200 with
    state "removed", not 404. Without a state column it looks live.
  * The search index drops deleted objects tens of minutes to hours late. Service IDs,
    classic images and Activity Tracker objects come from there, so they linger.

So an inventory file cannot be trusted by age alone. This probes each row against the
authoritative API for its type and reports what is actually gone.

Read-only. Exit code 1 if any dead row is found, so it can gate a refresh.
"""
import csv, json, os, sys, urllib.parse, urllib.request, urllib.error, collections

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import accounts as _accounts   # noqa: E402  (path set immediately above)

# THE REPO IS THE WORKING DIRECTORY, never this file's parent — see build_inventory.py's
# note. This tool lives in the skill, which carries no estate data; `ic` is run FROM the
# repo root and asserts it is there before dispatching.
ROOT = os.getcwd()

# WHICH accounts is data, not code: data/current/accounts.json. Keyed by 'n' so a row's
# account number resolves straight to its record — including key_var, the whole point of
# this lookup: no tool here composes a credential variable name from the number.
ACCOUNTS = _accounts.by_number_full(
    _accounts.load(os.path.join(ROOT, "data", "current", "accounts.json")))

RC = "https://resource-controller.cloud.ibm.com/v2/resource_instances/"
IAM = "https://iam.cloud.ibm.com/v1/serviceids/"
ATK = "https://us-south.atracker.cloud.ibm.com/api/v2/"
MR = "https://us-south.metrics-router.cloud.ibm.com/api/v3/"
SLAPI = "https://api.softlayer.com/rest/v3.1/"

DEAD = ("removed", "pending_reclamation", "gone(404)")

# Row types this script knows how to probe. Anything else is reported as "not probed"
# rather than silently assumed live — an unchecked row is not evidence of anything.
PROBEABLE = {"resource-instance", "serviceid", "route", "target", "image"}


def env():
    # THE REPO IS THE WORKING DIRECTORY, never this file's parent — see build_inventory.py's
    # note. This tool lives in the skill, which carries no estate data; `ic` is run FROM the
    # repo root and asserts it is there before dispatching.
    for line in open(os.path.join(os.getcwd(), ".env")):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def token(apikey):
    body = urllib.parse.urlencode({
        "grant_type": "urn:ibm:params:oauth:grant-type:apikey", "apikey": apikey}).encode()
    r = urllib.request.Request("https://iam.cloud.ibm.com/identity/token", data=body)
    r.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(r, timeout=60) as fh:
        return json.load(fh)["access_token"]


def _get(url, tok=None, basic=None):
    r = urllib.request.Request(url)
    r.add_header("User-Agent", "curl/8.7.1")
    if tok:
        r.add_header("Authorization", "Bearer " + tok)
    if basic:
        import base64
        r.add_header("Authorization", "Basic " + base64.b64encode(basic.encode()).decode())
    try:
        with urllib.request.urlopen(r, timeout=45) as fh:
            return json.load(fh), None
    except urllib.error.HTTPError as e:
        return None, e.code
    except Exception:
        return None, "err"


def probe(row, tok, apikey, atk_cache):
    """Return the live state of one inventory row."""
    t, crn, name = row["type"], row["crn"], row["name"]

    if t == "resource-instance" and crn.startswith("crn:"):
        d, code = _get(RC + urllib.parse.quote(crn, safe=""), tok)
        if code == 404:
            return "gone(404)"
        return d.get("state", "?") if d else f"http{code}"

    if t == "serviceid":
        # The CRN's last field is the ServiceId-... identifier.
        sid = crn.rsplit(":", 1)[-1] if crn.startswith("crn:") else crn
        if not sid.startswith("ServiceId-"):
            return "not probed"
        d, code = _get(IAM + sid, tok)
        return "gone(404)" if code == 404 else ("active" if d else f"http{code}")

    if t in ("route", "target"):
        # Routes and targets exist in TWO services — Activity Tracker and Metrics Router —
        # and the inventory does not say which. Checking only atracker reports every
        # Metrics Router object as deleted. Both collections are account-global, so fetch
        # each once and treat the row as live if it appears in either.
        if t not in atk_cache:
            names = set()
            for base, ver in ((ATK, "v2"), (MR, "v3")):
                d, _ = _get(base + ("routes" if t == "route" else "targets"), tok)
                names |= {x["name"] for x in (d or {}).get(t + "s", [])}
            atk_cache[t] = names
        return "active" if name in atk_cache[t] else "gone(404)"

    if t == "image" and not crn.startswith("crn:"):
        # Classic private image; the inventory stores the SLAPI id.
        d, code = _get(f"{SLAPI}SoftLayer_Virtual_Guest_Block_Device_Template_Group/"
                       f"{crn}/getObject", basic=f"apikey:{apikey}")
        return "gone(404)" if d is None else "active"

    return "not probed"


def main():
    env()
    path, only, dead_only = "data/cache/inventory.csv", None, False
    args, skip = sys.argv[1:], False
    for i, a in enumerate(args):
        if skip:
            skip = False
            continue
        if a == "--account":
            only, skip = args[i + 1], True
        elif a == "--dead-only":
            dead_only = True
        elif not a.startswith("--"):
            path = a

    rows = list(csv.DictReader(open(path)))
    if only:
        rows = [r for r in rows if r["account"].startswith(only + " ")]
    rows = [r for r in rows if r["type"] in PROBEABLE]

    toks, keys, atk = {}, {}, {}
    counts, bytype, dead = collections.Counter(), collections.Counter(), []
    print(f"probing {len(rows)} probeable rows from {path}"
          f"{f' (account {only})' if only else ''}\n", flush=True)

    for i, r in enumerate(rows, 1):
        acct = r["account"][0]
        if acct not in toks:
            if acct not in ACCOUNTS:
                raise _accounts.AccountListError(
                    f"row {i} names account {acct!r} ({r['account']!r}), which is not "
                    f"in data/current/accounts.json — add it, or fix the inventory row.")
            keys[acct] = _accounts.api_key(ACCOUNTS[acct], os.environ)
            toks[acct] = token(keys[acct])
            atk[acct] = {}
        st = probe(r, toks[acct], keys[acct], atk[acct])
        counts[st] += 1
        bytype[(r["type"], st)] += 1
        if st in DEAD:
            dead.append((acct, st, r["type"], r["name"], r["resource_group"]))
        if i % 50 == 0:
            print(f"  {i}/{len(rows)}…", flush=True)

    if not dead_only:
        print("\n=== live state of every probeable row ===")
        for k, v in counts.most_common():
            print(f"  {v:5}  {k}")
        print("\n=== by row type ===")
        for (t, st), v in sorted(bytype.items()):
            print(f"  {t:20} {st:22} {v}")

    tot = sum(counts.values())
    n = len(dead)
    print(f"\n  {n}/{tot} probed rows are resources that no longer exist"
          f"{f' ({100*n/tot:.1f}%)' if tot else ''}")

    if dead:
        print("\n=== dead rows still counted as inventory ===")
        for a, st, t, nm, rg in sorted(dead):
            print(f"  acct{a}  {st:20} {t:18} {nm[:40]:42} rg={rg}")
        print("\n  This file is STALE. Regenerate with ~/.claude/skills/ibmcloud-resource-attribution/ic refresh before trusting it.")
        print("  Note the search index lags, so a refresh run within ~an hour of a deletion")
        print("  may still list the deleted object.")
    else:
        print("\n  Every probeable row is live. This file is good as of now.")

    sys.exit(1 if dead else 0)


if __name__ == "__main__":
    main()
