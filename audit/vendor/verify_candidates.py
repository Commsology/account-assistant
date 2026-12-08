#!/usr/bin/env python3
"""Promote orphan-sweep CANDIDATES to FINDINGS, one probe at a time.

    python3 verify_candidates.py orphans-2026-08-10.tsv
    python3 verify_candidates.py orphans2-2026-08-10.tsv --account 2
    python3 verify_candidates.py orphans-2026-08-10.tsv --actionable-only

WHY THIS EXISTS
A sweep answers "what looks unattached?". That is a reason to LOOK, never a reason to
act. On 7 August 2026 two rows from a sweep were presented as safe to delete: one was a
live VPC's default security group, the other belonged to a running cluster and carried 21
rules. Both had zero attached targets, which is entirely normal for both.

THE CONTRACT
  * A sweep writes every row with verified="unverified" and has NO code path that can
    write anything else.
  * This script is the only thing that may write "yes" or "no".
  * A class with no prober here stays "unverified" forever. An unchecked row is never
    assumed safe — absence of evidence is not evidence.
  * Only rows with verified="yes" may be offered to a human as deletable.

INPUT   TSV with header: account, region, class, name, detail, id, verified
OUTPUT  the same rows with verified resolved, plus a `verdict` column saying WHY.
        Written to <input>-verified.tsv and summarised on stdout.

Exit code is 0 on a clean run. Use --actionable-only to print just the rows that
survived, which is the list safe to act on.
"""
import csv, json, os, re, sys, urllib.parse, urllib.request, urllib.error, collections

import accounts as _accounts

VPC_V = "version=2026-08-10&generation=2"
UA = "curl/8.7.1"
YES, NO, UNK = "yes", "no", "unverified"


# ---------------------------------------------------------------- plumbing
def env():
    """IC_API_KEY_* from the nearest .env at or above the cwd, else the environment."""
    d = {k: v for k, v in os.environ.items() if k.startswith("IC_API_KEY")}
    here = os.getcwd()
    while True:
        f = os.path.join(here, ".env")
        if os.path.isfile(f):
            for line in open(f):
                line = line.strip()
                if "=" in line and not line.startswith("#"):
                    k, v = line.split("=", 1)
                    d.setdefault(k, v.strip().strip('"').strip("'"))
            break
        nxt = os.path.dirname(here)
        if nxt == here:
            break
        here = nxt
    return d


def mint(api_key):
    body = urllib.parse.urlencode({
        "grant_type": "urn:ibm:params:oauth:grant-type:apikey", "apikey": api_key}).encode()
    r = urllib.request.Request("https://iam.cloud.ibm.com/identity/token", data=body)
    r.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(r, timeout=60) as fh:
        return json.load(fh)["access_token"]


def account_of(token):
    import base64
    p = token.split(".")[1]
    p += "=" * (-len(p) % 4)
    return json.loads(base64.urlsafe_b64decode(p))["account"]["bss"]


def get(url, tok):
    """Returns (json, None) or (None, status). Never raises."""
    r = urllib.request.Request(url)
    r.add_header("Authorization", "Bearer " + tok)
    r.add_header("User-Agent", UA)
    try:
        with urllib.request.urlopen(r, timeout=45) as fh:
            return json.load(fh), None
    except urllib.error.HTTPError as e:
        return None, e.code
    except Exception:
        return None, "err"


def search(ctx, query):
    """Global search POST: (json, None) or (None, status). Never raises.

    A separate named function beside get() rather than urllib inline, for the same reason
    get() is one: a test can replace it. The one prober that needs it — resource groups,
    where the resource controller is blind to VPC objects — had no way to be tested while
    the call was built by hand inside it.
    """
    r = urllib.request.Request(
        "https://api.global-search-tagging.cloud.ibm.com/v3/resources/search?limit=100",
        data=json.dumps({"query": query}).encode(), method="POST")
    r.add_header("Authorization", "Bearer " + ctx["tok"])
    r.add_header("Content-Type", "application/json")
    r.add_header("User-Agent", UA)
    try:
        with urllib.request.urlopen(r, timeout=45) as fh:
            return json.load(fh), None
    except urllib.error.HTTPError as e:
        return None, e.code
    except Exception:
        return None, "err"


# ---------------------------------------------------------------- shared reads
# Three helpers every prober below leans on. Each one exists because getting it wrong
# turns "I could not check" into "nothing objected", which is the only way this file can
# hurt anybody.

def list_all(ctx, region, path, key):
    """Every item in a regional VPC collection, or (None, why) if the read was INCOMPLETE.

    Every VPC list endpoint caps at 100 per page and answers with `total_count` and, when
    there is more, `next.href`. A prober that asks "does anything still reference this?",
    reads one page and finds nothing has not learned the answer is none — it has learned
    that the items it was not shown were not shown to it. That failure arrives as an empty
    array, and an empty array is exactly what "safe to delete" looks like.

    So: follow `next` to the end, then check the total against what was collected, and
    treat anything short as an error. A missing `total_count` is an error too — there is
    then nothing to check the read against, and this file does not guess. Same reasoning
    as the Global Tagging silent-400 in SKILL.md: assert the count, never infer it.

    Cached per (region, path) in ctx, because a run with 24 VPC rows in one region would
    otherwise re-enumerate that region's instances 24 times.
    """
    cache = ctx.setdefault("lists", {})
    ck = (region, path)
    if ck in cache:
        return cache[ck]

    items, url, total = [], f"https://{region}.iaas.cloud.ibm.com/v1/{path}?{VPC_V}&limit=100", None
    seen = set()
    while url:
        # A `next` that points back at a page already read would spin here forever, and a
        # read-only tool that never returns is worse than one that says it failed. Found by
        # a test whose stub served page 1 to a page-2 URL; the same cycle from a proxy or a
        # confused API would hang a real run.
        if url in seen:
            cache[ck] = (None, f"{path} in {region} paginated in a loop — "
                               f"stopped after {len(seen)} page(s)")
            return cache[ck]
        seen.add(url)
        d, code = get(url, ctx["tok"])
        if d is None:
            cache[ck] = (None, f"could not list {path} in {region} (HTTP {code})")
            return cache[ck]
        if "total_count" not in d:
            cache[ck] = (None, f"{path} in {region} answered without total_count — "
                               f"the read cannot be checked for completeness")
            return cache[ck]
        total = d["total_count"]
        items += d.get(key) or []
        url = (d.get("next") or {}).get("href")

    if len(items) != total:
        cache[ck] = (None, f"read {len(items)} of {total} {path} in {region} — "
                           f"an incomplete list is not an empty one")
        return cache[ck]
    cache[ck] = (items, None)
    return cache[ck]


