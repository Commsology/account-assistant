#!/usr/bin/env python3
"""Which IBM Cloud API is authoritative for which fact — and the ones that lie.

Every error made on 7 August 2026 was the same error: a confident claim read from the
wrong source. This module encodes what was learned so it costs once, not every time.

Import it and use the accessors. They return `Claim` objects, so the confidence and the
source travel with the answer. Do not call these APIs by hand.

    from ibmcloud_truth import Truth
    t = Truth.for_account("2")
    print(t.creator_of(crn))        # -> Claim
    print(t.tags_of(crn))           # -> Claim
    print(t.exists(crn))            # -> Claim

Run directly to print the source-of-truth table and self-test the accessors.
"""
from __future__ import annotations
import json, os, re, sys, urllib.parse, urllib.request
from evidence import Claim

# A skill is installed outside the project it operates on, so credentials are read from
# the WORKING DIRECTORY (walking up), then from the real environment - never from beside
# this file.

# No account IDs are hardcoded. The account is whatever the API key belongs to -
# read from the token's account.bss claim, which is also the only trustworthy proof
# of which account you are talking to.

# ---------------------------------------------------------------------------
# THE SOURCE-OF-TRUTH TABLE.  fact -> (authority, how, known-liars)
# ---------------------------------------------------------------------------
FACTS = {
    "resource creator": {
        "authority": "resource controller GET /v2/resource_instances/<url-encoded id>",
        "how": "field created_by. VPC objects (is.vpc, is.subnet, is.security-group) DO "
               "carry it, contrary to ownership-2026-08-04.md.",
        "liars": ["ownership-2026-08-04.md claims VPC resources record no creator — false",
                  "never parse a GUID out of the CRN; for a sub-resource the 8th field is the "
                  "PARENT instance. Use the resource's own id, url-encoded."],
    },
    "service ID creator": {
        "authority": "NOBODY — IBM does not record it",
        "how": "IAM returns created_by_id: NOT RECORDED for every service ID.",
        "liars": ["global search doc.created_by returns the POLICY creator, not the service "
                  "ID's creator. Verified across 4/4 service IDs in account 1."],
    },
    "access group creator": {
        "authority": "IAM GET /v2/groups (created_by_id) — often a broker service ID",
        "how": "Treat a service-ID creator as 'automation', not a person.",
        "liars": ["same policy-creator confusion as service IDs"],
    },
    "tags": {
        "authority": "tagging API GET /v3/tags?attached_to=<url-encoded CRN>",
        "how": "The only trustworthy source.",
        "liars": ["POST /v3/resources/search returns an EMPTY tags field unless 'tags' is "
                  "named in the fields list — reads as 'everything is untagged'",
                  "the search index lags tens of minutes after a tag write"],
    },
    "existence / deletion": {
        "authority": "resource controller, reading state",
        "how": "Soft delete: a removed instance returns HTTP 200 with state='removed' and a "
               "deleted_at. 404 is NOT the signal.",
        "liars": ["expecting 404 reports live deletions as failures"],
    },
    "full resource list": {
        "authority": "BOTH global search AND the resource controller, merged on CRN",
        "how": "Neither is complete alone.",
        "liars": ["global search MISSES VMware Solutions and Container Registry instances "
                  "(account 1: search says 4 resource-instances, controller says 58)",
                  "the resource controller misses access groups, service IDs, classic "
                  "infrastructure and VPC objects"],
    },
    "classic infrastructure": {
        "authority": "SLAPI https://api.softlayer.com/rest/v3.1/",
        "how": "HTTP Basic, username is the literal string 'apikey', password is the API key. "
               "Use curl -g or --data-urlencode: brackets in objectMask are globbed otherwise.",
        "liars": ["the classic event log has no useful retention for attribution"],
    },
    "who created a classic order": {
        "authority": "SLAPI billing item -> orderItem.order.userRecord",
        "how": "Often absent for older items; then there is no record.",
        "liars": [],
    },
    "account users": {
        "authority": "GET /v2/accounts/<id>/users?limit=100",
        "how": "limit caps at 100; >100 returns HTTP 412 and an EMPTY list, which then makes "
               "every lookup report 'not an account member' — indistinguishable from departed.",
        "liars": ["limit=200 silently produces a wrong conclusion"],
    },
    "metrics router settings": {
        "authority": "PATCH /api/v3/settings",
        "how": "PUT returns 404 in every region. A target registered as a default target "
               "cannot be deleted until cleared here.",
        "liars": ["PUT 404 reads like a wrong endpoint rather than a wrong verb"],
    },
    "support cases": {
        "authority": "https://support-center.cloud.ibm.com/case-management/v1",
        "how": "GET /cases?limit=50&sort=-created_at.",
        "liars": ["support.cloud.ibm.com has NO DNS record at all; calls fail as HTTP 000, "
                  "which looks like a network or VPN fault",
                  "the offerings endpoints 404 — copy the offering block from an existing case"],
    },
    "clusters": {
        "authority": "GET https://containers.cloud.ibm.com/global/v2/vpc/getClusters",
        "how": "/global/v2/getClusters returns 'Not found'; v1/clusters returns classic only.",
        "liars": [],
    },
    "key protect blockers": {
        "authority": "GET <region>.kms.cloud.ibm.com/api/v2/keys/registrations",
        "how": "Requires header bluemix-instance: <kp guid>. preventKeyDeletion=true blocks "
               "deletion and only the registering service can withdraw it.",
        "liars": [],
    },
    "project attribution": {
        "authority": "NOBODY — IBM records no project attribute",
        "how": "project: tags are human-maintained. 905 exist and none has ever been verified.",
        "liars": ["name rules — they produced 127 wrong owner tags and are no better here"],
    },
    "a public gateway's subnets": {
        "authority": "GET /v1/subnets — the SUBNET names its gateway",
        "how": "Filter the region's subnets on public_gateway.id. Verified 14 Aug 2026.",
        "liars": ["the public gateway object names no subnets at all, so reading the gateway "
                  "alone can never tell you it is attached to nothing — which is exactly the "
                  "question that decides whether it is idle and still billed"],
    },
    "what occupies a subnet": {
        "authority": "GET /v1/subnets/<id>/reserved_ips — a bound IP carries a target",
        "how": "4 addresses are always the platform's (ibm-network-address, "
               "ibm-default-gateway, ibm-dns-address, ibm-reserved-address, owner=provider). "
               "Anything else with a target names what holds it. Verified 14 Aug 2026.",
        "liars": ["total_ipv4_address_count - available_ipv4_address_count says how much is "
                  "spare, never WHAT is bound: a VPE, a load balancer and a VPN server each "
                  "take one address and none of them shows up as an instance"],
    },
    "which VPC a cluster is in": {
        "authority": "GET /global/v2/getCluster?cluster=<id>, field vpcs",
        "how": "One call per cluster. Verified against both clusters in this estate, "
               "14 Aug 2026.",
        "liars": ["the cluster LIST (/global/v2/vpc/getClusters) carries no VPC at all",
                  "an unreadable cluster list must be None, never {} — {} is indistinguishable "
                  "from an account with no clusters, and every kube-<id> resource then reads "
                  "as the leftover of a cluster that never existed"],
    },
    "what a server was booted from": {
        "authority": "the image is in OPPOSITE places for the two server kinds — an "
                     "instance's is on its LIST body, a bare metal server's is only in "
                     "GET /v1/bare_metal_servers/<id>/initialization",
        "how": "Take whichever of the two carries it; neither answers for the other. SSH "
               "keys are simpler — /initialization for both kinds. Verified 14 Aug 2026: "
               "6 of 6 instances in us-east had no image in /initialization, 3 of 3 bare "
               "metal servers had none in the list body.",
        "liars": ["reading only the list body leaves the bare-metal check silently unable "
                  "to fire, while the verdict claims it ran",
                  "reading only /initialization makes every instance look image-less — it "
                  "turned all 13 custom images in this estate actionable in one run, four "
                  "of them booted by a live firewall",
                  "an image is also genuinely absent for a server booted from a volume or "
                  "a snapshot, so absence is never on its own evidence of drift"],
    },
    "a regional VPC collection": {
        "authority": "the endpoint's own total_count, after following next.href to the end",
        "how": "Every VPC list caps at 100 per page and returns total_count plus next when "
               "there is more. Read it all, then check the count. Verified 14 Aug 2026.",
        "liars": ["one page of an empty array is what 'nothing depends on this' looks like AND "
                  "what a truncated read looks like — the same silent shape as the Global "
                  "Tagging 400 that returns no results array"],
    },
}

