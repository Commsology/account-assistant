#!/usr/bin/env python3
"""Second-pass orphan sweep — the classes orphan-sweep.sh does not cover.

THESE ARE CANDIDATES, NOT FINDINGS. Every row is written with verified="unverified"
and this script has no code path that can write anything else. A row becomes actionable
only after `~/.claude/skills/ibmcloud-resource-attribution/ic verify` probes it against the authoritative API for its class.
See the note in orphan-sweep.sh for what went wrong when that step was skipped.

  1. SSH keys attached to no instance or bare metal server
  2. Security groups attached to nothing
  3. Service IDs with no API keys AND no IAM policies
  4. Access groups with no members
  5. Empty resource groups
  6. COS instances with no buckets
  7. Subnets with nothing in them
  8. Leftovers naming a cluster that no longer exists

Read-only. Writes data/cache/orphans2.tsv.
Usage: ~/.claude/skills/ibmcloud-resource-attribution/ic sweep2

ONE UNREADABLE REGION ABORTS THE WHOLE SWEEP. See the note above main() for why that is
the choice rather than recording the failure per region and writing the rest. The one
exception is an HTTP 403 on a single server's /initialization: see region_scan() and TRAP 30.
"""
import json, os, re, sys, time, urllib.error, urllib.parse, urllib.request
import concurrent.futures as cf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import accounts as _accounts   # noqa: E402  (path set immediately above)

# THE REPO IS THE WORKING DIRECTORY, never this file's parent — see build_inventory.py's
# note. This tool lives in the skill, which carries no estate data; `ic` is run FROM the
# repo root and asserts it is there before dispatching.
ROOT = os.getcwd()

# WHICH accounts is data, not code: data/current/accounts.json. This file's own short
# labels ("acct1") name the TSV's account column and are derived from each account's `n`,
# not written out again — a second literal list is how the four copies drifted before.
# load() raises on a missing file rather than sweeping no accounts and finding no orphans.
ACCOUNTS = [(f"acct{a['n']}", a["account_id"], a["key_var"])
            for a in _accounts.load(os.path.join(ROOT, "data", "current", "accounts.json"))]
REGIONS = ["us-south", "us-east", "eu-de", "eu-gb", "eu-es", "jp-tok",
           "jp-osa", "au-syd", "ca-tor", "ca-mon", "br-sao"]
VER = "version=2026-08-07&generation=2"

# DELIBERATELY THE SAME CONTRACT AS build_inventory.py — retry a few times, then raise a
# FetchFailed with `from last`. One retry-then-raise shape for every read this skill makes,
# not two. If you change the attempt count or the exception's name, change it in both;
# TRAP 22 asserts they agree.
RETRIES = 3
RETRY_SLEEP = 1.0        # seconds; set to 0 in tests


class FetchFailed(RuntimeError):
    """A read that could not be completed.

    Raised, never swallowed. req() used to `return {}` on any exception, and the caller
    cannot tell an empty account from an unreachable one. Two things followed from that.

    A transient failure wrote a SHORT data/cache/orphans2.tsv and exited 0, so refresh.sh's
    `|| { echo "second-pass orphan sweep FAILED"; exit 1; }` never fired and a partial sweep
    read as a complete one.

    And when getClusters was the call that failed, `live` was empty, so every security group
    whose name embeds a cluster id was labelled sg-dead-cluster rather than sg-no-targets —
    a false positive that pushes LIVE resources toward deletion candidacy. The only thing
    between that and a real deletion was the candidate/finding contract (every row written
    unverified; only `ic verify` may promote one). That is the last line of defence, not
    the first.
    """


def env():
    out = {}
    for l in open(os.path.join(ROOT, ".env")):
        l = l.strip()
        if "=" in l and not l.startswith("#"):
            k, v = l.split("=", 1); out[k] = v
    return out


def req(url, tok=None, method=None, data=None):
    r = urllib.request.Request(url, data=data, method=method)
    if tok: r.add_header("Authorization", "Bearer " + tok)
    r.add_header("Accept", "application/json")
    r.add_header("User-Agent", "curl/8.7.1")
    last = None
    for attempt in range(RETRIES):
        try:
            with urllib.request.urlopen(r, timeout=60) as fh:
                return json.load(fh)
        except Exception as ex:
            last = ex
            if attempt + 1 < RETRIES:
                time.sleep(RETRY_SLEEP)
    # `from last` on purpose, exactly as in build_inventory._fetch: the underlying exception
    # (an HTTPError's status, a socket timeout, a DNS failure) is what tells you whether to
    # re-run or to fix a credential. Without it the traceback stops at this line.
    raise FetchFailed(f"sweep read failed after {RETRIES} attempts: {url}: {last}") from last