def read_one(ctx, region, coll, rid):
    """(body, None) for a resource that could be read, or (None, verdict) for one that
    could not — `verdict` being the (verified, why) pair the prober should return as-is.

    Fifteen probers open with the same three lines, and what they encode is a POLICY: a
    VPC resource that 404s is gone, so deleting it is a no-op; any other failure is not an
    answer. Written out fifteen times, that policy is fifteen independent copies of itself,
    and so is the region URL and the `VPC_V` pin — which is the version this file reads the
    cloud at, already one date ahead of the sweep that produces its rows.
    """
    d, code = get(f"https://{region}.iaas.cloud.ibm.com/v1/{coll}/{rid}?{VPC_V}", ctx["tok"])
    if d is not None:
        return d, None
    return None, ((YES, f"already gone (HTTP {code})") if code == 404
                  else (UNK, f"could not read (HTTP {code})"))


def missing(obj, *keys):
    """The first key `obj` does not carry, or None.

    A prober decides on fields IBM returns today, and SKILL.md dates every one of those
    observations. `obj.get("replication_role")` against a body that no longer has the key
    returns None, the branch that would have rejected a replica share never fires, and the
    check reads as present in the source while being absent in effect. Assert the key is
    there; answer UNK when it is not. Schema drift then shows up as "could not verify".
    """
    for k in keys:
        if k not in obj:
            return k
    return None


# Cluster ids are 20 characters, lower-case alphanumeric, and start with 'd'. This is the
# SAME rule orphan_sweep2.py sweeps with — one spelling, so a name the sweep calls
# cluster-owned is a name the prober calls cluster-owned.
CLUSTER_ID = re.compile(r"(d[0-9a-z]{19})")


# The prefixes IKS and ROKS put on what they create. One list, so adding a prefix teaches
# every prober at once — probe_endpoint_gateway used to carry its own copy of two of these.
CLUSTER_PREFIXES = ("kube-lbaas-", "kube-", "cluster-", "iks-", "roks-")


def cluster_in(name):
    """(cluster id, how it was read) — ("d8l8…", "id-shape") or ("prod", "name-prefix") —
    or (None, None).

    Both rules, not one. The shape above is what today's ids look like and what the sweep
    labels sg-dead-cluster on, so matching it keeps the sweep and the prober agreeing. The
    prefix is what the security-group prober has always used, and it survives IBM changing
    the id format — which the shape rule would not.

    The two are NOT equally strong, and the caller is told which it got. The shape rule
    returns a string known to look like a cluster id. The prefix rule returns whatever
    token followed the prefix, so `cluster-prod-db` yields "prod" — and a verdict that
    printed that as fact would tell a human their VM was "named for cluster prod, which no
    longer exists" about a machine somebody just called cluster-prod-db. In a file whose
    whole subject is how you know a thing, one return value for two confidence levels is
    the wrong shape.
    """
    m = CLUSTER_ID.search(name or "")
    if m:
        return m.group(1), "id-shape"
    for p in CLUSTER_PREFIXES:
        if (name or "").startswith(p):
            return (name[len(p):].split("-")[0] or None), "name-prefix"
    return None, None


def live_clusters(ctx):
    """{cluster id: cluster}, or None if the cluster API could not be asked.

    None is the whole point. This returned `{}` on an unreachable API, which is
    indistinguishable from an account with no clusters, so a `kube-<id>` security group
    with no rules fell through to "not cluster-owned" and came back YES — a live cluster's
    security group offered for deletion. orphan_sweep2.py documents the mirror image of
    the same bug on the sweep side. Callers must answer UNK on None.
    """
    if "clusters" not in ctx:
        d, code = get("https://containers.cloud.ibm.com/global/v2/vpc/getClusters", ctx["tok"])
        ctx["clusters"] = None if d is None else {c["id"]: c for c in d if c.get("id")}
    return ctx["clusters"]


def cluster_owner(ctx, name):
    """Who owns a resource, judged by its name: (state, detail).

        ("live", cluster)      a cluster that exists right now owns it
        ("unreadable", None)   it names a cluster and the cluster list could not be read
        ("gone", how)          it names a cluster that is not in the list; `how` is
                               cluster_in()'s confidence, "id-shape" or "name-prefix"
        (None, None)           the name says nothing about a cluster

    This is a CLASSIFIER, not a verdict. Every caller keeps its own wording and its own
    policy for a leftover, because those legitimately differ — an instance says "delete the
    cluster, not the VM", a security group falls through to its rules check.

    What callers do NOT get to choose is the "unreadable" branch. That branch is TRAP 27:
    `live_clusters()` returning `{}` instead of None once put a live cluster's security
    group on a deletion list. Written out by hand at each site it was a convention that the
    fourth site (probe_endpoint_gateway) had already skipped; here it is a state a caller
    has to answer for.
    """
    cid, how = cluster_in(name)
    if not cid:
        return None, None
    clusters = live_clusters(ctx)
    if clusters is None:
        return "unreadable", None
    if cid in clusters:
        return "live", clusters[cid]
    return "gone", how


def cluster_vpcs(ctx):
    """{vpc id: cluster}, or None if it could not be established.

    The cluster LIST does not carry a VPC — only the per-cluster GET does, under `vpcs`.
    Verified against both clusters in this estate on 14 Aug 2026.
    """
    if "cluster_vpcs" not in ctx:
        cl = live_clusters(ctx)
        if cl is None:
            ctx["cluster_vpcs"] = None
        else:
            out = {}
            for cid, c in cl.items():
                d, _ = get(f"https://containers.cloud.ibm.com/global/v2/getCluster?cluster={cid}",
                           ctx["tok"])
                # `vpcs` is asserted, not `.get()`-ed. A body without it used to contribute
                # nothing and leave a populated-LOOKING {} behind, so the "in a live
                # cluster's VPC" guard in probe_subnet_empty simply did not fire and an
                # empty worker subnet came back YES. That is TRAP 27's {}-versus-None one
                # level down: the map is either complete or it is None.
                if d is None or "vpcs" not in d:
                    out = None
                    break
                for v in d["vpcs"]:
                    out[v] = c
            ctx["cluster_vpcs"] = out
    return ctx["cluster_vpcs"]


