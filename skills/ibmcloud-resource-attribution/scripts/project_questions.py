#!/usr/bin/env python3
"""Work out the SHORT list of project questions only a human can answer.

IBM Cloud records no project attribute at all. Project tags therefore come from a human.
The job of this script is to make that a handful of questions rather than one per resource.

Method:

  1. Group resources into components along edges that genuinely imply "same project":
     a cluster and the objects it generated, a volume and the instance it is attached to,
     a floating IP and what it is bound to, a snapshot and its source volume.

     Deliberately NOT used: `in-resource-group` and `in-vpc`. Both are routinely
     multi-project — a Default group holds everyone's work, and a shared VPC can hold
     several owners. Using them would recreate the name-rule mistake with extra steps.

  2. For each component, look at the project tags already present:
       exactly one distinct project  -> propagate it to the untagged members. No question.
       none                          -> ASK. This is real work with no project.
       more than one                 -> ASK. Conflict, or a genuinely shared component.

  3. Placeholder tags (`default`, `untracked`) count as no project.

Output is a numbered question list, largest first, each naming the resources it settles.

    python3 scripts/project_questions.py IC_API_KEY_3
"""
from __future__ import annotations
import json, os, sys, urllib.parse
import concurrent.futures as cf
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from relationships import Graph
from ibmcloud_truth import _req, TAGAPI

# Edges that mean "these belong to the same piece of work".
SAME_PROJECT = {"belongs-to-cluster", "attached-to", "bound-to", "snapshot-of",
                "sends-to", "writes-to", "booted-with-key"}
# Tags that look like an answer but are not one.
PLACEHOLDER = {"default", "untracked", "iam-defaults", "unassigned-user"}


def all_tags(tok, crn):
    d = _req(f"{TAGAPI}?attached_to={urllib.parse.quote(crn, safe='')}", tok)[1]
    return sorted(t["name"] for t in d.get("items", []))


def project_tags(tags):
    return {t.split(":", 1)[1] for t in tags if t.startswith("project:")} - PLACEHOLDER