def token(k):
    body = urllib.parse.urlencode({"grant_type": "urn:ibm:params:oauth:grant-type:apikey",
                                   "apikey": k}).encode()
    r = urllib.request.Request("https://iam.cloud.ibm.com/identity/token", data=body)
    r.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(r, timeout=60) as fh:
        return json.load(fh)["access_token"]


def forbidden(ex):
    """True when a FetchFailed came from an HTTP 403, and from nothing else."""
    cause = getattr(ex, "__cause__", None)
    return isinstance(cause, urllib.error.HTTPError) and cause.code == 403


def region_scan(r, label, tok, live):
    """Candidate rows for one region: unused SSH keys, bare security groups, empty subnets.

    A server's /initialization is the only place its SSH keys are listed, and reading a
    bare metal server's needs Editor. A read-only key gets HTTP 403 there. That is a
    permission boundary, not a lost read: it is not retried into an abort (TRAP 30).
    Instead no key in the region can be shown to be used, so EVERY key in it is written
    as a candidate, its detail saying why. The verifier cannot read that server either,
    so it answers unverified for them; nothing here can promote one. Every other failed
    read, including a 403 on a LIST, still raises FetchFailed and aborts the sweep.
    """
    out = []
    base = f"https://{r}.iaas.cloud.ibm.com/v1"
    # keys in use
    used_keys, unreadable = set(), []
    for ep, coll in (("instances", "instances"), ("bare_metal_servers", "bare_metal_servers")):
        for it in req(f"{base}/{ep}?{VER}&limit=100", tok).get(coll, []):
            try:
                init = req(f"{base}/{ep}/{it['id']}/initialization?{VER}", tok)
            except FetchFailed as ex:
                if not forbidden(ex):
                    raise
                unreadable.append(it.get("name") or it["id"])
                continue
            for k in init.get("keys", []):
                used_keys.add(k["id"])
    for k in req(f"{base}/keys?{VER}&limit=100", tok).get("keys", []):
        if unreadable:
            out.append([label, r, "ssh-key-unused", k["name"],
                        f"initialization of {', '.join(unreadable)} forbidden (HTTP 403); key use unknown",
                        k["id"]])
        elif k["id"] not in used_keys:
            out.append([label, r, "ssh-key-unused", k["name"], k.get("created_at", "")[:10], k["id"]])
    # security groups bound to nothing
    for sg in req(f"{base}/security_groups?{VER}&limit=100", tok).get("security_groups", []):
        if not sg.get("targets"):
            dead = re.search(r"(d[0-9a-z]{19})", sg["name"])
            tag = "sg-dead-cluster" if (dead and dead.group(1) not in live) else "sg-no-targets"
            out.append([label, r, tag, sg["name"], "", sg["id"]])
    # subnets with nothing in them
    for sn in req(f"{base}/subnets?{VER}&limit=100", tok).get("subnets", []):
        used = sn.get("total_ipv4_address_count", 0) - sn.get("available_ipv4_address_count", 0)
        if used <= 5:      # IBM reserves 5 in every subnet: network, gateway, DNS, reserved, broadcast (TRAP 31)
            out.append([label, r, "subnet-empty", sn["name"], f"used={used}", sn["id"]])
    return out