# ---------------------------------------------------------------- probers
# Each returns (verified, verdict). Raising is not allowed; return UNK instead.
# A prober's job is to find a reason to say NO. Silence is not a yes.
#
# Several probers below can never return YES for a live resource, and that is deliberate,
# not an unfinished one. An instance and a snapshot have no structural state that means
# "finished with": a stopped VM and a one-off backup both look exactly like a kept one.
# What those probers do is turn a row a human cannot act on into a verdict a human can
# read — running, worker node of THIS cluster, retained by THAT backup plan — and leave
# the decision where it belongs.

def probe_sg_no_targets(row, ctx):
    """A security group with no targets is NORMAL for a VPC default group and for a
    cluster group that attaches on demand. Both were nearly deleted on 7 August."""
    reg, sgid = row["region"], row["id"]
    sg, early = read_one(ctx, reg, "security_groups", sgid)
    if early:
        return early

    # `vpc`, `targets` and `rules` are on every security group body this estate has, list
    # and detail alike (46 of 46, 2 accounts, 14 Aug 2026). An absent one is drift, and
    # every one of them guards a reason to say NO.
    bad = missing(sg, "name", "rules", "targets", "vpc")
    if bad:
        return UNK, f"security group answered without '{bad}'"

    # RE-READ THE SWEEP'S OWN CONDITION FIRST. The sweep selected this row because it had
    # no targets, minutes or days ago, and re-checking that is the entire job — a group
    # attached to a live interface since then must not be offered. This prober was the one
    # that did not do it, alone among the four: the volume and floating-IP probers both
    # re-read theirs, and the verdict below said "no targets" on the sweep's word.
    if sg["targets"]:
        t = sg["targets"][0]
        return NO, (f"now attached to {len(sg['targets'])} target(s), e.g. "
                    f"{t.get('name') or t.get('resource_type')}")

    vpc_id = (sg["vpc"] or {}).get("id")
    if vpc_id:
        v, code = get(f"https://{reg}.iaas.cloud.ibm.com/v1/vpcs/{vpc_id}?{VPC_V}", ctx["tok"])
        # NOT `if v and …`. A discarded status code made "the VPC could not be read" and
        # "this is not the default group" the same answer, so one transient 5xx re-created
        # the 7 August incident this prober exists to prevent — a live VPC's default
        # security group offered for deletion, over a verdict asserting it was not one.
        if v is None:
            return UNK, (f"could not read its VPC (HTTP {code}) — cannot tell whether this "
                         f"is that VPC's default security group")
        if (v.get("default_security_group") or {}).get("id") == sgid:
            return NO, f"DEFAULT security group of VPC {v.get('name')} — cannot be deleted while the VPC exists"

    # Cluster-owned groups are named kube-<clusterid> / kube-lbaas-<clusterid>. A leftover
    # here falls through to the rules check rather than answering UNK: an abandoned group
    # with no rules is exactly the thing this prober exists to clear.
    state, who = cluster_owner(ctx, sg["name"])
    if state == "unreadable":
        # This branch used to be unreachable: an unreadable cluster list became {}, the id
        # missed, and the group fell through to the rules check below and out as YES.
        return UNK, "names a cluster, but the cluster list could not be read — " \
                    "cannot tell a live cluster's group from a leftover"
    if state == "live":
        return NO, f"belongs to LIVE cluster {who.get('name')} (state {who.get('state')})"

    nrules = len(sg["rules"])
    if nrules:
        return UNK, f"no targets, but carries {nrules} rules and no owner identified — needs a human"
    return YES, "no targets, no rules, not a VPC default, not cluster-owned"


def probe_serviceid_inert(row, ctx):
    sid = row["id"]
    iam = "iam-" + sid
    a = ctx["account"]
    k, kc = get(f"https://iam.cloud.ibm.com/v1/apikeys?account_id={a}&iam_id={iam}&pagesize=100", ctx["tok"])
    p, pc = get(f"https://iam.cloud.ibm.com/v1/policies?account_id={a}&iam_id={iam}", ctx["tok"])
    if k is None or p is None:
        return UNK, f"could not re-read (keys HTTP {kc}, policies HTTP {pc})"
    nk, npol = len(k.get("apikeys") or []), len(p.get("policies") or [])
    if nk or npol:
        return NO, f"no longer inert: {nk} API key(s), {npol} policy(ies)"
    return YES, "0 API keys, 0 IAM policies — confirmed inert"


def probe_access_group_empty(row, ctx):
    gid, a = row["id"], ctx["account"]
    # IBM's built-in pseudo-group. Present in every account, always shows 0 members,
    # and cannot be deleted. Same shape of false positive as a VPC default security group:
    # "empty" is its normal, permanent state.
    if gid == "AccessGroupId-PublicAccess":
        return NO, "IBM built-in Public Access pseudo-group — always empty, cannot be deleted"
    m, code = get(f"https://iam.cloud.ibm.com/v2/groups/{gid}/members?account_id={a}", ctx["tok"])
    if m is None:
        return (YES, f"already gone (HTTP {code})") if code == 404 else (UNK, f"could not read (HTTP {code})")
    n = len(m.get("members") or [])
    if n:
        return NO, f"has {n} member(s) now"
    r, rcode = get(f"https://iam.cloud.ibm.com/v1/policies?account_id={a}&iam_id={gid}", ctx["tok"])
    # The policy count is colour for the human, not a reason to keep the group — but a
    # failed read used to print as "0 policies attached", which is a claim nobody made.
    tail = (f"{len(r.get('policies') or [])} policies attached, which die with the group"
            if r is not None else f"policy count unavailable, HTTP {rcode}")
    return YES, f"0 members ({tail})"


