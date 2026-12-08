import inspect
import json
import os
import re
import shutil
import tempfile
import unittest
import urllib.parse
from unittest import mock

from fakes import (ACCOUNT, FakeGraph, FakeIBM, crn, jwt, run_audit, vendor)
import activity_tracker
import classic_owner

USERS = "https://user-management.cloud.ibm.com/v2/accounts/"
GROUPS = "https://resource-controller.cloud.ibm.com/v2/resource_groups"
RC = "https://resource-controller.cloud.ibm.com/v2/resource_instances"
ATR = "https://us-south.atracker.cloud.ibm.com/api/v2/"

VSI = crn("is", "instance", "0717_vsi1", "us-south-1")
SID = f"crn:v1:bluemix:public:iam-identity::a/{ACCOUNT}::serviceid:ServiceId-1"
SUBNET = crn("is", "subnet", "0717-sn1", "us-south-1")
LOGS = f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:guid-rc-only::"


def standard_ibm(**over):
    pages = over.pop("search_pages", [
        {"items": [
            {"type": "instance", "name": "vsi1", "crn": VSI, "tags": [],
             "service_name": "is", "region": "us-south", "resource_group_id": "rg1",
             "doc": {"created_by": "IBMid-1", "created_at": "2026-10-01T10:00:00Z"}},
        ], "search_cursor": "c1"},
        {"items": [
            {"type": "serviceid", "name": "sid1", "crn": SID, "tags": [],
             "doc": {"created_by": "IBMid-9"}},
            {"type": "subnet", "name": "sn1", "crn": SUBNET, "tags": ["owner:stale"],
             "service_name": "is", "region": "us-south", "doc": {}},
        ], "search_cursor": None},
    ])
    gets = {
        USERS: {"resources": [{"iam_id": "IBMid-1", "firstname": "Ann", "lastname": "Lee"}]},
        GROUPS: {"resources": [{"id": "rg1", "name": "default"}]},
        RC: {"resources": [{"crn": LOGS, "name": "logs1", "resource_id": "logs",
                            "region_id": "eu-de", "created_by": "", "created_at": ""}],
             "next_url": None},
        ATR + "targets": {"targets": []},
        ATR + "routes": {"routes": []},
    }
    gets.update(over.pop("gets", {}))
    tags = {VSI: ["owner:x", "project:p1"], SUBNET: [], SID: [], LOGS: []}
    tags.update(over.pop("tags", {}))
    return FakeIBM(gets=gets, search_pages=pages, tags=tags)


class AuditCase(unittest.TestCase):
    def setUp(self):
        self.bi, self.rel, self.truth = vendor()
        self.parent = tempfile.mkdtemp(prefix="aa-parent-")
        self.addCleanup(shutil.rmtree, self.parent, True)
        FakeGraph.fail_stage = None
        self.vpc_edges = []

    def audit(self, ibm=None, key="SENTINEL-KEY-7f3a", slapi=None, at_records=None,
              keep_tmp=False, rc_by_crn=None):
        ibm = ibm or standard_ibm()
        self.ibm = ibm
        slapi = slapi or (lambda method, mask, api_key: [])
        rc_by_crn = rc_by_crn or {}

        def rc_req(url, tok, method=None):
            c = urllib.parse.unquote(url.rsplit("/", 1)[1])
            return rc_by_crn.get(c, (404, {}))
        patches = [
            mock.patch.object(self.truth, "mint", lambda k: jwt()),
            mock.patch.object(self.bi, "get", ibm.get),
            mock.patch.object(self.bi, "post", ibm.post),
            mock.patch.object(self.bi, "RETRY_SLEEP", 0),
            mock.patch.object(self.rel, "Graph", FakeGraph),
            mock.patch.object(self.truth, "_req", rc_req),
            mock.patch.object(run_audit, "progress", lambda text: None),
            mock.patch.object(run_audit.vpc_links, "links", lambda *a, **k: self.vpc_edges),
            mock.patch.object(classic_owner, "slapi_get", slapi),
            mock.patch.object(activity_tracker, "post_query",
                              lambda url, tok, body: at_records or ""),
        ]
        if keep_tmp:
            patches.append(mock.patch.object(run_audit.shutil, "rmtree", lambda *a, **k: None))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        return run_audit.run(key, tmp_parent=self.parent)

    def row(self, out, c):
        return next(r for r in out["inventory"] if r["crn"] == c)


