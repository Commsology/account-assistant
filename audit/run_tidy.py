#!/usr/bin/env python3
"""Find what can be tidied up in one IBM Cloud account; print the result as JSON on stdout.

    IC_API_KEY_AA=<key> python3 -I audit/run_tidy.py
    IC_API_KEY_AA=<key> python3 -I audit/run_tidy.py --verify-one <class> <region> <id>

The key is read from the environment variable IC_API_KEY_AA only and never written to
disk. Progress goes to stderr as "PROGRESS <text>" lines. Exit codes: 0 done, 2 the key
could not be turned into a token, 1 a bug.

Output: {"account_id", "findings": [{"class", "id", "crn", "region", "name", "verdict",
"reason"}], "unchecked": [{"scope", "reason"}]}. verdict is "yes", "no" or "unverified".
Two more classes come from the inventory (tidy_owner.py): "owner-tag-missing" (also
"suggested_owner", "evidence") and "in-default-group". They share the one token.

The candidate/verified contract (references/incidents.md in the attribution skill): the
sweeps produce candidates only, and ONLY a probe in the vendored verify_candidates.py may
say "yes". A class with no probe, and a probe that raises, stay "unverified".

This is a thin adapter over the vendored scripts (see audit/vendor/SOURCE.md):

- orphan_sweep2 loads data/current/accounts.json from the working directory at import and
  main() reads the key from a .env. The adapter writes accounts.json in a temp dir
  holding the NAME of the key variable (never the key), changes into it, and feeds main()
  the key through its env() hook. The temp dir is deleted on exit, success or failure.
  main() prints a summary on stdout; that is captured, so stdout stays one JSON document.
- Sweep 2 aborts on one unreadable read by design. That is caught and recorded as one
  unchecked entry; sweep 1 and the verifier carry on.
- verify_candidates.main() works on a TSV file; its PROBERS are called here in-process,
  with the same per-row contract (raise becomes unverified, no probe stays unverified).
"""
import concurrent.futures as cf
import contextlib
import csv
import importlib
import io
import json
import os
import re
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
VENDOR = os.path.join(HERE, "vendor")
for _p in (VENDOR, HERE):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import net  # noqa: E402

# Before anything else touches the network: https to IBM Cloud hosts only, no redirects.
net.install()

import sweep_vpc  # noqa: E402
import tidy_owner  # noqa: E402

KEY_VAR = "IC_API_KEY_AA"
LABEL = "acct1"
NO_PROBE = "no check exists for this class"
VERDICTS = ("yes", "no", "unverified")


class TokenFailed(RuntimeError):
    """IAM would not mint a token for the key. Nothing can be checked."""


def progress(text):
    print(f"PROGRESS {text}", file=sys.stderr, flush=True)


def import_vendor(tmp, account_id):
    """Write the account list (variable NAME only) into tmp, chdir there, import vendor."""
    os.makedirs(os.path.join(tmp, "data", "current"), exist_ok=True)
    with open(os.path.join(tmp, "data", "current", "accounts.json"), "w") as fh:
        json.dump([{"n": "1", "label": LABEL, "account_id": account_id,
                    "key_var": KEY_VAR}], fh)
    os.chdir(tmp)
    sweep2 = importlib.import_module("orphan_sweep2")
    # Imported once per process; point it at this run's dir and account.
    sweep2.ROOT = tmp
    sweep2.ACCOUNTS = [(LABEL, account_id, KEY_VAR)]
    return sweep2, importlib.import_module("verify_candidates")


def _mint(vc, api_key):
    try:
        tok = vc.mint(api_key)
        return tok, vc.account_of(tok)
    except Exception as e:  # noqa: BLE001
        raise TokenFailed(f"could not mint an IAM token: {type(e).__name__}") from None


def probe(vc, row, ctx):
    """One row through its probe, with verify_candidates.main()'s contract."""
    prober = vc.PROBERS.get(row["class"])
    if prober is None:
        return "unverified", NO_PROBE
    try:
        verdict, reason = prober(row, ctx)
    except Exception as e:  # noqa: BLE001
        return "unverified", f"check raised {type(e).__name__}: {e}"
    if verdict not in VERDICTS:
        return "unverified", f"check gave an unusable answer: {verdict!r}"
    return verdict, reason


def run_sweep2(sweep2, api_key, tmp, unchecked):
    """Sweep 2's candidate rows. If it aborts, one unchecked entry and no rows."""
    sweep2.env = lambda: {KEY_VAR: api_key}
    sink = io.StringIO()
    try:
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            sweep2.main()
        with open(os.path.join(tmp, "data", "cache", "orphans2.tsv"), newline="") as fh:
            return list(csv.DictReader(fh, delimiter="\t"))
    except Exception as e:  # noqa: BLE001
        m = re.search(r"https://([a-z0-9-]+)\.iaas\.cloud\.ibm\.com", str(e))
        unchecked.append({"scope": f"sweep 2, region {m.group(1)}" if m else "sweep 2",
                          "reason": f"{type(e).__name__}: {e} (no sweep 2 candidates were produced)"})
        return []


def _has_more(page, key):
    """True when a list response says there is another page: a next link, or a total past this page."""
    if page.get("next"):
        return True
    total = page.get("total_count", page.get("total"))
    return isinstance(total, int) and total > (page.get("offset") or 0) + len(page.get(key) or [])