def probe_resource_group_empty(row, ctx):
    """Emptiness has to be asked of BOTH sources, because neither sees the whole account.

    This asked only the resource controller, which `ic truth` records as blind to VPC
    objects — so a resource group holding nothing but subnets, security groups, SSH keys or
    images answered "no live resources" and was offered for deletion. That is the merged-
    source rule in SKILL.md, broken in the one prober whose whole question is "is anything
    in here?".

    The controller is also read to the end here. It used to stop at one `?limit=100` page
    with no `next` follow, so a resource group with over 100 members could report as empty.
    """
    gid = row["id"]
    live, url = [], ("https://resource-controller.cloud.ibm.com/v2/resource_instances"
                     f"?resource_group_id={gid}&limit=100")
    seen = set()
    while url:
        if url in seen:
            return UNK, "the resource controller paginated in a loop"
        seen.add(url)
        d, code = get(url, ctx["tok"])
        if d is None:
            return UNK, f"could not read the resource controller (HTTP {code})"
        live += [r for r in d.get("resources", []) if r.get("state") != "removed"]
        nxt = d.get("next_url")
        url = ("https://resource-controller.cloud.ibm.com" + nxt) if nxt else None
    if live:
        return NO, f"holds {len(live)} live resource(s), e.g. {live[0].get('name')}"

    # The half the controller cannot answer. Global search indexes VPC objects; it is also
    # the source SKILL.md warns lags tens of minutes behind a delete, which only matters in
    # the direction that keeps something — a stale hit says NO, never YES.
    found, code = search(ctx, f'resource_group_id:"{gid}"')
    if found is None:
        return UNK, (f"the resource controller sees nothing, but it is blind to VPC objects "
                     f"and global search could not be asked (HTTP {code}) — an unasked "
                     f"source is not an empty one")
    # The resource group's OWN record matches this query — verified 14 Aug 2026, the one
    # empty resource group in this estate came back with exactly one hit, itself. Left in,
    # it rejects every empty resource group there can ever be and quietly deletes the class.
    items = [it for it in (found.get("items") or [])
             if f":resource-group:{gid}" not in (it.get("crn") or "")]
    if items:
        name = (items[0].get("doc") or {}).get("name") or items[0].get("name")
        return NO, (f"global search finds {len(items)} resource(s) the resource controller "
                    f"cannot see, e.g. {name}")
    return YES, "no live resources in the resource controller or in global search"


def probe_volume_unattached(row, ctx):
    reg, vid = row["region"], row["id"]
    v, early = read_one(ctx, reg, "volumes", vid)
    if early:
        return early
    # missing() on the older probers too. The rule was written for the eleven added on
    # 14 Aug and left half-applied, and this is the half that can hurt: an absent
    # volume_attachments key reads as "attached to nothing" on the YES path.
    bad = missing(v, "volume_attachments", "status")
    if bad:
        return UNK, f"volume answered without '{bad}'"
    att = v["volume_attachments"]
    if att:
        return NO, f"now attached to {att[0].get('instance', {}).get('name', '?')}"
    if v["status"] != "available":
        return UNK, f"status is {v['status']}, not 'available'"
    return YES, f"unattached, status available, {v.get('capacity')}GB"


def probe_floating_ip_unbound(row, ctx):
    reg, fid = row["region"], row["id"]
    f, early = read_one(ctx, reg, "floating_ips", fid)
    if early:
        return early
    # NO missing(f, "target") here, deliberately, and the reason is worth keeping: on an
    # UNBOUND floating IP the API omits `target` entirely rather than returning it null.
    # Verified 14 Aug 2026 — 4 of 7 in acct3 us-east had no such key. Asserting it would
    # turn every genuinely unbound IP into "could not verify" and quietly empty this class
    # out of the actionable list. missing() is for a key whose ABSENCE would silence a
    # check; an optional key whose absence IS the answer is not one.
    if f.get("target"):
        return NO, f"now bound to {f['target'].get('name')}"
    return YES, f"unbound ({f.get('address')})"


def boot_refs(ctx, region):
    """What every server in `region` was booted FROM: ({"keys": …, "images": …}, None) or
    (None, why). Each map is {referenced id: the server's name}.

    THE TWO SERVER KINDS RECORD THE IMAGE IN OPPOSITE PLACES, and each is silent where the
    other speaks. Both were verified against this estate on 14 Aug 2026:

      * an INSTANCE carries `image` in its LIST body and NOT in its /initialization
        (6 of 6 in us-east: list yes, initialization absent)
      * a BARE METAL SERVER is the exact reverse — no `image` in the list body at all,
        only in /initialization (3 of 3)

    So the image is taken from whichever of the two has it, and neither source is trusted
    to answer for the other. Reading only the list body left the bare-metal check unable to
    fire while the verdict claimed it had run; reading only /initialization then made every
    instance look image-less and turned all 13 custom images in this estate actionable in
    one go, including four a live firewall had booted from. Both directions of that mistake
    are TRAP 28: a field absent by design, read as an answer.

    `keys` is the simple case — /initialization, for both kinds.

    One pass per region, cached, feeding both probers. probe_ssh_key_unused used to do its
    own version per ROW: 39 key rows meant the same instance list and the same
    initialization bodies fetched 39 times, ~190 redundant requests in a full run. It also
    read the list with a bare `?limit=100` and no completeness check, three functions above
    the list_all() that exists to stop that — so a region with over 100 servers answered
    "nothing booted with it" from a partial page. That prober's YES is the one SKILL.md
    singles out as irreversible: an SSH key is only recoverable if you kept the public half.
    """
    cache = ctx.setdefault("boot_refs", {})
    if region in cache:
        return cache[region]

    def fail(why):
        cache[region] = (None, why)
        return cache[region]

    out = {"keys": {}, "images": {}}
    for kind, key in (("instances", "instances"), ("bare_metal_servers", "bare_metal_servers")):
        servers, why = list_all(ctx, region, kind, key)
        if servers is None:
            return fail(why)
        for s in servers:
            init, ic = get(f"https://{region}.iaas.cloud.ibm.com/v1/{kind}/{s['id']}"
                           f"/initialization?{VPC_V}", ctx["tok"])
            if init is None:
                return fail(f"could not read initialization of {s.get('name')} (HTTP {ic})")
            # `keys` is always present (verified 14 Aug 2026, 14 of 14 across both kinds
            # and 3 accounts), so its absence is drift and not an answer.
            if "keys" not in init:
                return fail(f"initialization of {s.get('name')} answered without 'keys' — "
                            f"an absent list is not an empty one")
            for x in init["keys"]:
                out["keys"].setdefault(x.get("id"), s.get("name"))
            # Whichever source carries it — see the docstring. No assertion on either:
            # `image` is genuinely absent on a server booted from a volume or a snapshot,
            # and absent by design on the half of the pair that does not record it.
            img = ((s.get("image") or {}).get("id")
                   or (init.get("image") or {}).get("id"))
            if img:
                out["images"].setdefault(img, s.get("name"))
    cache[region] = (out, None)
    return cache[region]