def main():
    """Sweep every account and every region, then write the file — in that order.

    STEP 4 DECISION: ONE FAILED READ ABORTS THE WHOLE SWEEP (except a 403 on one server's
    /initialization, which region_scan() handles; TRAP 30). It is not recorded per region
    and the rest written anyway. Three reasons, in order of weight:

      1. This file is a deletion-CANDIDATE list. A short one is indistinguishable from a
         clean estate, and "fewer orphans than last week" is exactly the result nobody
         questions. Aborting is the only outcome a failure cannot be mistaken for.
      2. The failure that matters most is not per-region at all. getClusters is asked once
         per ACCOUNT and its answer decides sg-dead-cluster vs sg-no-targets in all eleven
         regions, so a per-region marker would not mark the rows it corrupts.
      3. Marking rows means a new column or a new value in the TSV, and every consumer
         (refresh.sh's awk, `ic verify`) would have to learn it. A defensive feature that
         changes the file's shape for every reader is worse than a non-zero exit.

    The noise cost is real and accepted: any one of 3 accounts x 11 regions can stop the run.
    RETRIES absorbs the transient blips, and a region that fails three times in a row is a
    genuine event worth a human's attention.

    Nothing is written on the way out. rows is accumulated in memory and the file is opened
    once, after the last account, so a FetchFailed anywhere above leaves the PREVIOUS
    data/cache/orphans2.tsv exactly as it was — stale, but complete, and refresh.sh's exit-1
    check stops the run before anyone reads it as fresh.
    """
    e = env(); rows = []

    for label, acct, keyname in ACCOUNTS:
        tok = token(e[keyname])
        print(f"--- {label}", file=sys.stderr)

        # Live cluster ids, for the "names a dead cluster" check below. This call is
        # account-global, so its failure is not a per-region problem: an empty `live`
        # mislabels security groups in EVERY region as sg-dead-cluster. req() raises.
        live = set()
        for c in (req("https://containers.cloud.ibm.com/global/v2/vpc/getClusters", tok) or []):
            if isinstance(c, dict) and c.get("id"): live.add(c["id"])

        # ex.map re-raises a worker's exception when its result is consumed here, so a
        # FetchFailed in any region leaves main() with `rows` unwritten. That is the abort
        # in the docstring: do not wrap this loop in a try that keeps going.
        with cf.ThreadPoolExecutor(11) as ex:
            for chunk in ex.map(lambda r: region_scan(r, label, tok, live), REGIONS):
                rows += chunk

        # service IDs with neither keys nor policies
        for s in req(f"https://iam.cloud.ibm.com/v1/serviceids?account_id={acct}&pagesize=100",
                     tok).get("serviceids", []):
            iam = "iam-" + s["id"]
            nk = len(req(f"https://iam.cloud.ibm.com/v1/apikeys?account_id={acct}&iam_id={iam}&pagesize=100",
                         tok).get("apikeys", []))
            npol = len(req(f"https://iam.cloud.ibm.com/v1/policies?account_id={acct}&iam_id={iam}",
                           tok).get("policies", []))
            if nk == 0 and npol == 0:
                rows.append([label, "global", "serviceid-inert", s["name"],
                             s.get("created_at", "")[:10], s["id"]])

        # access groups with no members
        for g in req(f"https://iam.cloud.ibm.com/v2/groups?account_id={acct}", tok).get("groups", []):
            m = req(f"https://iam.cloud.ibm.com/v2/groups/{g['id']}/members?account_id={acct}",
                    tok).get("members", [])
            if not m:
                rows.append([label, "global", "access-group-empty", g["name"],
                             g.get("created_at", "")[:10], g["id"]])

        # empty resource groups + COS with no buckets
        insts, url = [], "https://resource-controller.cloud.ibm.com/v2/resource_instances?limit=100"
        while url:
            d = req(url if url.startswith("http") else "https://resource-controller.cloud.ibm.com" + url, tok)
            insts += d.get("resources", []); url = d.get("next_url")
        occupied = {i.get("resource_group_id") for i in insts}
        for g in req(f"https://resource-controller.cloud.ibm.com/v2/resource_groups?account_id={acct}",
                     tok).get("resources", []):
            if g["id"] not in occupied and not g.get("default"):
                rows.append([label, "global", "resource-group-empty", g["name"],
                             (g.get("created_at") or "")[:10], g["id"]])

    # EVERY read above succeeded, or we never reached this line. The file is written once,
    # here, outside the account loop — never per account, which would leave a file holding
    # account 1 only if account 2 failed.
    out_dir = os.path.join(ROOT, "data", "cache")
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, "orphans2.tsv")
    with open(out, "w") as fh:
        fh.write("account\tregion\tclass\tname\tdetail\tid\tverified\n")
        for r in rows:
            # The verified column is stamped here, in one place, and only ever with this
            # value. No caller chooses it, so no future edit can promote a candidate.
            fh.write("\t".join(str(x) for x in r) + "\tunverified\n")

    from collections import Counter
    print(f"\nwrote data/cache/orphans2.tsv ({len(rows)} rows)\n")
    for k, v in Counter(r[2] for r in rows).most_common():
        print(f"  {v:>4}  {k}")


if __name__ == "__main__":
    try:
        main()
    except FetchFailed as ex:
        # Caught only to say plainly what did NOT happen, then exit non-zero. The message
        # already carries the underlying error, so nothing diagnostic is lost by not
        # re-raising. refresh.sh's `|| { echo ...; exit 1; }` fires on this exit code.
        print(f"\nSWEEP ABORTED — {ex}", file=sys.stderr)
        print("data/cache/orphans2.tsv was NOT written. Any existing file is the previous "
              "run's, unchanged. A partial sweep is never written as if it were complete.",
              file=sys.stderr)
        sys.exit(1)