class InventoryTests(AuditCase):
    def test_inventory_rows_match_vendored_columns(self):
        out = self.audit()
        self.assertEqual(out["account_id"], ACCOUNT)
        for r in out["inventory"]:
            self.assertEqual(list(r), self.bi.COLUMNS + ["tags", "created_by_source"])

    def test_inventory_follows_search_cursor(self):
        out = self.audit()
        crns = {r["crn"] for r in out["inventory"]}
        self.assertEqual(crns, {VSI, SID, SUBNET, LOGS})

    def test_resource_in_search_and_controller_is_listed_once(self):
        ibm = standard_ibm(gets={RC: {"resources": [
            {"crn": VSI, "name": "vsi1", "created_by": "IBMid-1"},
            {"crn": LOGS, "name": "logs1", "resource_id": "logs", "created_by": ""}],
            "next_url": None}})
        out = self.audit(ibm)
        self.assertEqual(sorted(r["crn"] for r in out["inventory"]),
                         sorted([VSI, SID, SUBNET, LOGS]))

    def test_tags_come_from_tagging_api_not_search(self):
        out = self.audit()
        vsi = self.row(out, VSI)
        self.assertEqual(vsi["tags"], ["owner:x", "project:p1"])
        self.assertEqual(vsi["owner"], "x")
        self.assertEqual(vsi["project"], "p1")
        sn = self.row(out, SUBNET)          # search said owner:stale, the tag API says none
        self.assertEqual(sn["tags"], [])
        self.assertEqual(sn["owner"], "-")

    def test_failed_tag_call_keeps_search_tags_and_is_unchecked(self):
        ibm = standard_ibm(tags={SUBNET: self.bi.FetchFailed("get failed: HTTP 500")})
        out = self.audit(ibm)
        self.assertEqual(self.row(out, SUBNET)["owner"], "stale")
        scopes = [u["scope"] for u in out["unchecked"]]
        self.assertIn(f"tags: {SUBNET}", scopes)

    def test_resource_controller_creator_is_recorded(self):
        vsi = self.row(self.audit(), VSI)
        self.assertEqual(vsi["created_by"], "Ann Lee")
        self.assertEqual(vsi["iam_id"], "IBMid-1")
        self.assertEqual(vsi["created_by_source"], "resource-controller")

    def test_creator_missing_from_search_is_read_from_resource_controller(self):
        out = self.audit(rc_by_crn={SUBNET: (200, {"created_by": "IBMid-1",
                                                   "created_at": "2026-09-01T00:00:00Z"})})
        sn = self.row(out, SUBNET)
        self.assertEqual((sn["created_by"], sn["iam_id"], sn["created_at"], sn["created_by_source"]),
                         ("Ann Lee", "IBMid-1", "2026-09-01", "resource-controller"))
        self.assertEqual(out["unchecked"], [])

    def test_resource_controller_lookup_failure_is_unchecked(self):
        out = self.audit(rc_by_crn={SUBNET: (500, {})})
        self.assertIn({"scope": f"resource controller: {SUBNET}", "reason": "HTTP 500"},
                      out["unchecked"])
        self.assertEqual(self.row(out, SUBNET)["created_by_source"], "unknown")

    def test_service_id_creator_is_not_recorded_by_ibm(self):
        sid = self.row(self.audit(), SID)
        self.assertEqual(sid["created_by"], "not recorded by IBM")
        self.assertEqual(sid["created_by_source"], "not-recorded-by-ibm")
        self.assertEqual(sid["iam_id"], "")

    def test_unknown_creator_is_never_guessed(self):
        out = self.audit()
        for c in (SUBNET, LOGS):
            r = self.row(out, c)
            self.assertEqual(r["created_by"], "unknown, no audit record")
            self.assertEqual(r["created_by_source"], "unknown")
            self.assertEqual(r["iam_id"], "")

    def test_failed_search_is_unchecked_and_controller_rows_survive(self):
        ibm = standard_ibm()
        ibm.post = lambda url, tok, payload: (_ for _ in ()).throw(
            self.bi.FetchFailed("search failed after 3 attempts"))
        out = self.audit(ibm)
        self.assertEqual({r["crn"] for r in out["inventory"]}, {LOGS})
        self.assertIn("global search", [u["scope"] for u in out["unchecked"]])

    def test_user_list_follows_next_url(self):
        page2 = USERS + ACCOUNT + "/users?limit=100&_start=p2"
        ibm = standard_ibm(gets={
            USERS: {"resources": [{"iam_id": "IBMid-1", "firstname": "Ann", "lastname": "Lee"}],
                    "next_url": f"/v2/accounts/{ACCOUNT}/users?limit=100&_start=p2"},
            page2: {"resources": [{"iam_id": "IBMid-2", "firstname": "Bob", "lastname": "Ray"}],
                    "next_url": None}})
        out = self.audit(ibm, rc_by_crn={SUBNET: (200, {"created_by": "IBMid-2"})})
        self.assertEqual(self.row(out, SUBNET)["created_by"], "Bob Ray")
        self.assertEqual(self.row(out, VSI)["created_by"], "Ann Lee")
        self.assertEqual(out["unchecked"], [])

    def test_user_list_page_failure_is_unchecked_and_keeps_earlier_pages(self):
        page2 = USERS + ACCOUNT + "/users?limit=100&_start=p2"
        ibm = standard_ibm(gets={
            USERS: {"resources": [{"iam_id": "IBMid-1", "firstname": "Ann", "lastname": "Lee"}],
                    "next_url": f"/v2/accounts/{ACCOUNT}/users?limit=100&_start=p2"},
            page2: self.bi.FetchFailed("get failed: HTTP 500")})
        out = self.audit(ibm)
        self.assertEqual(self.row(out, VSI)["created_by"], "Ann Lee")
        u = [u for u in out["unchecked"] if u["scope"] == "account users"]
        self.assertEqual(len(u), 1)
        self.assertIn("page 2", u[0]["reason"])

    def test_user_list_next_url_on_another_host_is_not_followed(self):
        ibm = standard_ibm(gets={
            USERS: {"resources": [{"iam_id": "IBMid-1", "firstname": "Ann", "lastname": "Lee"}],
                    "next_url": "https://evil.example/v2/users?_start=p2"}})
        out = self.audit(ibm)
        self.assertEqual(self.row(out, VSI)["created_by"], "Ann Lee")
        self.assertFalse([c for c in ibm.calls if "evil.example" in c[1]])
        u = [u for u in out["unchecked"] if u["scope"] == "account users"]
        self.assertEqual(len(u), 1)
        self.assertIn("refused", u[0]["reason"])

    def test_controller_next_url_on_another_host_is_not_followed(self):
        ibm = standard_ibm(gets={RC: {"resources": [], "next_url": "https://evil.example/v2/x"}})
        out = self.audit(ibm)
        self.assertFalse([c for c in ibm.calls if "evil.example" in c[1]])
        u = [u for u in out["unchecked"] if u["scope"] == "resource controller"]
        self.assertEqual(len(u), 1)
        self.assertIn("refused", u[0]["reason"])

    def test_failed_user_list_is_unchecked_not_fatal(self):
        ibm = standard_ibm(gets={USERS: self.bi.FetchFailed("get failed: HTTP 412")})
        out = self.audit(ibm)
        self.assertIn("account users", [u["scope"] for u in out["unchecked"]])
        self.assertEqual(self.row(out, VSI)["created_by"], "IBMid-1")


