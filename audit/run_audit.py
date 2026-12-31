#!/usr/bin/env python3
"""Audit one IBM Cloud account and print the result as one JSON document on stdout.

    IC_API_KEY_AA=<key> python3 -I audit/run_audit.py

The key is read from the environment variable IC_API_KEY_AA only, and is never written
to disk. Progress goes to stderr as "PROGRESS <text>" lines.

This is a thin adapter over the vendored attribution scripts in audit/vendor (copied from
claude-skills; audit/vendor/SOURCE.md records the differences). Their traps, and how this
file avoids them:

- build_inventory loads data/current/accounts.json from the working directory at
  import. The adapter writes that file in a temp dir, holding the NAME of the key
  variable (never the key), changes into the dir, then imports. The dir is deleted on
  exit, success or failure.
- build_inventory.main() writes a CSV and reads .env, so it is not called. Its
  per-account loop is repeated here with the vendored token/get/post/csv_row/COLUMNS,
  so the rows are exactly the vendored shape.
- relationships.Graph reads the key from os.environ by variable name. Its stages are run
  one at a time so one failure does not lose the rest, and its HTTP reads are wrapped
  so a failed read is recorded instead of silently becoming an empty list.

Every per-source, per-region and per-resource failure is recorded in "unchecked".
Only a failure to mint a token (exit 2) or a bug (exit 1) stops the audit.
"""
import concurrent.futures as cf
import datetime
import importlib
import json
import os
import shutil
import sys
import tempfile
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
VENDOR = os.path.join(HERE, "vendor")
for _p in (VENDOR, HERE):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import net  # noqa: E402

# Before anything else touches the network: every urlopen, the vendored scripts' included,
# goes only to IBM Cloud hosts over https and never follows a redirect.
net.install()

import activity_tracker  # noqa: E402
import classic_owner  # noqa: E402
import vpc_links  # noqa: E402

KEY_VAR = "IC_API_KEY_AA"
LABEL = "this"
SEARCH_PAGE_CAP = 40          # build_inventory.main() stops after 40 pages; so do we
TAG_WORKERS = 10
GRAPH_PAGE_CAP = 50           # pages per relationship-graph collection (100 items each)
USER_PAGE_CAP = 50
GRAPH_STAGES = ("_resource_controller", "_vpc", "_clusters", "_keyprotect",
                "_observability", "_transit", "_iam")
NOT_RECORDED = "not recorded by IBM"
UNKNOWN = "unknown, no audit record"


class TokenFailed(RuntimeError):
    """IAM would not mint a token for the key. The audit cannot start."""


def progress(text):
    print(f"PROGRESS {text}", file=sys.stderr, flush=True)


def import_vendor(tmp, account_id):
    """Write the account list (variable NAME only) into tmp, chdir there, import vendor."""
    os.makedirs(os.path.join(tmp, "data", "current"), exist_ok=True)
    with open(os.path.join(tmp, "data", "current", "accounts.json"), "w") as fh:
        json.dump([{"n": "1", "label": LABEL, "account_id": account_id,
                    "key_var": KEY_VAR}], fh)
    os.chdir(tmp)
    return (importlib.import_module("build_inventory"),
            importlib.import_module("relationships"),
            importlib.import_module("ibmcloud_truth"))


# ---------------------------------------------------------------- inventory

def _search_items(bi, tok, unchecked):
    items, cursor, page = [], None, 0
    try:
        while True:
            payload = {"query": "*", "fields": bi.FIELDS}
            if cursor:
                payload["search_cursor"] = cursor
            d = bi.post(bi.SEARCH + "?limit=1000", tok, payload)
            batch = d.get("items", [])
            items += batch
            cursor = d.get("search_cursor")
            page += 1
            if not batch or not cursor:
                break
            if page >= SEARCH_PAGE_CAP:
                unchecked.append({"scope": "global search",
                                  "reason": f"stopped after {page} pages; more remain"})
                break
    except Exception as e:  # noqa: BLE001
        unchecked.append({"scope": "global search", "reason": str(e)})
    return items


def _controller_items(bi, tok, seen, unchecked):
    host = "resource-controller.cloud.ibm.com"
    rc, url = [], f"https://{host}/v2/resource_instances?limit=100"
    try:
        while url:
            url = url if url.startswith("http") else f"https://{host}" + url
            net.check_url(url, host=host)
            d = bi.get(url, tok)
            rc += d.get("resources", [])
            url = d.get("next_url")
    except Exception as e:  # noqa: BLE001
        unchecked.append({"scope": "resource controller", "reason": str(e)})
    out = []
    for r in rc:
        if not r.get("crn") or r["crn"] in seen:
            continue
        seen.add(r["crn"])
        parts = r["crn"].split(":")
        out.append({"type": "resource-instance", "name": r.get("name"), "crn": r["crn"],
                    "tags": [], "service_name": r.get("resource_id"),
                    "region": r.get("region_id") or (parts[5] if len(parts) > 5 else None),
                    "resource_group_id": r.get("resource_group_id"),
                    "doc": {"created_by": r.get("created_by"),
                            "created_at": r.get("created_at")}})
    return out