ENVIRONMENT = [
    "The shell is zsh. `for r in $REGIONS` does NOT word-split — it iterates once with the "
    "whole string, every URL is malformed, and every call silently returns nothing. Use arrays.",
    "The `ibmcloud` CLI's targeted account is shared state and HAS drifted mid-session. Mint an "
    "IAM token from the API key instead; its account.bss claim proves which account you are in.",
    "The VPC API sits behind a WAF that 403s urllib's default User-Agent. Send one.",
    "All 11 VPC regions: us-south us-east eu-de eu-gb eu-es jp-tok jp-osa au-syd ca-tor ca-mon br-sao",
    "Global Tagging caps `resources` at 100 per call; a rejected call returns HTTP 400 with NO "
    "results array, so counting errors in `.results` reports success. Assert the result count.",
]

TAGAPI = "https://tags.global-search-tagging.cloud.ibm.com/v3/tags"
RC = "https://resource-controller.cloud.ibm.com/v2/resource_instances"


def _env():
    """IC_API_KEY_* from the nearest .env at or above the cwd, else the environment."""
    d = {k: v for k, v in os.environ.items() if k.startswith("IC_API_KEY")}
    here = os.getcwd()
    while True:
        f = os.path.join(here, ".env")
        if os.path.isfile(f):
            for l in open(f):
                l = l.strip()
                if "=" in l and not l.startswith("#"):
                    k, v = l.split("=", 1)
                    d.setdefault(k, v.strip().strip('"').strip("'"))
            break
        nxt = os.path.dirname(here)
        if nxt == here:
            break
        here = nxt
    return d


