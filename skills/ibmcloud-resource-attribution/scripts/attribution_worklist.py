#!/usr/bin/env python3
"""THE list of attribution questions for a human — owner and project, merged, capped.

    python3 attribution_worklist.py IC_API_KEY_1
    python3 attribution_worklist.py IC_API_KEY_3 --cap 15
    python3 attribution_worklist.py IC_API_KEY_1 --json worklist.json

WHAT IT DOES
Splits every live resource three ways, then asks about only the middle group:

  ATTRIBUTED  IBM records an IBMid as the creator. No question — read it, tag it.
  ASK         A person plausibly created it and NOBODY records who. Real question.
              An existing owner tag does NOT settle this for service IDs and access
              groups: IBM records no creator for them, so the tag has no provenance
              unless it carries owner-src:stated. See owner_is_settled().
  PLATFORM    Created by a service ID or the platform itself. No human owner exists
              and never will. Auto-tagged, never asked about.

On a real account this turned 67 unanswerable unknowns into 3 real questions.

THE CLASSIFIER IS A HEURISTIC AND IT IS THE RISKIEST PART OF THIS SCRIPT.
If it wrongly calls something PLATFORM you are never asked, and it is silently
auto-tagged. So it prints its own split every run and names what it is about to
ask about, so a bad call is visible rather than silent. Read that split.

Project questions are merged into the same list rather than asked separately —
the same resource almost always needs both, and a human should see one list.
Project is propagated first along edges that genuinely imply shared work
(cluster->its objects, volume->instance, snapshot->source), never along
resource-group or VPC membership, which are routinely multi-project.
"""
from __future__ import annotations
import json, os, sys, urllib.parse
import concurrent.futures as cf
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from relationships import Graph
from ibmcloud_truth import _req, TAGAPI

SAME_PROJECT = {"belongs-to-cluster", "attached-to", "bound-to", "snapshot-of",
                "sends-to", "writes-to", "booted-with-key"}
PLACEHOLDER = {"default", "untracked", "iam-defaults", "unassigned-user", "unknown"}

# Auto-provisioned regional shells: the broker creates one on first use in a region.
# Nobody chooses to make these, and deleting one just makes it come back.
SHELL_SERVICES = {"container-registry", "schematics", "globalcatalog-collection"}

# Classes where IBM records NO creator, ever. An owner tag here cannot be verified against
# anything: it is either a human's answer or the policy-creator trap, and the tag does not
# say which. Global search reports doc.created_by for a service ID as the POLICY creator —
# whoever granted the permissions, not whoever made it — which names an innocent person.
# Observed live: a service ID tagged owner:asmith whose policy was created by someone else.
NO_CREATOR_CLASSES = {"serviceid", "access-group"}

# Written ONLY when a human dictates the owner. It is the provenance the tag itself lacks.
STATED = "owner-src:stated"


def owner_is_settled(crn, tags, inst, node):
    """Can this resource's owner tag be trusted, or must it be re-asked?"""
    if not tagvals(tags, "owner:"):
        return False, "no owner tag"
    cb = (inst or {}).get("created_by") or ""
    if cb.startswith("IBMid-"):
        return True, "matches a creator IBM records"
    if STATED in tags:
        return True, "a human stated it"
    kind = crn.split(":")[8] if crn.count(":") > 8 else ""
    if kind in NO_CREATOR_CLASSES or node.get("type") in ("serviceid", "groups"):
        return False, ("owner tag has NO provenance — IBM records no creator for this class, "
                       f"so it is either someone's answer or the policy creator. Add {STATED} "
                       "once confirmed")
    return True, "owner tag present and class is not provably unverifiable"


def all_tags(tok, crn):
    d = _req(f"{TAGAPI}?attached_to={urllib.parse.quote(crn, safe='')}", tok)[1]
    return sorted(t["name"] for t in d.get("items", []))


def tagvals(tags, prefix):
    return {t.split(":", 1)[1] for t in tags if t.startswith(prefix)} - PLACEHOLDER