def _lookup(bi, tok, url, key, scope, unchecked):
    try:
        return bi.get(url, tok).get(key, [])
    except Exception as e:  # noqa: BLE001
        unchecked.append({"scope": scope, "reason": str(e)})
        return []


def _users(bi, tok, account_id, unchecked):
    """Every account user. limit caps at 100 (higher returns 412), so follow next_url."""
    host = "user-management.cloud.ibm.com"
    base = f"https://{host}"
    url, users, page = f"{base}/v2/accounts/{account_id}/users?limit=100", [], 0
    while url:
        if page >= USER_PAGE_CAP:
            unchecked.append({"scope": "account users",
                              "reason": f"stopped after {page} pages; more remain"})
            break
        page += 1
        try:
            net.check_url(url, host=host)
            d = bi.get(url, tok)
        except Exception as e:  # noqa: BLE001
            unchecked.append({"scope": "account users", "reason": f"page {page} failed: {e}"})
            break
        users += d.get("resources", [])
        nxt = d.get("next_url")
        url = urllib.parse.urljoin(base, nxt) if nxt else None
    return users


def _fetch_tags(bi, tok, items, unchecked):
    """Overwrite each item's tags from the tagging API. A failed call keeps search tags."""
    def one(item):
        enc = urllib.parse.quote(item["crn"], safe="")
        try:
            return item, [t["name"] for t in
                          bi.get(f"{bi.TAGAPI}?attached_to={enc}", tok).get("items", [])], None
        except Exception as e:  # noqa: BLE001
            return item, None, str(e)

    with cf.ThreadPoolExecutor(TAG_WORKERS) as ex:
        for item, tags, err in ex.map(one, [i for i in items if i.get("crn")]):
            if err is None:
                item["tags"] = tags
            else:
                unchecked.append({"scope": f"tags: {item['crn']}", "reason": err})


def _controller_creators(bi, truth, tok, items, unchecked):
    """Read created_by from the resource controller for items search gave no creator.

    Global Search leaves doc.created_by empty for most VPC objects, but the resource
    controller, read by the resource's own CRN, records it (ibmcloud_truth FACTS,
    "resource creator"). 404 or 410 means it keeps no record of that type: not a failure.
    """
    todo = [i for i in items if i.get("crn") and i.get("type") not in bi.NO_CREATOR_TYPES
            and not (i.get("doc") or {}).get("created_by")]

    def one(item):
        return item, truth._req(f"{truth.RC}/{urllib.parse.quote(item['crn'], safe='')}", tok)

    with cf.ThreadPoolExecutor(TAG_WORKERS) as ex:
        for item, (code, body) in ex.map(one, todo):
            if code == 200 and isinstance(body, dict) and body.get("created_by"):
                doc = item.setdefault("doc", {})
                doc["created_by"] = body["created_by"]
                doc["created_at"] = doc.get("created_at") or body.get("created_at")
            elif code not in (200, 404, 410):
                why = body.get("__error__") if isinstance(body, dict) else None
                unchecked.append({"scope": f"resource controller: {item['crn']}",
                                  "reason": why or f"HTTP {code}"})


def _classic_items(devices, items):
    """SLAPI devices that search did not list become items of their own."""
    have = {classic_owner.key_of(i.get("crn")) for i in items}
    return [{"type": d["kind"], "name": d["name"], "crn": d["crn"], "tags": [],
             "service_name": d["kind"], "region": d["region"], "doc": {}}
            for d in devices if (d["kind"], d["id"]) not in have]


# ---------------------------------------------------------------- relationships

def _why(code, body):
    err = body.get("__error__") if isinstance(body, dict) else None
    return err or f"HTTP {code}"


