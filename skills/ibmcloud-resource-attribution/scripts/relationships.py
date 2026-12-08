#!/usr/bin/env python3
"""What references what — and which references point at something that no longer exists.

Two jobs:

  1. "What breaks if I delete this?"  -> dependents_of(crn)
  2. "What is broken already?"        -> dangling edges

The second matters more than it sounds. Every genuine problem found on 7 August was a
dangling reference, and each was found by hand, one class at a time:

    atracker route  -> target -> Cloud Logs instance that was deleted
    Key Protect key -> registration -> COS bucket whose instance was deleted
    security group  -> cluster that no longer exists
    snapshot        -> source volume that was deleted
    service ID      -> resource key whose parent COS was deleted

A dangling-edge sweep finds that whole family at once, instead of relying on someone
remembering to look for each one.

Usage:
    python3 scripts/relationships.py IC_API_KEY_1              # build and report
    python3 scripts/relationships.py IC_API_KEY_2 --dangling   # only what is broken
    python3 scripts/relationships.py IC_API_KEY_3 --impact <crn>
"""
from __future__ import annotations
import json, os, re, sys, urllib.parse, urllib.request
import concurrent.futures as cf
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ibmcloud_truth import _env, _req, TAGAPI, RC, mint, account_of  # API mechanics

VER = "version=2026-08-07&generation=2"
REGIONS = ["us-south", "us-east", "eu-de", "eu-gb", "eu-es", "jp-tok",
           "jp-osa", "au-syd", "ca-tor", "ca-mon", "br-sao"]