def probe_ssh_key_unused(row, ctx):
    """Name matching is not enough — read what each server actually booted with."""
    reg, kid = row["region"], row["id"]
    k, early = read_one(ctx, reg, "keys", kid)
    if early:
        return early
    refs, why = boot_refs(ctx, reg)
    if refs is None:
        return UNK, f"{why} — cannot prove the key is unused"
    if kid in refs["keys"]:
        return NO, f"in use — {refs['keys'][kid]} booted with it"

    # Running servers are not the only thing that holds a key. An instance template names
    # the keys every future instance from it will boot with, so deleting a key a template
    # references breaks the next scale-out rather than anything visible today — and this is
    # the one YES SKILL.md calls irreversible. probe_custom_image already asks templates;
    # this did not.
    templates, why = list_all(ctx, reg, "instance/templates", "templates")
    if templates is None:
        return UNK, f"{why} — cannot prove no template references the key"
    for t in templates:
        if "keys" not in t:
            return UNK, (f"instance template {t.get('name')} answered without 'keys' — "
                         f"an absent list is not an empty one")
        if any(x.get("id") == kid for x in t["keys"]):
            return NO, f"instance template {t.get('name')} boots new servers with it"
    return YES, ("no instance, bare metal server or instance template in this region "
                 "uses it")


def probe_sg_dead_cluster(row, ctx):
    """The sweep already decided this group names a cluster that is gone; all this adds is
    a check that the sweep's cluster list was readable.

    It used to re-test "is the cluster live?" here as well and answer NO in its own words.
    That could not change any verdict — probe_sg_no_targets asks the same question four
    lines in and answers it better — so what the duplicate bought was a second wording and
    a second ordering of the same rule, either of which could drift from the other.
    """
    if live_clusters(ctx) is None:
        return UNK, "could not list clusters — cannot confirm the cluster is dead"
    return probe_sg_no_targets(row, ctx)


# --- the eleven classes the sweeps emit that had no prober until 14 Aug 2026 -------------

# A VM in any of these states is doing something, or about to. The rest — stopped,
# suspended, failed, unusable — are not evidence of anything; see probe_instance.
INSTANCE_IN_USE = {"running", "starting", "restarting", "pending", "resuming",
                   "updating", "waiting", "stopping", "suspending"}


def probe_instance(row, ctx):
    """orphan-sweep.sh emits EVERY instance — the class is an inventory, not a suspicion,
    and 42 of the 200 candidate rows in a full run are instances.

    Nothing about a virtual server says it is finished with. A stopped VM looks the same
    whether it is waste or next week's demo, so this never returns YES for a live one. It
    returns the two facts that decide a human's answer: is it doing anything, and is it a
    cluster's worker node — which must be deleted by deleting the cluster, or the cluster
    simply builds another.
    """
    reg, iid = row["region"], row["id"]
    i, early = read_one(ctx, reg, "instances", iid)
    if early:
        return early

    bad = missing(i, "status", "name")
    if bad:
        return UNK, f"instance answered without '{bad}'"

    state, who = cluster_owner(ctx, i["name"])
    if state == "unreadable":
        return UNK, "named for a cluster, but the cluster list could not be read"
    if state == "live":
        return NO, (f"worker node of LIVE cluster {who.get('name')} (state {who.get('state')})"
                    f" — delete the cluster, not the VM")
    if state == "gone":
        # `who` is HOW the id was read. Only the id-shape rule can name the cluster in a
        # verdict: the prefix rule would report a VM somebody called cluster-prod-db as
        # "named for cluster prod", inventing a cluster that never existed.
        return UNK, ((f"named for a cluster that no longer exists — a leftover worker, "
                      f"but deleting it is a human's call") if who == "id-shape" else
                     (f"named like a cluster's resource, but no cluster matches — "
                      f"the name alone is not evidence either way"))

    if i["status"] in INSTANCE_IN_USE:
        return NO, f"status {i['status']} — in use"
    return UNK, (f"status {i['status']} since {(i.get('created_at') or '?')[:10]}; a stopped "
                 f"instance is a human decision, not an orphan")


def probe_vpc(row, ctx):
    """A VPC is deletable only when it is empty, and IBM refuses the delete otherwise.

    Subnets are the gate: instances, bare metal servers, load balancers, VPN gateways and
    endpoint gateways all live in one, so a VPC with no subnets can hold none of them.
    Instances and endpoint gateways are counted anyway, because "holds 3 instances" is a
    verdict a human can act on and "holds 4 subnets" is not. Public gateways attach to the
    VPC at zone level rather than to a subnet, so they are the one thing the subnet gate
    does not cover.
    """
    reg, vid = row["region"], row["id"]
    v, early = read_one(ctx, reg, "vpcs", vid)
    if early:
        return early

    # The per-class aside lives in the table, not in an `if noun ==` inside the loop —
    # everything else here is driven by the row, and one exception to that is one too many.
    for path, key, noun, aside in (
            ("instances", "instances", "instance", ""),
            ("subnets", "subnets", "subnet", " — and IBM will refuse the delete"),
            ("public_gateways", "public_gateways", "public gateway", ""),
            ("endpoint_gateways", "endpoint_gateways", "endpoint gateway", "")):
        items, why = list_all(ctx, reg, path, key)
        if items is None:
            return UNK, why
        mine = [x for x in items if (x.get("vpc") or {}).get("id") == vid]
        # An item that names no VPC cannot be ruled out of this one. Unlike an image or a
        # public gateway reference, `vpc` is not optional on any of these four — it is
        # mandatory on all of them, so its absence is drift rather than an answer.
        if any("vpc" not in x for x in items):
            return UNK, f"a {noun} in {reg} names no VPC — cannot prove this VPC is empty"
        if mine:
            return NO, f"holds {len(mine)} {noun}(s), e.g. {mine[0].get('name')}{aside}"
    return YES, f"no instances, subnets, public gateways or endpoint gateways in {reg}"