def page_checks(sweep2, tok, account_id, unchecked):
    """Sweep 2 reads only the first page of several lists and says nothing about the rest.
    Read the same first pages (same URLs, same page sizes) and record any that have more,
    so a long list is never reported as fully checked. The vendored script is unchanged."""
    ver = sweep2.VER
    iam = "https://iam.cloud.ibm.com"
    reads = []
    for r in sweep2.REGIONS:
        base = f"https://{r}.iaas.cloud.ibm.com/v1"
        for name, path in (("keys", "keys"), ("security groups", "security_groups"),
                           ("subnets", "subnets"), ("instances", "instances"),
                           ("bare metal servers", "bare_metal_servers")):
            reads.append((name, r, f"{base}/{path}?{ver}&limit=100", path))
    reads.append(("service IDs", "global", f"{iam}/v1/serviceids?account_id={account_id}&pagesize=100", "serviceids"))
    reads.append(("access groups", "global", f"{iam}/v2/groups?account_id={account_id}", "groups"))

    def one(read):
        name, region, url, key = read
        scope = f"sweep 2 read only the first page of {name} in {region}"
        try:
            return (scope, "") if _has_more(sweep2.req(url, tok) or {}, key) else None
        except Exception as e:  # noqa: BLE001
            return (f"sweep 2 page check of {name} in {region}",
                    f"{type(e).__name__}: {e} (whether there are more pages is not known)")

    with cf.ThreadPoolExecutor(11) as ex:
        for hit in ex.map(one, reads):
            if hit:
                scope, why = hit
                unchecked.append({"scope": scope, "reason": why or
                                  "the list has more pages and sweep 2 did not read them, so resources on later pages were not checked"})


def verify_all(vc, rows, ctx):
    findings = []
    for n, r in enumerate(rows, 1):
        verdict, reason = probe(vc, r, ctx)
        findings.append({"class": r["class"], "id": r["id"], "crn": None,
                         "region": r["region"], "name": r["name"],
                         "resource_group": r.get("resource_group") or None,
                         "verdict": verdict, "reason": reason})
        if n % 25 == 0:
            progress(f"verified {n} of {len(rows)}")
    findings.sort(key=lambda f: (f["class"], f["region"], f["name"], f["id"]))
    return findings


def run(api_key, tmp_parent=None):
    """The whole finder as a dict. The temp dir is removed whatever happens."""
    old = os.getcwd()
    tmp = tempfile.mkdtemp(prefix="aa-tidy-", dir=tmp_parent)
    try:
        progress("minting a token")
        vc_first = importlib.import_module("verify_candidates")
        tok, account_id = _mint(vc_first, api_key)
        sweep2, vc = import_vendor(tmp, account_id)
        unchecked = []

        progress("sweep 1: VPC resources")
        rows, vpc_unchecked = sweep_vpc.sweep(sweep2.req, tok, list(sweep2.REGIONS))
        unchecked += vpc_unchecked

        progress("sweep 2: keys, security groups, subnets, service IDs, groups")
        before = len(unchecked)
        rows += run_sweep2(sweep2, api_key, tmp, unchecked)
        if len(unchecked) == before:       # an aborted sweep 2 read nothing, so there is no first page to report
            page_checks(sweep2, tok, account_id, unchecked)

        progress(f"verifying {len(rows)} candidates")
        findings = verify_all(vc, rows, {"tok": tok, "account": account_id})

        progress("owner tags and default resource group")
        group_by_id = {}
        try:
            findings += tidy_owner.findings(
                importlib.import_module("build_inventory"),
                importlib.import_module("ibmcloud_truth"), tok, account_id, api_key, unchecked,
                group_by_id)
        except Exception as e:  # noqa: BLE001
            unchecked.append({"scope": "owner tags and default group",
                              "reason": f"{type(e).__name__}: {e} (no owner or group findings)"})
        for f in findings:      # sweep findings the VPC API gave no group
            f["resource_group"] = (f.get("resource_group") or group_by_id.get(f["id"])
                                   or tidy_owner.NOT_KNOWN)
        return {"account_id": account_id, "findings": findings, "unchecked": unchecked}
    finally:
        os.chdir(old)
        shutil.rmtree(tmp, ignore_errors=True)


def verify_one(api_key, cls, region, rid):
    """Just one probe: {"verdict", "reason"} for one resource, by class, region and ID."""
    vc = importlib.import_module("verify_candidates")
    tok, account_id = _mint(vc, api_key)
    verdict, reason = probe(vc, {"class": cls, "region": region, "id": rid, "name": ""},
                            {"tok": tok, "account": account_id})
    return {"verdict": verdict, "reason": reason}


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    key = os.environ.get(KEY_VAR, "")
    if argv and (argv[0] != "--verify-one" or len(argv) != 4):
        print("usage: run_tidy.py [--verify-one <class> <region> <id>]", file=sys.stderr)
        return 1
    if not key:
        print(f"{KEY_VAR} is not set", file=sys.stderr)
        return 2
    try:
        out = verify_one(key, *argv[1:]) if argv else run(key)
    except TokenFailed as e:
        print(str(e), file=sys.stderr)
        return 2
    json.dump(out, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
