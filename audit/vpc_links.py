"""Which VPC each audit item belongs to, for the account diagram.

The vendored relationship graph records VPC membership only for subnets and virtual
servers. This module adds the same "in-vpc" edge (item CRN -> VPC CRN) for bare metal
servers, load balancers, VPN gateways, file shares, block volumes and VPC clusters. It
only reads, using the paged `get` the audit already uses. An item whose VPC cannot be
found gets no edge, so it stays "not linked to a VPC" in the diagram.
"""
import concurrent.futures as cf
import urllib.parse

VER = "version=2026-08-07&generation=2"
CLUSTERS = "https://containers.cloud.ibm.com/global/v2/vpc/getClusters"
WORKERS = 8


PAGE_CAP = 50


def _list(get, url, key):
    """Every item of a collection: follows next.href on the same host until there is no
    next page. (The audit's own get already merges pages, so then there is nothing to
    follow; this keeps the module correct with a plain get.)"""
    out, page, seen = [], 0, {url}
    host = urllib.parse.urlsplit(url).netloc
    while url and page < PAGE_CAP:
        page += 1
        body = get(url)
        items = body.get(key) if isinstance(body, dict) else None
        out += [i for i in items if isinstance(i, dict)] if isinstance(items, list) else []
        link = body.get("next") if isinstance(body, dict) else None
        nxt = link.get("href") if isinstance(link, dict) else None
        url = urllib.parse.urljoin(url, nxt) if nxt else None
        if url and (urllib.parse.urlsplit(url).netloc != host or url in seen):
            break
        seen.add(url)
    return out


def _crn(ref):
    return ref.get("crn") if isinstance(ref, dict) else None


def _region(get, region):
    """(vpc_crns, edges) found in one region. Volumes are resolved by the caller."""
    base = f"https://{region}.iaas.cloud.ibm.com/v1"
    vpcs = [v["crn"] for v in _list(get, f"{base}/vpcs?{VER}&limit=100", "vpcs") if v.get("crn")]
    subnet_vpc = {s["crn"]: _crn(s.get("vpc")) for s in
                  _list(get, f"{base}/subnets?{VER}&limit=100", "subnets") if s.get("crn")}
    edges = []

    def add(src, dst):
        if src and dst:
            edges.append((src, dst))

    for b in _list(get, f"{base}/bare_metal_servers?{VER}&limit=100", "bare_metal_servers"):
        add(b.get("crn"), _crn(b.get("vpc")))
    for lb in _list(get, f"{base}/load_balancers?{VER}&limit=100", "load_balancers"):
        subs = lb.get("subnets") or []
        add(lb.get("crn"), next((subnet_vpc[_crn(s)] for s in subs
                                 if subnet_vpc.get(_crn(s))), None))
    for g in _list(get, f"{base}/vpn_gateways?{VER}&limit=100", "vpn_gateways"):
        add(g.get("crn"), subnet_vpc.get(_crn(g.get("subnet"))))
    for sh in _list(get, f"{base}/shares?{VER}&limit=100", "shares"):
        if not sh.get("crn") or not sh.get("mount_targets") or not sh.get("id"):
            continue
        mts = _list(get, f"{base}/shares/{sh['id']}/mount_targets?{VER}&limit=100",
                    "mount_targets")
        add(sh["crn"], next((_crn(m.get("vpc")) for m in mts if _crn(m.get("vpc"))), None))
    volumes = {}
    for v in _list(get, f"{base}/volumes?{VER}&limit=100", "volumes"):
        inst = next((_crn(a.get("instance")) for a in v.get("volume_attachments") or []
                     if _crn(a.get("instance"))), None)
        if v.get("crn") and inst:
            volumes[v["crn"]] = inst
    return vpcs, edges, volumes


def links(get, regions, known_edges=()):
    """in-vpc edges as dicts {src, rel, dst, note}. known_edges are the graph's own
    edges (tuples), used to find the VPC of the server a volume is attached to."""
    with cf.ThreadPoolExecutor(WORKERS) as ex:
        per_region = list(ex.map(lambda r: _region(get, r), regions))
    vpcs = [c for r in per_region for c in r[0]]
    pairs = [e for r in per_region for e in r[1]]
    vpc_of = {s: d for s, rel, d, *_ in known_edges if rel == "in-vpc"}
    vpc_of.update(pairs)
    for r in per_region:
        for vol, inst in r[2].items():
            if vpc_of.get(inst):
                pairs.append((vol, vpc_of[inst]))
    by_id = {c.rsplit(":", 1)[-1]: c for c in vpcs}
    clusters = get(CLUSTERS)
    for c in clusters if isinstance(clusters, list) else []:
        if not isinstance(c, dict) or not c.get("crn"):
            continue
        target = next((by_id[v] for v in c.get("vpcs") or [] if v in by_id), None)
        if target:
            pairs.append((c["crn"], target))
    return [{"src": s, "rel": "in-vpc", "dst": d, "note": ""}
            for s, d in dict.fromkeys(pairs)]