def probe_public_gateway(row, ctx):
    """A public gateway names no subnets — the SUBNETS name the gateway.

    Reading the gateway alone can therefore never tell you it is unattached, which is why
    orphan-sweep.sh emits every one of them and leaves the cross-check to here. An
    unattached gateway is still billed for the floating IP it holds.
    """
    reg, pid = row["region"], row["id"]
    p, early = read_one(ctx, reg, "public_gateways", pid)
    if early:
        return early

    subnets, why = list_all(ctx, reg, "subnets", "subnets")
    if subnets is None:
        return UNK, why
    users = [s for s in subnets if (s.get("public_gateway") or {}).get("id") == pid]
    if users:
        return NO, (f"{len(users)} subnet(s) route through it, e.g. {users[0].get('name')}")
    addr = (p.get("floating_ip") or {}).get("address", "?")
    return YES, f"no subnet in {reg} routes through it, still holding floating IP {addr}"


def probe_snapshot(row, ctx):
    """A snapshot is a backup. Nothing structural says a backup is no longer wanted, so
    this never returns YES for one that exists — but it does say who made it and who is
    keeping it, which is the whole of the answer a human needs.

    The reason that matters most: a snapshot with a `backup_policy_plan` was created by a
    policy and is retained by it. Deleting it by hand removes one copy and the policy
    makes another; the thing to change is the plan.
    """
    reg, sid = row["region"], row["id"]
    s, early = read_one(ctx, reg, "snapshots", sid)
    if early:
        return early

    plan = s.get("backup_policy_plan")
    if plan:
        return NO, (f"created and retained by backup policy plan '{plan.get('name')}' — "
                    f"change the plan, not the snapshot")
    if s.get("deletable") is False:
        return NO, "IBM reports deletable=false"
    if s.get("clones"):
        return NO, f"has {len(s['clones'])} clone(s) in other zones"
    if s.get("copies"):
        return NO, f"has {len(s['copies'])} cross-region copy(ies)"
    grp = s.get("snapshot_consistency_group")
    if grp:
        return NO, f"member of consistency group '{grp.get('name')}' — delete the group"
    if s.get("lifecycle_state") != "stable":
        return UNK, f"lifecycle_state {s.get('lifecycle_state')}"

    src = s.get("source_volume") or {}
    if src.get("id"):
        v, vcode = get(f"https://{reg}.iaas.cloud.ibm.com/v1/volumes/{src['id']}?{VPC_V}",
                       ctx["tok"])
        if v is None and vcode == 404:
            return UNK, (f"its source volume {src.get('name')} is gone, so this snapshot holds "
                         f"the only copy of that data — a human decides")
        if v is None:
            # Neither 404 nor readable. This used to fall through to the closing verdict,
            # which tells the human something about the source volume that was never
            # established.
            return UNK, (f"could not read its source volume {src.get('name')} (HTTP {vcode}) — "
                         f"cannot say whether this is the last copy")
        return UNK, f"backs live volume {src.get('name')} — a human decides if it is still wanted"
    return UNK, "a snapshot with no policy behind it — only a human knows if it is still wanted"


def probe_custom_image(row, ctx):
    """A private image costs storage for as long as it exists, and nothing depends on it
    once a VM has booted — so the question is only whether anything still points at it."""
    reg, iid = row["region"], row["id"]
    im, early = read_one(ctx, reg, "images", iid)
    if early:
        return early

    if im.get("visibility") != "private":
        return NO, f"visibility {im.get('visibility')} — not this account's image to delete"
    if (im.get("catalog_offering") or {}).get("managed"):
        return NO, "managed by a private catalog offering — delete the offering, not the image"
    if im.get("status") != "available":
        return UNK, f"status {im.get('status')}"

    # Servers are asked through their /initialization, not the list body: a bare metal
    # server's list body carries no `image` at all, so the scan that used to filter on it
    # could never have found one. See boot_refs().
    refs, why = boot_refs(ctx, reg)
    if refs is None:
        return UNK, f"{why} — cannot prove nothing was booted from it"
    if iid in refs["images"]:
        return NO, f"{refs['images'][iid]} was booted from it"

    items, why = list_all(ctx, reg, "instance/templates", "templates")
    if items is None:
        return UNK, why
    users = [x for x in items if (x.get("image") or {}).get("id") == iid]
    if users:
        return NO, f"{len(users)} instance template(s) reference it, e.g. {users[0].get('name')}"
    return YES, f"no instance, bare metal server or instance template in {reg} references it"


def probe_subnet_empty(row, ctx):
    """The free-address count says how much of a subnet is spare; it does not say what the
    used addresses are. Five are always IBM's own (network, gateway, DNS, reserved,
    broadcast), which is why the sweep's threshold is 5 (TRAP 31) — but any of them could
    be a VPE, a load balancer or a VPN server, and the reserved-IP list is the only thing
    that names it.

    A subnet in a cluster's VPC is never actionable either: a worker pool scaled to zero
    leaves an empty subnet it will scale back into.
    """
    reg, sid = row["region"], row["id"]
    s, early = read_one(ctx, reg, "subnets", sid)
    if early:
        return early

    bad = missing(s, "total_ipv4_address_count", "available_ipv4_address_count")
    if bad:
        return UNK, f"subnet answered without '{bad}'"
    used = s["total_ipv4_address_count"] - s["available_ipv4_address_count"]
    if used > 5:
        return NO, f"now holds {used - 5} address(es) beyond IBM's 5 reserved"

    ips, why = list_all(ctx, reg, f"subnets/{sid}/reserved_ips", "reserved_ips")
    if ips is None:
        return UNK, why
    bound = [r for r in ips if r.get("target")]
    if bound:
        t = bound[0]["target"]
        return NO, (f"{len(bound)} reserved IP(s) are bound, e.g. to "
                    f"{t.get('name') or t.get('resource_type')}")
    user_made = [r for r in ips if r.get("owner") == "user"]
    if user_made:
        return NO, f"{len(user_made)} reserved IP(s) were created by a user, not the platform"

    vpcs = cluster_vpcs(ctx)
    if vpcs is None:
        return UNK, "could not establish which VPCs hold clusters"
    vid = (s.get("vpc") or {}).get("id")
    if vid in vpcs:
        return UNK, (f"empty, but in the VPC of live cluster {vpcs[vid].get('name')} — "
                     f"a worker pool may scale back into it")
    return YES, "only IBM's reserved addresses, nothing bound"


