"""Sweep 1: the VPC candidate rules of orphan-sweep.sh, ported to Python.

orphan-sweep.sh (in the claude-skills attribution skill) uses the ibmcloud CLI, curl and
jq. None of those are in the app's image, so its rules are repeated here against the same
VPC list endpoints, in the style of the vendored orphan_sweep2.py.

THESE ARE CANDIDATES, NOT FINDINGS. Every row is built by row() with verified="unverified"
and no other value is written anywhere. A row becomes actionable only after the vendored
verify_candidates probe for its class says "yes". "Attached to nothing" is a reason to
look, never a reason to act (references/incidents.md: two rows from this sweep, a live
VPC's default security group and a running cluster's group, nearly went on 7 August).

Classes (all twelve that orphan-sweep.sh emits; verify_candidates has a probe for each,
and orphan_sweep2.py covers none of them): volume-unattached, floating-ip-unbound,
file-share-unmounted, dedicated-host-empty, load-balancer-no-pools,
vpn-gateway-no-connections, endpoint-gateway-suspect, public-gateway, snapshot, vpc,
instance, custom-image.

Reads only. The caller passes `req(url, tok)`, which has no method or body, so a write
cannot be made through it. Unlike the shell script, a collection or region that cannot be
read (or a 200 without the collection's key) is reported in the second return value instead of silently becoming "no candidates".
"""
import concurrent.futures as cf
import urllib.parse

VER = "version=2026-08-07&generation=2"      # the sweep's pin, as in orphan-sweep.sh
PAGE_CAP = 50                                  # pages of 100 per collection
REGION_WORKERS = 11


def _name(obj, *path):
    for p in path:
        obj = obj.get(p) if isinstance(obj, dict) else None
    return obj


# (collection path, response key, class, keep(item), detail(item), extra query)
RULES = [
    ("volumes", "volumes", "volume-unattached",
     lambda i: not i.get("volume_attachments") and i.get("status") == "available",
     lambda i: f'{i.get("capacity")}GB {_name(i, "profile", "name")}', ""),
    ("floating_ips", "floating_ips", "floating-ip-unbound",
     lambda i: i.get("target") is None, lambda i: i.get("address"), ""),
    ("shares", "shares", "file-share-unmounted",
     lambda i: not i.get("mount_targets"), lambda i: f'{i.get("size")}GB', ""),
    ("dedicated_hosts", "dedicated_hosts", "dedicated-host-empty",
     lambda i: not i.get("instances"), lambda i: _name(i, "profile", "name"), ""),
    ("load_balancers", "load_balancers", "load-balancer-no-pools",
     lambda i: not i.get("pools"), lambda i: i.get("provisioning_status"), ""),
    ("vpn_gateways", "vpn_gateways", "vpn-gateway-no-connections",
     lambda i: not i.get("connections"), lambda i: i.get("status"), ""),
    ("endpoint_gateways", "endpoint_gateways", "endpoint-gateway-suspect",
     lambda i: i.get("lifecycle_state") != "stable" or not i.get("ips"),
     lambda i: i.get("lifecycle_state"), ""),
    ("public_gateways", "public_gateways", "public-gateway",
     lambda i: True, lambda i: i.get("status"), ""),
    ("snapshots", "snapshots", "snapshot",
     lambda i: i.get("lifecycle_state") == "stable",
     lambda i: f'{i.get("size")}GB src={_name(i, "source_volume", "name") or "GONE"}', ""),
    ("vpcs", "vpcs", "vpc", lambda i: True, lambda i: i.get("status"), ""),
    ("instances", "instances", "instance", lambda i: True,
     lambda i: f'{i.get("status")} vpc={_name(i, "vpc", "name")}', ""),
    ("images", "images", "custom-image", lambda i: True, lambda i: i.get("status"),
     "&visibility=private"),
]


def row(region, cls, item, detail):
    """The only place a candidate row is made, and the only value `verified` ever has."""
    return {"region": region, "class": cls, "name": item.get("name") or "",
            "detail": "" if detail is None else str(detail), "id": item["id"],
            "resource_group": _name(item, "resource_group", "name") or "",
            "verified": "unverified"}


def _pages(req, tok, region, path, key, extra):
    """Every item of one collection, following next.href on the same host. Returns
    (items, problem); problem is None when the whole collection was read."""
    host = f"{region}.iaas.cloud.ibm.com"
    url = f"https://{host}/v1/{path}?{VER}&limit=100{extra}"
    items, page = [], 0
    while url:
        try:
            d = req(url, tok)
        except Exception as e:  # noqa: BLE001
            return items, str(e)
        if not isinstance(d, dict) or not isinstance(d.get(key), list):
            return items, f"the response had no '{key}' list; not treated as empty"
        items += d[key]
        page += 1
        nxt = ((d or {}).get("next") or {}).get("href")
        if not nxt:
            return items, None
        nxt = urllib.parse.urljoin(url, nxt)
        if urllib.parse.urlsplit(nxt).netloc != host:
            return items, "next page is on another host; not followed; list incomplete"
        if page >= PAGE_CAP:
            return items, f"stopped after {page} pages; list incomplete"
        url = nxt
    return items, None


def _region(req, tok, region):
    rows, unchecked = [], []
    for path, key, cls, keep, detail, extra in RULES:
        items, problem = _pages(req, tok, region, path, key, extra)
        rows += [row(region, cls, i, detail(i)) for i in items if keep(i)]
        if problem:
            unchecked.append({"scope": f"VPC sweep: {region} {path}", "reason": problem})
    return rows, unchecked


def sweep(req, tok, regions):
    """(candidate rows, unchecked) over every region. One region failing never stops the rest."""
    def one(region):
        try:
            return _region(req, tok, region)
        except Exception as e:  # noqa: BLE001
            return [], [{"scope": f"VPC sweep: {region}", "reason": str(e)}]

    rows, unchecked = [], []
    with cf.ThreadPoolExecutor(REGION_WORKERS) as ex:
        for r, u in ex.map(one, regions):
            rows += r
            unchecked += u
    return rows, unchecked