def main():
    acct = sys.argv[1]
    g = Graph(acct).build()

    # union-find over same-project edges
    parent = {}
    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]; x = parent[x]
        return x
    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb: parent[ra] = rb

    for s, rel, d, note in g.edges:
        if rel in SAME_PROJECT:
            union(s, d)

    # only real, live resources are worth asking about
    real = [k for k, n in g.nodes.items()
            if k.startswith("crn:") and n.get("state") not in ("removed", "gone")]
    for k in real: find(k)

    print(f"account {g.account}: {len(real)} live resources", file=sys.stderr)
    with cf.ThreadPoolExecutor(12) as ex:
        raw_tags = dict(zip(real, ex.map(lambda c: all_tags(g.tok, c), real)))
    tags = {k: project_tags(v) for k, v in raw_tags.items()}

    # context a human needs to RECOGNISE the work: who built it, when, where, what it touches
    rc = {i["crn"]: i for i in getattr(g, "instances", []) if i.get("crn")}
    users = {}
    ud = _req(f"https://user-management.cloud.ibm.com/v2/accounts/{g.account}/users?limit=100",
              g.tok)[1]
    for u in ud.get("resources", []):
        users[u["iam_id"]] = f'{u.get("firstname","")} {u.get("lastname","")}'.strip()

    def context(members):
        who, when, rgs, regions, owners, neigh = set(), [], set(), set(), set(), set()
        mem = set(members)
        for m in members:
            i = rc.get(m, {})
            cb = i.get("created_by", "")
            if cb.startswith("IBMid-"):
                who.add(users.get(cb, cb))
            elif cb:
                who.add("automation")
            if i.get("created_at"): when.append(i["created_at"][:10])
            if i.get("resource_group_id"): rgs.add(g.nodes.get(f"rg:{i['resource_group_id']}", {}).get("name") or "?")
            parts = m.split(":")
            if len(parts) > 5 and parts[5]: regions.add(parts[5])
            for t in raw_tags.get(m, []):
                if t.startswith("owner:"): owners.add(t.split(":", 1)[1])
        for s_, rel, d_, note in g.edges:
            if s_ in mem and d_ not in mem:
                nm = g.nodes.get(d_, {}).get("name")
                if nm: neigh.add(f"{rel} {nm}")
            elif d_ in mem and s_ not in mem:
                nm = g.nodes.get(s_, {}).get("name")
                if nm: neigh.add(f"{nm} {rel} this")
        return {"deployed_by": sorted(who), "created": (min(when) if when else None),
                "resource_groups": sorted(rgs), "regions": sorted(regions),
                "owner_tags": sorted(owners), "connected_to": sorted(neigh)[:8]}

    comp = defaultdict(list)
    for k in real:
        comp[find(k)].append(k)

    answered, ask_none, ask_conflict, propagate = [], [], [], 0
    for root, members in comp.items():
        found = set()
        for m in members: found |= tags.get(m, set())
        if len(found) == 1:
            answered.append((found.pop(), members))
            propagate += sum(1 for m in members if not tags.get(m))
        elif not found:
            ask_none.append(members)
        else:
            ask_conflict.append((sorted(found), members))

    print(f"\n{'='*74}\nPROJECT ATTRIBUTION — what I can settle, and what needs you\n{'='*74}")
    print(f"\n  components with one clear project : {len(answered)}"
          f"   ({propagate} untagged resources inherit it, no question needed)")
    print(f"  components with NO project        : {len(ask_none)}   <- questions for you")
    print(f"  components with CONFLICTING       : {len(ask_conflict)}   <- questions for you")

    qs = ([("no project", None, m) for m in ask_none] +
          [("conflict", f, m) for f, m in ask_conflict])
    qs.sort(key=lambda x: -len(x[2]))

    print(f"\n{'='*74}\n{len(qs)} QUESTIONS, biggest first\n{'='*74}")
    ctxs = {}
    for i, (kind, found, members) in enumerate(qs[:40], 1):
        names = [g.nodes[m].get("name") or "?" for m in members]
        types = {g.nodes[m].get("type") for m in members}
        c = context(members); ctxs[i] = c
        print(f"\nQ{i}. {len(members)} resource(s)"
              + (f" — currently tagged {found}" if found else " — no project"))
        for nm in sorted(set(names))[:6]:
            print(f"      {nm}")
        if len(set(names)) > 6:
            print(f"      … and {len(set(names))-6} more")
        print(f"      types        : {', '.join(sorted(t for t in types if t))[:78]}")
        if c["deployed_by"]: print(f"      deployed by  : {', '.join(c['deployed_by'])}")
        if c["owner_tags"]:  print(f"      owner tag    : {', '.join(c['owner_tags'])}")
        if c["created"]:     print(f"      first created: {c['created']}")
        if c["resource_groups"]: print(f"      resource grp : {', '.join(c['resource_groups'])}")
        if c["regions"]:     print(f"      region       : {', '.join(c['regions'])}")
        for n in c["connected_to"]:
            print(f"      connected    : {n[:70]}")
    if len(qs) > 40:
        print(f"\n  … and {len(qs)-40} smaller questions")

    # This is a point-in-time write-up, not something a later run should overwrite in
    # place — it belongs in data/history/, the same place earlier rounds' copies moved to.
    hist = os.path.join(os.getcwd(), "data", "history")
    out_dir = hist if os.path.isdir(hist) else (
        os.path.join(os.getcwd(), "data") if os.path.isdir(os.path.join(os.getcwd(), "data")) else os.getcwd())
    out = os.path.join(out_dir, f"project-questions-{g.account[:8]}.json")
    json.dump([{"q": i + 1, "kind": k, "current": f, "context": context(mem),
                "answer": "", "resources": [
                {"name": g.nodes[m].get("name"), "type": g.nodes[m].get("type"), "crn": m}
                for m in mem]} for i, (k, f, mem) in enumerate(qs)],
              open(out, "w"), indent=1)
    print(f"\nwritten to {out}")


if __name__ == "__main__":
    main()