def _req(url, tok, method=None):
    r = urllib.request.Request(url, method=method)
    r.add_header("Authorization", "Bearer " + tok)
    r.add_header("Accept", "application/json")
    r.add_header("User-Agent", "curl/8.7.1")          # WAF blocks the default
    try:
        with urllib.request.urlopen(r, timeout=60) as fh:
            return fh.status, json.load(fh)
    except urllib.error.HTTPError as e:
        try: return e.code, json.load(e)
        except Exception: return e.code, {}
    except Exception as e:
        return 0, {"__error__": str(e)}


def account_of(token):
    """The token's own account.bss claim - the only trustworthy proof of which
    account you are operating on. The ibmcloud CLI's target can drift; this cannot."""
    import base64
    p = token.split(".")[1]
    p += "=" * (-len(p) % 4)
    return json.loads(base64.urlsafe_b64decode(p))["account"]["bss"]


def mint(api_key):
    b = urllib.parse.urlencode({"grant_type": "urn:ibm:params:oauth:grant-type:apikey",
                                "apikey": api_key}).encode()
    r = urllib.request.Request("https://iam.cloud.ibm.com/identity/token", data=b)
    r.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(r, timeout=60) as fh:
        return json.load(fh)["access_token"]


class Truth:
    def __init__(self, key_var):
        """key_var is the NAME of the .env entry, e.g. "IC_API_KEY_2"."""
        e = _env()
        if key_var not in e:
            raise SystemExit(f"{key_var} not found in .env (have: {', '.join(sorted(e))})")
        self.key_var = key_var
        self.tok = mint(e[key_var])
        self.account = account_of(self.tok)
        self._users = None

    @staticmethod
    def from_env(key_var): return Truth(key_var)

    @staticmethod
    def _enc(s): return urllib.parse.quote(s, safe="")

    def users(self):
        if self._users is None:
            # limit MUST be <= 100; higher returns 412 and an empty list
            _, d = _req(f"https://user-management.cloud.ibm.com/v2/accounts/{self.account}"
                        f"/users?limit=100", self.tok)
            self._users = {u["iam_id"]: f'{u.get("firstname","")} {u.get("lastname","")}'.strip()
                           for u in d.get("resources", [])}
        return self._users

    def creator_of(self, crn) -> Claim:
        kind = crn.split(":")[4] if len(crn.split(":")) > 4 else ""
        if "iam-identity" in crn and ":serviceid:" in crn:
            return Claim.unknown(f"creator of {crn.rsplit(':',1)[-1]}",
                                 "IBM records no creator for service IDs; global search reports "
                                 "the policy creator instead")
        code, r = _req(f"{RC}/{self._enc(crn)}", self.tok)   # by its OWN id, never a parsed GUID
        if code != 200:
            return Claim.unknown(f"creator of {crn}", f"resource controller HTTP {code}")
        cb = r.get("created_by") or ""
        if not cb:
            return Claim.unknown(f"creator of {r.get('name', crn)}", "created_by is empty")
        if cb.startswith("iam-ServiceId") or cb.startswith("crn-"):
            return Claim.verified(f"{r.get('name')} was created by automation",
                                  "resource controller created_by", cb)
        who = self.users().get(cb)
        if who is None:
            return Claim.verified(f"{r.get('name')} was created by {cb} (not a current member)",
                                  "resource controller created_by", cb)
        return Claim.verified(f"{r.get('name')} was deployed by {who}",
                              "resource controller created_by", cb)

    def tags_of(self, crn) -> Claim:
        code, d = _req(f"{TAGAPI}?attached_to={self._enc(crn)}", self.tok)
        if code != 200:
            return Claim.unknown(f"tags of {crn}", f"tagging API HTTP {code}")
        names = sorted(t["name"] for t in d.get("items", []))
        return Claim.verified(f"tags: {', '.join(names) or '(none)'}",
                              "tagging API attached_to", f"{len(names)} tags")

    def exists(self, crn) -> Claim:
        code, r = _req(f"{RC}/{self._enc(crn)}", self.tok)
        if code in (404, 410):
            return Claim.verified(f"{crn.rsplit(':',1)[0]} does not exist",
                                  "resource controller", f"HTTP {code}")
        state = r.get("state")
        if state == "removed":
            return Claim.verified(f"{r.get('name')} is deleted",
                                  "resource controller state", f"removed at {r.get('deleted_at','?')[:19]}")
        return Claim.verified(f"{r.get('name')} exists", "resource controller state", f"state={state}")

    def owner_tag_matches_creator(self, crn) -> Claim:
        """The only comparison that justifies changing an owner: tag."""
        c = self.creator_of(crn)
        t = self.tags_of(crn)
        if not (c.is_safe_to_act_on and t.is_safe_to_act_on):
            return Claim.unknown(f"owner correctness for {crn}", "creator or tags unavailable")
        m = re.search(r"deployed by (.+)$", c.statement)
        if not m:
            return Claim.unknown(f"owner correctness for {crn}", c.statement)
        expect = re.sub(r"[^a-z]", "", m.group(1).lower())
        owners = [x.split(":", 1)[1] for x in re.findall(r"owner:[^,]+", t.statement)]
        if owners == [expect]:
            return Claim.verified("owner tag matches the recorded deployer",
                                  "tagging API + created_by", f"owner:{expect}")
        return Claim.verified(f"owner tag does NOT match: tagged {owners or 'nothing'}, "
                              f"deployed by {expect}", "tagging API + created_by",
                              f"{owners} vs {expect}")