class Graph:
    def __init__(self, key_var):
        """key_var is the NAME of the .env entry, e.g. "IC_API_KEY_2"."""
        e = _env()
        if key_var not in e:
            raise SystemExit(f"{key_var} not found in .env (have: {', '.join(sorted(e))})")
        self.n = key_var
        self.tok = mint(e[key_var])
        self.account = account_of(self.tok)
        self.nodes = {}                    # key -> {name, type, state}
        self.edges = []                    # (src, relation, dst, note)
        self.live = set()                  # keys known to exist

    # ---------- node helpers ----------
    def node(self, key, name=None, typ=None, state=None, live=None):
        if not key:
            return
        n = self.nodes.setdefault(key, {"name": name, "type": typ, "state": state})
        if name: n["name"] = name
        if typ: n["type"] = typ
        if state: n["state"] = state
        if live: self.live.add(key)

    def edge(self, src, rel, dst, note=""):
        if src and dst:
            self.edges.append((src, rel, dst, note))

    def get(self, url):
        return _req(url, self.tok)[1]

    # ---------- discovery ----------
    def build(self):
        self._resource_controller()
        self._vpc()
        self._clusters()
        self._keyprotect()
        self._observability()
        self._transit()
        self._iam()
        return self

    def _resource_controller(self):
        insts, url = [], f"{RC}?limit=100"
        while url:
            d = self.get(url if url.startswith("http")
                         else "https://resource-controller.cloud.ibm.com" + url)
            insts += d.get("resources", [])
            url = d.get("next_url")
        groups = {g["id"]: g["name"] for g in self.get(
            "https://resource-controller.cloud.ibm.com/v2/resource_groups"
            f"?account_id={self.account}").get("resources", [])}
        for g, nm in groups.items():
            self.node(f"rg:{g}", nm, "resource-group", "active", live=True)
        for i in insts:
            crn = i.get("crn")
            state = i.get("state")
            self.node(crn, i.get("name"), i.get("resource_id"), state,
                      live=(state == "active"))
            if i.get("resource_group_id"):
                self.edge(crn, "in-resource-group", f"rg:{i['resource_group_id']}")
        self.instances = insts

    def _vpc(self):
        def scan(r):
            out, base = [], f"https://{r}.iaas.cloud.ibm.com/v1"
            for vpc in self.get(f"{base}/vpcs?{VER}&limit=100").get("vpcs", []):
                out.append(("node", vpc["crn"], vpc["name"], "vpc", "available"))
            for sn in self.get(f"{base}/subnets?{VER}&limit=100").get("subnets", []):
                out.append(("node", sn["crn"], sn["name"], "subnet", sn.get("status")))
                out.append(("edge", sn["crn"], "in-vpc", sn["vpc"]["crn"], ""))
                if sn.get("public_gateway"):
                    out.append(("edge", sn["crn"], "uses-public-gateway",
                                sn["public_gateway"]["crn"], ""))
            for pg in self.get(f"{base}/public_gateways?{VER}&limit=100").get("public_gateways", []):
                out.append(("node", pg["crn"], pg["name"], "public-gateway", pg.get("status")))
            for v in self.get(f"{base}/volumes?{VER}&limit=100").get("volumes", []):
                out.append(("node", v["crn"], v["name"], "volume", v.get("status")))
                for a in v.get("volume_attachments", []):
                    if a.get("instance"):
                        out.append(("edge", v["crn"], "attached-to", a["instance"]["crn"], ""))
            for f in self.get(f"{base}/floating_ips?{VER}&limit=100").get("floating_ips", []):
                out.append(("node", f["crn"], f["name"], "floating-ip", f.get("status")))
                t = f.get("target") or {}
                if t.get("crn"):
                    out.append(("edge", f["crn"], "bound-to", t["crn"], ""))
            for s in self.get(f"{base}/snapshots?{VER}&limit=100").get("snapshots", []):
                out.append(("node", s["crn"], s["name"], "snapshot", s.get("lifecycle_state")))
                sv = s.get("source_volume") or {}
                # a snapshot whose source volume is gone still names it
                out.append(("edge", s["crn"], "snapshot-of",
                            sv.get("crn") or f"MISSING:volume:{sv.get('name','?')}",
                            "source volume deleted" if not sv.get("crn") else ""))
            for k in self.get(f"{base}/keys?{VER}&limit=100").get("keys", []):
                out.append(("node", k["crn"], k["name"], "ssh-key", "available"))
            for inst in self.get(f"{base}/instances?{VER}&limit=100").get("instances", []):
                out.append(("node", inst["crn"], inst["name"], "instance", inst.get("status")))
                out.append(("edge", inst["crn"], "in-vpc", inst["vpc"]["crn"], ""))
                ini = self.get(f"{base}/instances/{inst['id']}/initialization?{VER}")
                for k in ini.get("keys", []):
                    out.append(("edge", inst["crn"], "booted-with-key", k.get("crn") or
                                f"key:{k.get('id')}", k.get("name", "")))
            return out

        with cf.ThreadPoolExecutor(11) as ex:
            for chunk in ex.map(scan, REGIONS):
                for row in chunk:
                    if row[0] == "node":
                        _, k, nm, t, st = row
                        self.node(k, nm, t, st, live=True)
                    else:
                        _, s, rel, d, note = row
                        self.edge(s, rel, d, note)

    def _clusters(self):
        cl = self.get("https://containers.cloud.ibm.com/global/v2/vpc/getClusters")
        live_ids = set()
        if isinstance(cl, list):
            for c in cl:
                live_ids.add(c["id"])
                self.node(f"cluster:{c['id']}", c["name"], "cluster", c.get("state"), live=True)
        # anything whose NAME embeds a cluster id belongs to that cluster
        for key, n in list(self.nodes.items()):
            m = re.search(r"(d[0-9a-z]{19})", n.get("name") or "")
            if m:
                cid = m.group(1)
                target = f"cluster:{cid}"
                if cid not in live_ids:
                    self.node(target, f"(deleted cluster {cid})", "cluster", "gone")
                self.edge(key, "belongs-to-cluster", target,
                          "" if cid in live_ids else "cluster no longer exists")

    def _keyprotect(self):
        for i in getattr(self, "instances", []):
            if i.get("resource_id") != "kms" and "kms" not in (i.get("crn") or ""):
                continue
            guid = i.get("guid")
            region = (i.get("crn") or "").split(":")[5]
            r = urllib.request.Request(
                f"https://{region}.kms.cloud.ibm.com/api/v2/keys/registrations")
            r.add_header("Authorization", "Bearer " + self.tok)
            r.add_header("bluemix-instance", guid)
            r.add_header("Accept", "application/json")
            r.add_header("User-Agent", "curl/8.7.1")
            try:
                with urllib.request.urlopen(r, timeout=60) as fh:
                    d = json.load(fh)
            except Exception:
                continue
            for reg in d.get("resources", []):
                self.edge(i["crn"], "encrypts", reg.get("resourceCrn", "?"),
                          "preventKeyDeletion" if reg.get("preventKeyDeletion") else "")

    def _observability(self):
        for base, rk, tk, ver in (
            ("https://us-south.atracker.cloud.ibm.com/api/v2", "routes", "targets", ""),
            ("https://us-south.metrics-router.cloud.ibm.com/api/v3", "routes", "targets", "")):
            tg = {t["id"]: t for t in self.get(f"{base}/{tk}").get(tk) or []}
            for t in tg.values():
                self.node(f"target:{t['id']}", t["name"], "log-target",
                          (t.get("write_status") or {}).get("status"), live=True)
                dest = (t.get("cos_endpoint") or t.get("cloudlogs_endpoint") or {}).get("target_crn") \
                       or t.get("destination_crn")
                if dest:
                    self.edge(f"target:{t['id']}", "writes-to", dest,
                              (t.get("write_status") or {}).get("status") or "")
            for rt in self.get(f"{base}/{rk}").get(rk) or []:
                self.node(f"route:{rt['id']}", rt["name"], "log-route", "active", live=True)
                for rule in rt.get("rules", []):
                    for tid in rule.get("target_ids", []) or [x["id"] for x in rule.get("targets", [])]:
                        self.edge(f"route:{rt['id']}", "sends-to", f"target:{tid}")

    def _transit(self):
        for gw in self.get("https://transit.cloud.ibm.com/v1/transit_gateways"
                           "?version=2026-08-07").get("transit_gateways", []):
            self.node(gw["crn"], gw["name"], "transit-gateway", gw.get("status"), live=True)
            for c in self.get(f"https://transit.cloud.ibm.com/v1/transit_gateways/{gw['id']}"
                              f"/connections?version=2026-08-07").get("connections", []):
                self.edge(gw["crn"], "connects", c.get("network_id") or c.get("name", "?"),
                          c.get("status", ""))

    def _iam(self):
        for g in self.get(f"https://iam.cloud.ibm.com/v2/groups?account_id={self.account}"
                          "&limit=100").get("groups", []):
            k = f"ag:{g['id']}"
            mem = self.get(f"https://iam.cloud.ibm.com/v2/groups/{g['id']}/members"
                           f"?account_id={self.account}").get("members", [])
            self.node(k, g["name"], "access-group", f"{len(mem)} members", live=True)
            pol = self.get(f"https://iam.cloud.ibm.com/v1/policies?account_id={self.account}"
                           f"&access_group_id={g['id']}").get("policies", [])
            for p in pol:
                for res in p.get("resources", []):
                    for a in res.get("attributes", []):
                        if a["name"] in ("serviceName", "resourceGroupId", "serviceType"):
                            self.edge(k, "grants-access-to", f"{a['name']}:{a['value']}",
                                      ",".join(r["display_name"] for r in p.get("roles", []))[:40])
            if not mem and pol:
                self.edge(k, "GRANTS-WITH-NO-MEMBERS", f"{len(pol)} policies")

    # ---------- queries ----------
    def _probe(self, crn):
        """Absence from the graph is NOT evidence of deletion - the graph does not
        enumerate every resource type. Go and look."""
        if crn in self._probed:
            return self._probed[crn]
        verdict = None
        parts = crn.split(":")
        if len(parts) > 6 and parts[6].startswith("a/"):
            other = parts[6][2:]
            if other and other != self.account:
                verdict = ("cross-account", f"lives in account {other[:8]}… - not broken")
        if verdict is None:
            code, r = _req(f"{RC}/{urllib.parse.quote(crn, safe='')}", self.tok)
            if code in (404, 410):
                verdict = ("DELETED", f"resource controller HTTP {code}")
            elif r.get("state") == "removed":
                verdict = ("DELETED", f"state=removed at {(r.get('deleted_at') or '')[:19]}")
            elif code == 200:
                verdict = ("exists", f"state={r.get('state')}")
            else:
                verdict = ("unverified", f"resource controller HTTP {code} - could not check")
        self._probed[crn] = verdict
        return verdict

    def dangling(self):
        """Edges whose target is PROVEN gone. Each target is fetched, never assumed."""
        self._probed = {}
        out = []
        cand = []
        for s, rel, d, note in self.edges:
            if rel in ("in-resource-group", "grants-access-to", "GRANTS-WITH-NO-MEMBERS"):
                continue
            if d.startswith("MISSING:"):
                out.append((s, rel, d, note, "DELETED", "source recorded but no longer exists"))
            elif self.nodes.get(d, {}).get("state") in ("removed", "gone"):
                out.append((s, rel, d, note, "DELETED", "known deleted in this graph"))
            elif d.startswith("crn:") and d not in self.nodes:
                cand.append((s, rel, d, note))
        with cf.ThreadPoolExecutor(10) as ex:
            for (s, rel, d, note), (verdict, why) in zip(cand, ex.map(lambda x: self._probe(x[2]), cand)):
                if verdict in ("DELETED", "unverified"):
                    out.append((s, rel, d, note, verdict, why))
                else:
                    self.node(d, d.rsplit(":", 1)[-1][:24], "external", why)
        return out

    def dependents_of(self, key):
        return [(s, rel, note) for s, rel, d, note in self.edges if d == key]

    def depends_on(self, key):
        return [(rel, d, note) for s, rel, d, note in self.edges if s == key]

    def label(self, key):
        n = self.nodes.get(key)
        if not n:
            return key[:70]
        return f"{n.get('name') or '?'} ({n.get('type') or '?'})"