class ClassicTests(AuditCase):
    def test_classic_order_fills_creator_and_adds_missing_devices(self):
        bm = f"crn:v1:bluemix:public:bare-metal:fra02:a/{ACCOUNT}:3572696::"
        pages = [{"items": [{"type": "bare-metal", "name": "esx001", "crn": bm, "tags": [],
                             "service_name": "bare-metal", "region": "fra02", "doc": {}}],
                  "search_cursor": None}]

        def slapi(method, mask, api_key):
            self.assertEqual(api_key, "SENTINEL-KEY-7f3a")
            if method == "getHardware":
                return [{"id": 3572696, "hostname": "esx001", "datacenter": {"name": "fra02"},
                         "billingItem": {"createDate": "2025-09-02T12:06:56-06:00",
                                         "orderItem": {"order": {"userRecord": {"username": "DSW1"}}}}}]
            if method == "getVirtualGuests":
                return [{"id": 152904589, "hostname": "nfs", "datacenter": {"name": "fra02"},
                         "createDate": "2025-09-02T12:06:57-06:00", "billingItem": {}}]
            return []
        out = self.audit(standard_ibm(search_pages=pages), slapi=slapi)
        r = self.row(out, bm)
        self.assertEqual((r["created_by"], r["created_at"], r["created_by_source"]),
                         ("DSW1", "2025-09-02", "classic-order"))
        vg = f"crn:v1:bluemix:public:virtual-server:fra02:a/{ACCOUNT}:152904589::"
        g = self.row(out, vg)                 # in SLAPI, not in search: still listed
        self.assertEqual(g["type"], "virtual-server")
        self.assertEqual(g["created_by_source"], "unknown")   # no order user recorded

    def test_classic_failure_is_unchecked(self):
        def slapi(method, mask, api_key):
            raise OSError("HTTP Error 500")
        out = self.audit(slapi=slapi)
        scopes = [u["scope"] for u in out["unchecked"]]
        self.assertIn("classic: getHardware", scopes)