def probe_file_share(row, ctx):
    """NOTE: this estate holds no file shares, so unlike the probers around it this one was
    never run against a live body. Its fields come from the VPC API reference, and
    missing() turns that into an explicit UNK rather than a check that silently does not
    fire — see the note on missing(). A replica share has no mount targets by design.
    """
    reg, sid = row["region"], row["id"]
    s, early = read_one(ctx, reg, "shares", sid)
    if early:
        return early

    bad = missing(s, "mount_targets", "replication_role", "accessor_bindings")
    if bad:
        return UNK, (f"share answered without '{bad}' — the shape this prober was written "
                     f"against has changed, so nothing here has been checked")
    if s["mount_targets"]:
        return NO, f"has {len(s['mount_targets'])} mount target(s)"
    if s["replication_role"] not in ("none", None):
        return NO, f"replication {s['replication_role']} — deleting it breaks the pair"
    if s["accessor_bindings"]:
        return NO, f"shared with {len(s['accessor_bindings'])} other account(s)"
    if s.get("lifecycle_state") != "stable":
        return UNK, f"lifecycle_state {s.get('lifecycle_state')}"
    return YES, "no mount targets, no replication, no accessor bindings"


def probe_dedicated_host(row, ctx):
    """A dedicated host is billed whole whether anything runs on it or not, so an empty one
    is the clearest waste in the estate. NOTE: this estate holds none, so like
    probe_file_share this was written against the API reference — hence the key assertion.
    """
    reg, hid = row["region"], row["id"]
    h, early = read_one(ctx, reg, "dedicated_hosts", hid)
    if early:
        return early

    bad = missing(h, "instances")
    if bad:
        return UNK, f"dedicated host answered without '{bad}'"
    if h["instances"]:
        return NO, (f"hosts {len(h['instances'])} instance(s), e.g. "
                    f"{h['instances'][0].get('name')}")
    # `not in (None, "stable")` let an ABSENT key through as healthy — on a prober that,
    # by its own docstring, has never been run against a live body. missing() was applied
    # to the primary field and quietly not to this one.
    bad = missing(h, "lifecycle_state")
    if bad:
        return UNK, f"dedicated host answered without '{bad}'"
    if h["lifecycle_state"] != "stable":
        return UNK, f"lifecycle_state {h['lifecycle_state']}"
    return YES, "nothing placed on it, and billed in full regardless"


def probe_load_balancer(row, ctx):
    """A cluster's LoadBalancer services own their ALBs and rebuild any that is deleted, so
    a kube-<clusterid> balancer with no pools is mid-reconcile, not abandoned."""
    reg, lid = row["region"], row["id"]
    lb, early = read_one(ctx, reg, "load_balancers", lid)
    if early:
        return early

    bad = missing(lb, "pools", "listeners", "name")
    if bad:
        return UNK, f"load balancer answered without '{bad}'"

    state, who = cluster_owner(ctx, lb["name"])
    if state == "unreadable":
        return UNK, "named for a cluster, but the cluster list could not be read"
    if state == "live":
        return NO, (f"belongs to LIVE cluster {who.get('name')} — its LoadBalancer service "
                    f"created it and will recreate it")
    if state == "gone":
        return UNK, ("named for a cluster that no longer exists — a human should confirm"
                     if who == "id-shape" else
                     "named like a cluster's balancer, but no cluster matches — "
                     "the name alone is not evidence either way")

    if lb["pools"]:
        return NO, f"now has {len(lb['pools'])} pool(s)"
    if lb["listeners"]:
        return NO, f"no pools, but {len(lb['listeners'])} listener(s) — still being built or served"
    if lb.get("provisioning_status") != "active":
        return UNK, f"provisioning_status {lb.get('provisioning_status')}"
    return YES, "active, no pools, no listeners"


def probe_vpn_gateway(row, ctx):
    """Billed per gateway, per hour, whether or not a tunnel is up."""
    reg, gid = row["region"], row["id"]
    g, early = read_one(ctx, reg, "vpn_gateways", gid)
    if early:
        return early

    bad = missing(g, "connections")
    if bad:
        return UNK, f"VPN gateway answered without '{bad}'"
    if g["connections"]:
        return NO, (f"has {len(g['connections'])} connection(s), e.g. "
                    f"{g['connections'][0].get('name')}")
    # Verified present on the one VPN gateway in this estate, 14 Aug 2026.
    bad = missing(g, "lifecycle_state")
    if bad:
        return UNK, f"VPN gateway answered without '{bad}'"
    if g["lifecycle_state"] != "stable":
        return UNK, f"lifecycle_state {g['lifecycle_state']}"
    return YES, "no connections, and billed per gateway regardless"


def probe_endpoint_gateway(row, ctx):
    """The sweep flags a VPC endpoint gateway that is not stable OR holds no IPs — both are
    suspicions, and both have an innocent explanation.

    IKS and ROKS create their own gateways (iks-*, kube-*) for a cluster's registry and COS
    traffic and rebuild any that is deleted, so those are never actionable however broken
    they look. `suspended` is the one state that is genuinely terminal: it means the
    service instance behind the gateway is gone, and nothing will bring it back.
    """
    reg, eid = row["region"], row["id"]
    e, early = read_one(ctx, reg, "endpoint_gateways", eid)
    if early:
        return early

    bad = missing(e, "lifecycle_state", "ips", "name")
    if bad:
        return UNK, f"endpoint gateway answered without '{bad}'"

    if e["lifecycle_state"] == "stable" and e["ips"]:
        return NO, (f"stable with {len(e['ips'])} IP(s) — whatever the sweep saw has "
                    f"resolved itself")
    # cluster_in(), not a second copy of the prefix list — this site used to spell the rule
    # itself and knew only two of the five prefixes. Deliberately NOT cluster_owner(): an
    # IKS gateway is named for its VPC, not its cluster, so there is no cluster id here to
    # look up and the answer does not depend on one being readable.
    if cluster_in(e["name"])[0]:
        return NO, ("created by IKS/ROKS for a cluster — it is rebuilt if deleted. The name "
                    "carries a VPC id rather than a cluster id, so this cannot tell you "
                    "which cluster, or whether that cluster still exists")
    if e["lifecycle_state"] == "suspended":
        return YES, "suspended: the service instance behind it no longer exists"
    return UNK, (f"lifecycle_state {e['lifecycle_state']} with {len(e['ips'])} IP(s) — "
                 f"neither settled nor terminal")