def _graph(rel, unchecked):
    """Build the vendored relationship graph, one stage at a time."""
    class RecordingGraph(rel.Graph):
        def __init__(self, key_var):
            super().__init__(key_var)
            self.failed = []

        def get(self, url):
            code, body = rel._req(url, self.tok)
            if code != 200:
                self.failed.append((url, _why(code, body)))
                return body
            return self._rest_of_pages(url, body)

        def _rest_of_pages(self, url, body):
            """The vendored stages read one page (limit=100). Follow next.href and merge
            every list into the first page, so the stage sees the whole collection."""
            host = urllib.parse.urlsplit(url).netloc
            page = 1
            while isinstance(body, dict):
                link = body.get("next")
                nxt = link.get("href") if isinstance(link, dict) else None
                if not nxt:
                    break
                nxt = urllib.parse.urljoin(url, nxt)
                if urllib.parse.urlsplit(nxt).netloc != host:
                    self.failed.append((url, "next page is on another host; not followed; "
                                             "relationships incomplete"))
                    break
                if page >= GRAPH_PAGE_CAP:
                    self.failed.append((url, f"stopped after {page} pages; "
                                             "relationships incomplete"))
                    break
                page += 1
                code, more = rel._req(nxt, self.tok)
                if code != 200 or not isinstance(more, dict):
                    self.failed.append((url, f"page {page} failed: {_why(code, more)}; "
                                             "relationships incomplete"))
                    break
                for k, v in more.items():
                    if isinstance(v, list) and isinstance(body.get(k), list):
                        body[k] = body[k] + v
                body["next"] = more.get("next")
            if isinstance(body, dict):
                body.pop("next", None)   # paging is finished here; callers must not follow it again
            return body

        def _keyprotect(self):
            # The vendored stage swallows a failed registrations read with `continue`.
            # Same calls and edges, but a failure is recorded.
            for i in getattr(self, "instances", []):
                if i.get("resource_id") != "kms" and "kms" not in (i.get("crn") or ""):
                    continue
                region = (i.get("crn") or "").split(":")[5]
                url = f"https://{region}.kms.cloud.ibm.com/api/v2/keys/registrations"
                try:
                    net.check_url(url)
                    r = urllib.request.Request(url)
                    r.add_header("Authorization", "Bearer " + self.tok)
                    r.add_header("bluemix-instance", i.get("guid") or "")
                    r.add_header("Accept", "application/json")
                    r.add_header("User-Agent", "curl/8.7.1")
                    with urllib.request.urlopen(r, timeout=60) as fh:
                        d = json.load(fh)
                except Exception as e:  # noqa: BLE001
                    self.failed.append((f"{url} ({i.get('name')})", str(e)))
                    continue
                for reg in d.get("resources", []):
                    self.edge(i["crn"], "encrypts", reg.get("resourceCrn", "?"),
                              "preventKeyDeletion" if reg.get("preventKeyDeletion") else "")

    try:
        g = RecordingGraph(KEY_VAR)
    except BaseException as e:  # Graph raises SystemExit when the key variable is missing
        unchecked.append({"scope": "relationships", "reason": str(e) or type(e).__name__})
        return [], []
    for stage in GRAPH_STAGES:
        progress(f"relationships: {stage.strip('_').replace('_', ' ')}")
        try:
            getattr(g, stage)()
        except Exception as e:  # noqa: BLE001
            unchecked.append({"scope": f"relationships: {stage}", "reason": str(e)})
    try:
        progress("relationships: vpc membership")
        have = {(s, r, d) for s, r, d, _n in g.edges}
        extra = [e for e in vpc_links.links(g.get, rel.REGIONS, g.edges)
                 if (e["src"], e["rel"], e["dst"]) not in have]
        g.edges.extend((e["src"], e["rel"], e["dst"], e["note"]) for e in extra)
    except Exception as e:  # noqa: BLE001
        unchecked.append({"scope": "relationships: vpc membership", "reason": str(e)})
    dangling = []
    try:
        dangling = [{"src": s, "rel": r, "dst": d, "verdict": v, "why": w}
                    for s, r, d, _note, v, w in g.dangling()]
    except Exception as e:  # noqa: BLE001
        unchecked.append({"scope": "relationships: dangling check", "reason": str(e)})
    for url, why in dict.fromkeys(getattr(g, "failed", [])):
        p = urllib.parse.urlsplit(url)
        unchecked.append({"scope": f"relationships: {p.netloc}{p.path}", "reason": why})
    edges = [{"src": s, "rel": r, "dst": d, "note": n} for s, r, d, n in g.edges]
    return edges, dangling


# ---------------------------------------------------------------- creators

def _row(bi, item, who, groups):
    row = dict(zip(bi.COLUMNS, bi.csv_row(LABEL, item, who, groups)))
    row["tags"] = list(item.get("tags") or [])
    return row