def main():
    if len(sys.argv) < 2:
        print(__doc__); sys.exit(2)
    acct = sys.argv[1]
    g = Graph(acct).build()
    print(f"\naccount {g.account}: {len(g.nodes)} nodes, {len(g.edges)} relationships\n")

    if "--impact" in sys.argv:
        crn = sys.argv[sys.argv.index("--impact") + 1]
        print(f"IF YOU DELETE  {g.label(crn)}\n")
        dep = g.dependents_of(crn)
        if not dep:
            print("  nothing references it — safe from a dependency standpoint")
        for s, rel, note in dep:
            print(f"  BREAKS  {g.label(s)}   ({rel}{' — ' + note if note else ''})")
        print("\nIT DEPENDS ON")
        for rel, d, note in g.depends_on(crn):
            print(f"  {rel:<22} {g.label(d)}{'  — ' + note if note else ''}")
        return

    dang = g.dangling()
    broken = [x for x in dang if x[4] == "DELETED"]
    unsure = [x for x in dang if x[4] == "unverified"]
    print(f"BROKEN REFERENCES (target proven gone) — {len(broken)}\n")
    for s, rel, d, note, verdict, why in broken:
        print(f"  {g.label(s)[:52]:<52} {rel:<20} -> {why}")
        if note: print(f"       note: {note}")
    if unsure:
        print(f"\nCOULD NOT VERIFY — {len(unsure)}  (reported as unknown, not as broken)\n")
        for s, rel, d, note, verdict, why in unsure:
            print(f"  {g.label(s)[:52]:<52} {rel:<20} -> {why}")

    if "--dangling" not in sys.argv:
        empty = [(s, d) for s, rel, d, n in g.edges if rel == "GRANTS-WITH-NO-MEMBERS"]
        if empty:
            print(f"\nACCESS GROUPS GRANTING GRANTS WITH NO MEMBERS — {len(empty)}\n")
            for s, d in empty:
                print(f"  {g.label(s)[:52]:<52} {d}")
        from collections import Counter
        print("\nRELATIONSHIP TYPES FOUND\n")
        for rel, n in Counter(e[1] for e in g.edges).most_common():
            print(f"  {n:>5}  {rel}")


if __name__ == "__main__":
    main()