PROBERS = {
    "sg-no-targets": probe_sg_no_targets,
    "sg-dead-cluster": probe_sg_dead_cluster,
    "serviceid-inert": probe_serviceid_inert,
    "access-group-empty": probe_access_group_empty,
    "resource-group-empty": probe_resource_group_empty,
    "volume-unattached": probe_volume_unattached,
    "floating-ip-unbound": probe_floating_ip_unbound,
    "ssh-key-unused": probe_ssh_key_unused,
    "instance": probe_instance,
    "vpc": probe_vpc,
    "public-gateway": probe_public_gateway,
    "snapshot": probe_snapshot,
    "custom-image": probe_custom_image,
    "subnet-empty": probe_subnet_empty,
    "file-share-unmounted": probe_file_share,
    "dedicated-host-empty": probe_dedicated_host,
    "load-balancer-no-pools": probe_load_balancer,
    "vpn-gateway-no-connections": probe_vpn_gateway,
    "endpoint-gateway-suspect": probe_endpoint_gateway,
}


# ---------------------------------------------------------------- main
def main():
    args, path, only, actionable = sys.argv[1:], None, None, False
    skip = False
    for i, a in enumerate(args):
        if skip:
            skip = False
            continue
        if a == "--account":
            if i + 1 >= len(args):
                sys.exit("--account needs an account number.\n" + __doc__)
            only, skip = args[i + 1], True
        elif a == "--actionable-only":
            actionable = True
        elif not a.startswith("--"):
            path = a
    if not path:
        sys.exit(__doc__)

    with open(path) as fh:
        rows = list(csv.DictReader(fh, delimiter="\t"))
    if not rows or "verified" not in rows[0]:
        sys.exit(f"{path} has no 'verified' column — it predates the candidate/finding "
                 f"contract. Re-run the sweep.")
    if only:
        rows = [r for r in rows if r["account"] == f"acct{only}"]

    e = env()
    # The credential's env var NAME comes from accounts.json's key_var, never composed
    # from the row's account number — see accounts.py's module docstring for why that
    # broke every estate but one.
    accounts_by_n = _accounts.by_number_full(_accounts.load())
    ctxs = {}
    out, counts = [], collections.Counter()

    for i, r in enumerate(rows, 1):
        acct = r["account"]
        n = "".join(ch for ch in acct if ch.isdigit())
        if acct not in ctxs:
            rec = accounts_by_n.get(n)
            if rec is None:
                ctxs[acct] = (None, f"no account {n} in data/current/accounts.json")
            else:
                # mint() sat outside every try. An expired or revoked key raises here, and
                # with rows spanning three accounts a bad key for the LAST one destroyed
                # every probe already done for the first two: no -verified.tsv written, no
                # summary printed. Everywhere else this file's rule is that a failure
                # becomes UNK on the rows it affects and nothing else.
                try:
                    key = _accounts.api_key(rec, e)
                    tok = mint(key)
                    ctxs[acct] = ({"tok": tok, "account": account_of(tok)}, None)
                except _accounts.AccountListError as ex:
                    ctxs[acct] = (None, f"no usable credential for {acct}: {ex}")
                except Exception as ex:
                    ctxs[acct] = (None, f"could not authenticate {acct} "
                                        f"({type(ex).__name__}) — nothing here was checked")
        ctx, ctx_why = ctxs[acct]

        if ctx is None:
            v, why = UNK, ctx_why
        else:
            prober = PROBERS.get(r["class"])
            if prober is None:
                # No prober is NOT a pass. It stays unverified, forever, by design.
                v, why = UNK, f"no prober implemented for class '{r['class']}'"
            else:
                try:
                    v, why = prober(r, ctx)
                except Exception as exc:
                    v, why = UNK, f"prober raised {type(exc).__name__}: {exc}"

        r["verified"], r["verdict"] = v, why
        counts[v] += 1
        out.append(r)
        if i % 25 == 0:
            print(f"  probed {i}/{len(rows)}…", file=sys.stderr, flush=True)

    dest = path.rsplit(".", 1)[0] + "-verified.tsv"
    cols = ["account", "region", "class", "name", "detail", "id", "verified", "verdict"]
    with open(dest, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=cols, delimiter="\t", extrasaction="ignore")
        w.writeheader()
        w.writerows(out)

    print(f"\nwrote {dest}\n")
    print(f"  {counts[YES]:4}  actionable   — probed, and nothing objected")
    print(f"  {counts[NO]:4}  rejected     — probe found a reason to keep it")
    print(f"  {counts[UNK]:4}  unverified   — NOT safe to act on")

    if counts[NO]:
        print("\n=== rejected — these would have been wrong to delete ===")
        for r in out:
            if r["verified"] == NO:
                print(f"  {r['account']} {r['class']:20} {r['name'][:38]:40} {r['verdict']}")
    if counts[UNK]:
        print("\n=== unverified — no prober, or the probe could not conclude ===")
        seen = collections.Counter((r["class"], r["verdict"].split("—")[0].strip()) for r in out
                                   if r["verified"] == UNK)
        for (cls, why), n in seen.most_common():
            print(f"  {n:4}  {cls:20} {why}")

    if actionable:
        print("\n=== ACTIONABLE — the only rows safe to offer for deletion ===")
        for r in out:
            if r["verified"] == YES:
                print(f"  {r['account']} {r['region']:9} {r['class']:20} {r['name'][:38]:40} {r['id']}")

    print("\nOnly rows marked 'yes' may be offered to a human as deletable.")


if __name__ == "__main__":
    main()