def classify(crn, inst, node):
    """-> (bucket, why). bucket in ATTRIBUTED | ASK | PLATFORM."""
    cb = (inst or {}).get("created_by") or ""

    if cb.startswith("IBMid-"):
        return "ATTRIBUTED", f"created_by {cb}"
    if cb.startswith("iam-ServiceId-") or cb.startswith("crn-"):
        return "PLATFORM", "created by a service ID, not a person"

    svc = crn.split(":")[4] if crn.count(":") > 4 else ""
    kind = crn.split(":")[8] if crn.count(":") > 8 else ""

    # IAM objects: IBM records no creator for service IDs or access groups, ever.
    # The search index reports the POLICY creator instead, which names an innocent
    # person. Never treat that as provenance.
    if kind in ("serviceid",) or svc == "iam-identity":
        return "ASK", "IAM records no creator for service IDs — only a human knows"
    if kind in ("access-group",) or node.get("type") == "groups":
        return "PLATFORM", "IAM access group — platform object, no deployer"

    if svc in SHELL_SERVICES and not kind:
        return "PLATFORM", f"auto-provisioned {svc} regional shell"

    if kind in ("environment", "blueprint"):
        return "PLATFORM", "Schematics sub-record created by the broker"

    if not cb:
        return "ASK", "no creator recorded by any source"
    return "ASK", f"creator '{cb}' is not resolvable to a person"


def serviceid_is_platform(name, policies, cluster_ids):
    """Is this service ID machine-generated rather than something a person made?

    IAM records no creator for a service ID, so the ID itself tells you nothing. But two
    signals do, and both are checkable rather than guessed:

      1. Its name embeds a cluster id — `roks-<clusterid>-xxxx`, `cluster-<clusterid>`.
         ROKS mints these when a cluster is provisioned.
      2. Every one of its IAM policies was created by a SERVICE ID, not a person. A human
         setting up access leaves an IBMid on the policy; the provisioning pipeline does not.

    Returns (True, why) or (False, None). Asking a human "who made roks-d0jj1cmr…-087e?"
    is a question nobody can answer and nobody should have to.
    """
    for prefix in ("roks-", "cluster-"):
        if name.startswith(prefix):
            rest = name[len(prefix):]
            for cid in cluster_ids:
                if rest.startswith(cid):
                    return True, f"minted by cluster {cid}"
    if policies:
        by = {p.get("created_by_id", "") for p in policies}
        if by and all(b.startswith("iam-ServiceId-") or b.startswith("crn-") for b in by):
            return True, "every IAM policy on it was created by a service ID, not a person"
    return False, None


def account_users(tok, account_id):
    """Account members and their team, keyed by iam_id, for the owner-tag comparison.

    limit MUST stay <= 100; above it the API returns HTTP 412 and an EMPTY list, after
    which every lookup reports "not an account member" — indistinguishable from a
    departed user. See FACTS["account users"] in ibmcloud_truth.py.

    One path, called from main() and from session.py — do not inline this a second time.
    """
    users, orgs = {}, {}
    for u in _req(f"https://user-management.cloud.ibm.com/v2/accounts/{account_id}"
                  f"/users?limit=100", tok)[1].get("resources", []):
        users[u["iam_id"]] = f'{u.get("firstname","")} {u.get("lastname","")}'.strip()
        # Team membership by email domain: user@example.com -> "exampleco".
        # A TEAM owner tag on a resource that person created is CORRECT, not a mismatch.
        em = (u.get("email") or "").lower()
        if "@" in em:
            orgs[u["iam_id"]] = em.split("@", 1)[1].split(".")[0]
    return users, orgs


def normalise_name(name):
    """The ONE way a person's display name becomes an owner value. "SAMI KURONEN" -> "samikuronen".

    Exported and kept here, next to owner_mismatch(), because two different files need
    the SAME answer for opposite reasons: this module COMPARES a normalised name against
    an owner tag, and ledger.py STORES the normalised name as the resource's owner. If
    the two ever normalise differently, the value the ledger stores stops matching the
    tag this comparison approved, and nothing anywhere says so. One function, one answer.
    """
    return (name or "").lower().replace(" ", "")


def owner_mismatch(tags, created_by, users, orgs):
    """The ONE place an owner tag is compared against a recorded creator.

    Returns None when the tag is fine, or a reason string when it genuinely disagrees.

    THE TRAP THIS EXISTS FOR: team tags are deliberate, not errors. A naive
    tag-vs-creator comparison once reported 422 "wrong" tags where the real number was
    127 — the rest were correct team tags. The first version of this script rebuilt that
    mistake exactly, flagging ~130 resources tagged owner:exampleco and created by
    @example.com people. Resolve team membership BEFORE calling a mismatch.

    Do not inline this comparison anywhere else. One path, one set of caveats.
    """
    owners = tagvals(tags, "owner:")
    if not owners:
        return "no owner tag"
    if not created_by:
        return None                      # nothing to compare against
    who = users.get(created_by)
    if not who:
        return None                      # creator not resolvable to a person here
    lower = {t.lower() for t in owners}
    if normalise_name(who) in lower:
        return None                      # tagged to the individual who made it
    org = orgs.get(created_by)
    if org and org in lower:
        return None                      # TEAM tag, and the creator is in that team
    return f"tagged {sorted(owners)} but created by {who}"