def print_table():
    print("\nSOURCE OF TRUTH — which API to believe for which fact\n" + "=" * 78)
    for fact, d in FACTS.items():
        print(f"\n{fact.upper()}")
        print(f"  authority : {d['authority']}")
        print(f"  how       : {d['how']}")
        for l in d["liars"]:
            print(f"  ⚠ liar    : {l}")
    print("\n\nENVIRONMENT TRAPS\n" + "=" * 78)
    for t in ENVIRONMENT:
        print(f"  • {t}")


if __name__ == "__main__":
    print_table()
    if "--selftest" in sys.argv:
        i = sys.argv.index("--selftest")
        key_var = sys.argv[i + 1] if len(sys.argv) > i + 1 else "IC_API_KEY"
        print("\n\nSELF-TEST against live APIs\n" + "=" * 78)
        t = Truth.from_env(key_var)
        print(f"  token account.bss = {t.account}")
        insts = _req(f"{RC}?limit=5", t.tok)[1].get("resources", [])
        if not insts:
            print("  no resources returned - cannot self-test accessors"); sys.exit(1)
        crn = insts[0]["crn"]
        for c in (t.exists(crn), t.creator_of(crn), t.tags_of(crn),
                  t.owner_tag_matches_creator(crn)):
            print("  " + str(c))
        sid = next((i["crn"] for i in _req(
            f"https://iam.cloud.ibm.com/v1/serviceids?account_id={t.account}&pagesize=5",
            t.tok)[1].get("serviceids", []) if i.get("crn")), None)
        if sid:
            print("  " + str(t.creator_of(sid)) + "   <- must say 'no evidence'")
