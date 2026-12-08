#!/usr/bin/env python3
"""Audit owner: tags against what IBM actually records.

Two independent, authoritative evidence sources:
  1. resource controller  created_by            -> service instances, clusters, VMware, Schematics
  2. VPC instance         initialization.keys   -> the SSH key injected at creation

Read-only. Writes data/cache/audit.tsv and prints a summary.

Usage:  ~/.claude/skills/ibmcloud-resource-attribution/ic audit
"""
import json, os, re, sys, urllib.parse, urllib.request, concurrent.futures as cf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import accounts as _accounts   # noqa: E402  (path set immediately above)

# THE REPO IS THE WORKING DIRECTORY, never this file's parent — see build_inventory.py's
# note. This tool lives in the skill, which carries no estate data; `ic` is run FROM the
# repo root and asserts it is there before dispatching.
ROOT = os.getcwd()

# WHICH accounts is data, not code: data/current/accounts.json. load() raises rather than
# returning an empty list, so this never audits nothing and calls it a clean estate.
ACCOUNTS = _accounts.by_number_full(
    _accounts.load(os.path.join(ROOT, "data", "current", "accounts.json")))
REGIONS = ["us-south", "us-east", "eu-de", "eu-gb", "eu-es", "jp-tok",
           "jp-osa", "au-syd", "ca-tor", "ca-mon", "br-sao"]
VER = "version=2026-08-07&generation=2"
TAGAPI = "https://tags.global-search-tagging.cloud.ibm.com/v3/tags"


def env():
    out = {}
    with open(os.path.join(ROOT, ".env")) as fh:
        for line in fh:
            line = line.strip()
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                out[k] = v
    return out


def req(url, token=None, data=None, method=None):
    r = urllib.request.Request(url, data=data, method=method)
    if token:
        r.add_header("Authorization", "Bearer " + token)
    r.add_header("Accept", "application/json")
    # The VPC API sits behind a WAF that 403s urllib's default User-Agent.
    r.add_header("User-Agent", "curl/8.7.1")
    try:
        with urllib.request.urlopen(r, timeout=60) as fh:
            return json.load(fh)
    except Exception:
        return {}


def token(apikey):
    body = urllib.parse.urlencode({
        "grant_type": "urn:ibm:params:oauth:grant-type:apikey",
        "apikey": apikey}).encode()
    r = urllib.request.Request("https://iam.cloud.ibm.com/identity/token", data=body)
    r.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(r, timeout=60) as fh:
        return json.load(fh)["access_token"]


def norm(first, last):
    return re.sub(r"[^a-z]", "", ((first or "") + (last or "")).lower())


def owner_tags(tok, crn):
    d = req(f"{TAGAPI}?attached_to={urllib.parse.quote(crn, safe='')}", tok)
    return sorted(i["name"] for i in d.get("items", []) if i["name"].startswith("owner:"))


def main():
    e = env()
    rows = []
    for n, rec in ACCOUNTS.items():
        acct = rec["account_id"]
        tok = token(_accounts.api_key(rec, e))

        users = req(f"https://user-management.cloud.ibm.com/v2/accounts/{acct}/users?limit=100", tok)
        byid = {u["iam_id"]: norm(u.get("firstname"), u.get("lastname"))
                for u in users.get("resources", [])}

        # Team tags are deliberate, not errors. Build membership so that
        # "created by a member of the tagged team" counts as a match.
        teams = {}
        teams["exampleco"] = {norm(u.get("firstname"), u.get("lastname"))
                              for u in users.get("resources", [])
                              if "@example.com" in (u.get("email") or "").lower()}
        grps = req(f"https://iam.cloud.ibm.com/v2/groups?account_id={acct}", tok)
        for g in grps.get("groups", []):
            if re.search(r"cpes", g.get("name", ""), re.I):
                mem = req(f"https://iam.cloud.ibm.com/v2/groups/{g['id']}/members?account_id={acct}", tok)
                teams["ao-cpes-team"] = {byid.get(m["iam_id"], "") for m in mem.get("members", [])}
        print(f"acct{n}: teams " + ", ".join(f"{k}={len(v)}" for k, v in teams.items()), file=sys.stderr)

        def verdict(tagstr, ev):
            if not tagstr:
                return "UNTAGGED"
            tagged = {t.split(":", 1)[1] for t in tagstr.split("+")}
            if ev in tagged:
                return "MATCH"
            if any(ev in teams.get(t, set()) for t in tagged):
                return "MATCH-TEAM"
            if tagged == {"unknown"}:
                return "ATTRIBUTABLE"   # tagged unknown but IBM records a creator
            return "ANOMALY"

        # ---- source 1: resource controller created_by, following next_url ----
        insts, url = [], "https://resource-controller.cloud.ibm.com/v2/resource_instances?limit=100"
        while url:
            d = req(url if url.startswith("http") else "https://resource-controller.cloud.ibm.com" + url, tok)
            insts += d.get("resources", [])
            url = d.get("next_url")
        print(f"acct{n}: {len(insts)} resource instances", file=sys.stderr)

        targets = [i for i in insts if str(i.get("created_by", "")).startswith("IBMid-")]

        def check_ri(i):
            ev = byid.get(i["created_by"], "departed-" + i["created_by"])
            tg = owner_tags(tok, i["crn"])
            tgs = "+".join(tg) if tg else ""
            v = verdict(tgs, ev)
            return [f"acct{n}", v,
                    i.get("resource_id", "?").split(":")[4] if ":" in i.get("resource_id", "") else "instance",
                    i.get("name", "-"), tgs or "none", "owner:" + ev, "created_by", i["crn"]]

        with cf.ThreadPoolExecutor(12) as ex:
            rows += list(ex.map(check_ri, targets))

        # ---- source 2: VPC instances, SSH key at creation ----
        vsis = []
        for r in REGIONS:
            for i in req(f"https://{r}.iaas.cloud.ibm.com/v1/instances?{VER}&limit=100", tok).get("instances", []):
                vsis.append((r, i["id"], i["name"], i["crn"]))
        print(f"acct{n}: {len(vsis)} VPC instances", file=sys.stderr)

        def check_vsi(t):
            r, iid, nm, crn = t
            keys = [k["name"] for k in req(
                f"https://{r}.iaas.cloud.ibm.com/v1/instances/{iid}/initialization?{VER}", tok).get("keys", [])]
            tg = owner_tags(tok, crn)
            tgs = "+".join(tg) if tg else "none"
            if not keys:
                return [f"acct{n}", "NO-EVIDENCE", "instance", nm, tgs, "-", "no ssh key", crn]
            return [f"acct{n}", "KEY", "instance", nm, tgs, ",".join(keys), "ssh-key", crn]

        with cf.ThreadPoolExecutor(12) as ex:
            rows += list(ex.map(check_vsi, vsis))

    out_dir = os.path.join(ROOT, "data", "cache")
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, "audit.tsv")
    with open(out, "w") as fh:
        for r in rows:
            fh.write("\t".join(str(x) for x in r) + "\n")

    from collections import Counter
    c = Counter(r[1] for r in rows)
    print("\n=== verdicts ===")
    for k, v in c.most_common():
        print(f"  {v:>4}  {k}")
    print(f"\nwrote {out} ({len(rows)} rows)")


if __name__ == "__main__":
    main()