def _attribute(bi, item, row, classic, at_found, who):
    """Set created_by / created_by_source in the spec's order. Never guessed."""
    if item.get("type") in bi.NO_CREATOR_TYPES:
        # Spec 5.5: service IDs and access groups have no creator in IBM Cloud. Decided
        # before any Classic or Activity Tracker lookup, whatever those would say.
        row.update(created_by=NOT_RECORDED, iam_id="", created_by_source="not-recorded-by-ibm")
        return
    if row["created_by"] != "-":
        row["created_by_source"] = "resource-controller"
        return
    dev = classic.get(classic_owner.key_of(row["crn"]))
    if dev and dev["username"]:
        row.update(created_by=dev["username"], created_by_source="classic-order")
        if row["created_at"] == "-" and dev["created"]:
            row["created_at"] = dev["created"]
        return
    ev = at_found.get(row["crn"])
    if ev:
        import tidy_owner  # here, not at the top: tidy_owner imports this module
        iid = ev["iid"]
        if tidy_owner._is_platform_id(iid):
            who_made_it = "(automation)"
        elif iid.startswith("IBMid-"):
            who_made_it = who.get(iid) or iid
        else:
            who_made_it = f"not known ({iid})"
        row.update(created_by=who_made_it, iam_id=iid, created_by_source="activity-tracker")
        if row["created_at"] == "-" and ev["time"]:
            row["created_at"] = ev["time"][:10]
        return
    row.update(created_by=UNKNOWN, iam_id="", created_by_source="unknown")


# ---------------------------------------------------------------- the audit

def inventory(bi, truth, tok, account_id, api_key, unchecked):
    """The inventory half of the audit: (items, rows, who), with items and rows in step.

    items are the merged search/controller/Classic records (tags from the tagging API,
    resource_group_id kept); rows are the vendored CSV shape plus created_by_source; who
    maps IAM id to display name. Failures are appended to `unchecked`. Shared with
    run_tidy, which needs the same evidence without the relationship graph.
    """
    progress("reading account users and resource groups")
    who = {u["iam_id"]: f'{u.get("firstname", "")} {u.get("lastname", "")}'.strip()
           for u in _users(bi, tok, account_id, unchecked) if u.get("iam_id")}
    groups = {g["id"]: g["name"] for g in _lookup(
        bi, tok, "https://resource-controller.cloud.ibm.com/v2/resource_groups"
        f"?account_id={account_id}", "resources", "resource groups", unchecked)}

    progress("reading global search")
    items = _search_items(bi, tok, unchecked)
    progress("reading the resource controller")
    items += _controller_items(bi, tok, {i.get("crn") for i in items}, unchecked)

    progress("reading Classic infrastructure orders")
    devices, cu = classic_owner.owners(api_key, account_id)
    unchecked += cu
    items += _classic_items(devices, items)
    classic = {(d["kind"], d["id"]): d for d in devices}

    progress("reading creators from the resource controller")
    _controller_creators(bi, truth, tok, items, unchecked)
    progress(f"reading tags for {len(items)} resources")
    _fetch_tags(bi, tok, items, unchecked)
    rows = [_row(bi, i, who, groups) for i in items]

    gaps = [r for i, r in zip(items, rows)
            if r["created_by"] == "-" and i.get("type") not in bi.NO_CREATOR_TYPES]
    at_found = {}
    if gaps:
        progress(f"searching Activity Tracker history for {len(gaps)} creators")
        at_found, au = activity_tracker.creators(tok, get=bi.get)
        unchecked += au
    for i, r in zip(items, rows):
        _attribute(bi, i, r, classic, at_found, who)
    return items, rows, who


def collect(bi, rel, truth, tok, account_id, api_key):
    unchecked = []
    items, rows, who = inventory(bi, truth, tok, account_id, api_key, unchecked)

    progress("mapping relationships")
    edges, dangling = _graph(rel, unchecked)

    order = (bi.COLUMNS.index("owner"), bi.COLUMNS.index("type"), bi.COLUMNS.index("name"))
    rows.sort(key=lambda r: tuple(str(r[bi.COLUMNS[c]]) for c in order))
    return {"account_id": account_id,
            "generated_at": datetime.datetime.now(datetime.timezone.utc)
                                    .strftime("%Y-%m-%dT%H:%M:%SZ"),
            "inventory": rows, "relationships": edges, "dangling": dangling,
            "unchecked": unchecked}


def run(api_key, tmp_parent=None):
    """The whole audit as a dict. The temp dir is removed whatever happens."""
    old = os.getcwd()
    tmp = tempfile.mkdtemp(prefix="aa-audit-", dir=tmp_parent)
    try:
        truth = importlib.import_module("ibmcloud_truth")
        progress("minting a token")
        try:
            tok = truth.mint(api_key)
            account_id = truth.account_of(tok)
        except Exception as e:  # noqa: BLE001
            raise TokenFailed(f"could not mint an IAM token: {type(e).__name__}") from None
        bi, rel, _ = import_vendor(tmp, account_id)
        return collect(bi, rel, truth, tok, account_id, api_key)
    finally:
        os.chdir(old)
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    key = os.environ.get(KEY_VAR, "")
    if not key:
        print(f"{KEY_VAR} is not set", file=sys.stderr)
        return 2
    try:
        out = run(key)
    except TokenFailed as e:
        print(str(e), file=sys.stderr)
        return 2
    json.dump(out, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