class ActivityTrackerGapTests(AuditCase):
    def test_activity_tracker_fills_creator_by_crn(self):
        target = {"id": "t1", "name": "at-eu", "target_type": "cloud_logs",
                  "cloudlogs_endpoint": {"target_crn":
                      f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:11111111-2222-4333-8444-555555555555::"}}
        ibm = standard_ibm(gets={ATR + "targets": {"targets": [target]}})
        rec = {"target": SUBNET, "action": "is.subnet.subnet.create", "iid": "IBMid-1",
               "initiator": "ann@example.com", "ituri": "service/security/account/user",
               "outcome": "success", "eventTime": "2026-10-20T08:00:00.00+0000"}
        sse = "data: " + json.dumps({"result": {"results": [
            {"user_data": json.dumps(rec)}]}}) + "\n"
        r = self.row(self.audit(ibm, at_records=sse), SUBNET)
        self.assertEqual((r["created_by"], r["iam_id"], r["created_at"], r["created_by_source"]),
                         ("Ann Lee", "IBMid-1", "2026-10-20", "activity-tracker"))


class InitiatorRuleTests(AuditCase):
    def _created_by(self, iid, ituri):
        target = {"id": "t1", "name": "at-eu", "target_type": "cloud_logs",
                  "cloudlogs_endpoint": {"target_crn":
                      f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:11111111-2222-4333-8444-555555555555::"}}
        ibm = standard_ibm(gets={ATR + "targets": {"targets": [target]}})
        rec = {"target": SUBNET, "action": "is.subnet.subnet.create", "iid": iid,
               "initiator": "x", "ituri": ituri,
               "outcome": "success", "eventTime": "2026-10-20T08:00:00.00+0000"}
        sse = "data: " + json.dumps({"result": {"results": [
            {"user_data": json.dumps(rec)}]}}) + "\n"
        return self.row(self.audit(ibm, at_records=sse), SUBNET)["created_by"]

    def test_trusted_profile_initiator_is_not_known(self):
        self.assertEqual(self._created_by("iam-Profile-1234", "service/security/account/profile"),
                         "not known (iam-Profile-1234)")

    def test_service_id_is_automation(self):
        self.assertEqual(self._created_by("iam-ServiceId-1", "service/security/account/user"),
                         "(automation)")

    def test_ibmid_with_user_uri_is_the_person(self):
        self.assertEqual(self._created_by("IBMid-1", "service/security/account/user"), "Ann Lee")


class IamCreatorTests(AuditCase):
    def test_service_id_never_takes_an_activity_tracker_creator(self):
        target = {"id": "t1", "name": "at-eu", "target_type": "cloud_logs",
                  "cloudlogs_endpoint": {"target_crn":
                      f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:11111111-2222-4333-8444-555555555555::"}}
        ibm = standard_ibm(gets={ATR + "targets": {"targets": [target]}})
        rec = {"target": SID, "action": "iam-identity.serviceid.create", "iid": "IBMid-1",
               "initiator": "ann@example.com", "ituri": "service/security/account/user",
               "outcome": "success", "eventTime": "2026-10-20T08:00:00.00+0000"}
        sse = "data: " + json.dumps({"result": {"results": [
            {"user_data": json.dumps(rec)}]}}) + "\n"
        r = self.row(self.audit(ibm, at_records=sse), SID)
        self.assertEqual((r["created_by"], r["iam_id"], r["created_by_source"]),
                         ("not recorded by IBM", "", "not-recorded-by-ibm"))


class RecordingGraphTests(unittest.TestCase):
    """The real vendored Graph, wrapped by the adapter, with no network."""
    SUBNETS = "https://us-south.iaas.cloud.ibm.com/v1/subnets?"
    PAGE2 = "https://us-south.iaas.cloud.ibm.com/v1/subnets?start=p2&limit=100"

    def setUp(self):
        self.bi, self.rel, self.truth = vendor()
        self.routes = {}
        self.urls = []

        def req(url, tok, method=None):
            self.assertIsNone(method)                 # GET only
            self.urls.append(url)
            hits = [p for p in self.routes if url.startswith(p)]
            return self.routes[max(hits, key=len)] if hits else (200, {})
        for p in (mock.patch.object(self.rel, "_req", req),
                  mock.patch.object(self.rel, "_env", lambda: {"IC_API_KEY_AA": "k"}),
                  mock.patch.object(self.rel, "mint", lambda k: jwt()),
                  mock.patch.object(run_audit, "progress", lambda text: None)):
            p.start()
            self.addCleanup(p.stop)

    def subnet(self, n):
        return {"crn": crn("is", "subnet", f"sn{n}", "us-south-1"), "name": f"sn{n}",
                "vpc": {"crn": crn("is", "vpc", "v1", "us-south")}}

    def graph(self):
        unchecked = []
        edges, _ = run_audit._graph(self.rel, unchecked)
        return edges, unchecked

    def test_graph_follows_next_href_and_sees_every_page(self):
        self.routes[self.SUBNETS] = (200, {"subnets": [self.subnet(1)],
                                           "next": {"href": self.PAGE2}})
        self.routes[self.PAGE2] = (200, {"subnets": [self.subnet(2)]})
        edges, unchecked = self.graph()
        srcs = {e["src"] for e in edges if e["rel"] == "in-vpc"}
        self.assertEqual(srcs, {self.subnet(1)["crn"], self.subnet(2)["crn"]})
        self.assertEqual(unchecked, [])

    def test_failed_later_page_is_unchecked_and_keeps_earlier_pages(self):
        self.routes[self.SUBNETS] = (200, {"subnets": [self.subnet(1)],
                                           "next": {"href": self.PAGE2}})
        self.routes[self.PAGE2] = (500, {})
        edges, unchecked = self.graph()
        self.assertIn(self.subnet(1)["crn"], {e["src"] for e in edges})
        self.assertIn({"scope": "relationships: us-south.iaas.cloud.ibm.com/v1/subnets",
                       "reason": "page 2 failed: HTTP 500; relationships incomplete"},
                      unchecked)

    def test_page_cap_is_unchecked(self):
        self.routes[self.SUBNETS] = (200, {"subnets": [self.subnet(1)],
                                           "next": {"href": self.PAGE2}})
        self.routes[self.PAGE2] = (200, {"subnets": [], "next": {"href": self.PAGE2}})
        with mock.patch.object(run_audit, "GRAPH_PAGE_CAP", 3):
            _, unchecked = self.graph()
        reasons = [u["reason"] for u in unchecked
                   if u["scope"] == "relationships: us-south.iaas.cloud.ibm.com/v1/subnets"]
        self.assertEqual(reasons, ["stopped after 3 pages; relationships incomplete"])

    def test_next_link_to_another_host_is_not_followed(self):
        self.routes[self.SUBNETS] = (200, {"subnets": [self.subnet(1)],
                                           "next": {"href": "https://evil.example/x"}})
        _, unchecked = self.graph()
        self.assertFalse(any(u.startswith("https://evil") for u in self.urls))
        self.assertTrue(any("another host" in u["reason"] for u in unchecked))

    def test_failed_graph_read_is_unchecked(self):
        self.routes["https://transit.cloud.ibm.com/v1/transit_gateways"] = (403, {})
        _, unchecked = self.graph()
        self.assertIn({"scope": "relationships: transit.cloud.ibm.com/v1/transit_gateways",
                       "reason": "HTTP 403"}, unchecked)


class RelationshipTests(AuditCase):
    def test_graph_stages_match_vendored_build_order(self):
        src = inspect.getsource(self.rel.Graph.build)
        self.assertEqual(list(run_audit.GRAPH_STAGES), re.findall(r"self\.(_\w+)\(\)", src))

    def test_relationships_and_dangling_are_reported(self):
        out = self.audit()
        self.assertEqual(out["relationships"],
                         [{"src": "crn:a", "rel": "attached-to", "dst": "crn:b", "note": ""}])
        self.assertEqual(out["dangling"], [{"src": "crn:a", "rel": "snapshot-of",
                                            "dst": "MISSING:volume:v1", "verdict": "DELETED",
                                            "why": "source recorded but no longer exists"}])

    def test_vpc_membership_edges_are_added_once(self):
        extra = [{"src": "crn:bm", "rel": "in-vpc", "dst": "crn:vpc", "note": ""},
                 {"src": "crn:a", "rel": "attached-to", "dst": "crn:b", "note": ""}]
        self.vpc_edges = extra
        out = self.audit()
        self.assertEqual(out["relationships"][-1], extra[0])
        self.assertEqual(len(out["relationships"]), 2)

    def test_one_failed_graph_stage_is_unchecked_and_others_run(self):
        FakeGraph.fail_stage = "_vpc"
        out = self.audit()
        self.assertIn("relationships: _vpc", [u["scope"] for u in out["unchecked"]])
        self.assertEqual(len(out["relationships"]), 1)


class KeyHandlingTests(AuditCase):
    def test_key_is_never_written_to_disk(self):
        self.audit(keep_tmp=True)
        found = []
        for root, _, files in os.walk(self.parent):
            for f in files:
                with open(os.path.join(root, f), "rb") as fh:
                    if b"SENTINEL-KEY-7f3a" in fh.read():
                        found.append(f)
        self.assertEqual(found, [])
        acc = [os.path.join(r, f) for r, _, fs in os.walk(self.parent) for f in fs
               if f == "accounts.json"]
        self.assertEqual(len(acc), 1)
        with open(acc[0]) as fh:
            self.assertEqual(json.load(fh), [{"n": "1", "label": "this", "account_id": ACCOUNT,
                                              "key_var": "IC_API_KEY_AA"}])

    def test_temp_dir_is_removed_on_success_and_failure(self):
        self.audit()
        self.assertEqual(os.listdir(self.parent), [])
        FakeGraph.fail_stage = None
        with mock.patch.object(run_audit, "collect", side_effect=RuntimeError("bug")):
            with self.assertRaises(RuntimeError):
                run_audit.run("k", tmp_parent=self.parent)
        self.assertEqual(os.listdir(self.parent), [])

    def test_token_failure_raises(self):
        with mock.patch.object(self.truth, "mint", side_effect=OSError("HTTP Error 400")):
            with self.assertRaises(run_audit.TokenFailed):
                run_audit.run("k", tmp_parent=self.parent)


if __name__ == "__main__":
    unittest.main()