def main():
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    keyvar, cap, jsonout, skip = args[0], 12, None, False
    for i, a in enumerate(args[1:], 1):
        if skip:
            skip = False; continue
        if a == "--cap":
            cap, skip = int(args[i + 1]), True
        elif a == "--json":
            jsonout, skip = args[i + 1], True

    g = Graph(keyvar).build()

    parent = {}
    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]; x = parent[x]
        return x
    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb: parent[ra] = rb
    for s, rel, d, _n in g.edges:
        if rel in SAME_PROJECT:
            union(s, d)

    # Filter to THIS account. The graph deliberately carries cross-account nodes — a
    # transit gateway in a partner's account, for instance — so that dangling-reference
    # checks can tell "deleted" from "someone else's". Asking who owns a third party's
    # resource is a false question, and on account 2 it produced exactly one.
    real = [k for k, n in g.nodes.items()
            if k.startswith("crn:") and f":a/{g.account}:" in k
            and n.get("state") not in ("removed", "gone")]

    # The relationship graph is built from the resource controller and the VPC API.
    # It does NOT enumerate IAM service IDs — on account 1 that hid all four of them,
    # and the worklist reported zero questions when there were four. Anything the graph
    # cannot see must be added here explicitly, or it is silently never asked about.
    sid_meta = {}
    for sd in _req(f"https://iam.cloud.ibm.com/v1/serviceids?account_id={g.account}"
                   f"&pagesize=100", g.tok)[1].get("serviceids", []):
        crn = sd.get("crn")
        if not crn:
            continue
        sid_meta[crn] = sd
        g.nodes.setdefault(crn, {"name": sd.get("name"), "type": "serviceid"})
        if crn not in real:
            real.append(crn)

    for k in real:
        find(k)
    print(f"account {g.account}: {len(real)} live resources "
          f"({len(sid_meta)} of them IAM service IDs the graph does not carry)", file=sys.stderr)

    with cf.ThreadPoolExecutor(12) as ex:
        raw = dict(zip(real, ex.map(lambda c: all_tags(g.tok, c), real)))

    rc = {i["crn"]: i for i in getattr(g, "instances", []) if i.get("crn")}
    users, orgs = account_users(g.tok, g.account)

    # Cluster ids, so a service ID named after one can be recognised as machine-minted.
    # Deleted clusters count: their service IDs outlive them and are the orphans worth finding.
    cluster_ids = set()
    cd = _req("https://containers.cloud.ibm.com/global/v2/vpc/getClusters", g.tok)[1]
    for c in (cd if isinstance(cd, list) else []):
        cluster_ids.add(c["id"])
    for k in real:
        nm = (g.nodes.get(k, {}) or {}).get("name") or ""
        for pre in ("roks-", "cluster-", "kube-"):
            if nm.startswith(pre):
                cluster_ids.add(nm[len(pre):].rsplit("-", 1)[0])

    buckets, why = {}, {}
    for k in real:
        b, w = classify(k, rc.get(k), g.nodes.get(k, {}))
        if b == "ASK" and k in sid_meta:
            pol = _req(f"https://iam.cloud.ibm.com/v1/policies?account_id={g.account}"
                       f"&iam_id=iam-{sid_meta[k]['id']}", g.tok)[1].get("policies", [])
            plat, pw = serviceid_is_platform(sid_meta[k].get("name") or "", pol, cluster_ids)
            if plat:
                b, w = "PLATFORM", pw
        buckets[k], why[k] = b, w

    # --- resources IBM DOES record a creator for, but whose owner tag is missing or
    # says "unknown". Rule: a creator read from an authoritative API is written without
    # asking. These are actions, not questions.
    autofix = []
    for k in real:
        if buckets[k] != "ATTRIBUTED":
            continue
        cb = (rc.get(k) or {}).get("created_by", "")
        reason = owner_mismatch(raw.get(k, []), cb, users, orgs)
        if reason:
            autofix.append((k, g.nodes.get(k, {}).get("name"), cb, users.get(cb), reason))

    split = defaultdict(int)
    for b in buckets.values():
        split[b] += 1

    print("\n=== how every live resource was classified ===")
    print("    (read this — a wrong PLATFORM call means you are never asked)")
    for b in ("ATTRIBUTED", "ASK", "PLATFORM"):
        print(f"  {split[b]:5}  {b}")
    print("\n  PLATFORM reasons:")
    pr = defaultdict(int)
    for k, b in buckets.items():
        if b == "PLATFORM":
            pr[why[k]] += 1
    for w, n in sorted(pr.items(), key=lambda x: -x[1]):
        print(f"  {n:5}  {w}")

    if autofix:
        print("\n=== TAG WITHOUT ASKING — IBM records a creator, the tag does not match ===")
        for crn, nm, cb, who, reason in autofix:
            label = who or f"{cb} (not a member of this account — departed)"
            print(f"  {str(nm)[:34]:36} -> owner would be {label}")
            print(f"      {reason}")

    # --- what needs an answer -------------------------------------------------
    comp = defaultdict(list)
    for k in real:
        comp[find(k)].append(k)

    questions = []
    for root, members in comp.items():
        askable = [m for m in members if buckets[m] == "ASK"]
        if not askable:
            continue
        projs = set()
        owners = set()
        for m in members:
            projs |= tagvals(raw.get(m, []), "project:")
            owners |= tagvals(raw.get(m, []), "owner:")
        needs_owner, owner_why = [], {}
        for m in askable:
            ok, wy = owner_is_settled(m, raw.get(m, []), rc.get(m), g.nodes.get(m, {}))
            if not ok:
                needs_owner.append(m); owner_why[m] = wy
        needs_proj = len(projs) != 1
        if not needs_owner and not needs_proj:
            continue

        who, when, rgs, regions = set(), [], set(), set()
        for m in members:
            i = rc.get(m, {})
            cb = i.get("created_by", "")
            if cb.startswith("IBMid-"):
                who.add(users.get(cb, cb))
            if i.get("created_at"):
                when.append(i["created_at"][:10])
            if i.get("resource_group_id"):
                rgs.add(g.nodes.get(f"rg:{i['resource_group_id']}", {}).get("name") or "?")
            p = m.split(":")
            if len(p) > 5 and p[5]:
                regions.add(p[5])
        questions.append({
            "size": len(members),
            "resources": [{"name": g.nodes.get(m, {}).get("name") or "?",
                           "crn": m, "why_asking": why[m]} for m in askable],
            "needs_owner": len(needs_owner), "needs_project": needs_proj,
            "owner_doubt": sorted({owner_why[m] for m in needs_owner}),
            "existing_owner_tags": sorted(owners), "existing_project_tags": sorted(projs),
            "deployed_by_others_in_group": sorted(who),
            "created": min(when) if when else None,
            "resource_groups": sorted(rgs), "regions": sorted(regions),
        })

    questions.sort(key=lambda q: (-q["size"], -q["needs_owner"]))
    shown, deferred = questions[:cap], questions[cap:]

    print(f"\n=== {len(questions)} question(s); showing {len(shown)}"
          f"{f', {len(deferred)} deferred to the next review' if deferred else ''} ===\n")
    for n, q in enumerate(shown, 1):
        names = ", ".join(r["name"] for r in q["resources"][:4])
        more = f" (+{len(q['resources'])-4} more)" if len(q["resources"]) > 4 else ""
        need = " and ".join(x for x in (("owner" if q["needs_owner"] else None),
                                        ("project" if q["needs_project"] else None)) if x)
        print(f"{n:2}. {names}{more}")
        print(f"    needs        : {need}")
        print(f"    created      : {q['created'] or 'unknown'}"
              f"   rg: {', '.join(q['resource_groups']) or '-'}"
              f"   region: {', '.join(q['regions']) or '-'}")
        if q["existing_owner_tags"]:
            warn = "  <- UNVERIFIED" if q["needs_owner"] else ""
            print(f"    owner tags   : {', '.join(q['existing_owner_tags'])}{warn}")
        for d in q.get("owner_doubt", []):
            if "NO provenance" in d:
                print(f"    !! {d}")
        if q["existing_project_tags"]:
            print(f"    project tags : {', '.join(q['existing_project_tags'])}")
        if q["deployed_by_others_in_group"]:
            print(f"    others here  : {', '.join(q['deployed_by_others_in_group'])}")
        print(f"    why asking   : {q['resources'][0]['why_asking']}")
        print()

    if deferred:
        print(f"  {len(deferred)} further question(s) held back to keep this to one screen.")
        print("  They are re-asked at the next review, not dropped.")

    if jsonout:
        with open(jsonout, "w") as fh:
            json.dump({"account": g.account, "split": dict(split),
                       "auto_fix": [{"crn": c, "name": n, "created_by": cb,
                                     "resolved": w, "reason": r} for c, n, cb, w, r in autofix],
                       "questions": questions,
                       "auto_tag": [{"crn": k, "reason": why[k]}
                                    for k, b in buckets.items() if b == "PLATFORM"]}, fh, indent=2)
        print(f"\nwrote {jsonout}")


if __name__ == "__main__":
    main()
