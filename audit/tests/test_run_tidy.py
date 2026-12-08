import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest
import urllib.parse
import urllib.request
from unittest import mock

from fakes import ACCOUNT, FakeCloud, FakeIBM, crn, jwt, tidy_vendor, vendor
import activity_tracker
import classic_owner
import net
import run_audit
import run_tidy

REAL_PROGRESS = run_tidy.progress
KEY = "SENTINEL-KEY-7f3a"
VPC = "https://us-south.iaas.cloud.ibm.com/v1/"
USERS = "https://user-management.cloud.ibm.com/v2/accounts/"
GROUPS = "https://resource-controller.cloud.ibm.com/v2/resource_groups"
RC = "https://resource-controller.cloud.ibm.com/v2/resource_instances"
ATR = "https://us-south.atracker.cloud.ibm.com/api/v2/"


def default_ibm(items=(), tags=None, gets=None):
    """The inventory's world: one user (Ann Lee), a default group, nothing else."""
    g = {USERS: {"resources": [{"iam_id": "IBMid-1", "firstname": "Ann", "lastname": "Lee"}]},
         GROUPS: {"resources": [{"id": "rgdef", "name": "Default", "default": True},
                                {"id": "rgx", "name": "other", "default": False}]},
         RC: {"resources": [], "next_url": None},
         ATR + "targets": {"targets": []}, ATR + "routes": {"routes": []}}
    g.update(gets or {})
    return FakeIBM(gets=g, search_pages=[{"items": list(items), "search_cursor": None}],
                   tags=tags or {})


def row_by_id(out, rid):
    return next(f for f in out["findings"] if f["id"] == rid)


class TidyCase(unittest.TestCase):
    def setUp(self):
        self.sweep2, self.vc = tidy_vendor()
        self.parent = tempfile.mkdtemp(prefix="aa-parent-")
        self.addCleanup(shutil.rmtree, self.parent, True)
        for mod in (run_tidy, run_audit):
            p = mock.patch.object(mod, "progress", lambda text: None)
            p.start()
            self.addCleanup(p.stop)

    def inventory_patches(self, ibm=None, slapi=None, at_records="", rc_by_crn=None):
        """Fakes for every read the inventory makes, so nothing reaches the network."""
        self.ibm = ibm or default_ibm()
        bi, _, truth = vendor()
        rc_by_crn = rc_by_crn or {}

        def rc_req(url, tok, method=None):
            return rc_by_crn.get(urllib.parse.unquote(url.rsplit("/", 1)[1]), (404, {}))
        return [
            mock.patch.object(bi, "get", self.ibm.get),
            mock.patch.object(bi, "post", self.ibm.post),
            mock.patch.object(bi, "RETRY_SLEEP", 0),
            mock.patch.object(truth, "_req", rc_req),
            mock.patch.object(classic_owner, "slapi_get",
                              slapi or (lambda method, mask, api_key: [])),
            mock.patch.object(activity_tracker, "post_query",
                              lambda url, tok, body: at_records),
        ]

    def tidy(self, routes=None, probes=None, key=KEY, keep_tmp=False, regions=("us-south",),
             ibm=None, slapi=None, at_records="", rc_by_crn=None):
        """Run the whole finder against fakes. `routes` answer both sweeps' reads; `ibm`
        (a FakeIBM) answers the inventory's."""
        self.cloud = FakeCloud(routes)
        patches = self.inventory_patches(ibm, slapi, at_records, rc_by_crn) + [
            mock.patch.object(self.vc, "mint", lambda k: jwt()),
            mock.patch.object(self.sweep2, "token", lambda k: "tok"),
            mock.patch.object(self.sweep2, "req", self.cloud),
            mock.patch.object(self.sweep2, "REGIONS", list(regions)),
            mock.patch.dict(self.vc.PROBERS, probes or {}),
        ]
        if keep_tmp:
            patches.append(mock.patch.object(run_tidy.shutil, "rmtree", lambda *a, **k: None))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        return run_tidy.run(key, tmp_parent=self.parent)

    def run_main(self, argv, env=None, **patch):
        out, err = io.StringIO(), io.StringIO()
        env = {"IC_API_KEY_AA": KEY} if env is None else env
        with mock.patch.dict(os.environ, env, clear=False), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = run_tidy.main(argv)
        return code, out.getvalue(), err.getvalue()


KEYS = {VPC + "keys?": {"keys": [{"id": "k1", "name": "key1", "created_at": "2026-01-01T00"}]}}
VOLS = {VPC + "volumes?": {"volumes": [
    {"id": "v1", "name": "vol1", "capacity": 10, "profile": {"name": "g"},
     "volume_attachments": [], "status": "available"}]}}


def yes(row, ctx):
    return "yes", "probed"


class FlowTests(TidyCase):
    def test_both_sweeps_feed_the_verifier_and_findings_have_the_agreed_shape(self):
        out = self.tidy({**KEYS, **VOLS},
                        {"ssh-key-unused": yes,
                         "volume-unattached": lambda r, c: ("no", "now attached")})
        self.assertEqual(out["account_id"], ACCOUNT)
        self.assertEqual(out["unchecked"], [])
        k, v = row_by_id(out, "k1"), row_by_id(out, "v1")
        self.assertEqual(k, {"class": "ssh-key-unused", "id": "k1", "crn": None,
                             "region": "us-south", "name": "key1",
                             "resource_group": "not known",
                             "verdict": "yes", "reason": "probed"})
        self.assertEqual((v["class"], v["verdict"], v["reason"]),
                         ("volume-unattached", "no", "now attached"))

    def test_verifier_gets_region_id_and_a_context_with_token_and_account(self):
        seen = []
        self.tidy(VOLS, {"volume-unattached": lambda r, c: (seen.append((r, c)) or ("yes", "x"))})
        row, ctx = seen[0]
        self.assertEqual((row["region"], row["id"], row["class"]), ("us-south", "v1",
                                                                    "volume-unattached"))
        self.assertEqual(ctx["account"], ACCOUNT)
        self.assertTrue(ctx["tok"])

    def test_real_probe_runs_in_process_against_the_fake(self):
        body = {"volume_attachments": [], "status": "available", "capacity": 10}
        with mock.patch.object(self.vc, "get", lambda url, tok: (body, None)):
            out = self.tidy(VOLS)
        v = row_by_id(out, "v1")
        self.assertEqual(v["verdict"], "yes")
        self.assertIn("unattached", v["reason"])

    def test_class_with_no_probe_stays_unverified_with_a_plain_reason(self):
        with mock.patch.object(self.vc, "PROBERS", {}):
            out = self.tidy(VOLS)
        v = row_by_id(out, "v1")
        self.assertEqual((v["verdict"], v["reason"]),
                         ("unverified", "no check exists for this class"))

    def test_a_probe_that_raises_is_unverified_and_the_rest_continue(self):
        def boom(row, ctx):
            raise ValueError("bad body")
        out = self.tidy({**KEYS, **VOLS}, {"volume-unattached": boom, "ssh-key-unused": yes})
        v = row_by_id(out, "v1")
        self.assertEqual(v["verdict"], "unverified")
        self.assertIn("bad body", v["reason"])
        self.assertEqual(row_by_id(out, "k1")["verdict"], "yes")

    def test_a_probe_answer_outside_yes_no_unverified_is_unverified(self):
        out = self.tidy(VOLS, {"volume-unattached": lambda r, c: ("maybe", "?")})
        self.assertEqual(row_by_id(out, "v1")["verdict"], "unverified")

    def test_sweep_two_noise_does_not_reach_stdout(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.tidy(KEYS, {"ssh-key-unused": yes})
        self.assertEqual(buf.getvalue(), "")


class AbortTests(TidyCase):
    def test_sweep_two_aborting_on_a_region_is_one_unchecked_entry_naming_it(self):
        err = self.sweep2.FetchFailed(
            f"sweep read failed after 3 attempts: {VPC}subnets?x: HTTP Error 500")
        out = self.tidy({**VOLS, VPC + "subnets?": err}, {"volume-unattached": yes})
        sweep2_un = [u for u in out["unchecked"] if u["scope"].startswith("sweep 2")]
        self.assertEqual(len(sweep2_un), 1)
        self.assertIn("us-south", sweep2_un[0]["scope"])
        self.assertIn("HTTP Error 500", sweep2_un[0]["reason"])
        self.assertEqual(row_by_id(out, "v1")["verdict"], "yes")     # sweep 1 still verified
        self.assertFalse([f for f in out["findings"] if f["class"] == "ssh-key-unused"])

    def test_abort_without_a_region_in_the_message_still_names_the_sweep(self):
        err = self.sweep2.FetchFailed("sweep read failed after 3 attempts: "
                                      "https://iam.cloud.ibm.com/v1/serviceids: HTTP Error 500")
        out = self.tidy({"serviceids": err})
        self.assertEqual([u["scope"] for u in out["unchecked"]], ["sweep 2"])

    def test_a_bug_in_sweep_two_is_told_apart_from_an_outage(self):
        out = self.tidy({"serviceids": ValueError("boom")})
        reason = [u for u in out["unchecked"] if u["scope"] == "sweep 2"][0]["reason"]
        self.assertTrue(reason.startswith("ValueError: boom"), reason)

    def test_a_failure_in_the_owner_pass_keeps_the_sweeps_and_is_unchecked(self):
        with mock.patch.object(run_tidy.tidy_owner, "findings",
                               side_effect=KeyError("bug")):
            out = self.tidy({**KEYS}, {"ssh-key-unused": yes})
        self.assertEqual(row_by_id(out, "k1")["verdict"], "yes")
        un = [u for u in out["unchecked"] if u["scope"] == "owner tags and default group"]
        self.assertEqual(len(un), 1)
        self.assertTrue(un[0]["reason"].startswith("KeyError"))

    def test_vpc_sweep_failures_are_carried_into_unchecked(self):
        out = self.tidy({VPC + "volumes?": OSError("HTTP 503")})
        self.assertEqual([u["scope"] for u in out["unchecked"]],
                         ["VPC sweep: us-south volumes"])


class CleanupAndKeyTests(TidyCase):
    def test_accounts_json_holds_the_variable_name_and_the_key_is_never_on_disk(self):
        self.tidy(KEYS, {"ssh-key-unused": yes}, keep_tmp=True)
        files = [os.path.join(r, f) for r, _, fs in os.walk(self.parent) for f in fs]
        for f in files:
            with open(f, "rb") as fh:
                self.assertNotIn(KEY.encode(), fh.read(), f)
        acc = [f for f in files if f.endswith("accounts.json")]
        self.assertEqual(len(acc), 1)
        with open(acc[0]) as fh:
            self.assertEqual(json.load(fh), [{"n": "1", "label": "acct1", "account_id": ACCOUNT,
                                              "key_var": "IC_API_KEY_AA"}])

    def test_temp_dir_is_removed_on_success_and_on_failure(self):
        self.tidy()
        self.assertEqual(os.listdir(self.parent), [])
        with mock.patch.object(run_tidy, "verify_all", side_effect=RuntimeError("bug")):
            with self.assertRaises(RuntimeError):
                run_tidy.run("k", tmp_parent=self.parent)
        self.assertEqual(os.listdir(self.parent), [])

    def test_working_directory_is_restored(self):
        before = os.getcwd()
        self.tidy()
        self.assertEqual(os.getcwd(), before)

    def test_token_failure_raises(self):
        with mock.patch.object(self.vc, "mint", side_effect=OSError("HTTP Error 400")):
            with self.assertRaises(run_tidy.TokenFailed):
                run_tidy.run("k", tmp_parent=self.parent)
        self.assertEqual(os.listdir(self.parent), [])

    def test_the_network_guard_is_installed(self):
        self.assertIs(run_tidy.net, net)
        handlers = [type(h).__name__ for h in urllib.request._opener.handlers]
        self.assertIn("_Guard", handlers)


class MainTests(TidyCase):
    def test_prints_one_json_document_and_the_key_is_nowhere_in_the_output(self):
        def fake_run(key, tmp_parent=None):
            return {"account_id": ACCOUNT, "findings": [], "unchecked": []}
        with mock.patch.object(run_tidy, "run", fake_run):
            code, out, err = self.run_main([])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"account_id": ACCOUNT, "findings": [], "unchecked": []})
        self.assertNotIn(KEY, out + err)

    def test_missing_key_exits_2(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            code, out, err = self.run_main([], env={})
        self.assertEqual(code, 2)

    def test_token_failure_exits_2_without_the_key(self):
        with mock.patch.object(run_tidy, "run", side_effect=run_tidy.TokenFailed("no token")):
            code, out, err = self.run_main([])
        self.assertEqual(code, 2)
        self.assertNotIn(KEY, out + err)

    def test_full_run_via_main_has_clean_stdout_and_no_key(self):
        self.cloud = FakeCloud(KEYS)
        with contextlib.ExitStack() as stack:
            for p in self.inventory_patches():
                stack.enter_context(p)
            stack.enter_context(mock.patch.object(run_tidy, "progress", REAL_PROGRESS))
            stack.enter_context(mock.patch.object(run_audit, "progress", lambda text: None))
            stack.enter_context(mock.patch.object(self.vc, "mint", lambda k: jwt()))
            stack.enter_context(mock.patch.object(self.sweep2, "token", lambda k: "tok"))
            stack.enter_context(mock.patch.object(self.sweep2, "req", self.cloud))
            stack.enter_context(mock.patch.object(self.sweep2, "REGIONS", ["us-south"]))
            stack.enter_context(mock.patch.dict(self.vc.PROBERS, {"ssh-key-unused": yes}))
            code, out, err = self.run_main([])
        self.assertEqual(code, 0)
        doc = json.loads(out)
        self.assertEqual(doc["findings"][0]["verdict"], "yes")
        self.assertNotIn(KEY, out + err)
        self.assertIn("PROGRESS ", err)


class VerifyOneTests(TidyCase):
    def one(self, cls, probes=None):
        with mock.patch.object(self.vc, "mint", lambda k: jwt()), \
                mock.patch.dict(self.vc.PROBERS, probes or {}):
            return run_tidy.verify_one(KEY, cls, "us-south", "id-1")

    def test_returns_the_probe_verdict_and_reason(self):
        seen = []
        out = self.one("volume-unattached",
                       {"volume-unattached": lambda r, c: (seen.append(r) or ("no", "attached"))})
        self.assertEqual(out, {"verdict": "no", "reason": "attached"})
        self.assertEqual((seen[0]["region"], seen[0]["id"]), ("us-south", "id-1"))

    def test_unknown_class_is_unverified(self):
        self.assertEqual(self.one("mystery"),
                         {"verdict": "unverified", "reason": "no check exists for this class"})

    def test_a_raising_probe_is_unverified(self):
        def boom(r, c):
            raise ValueError("bad")
        out = self.one("vpc", {"vpc": boom})
        self.assertEqual(out["verdict"], "unverified")
        self.assertIn("bad", out["reason"])

    def test_main_prints_the_json(self):
        with mock.patch.object(run_tidy, "verify_one",
                               lambda k, c, r, i: {"verdict": "yes", "reason": f"{c} {r} {i}"}):
            code, out, err = self.run_main(["--verify-one", "vpc", "eu-de", "r1"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"verdict": "yes", "reason": "vpc eu-de r1"})

    def test_main_rejects_bad_arguments_with_exit_1(self):
        code, out, err = self.run_main(["--verify-one", "vpc"])
        self.assertEqual(code, 1)


def item(kind, rid, creator=None, tags=(), group="rgx", name=None, zone="us-south"):
    c = crn("is", kind, rid, zone)
    doc = {"created_by": creator} if creator else {}
    return {"type": kind, "name": name or rid, "crn": c, "tags": list(tags),
            "service_name": "is", "region": "us-south", "resource_group_id": group,
            "doc": doc}


def finding(out, cls, rid):
    return next(f for f in out["findings"] if f["class"] == cls and f["id"] == rid)


def at_sse(target, iid="IBMid-1", ituri="service/security/account/user"):
    rec = {"target": target, "action": "is.subnet.subnet.create", "iid": iid,
           "initiator": "ann@example.com", "ituri": ituri, "outcome": "success",
           "eventTime": "2026-10-20T08:00:00.00+0000"}
    return "data: " + json.dumps({"result": {"results": [{"user_data": json.dumps(rec)}]}}) + "\n"


AT_TARGET = {"id": "t1", "name": "at", "target_type": "cloud_logs", "cloudlogs_endpoint": {
    "target_crn": f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:"
                  "11111111-2222-4333-8444-555555555555::"}}


class OwnerTagTests(TidyCase):
    def owner(self, items, tags=None, **kw):
        return self.tidy(ibm=default_ibm(items, tags), **kw)

    def test_recorded_creator_gives_a_yes_with_the_normalised_owner(self):
        out = self.owner([item("vpc", "r1", "IBMid-1")], {crn("is", "vpc", "r1", "us-south"): []})
        f = finding(out, "owner-tag-missing", "r1")
        self.assertEqual((f["verdict"], f["suggested_owner"], f["evidence"]),
                         ("yes", "annlee", "created_by"))
        self.assertEqual((f["crn"], f["region"], f["name"]),
                         (crn("is", "vpc", "r1", "us-south"), "us-south", "r1"))

    def test_platform_created_record_gets_owner_automation(self):
        out = self.owner([item("vpc", "r1", "iam-ServiceId-abc")])
        f = finding(out, "owner-tag-missing", "r1")
        self.assertEqual((f["verdict"], f["suggested_owner"], f["evidence"]),
                         ("yes", "automation", "platform"))

    def test_any_owner_tag_means_no_finding(self):
        c = crn("is", "vpc", "r1", "us-south")
        out = self.owner([item("vpc", "r1", "IBMid-1")], {c: ["owner:someone-else", "x:y"]})
        self.assertFalse([f for f in out["findings"] if f["class"] == "owner-tag-missing"])

    def test_owner_tag_check_ignores_case(self):
        c = crn("is", "vpc", "r1", "us-south")
        out = self.owner([item("vpc", "r1", "IBMid-1")], {c: ["Owner:someone-else"]})
        self.assertFalse([f for f in out["findings"] if f["class"] == "owner-tag-missing"])

    def test_tags_come_from_the_tagging_api_not_search(self):
        c = crn("is", "vpc", "r1", "us-south")
        c2 = crn("is", "vpc", "r2", "us-south")
        out = self.owner([item("vpc", "r1", "IBMid-1", tags=["owner:stale"]),   # search says tagged
                          item("vpc", "r2", "IBMid-1")],                        # search says untagged
                         {c: [], c2: ["owner:real"]})
        ids = [f["id"] for f in out["findings"] if f["class"] == "owner-tag-missing"]
        self.assertEqual(ids, ["r1"])

    def test_owner_tag_search_prefix_must_be_exact(self):
        c = crn("is", "vpc", "r1", "us-south")
        out = self.owner([item("vpc", "r1", "IBMid-1")], {c: ["owner-src:stated"]})
        self.assertEqual(finding(out, "owner-tag-missing", "r1")["verdict"], "yes")

    def test_no_recorded_creator_is_unverified_with_a_reason(self):
        out = self.owner([item("vpc", "r1")])
        f = finding(out, "owner-tag-missing", "r1")
        self.assertEqual((f["verdict"], f["suggested_owner"], f["evidence"]),
                         ("unverified", None, None))
        self.assertIn("no creator", f["reason"])

    def test_creator_who_is_not_an_account_user_is_unverified(self):
        out = self.owner([item("vpc", "r1", "IBMid-99")])
        f = finding(out, "owner-tag-missing", "r1")
        self.assertEqual((f["verdict"], f["suggested_owner"]), ("unverified", None))
        self.assertIn("account user", f["reason"])

    def test_an_unreadable_user_list_is_not_reported_as_not_an_account_user(self):
        out = self.tidy(ibm=default_ibm([item("vpc", "r1", "IBMid-1")],
                                        gets={USERS: RuntimeError("HTTP Error 403: Forbidden")}))
        f = finding(out, "owner-tag-missing", "r1")
        self.assertEqual((f["verdict"], f["suggested_owner"]), ("unverified", None))
        self.assertNotIn("not an account user", f["reason"])
        self.assertIn("could not be read", f["reason"])
        self.assertIn("account users", [u["scope"] for u in out["unchecked"]])

    def test_a_name_that_cannot_be_a_tag_value_is_unverified(self):
        ibm = default_ibm([item("vpc", "r1", "IBMid-1")], gets={USERS: {"resources": [
            {"iam_id": "IBMid-1", "firstname": "Ann", "lastname": "O'Lee"}]}})
        f = finding(self.tidy(ibm=ibm), "owner-tag-missing", "r1")
        self.assertEqual((f["verdict"], f["suggested_owner"]), ("unverified", None))
        self.assertIn("tag", f["reason"])

    def test_activity_tracker_create_event_by_a_person_is_a_yes(self):
        subnet = crn("is", "subnet", "s1", "us-south")
        ibm = default_ibm([item("subnet", "s1")], gets={ATR + "targets": {"targets": [AT_TARGET]}})
        out = self.tidy(ibm=ibm, at_records=at_sse(subnet))
        f = finding(out, "owner-tag-missing", "s1")
        self.assertEqual((f["verdict"], f["suggested_owner"], f["evidence"]),
                         ("yes", "annlee", "activity_tracker"))

    def test_activity_tracker_create_event_by_automation_is_platform(self):
        subnet = crn("is", "subnet", "s1", "us-south")
        ibm = default_ibm([item("subnet", "s1")], gets={ATR + "targets": {"targets": [AT_TARGET]}})
        out = self.tidy(ibm=ibm, at_records=at_sse(subnet, "crn-x", "service/x/serviceid"))
        f = finding(out, "owner-tag-missing", "s1")
        self.assertEqual((f["verdict"], f["suggested_owner"], f["evidence"]),
                         ("yes", "automation", "platform"))

    def test_unknown_ituri_with_a_person_id_keeps_the_person_path(self):
        subnet = crn("is", "subnet", "s1", "us-south")
        ibm = default_ibm([item("subnet", "s1")], gets={ATR + "targets": {"targets": [AT_TARGET]}})
        out = self.tidy(ibm=ibm, at_records=at_sse(subnet, "IBMid-1", "service/federated/login"))
        f = finding(out, "owner-tag-missing", "s1")
        self.assertEqual((f["verdict"], f["suggested_owner"], f["evidence"]),
                         ("yes", "annlee", "activity_tracker"))

    def test_unknown_ituri_with_an_unknown_id_shape_is_unverified(self):
        subnet = crn("is", "subnet", "s1", "us-south")
        ibm = default_ibm([item("subnet", "s1")], gets={ATR + "targets": {"targets": [AT_TARGET]}})
        out = self.tidy(ibm=ibm, at_records=at_sse(subnet, "iam-Profile-9", "service/tp/login"))
        f = finding(out, "owner-tag-missing", "s1")
        self.assertEqual((f["verdict"], f["suggested_owner"]), ("unverified", None))
        self.assertIn("iam-Profile-9", f["reason"])

    def test_instance_with_no_creator_uses_the_injected_ssh_key_owner(self):
        vsi = item("instance", "0717_vsi1", zone="us-south-1")
        key_crn = crn("is", "key", "k1", "us-south")
        ibm = default_ibm([vsi], gets={
            "https://us-south.iaas.cloud.ibm.com/v1/instances/0717_vsi1/initialization":
                {"keys": [{"id": "k1", "crn": key_crn, "name": "k"}]}})
        out = self.tidy(ibm=ibm, rc_by_crn={key_crn: (200, {"created_by": "IBMid-1"})})
        f = finding(out, "owner-tag-missing", "0717_vsi1")
        self.assertEqual((f["verdict"], f["suggested_owner"], f["evidence"]),
                         ("yes", "annlee", "ssh_key"))

    def test_keys_made_by_different_people_are_unverified(self):
        vsi = item("instance", "0717_vsi1", zone="us-south-1")
        k1, k2 = crn("is", "key", "k1", "us-south"), crn("is", "key", "k2", "us-south")
        ibm = default_ibm([vsi], gets={
            "https://us-south.iaas.cloud.ibm.com/v1/instances/0717_vsi1/initialization":
                {"keys": [{"id": "k1", "crn": k1}, {"id": "k2", "crn": k2}]}})
        out = self.tidy(ibm=ibm, rc_by_crn={k1: (200, {"created_by": "IBMid-1"}),
                                            k2: (200, {"created_by": "IBMid-2"})})
        f = finding(out, "owner-tag-missing", "0717_vsi1")
        self.assertEqual((f["verdict"], f["suggested_owner"]), ("unverified", None))

    def test_unreadable_tags_never_give_a_yes(self):
        c = crn("is", "vpc", "r1", "us-south")
        out = self.owner([item("vpc", "r1", "IBMid-1")], {c: OSError("HTTP 500")})
        f = finding(out, "owner-tag-missing", "r1")
        self.assertEqual((f["verdict"], f["suggested_owner"]), ("unverified", None))
        self.assertIn("tags", f["reason"])
        self.assertTrue([u for u in out["unchecked"] if u["scope"] == f"tags: {c}"])

    def test_service_ids_and_classic_order_users_are_not_guessed(self):
        sid = {"type": "serviceid", "name": "sid1", "crn": f"crn:v1:bluemix:public:iam-identity::a/{ACCOUNT}::serviceid:ServiceId-1",
               "tags": [], "doc": {"created_by": "IBMid-1"}}     # the policy creator, not the maker
        out = self.owner([sid])
        f = finding(out, "owner-tag-missing", "ServiceId-1")
        self.assertEqual((f["verdict"], f["suggested_owner"]), ("unverified", None))

    def test_a_failed_inventory_read_is_unchecked_not_empty(self):
        ibm = default_ibm([], gets={RC: OSError("HTTP 500")})
        out = self.tidy(ibm=ibm)
        self.assertIn("resource controller", [u["scope"] for u in out["unchecked"]])


class DefaultGroupTests(TidyCase):
    def test_every_resource_in_the_default_group_is_one_unverified_finding(self):
        items = [item("vpc", "r1", group="rgdef"), item("vpc", "r2", group="rgx"),
                 item("subnet", "s1", group="rgdef")]
        out = self.tidy(ibm=default_ibm(items))
        got = sorted(f["id"] for f in out["findings"] if f["class"] == "in-default-group")
        self.assertEqual(got, ["r1", "s1"])
        f = finding(out, "in-default-group", "r1")
        self.assertEqual((f["verdict"], f["reason"], f["crn"], f["region"], f["name"]),
                         ("unverified", "IBM Cloud cannot move most resources between groups",
                          crn("is", "vpc", "r1", "us-south"), "us-south", "r1"))
        self.assertEqual(f["advice"], "Leave it and add a project: tag, or re-create it in the "
                                      "right group when it is next rebuilt.")

    def test_unreadable_groups_are_unchecked_and_give_no_default_findings(self):
        ibm = default_ibm([item("vpc", "r1", group="rgdef")], gets={GROUPS: OSError("HTTP 500")})
        out = self.tidy(ibm=ibm)
        self.assertFalse([f for f in out["findings"] if f["class"] == "in-default-group"])
        self.assertIn("resource groups", [u["scope"] for u in out["unchecked"]])


class ResourceGroupTests(TidyCase):
    def test_finding_carries_the_group_from_the_sweep_row(self):
        routes = {VPC + "volumes?": {"volumes": [
            {"id": "v1", "name": "vol1", "capacity": 10, "profile": {"name": "g"},
             "volume_attachments": [], "status": "available",
             "resource_group": {"id": "rgx", "name": "Team-A"}}]}}
        out = self.tidy(routes, {"volume-unattached": yes})
        self.assertEqual(row_by_id(out, "v1")["resource_group"], "Team-A")

    def test_finding_falls_back_to_the_inventory_group(self):
        out = self.tidy(KEYS, {"ssh-key-unused": yes},
                        ibm=default_ibm([item("key", "k1", group="rgx")]))
        self.assertEqual(row_by_id(out, "k1")["resource_group"], "other")

    def test_finding_without_a_group_says_not_known(self):
        out = self.tidy(KEYS, {"ssh-key-unused": yes})
        self.assertEqual(row_by_id(out, "k1")["resource_group"], "not known")

    def test_owner_and_default_group_findings_carry_the_group(self):
        out = self.tidy(ibm=default_ibm([item("vpc", "r1", group="rgdef")]))
        self.assertEqual(finding(out, "in-default-group", "r1")["resource_group"], "Default")


class SweepTwoPagingTests(TidyCase):
    """Sweep 2 reads only the first page of several lists. That must never read as "nothing more"."""

    def scopes(self, out):
        return [u["scope"] for u in out["unchecked"]]

    def test_a_region_list_with_a_next_page_is_unchecked_for_that_region_only(self):
        out = self.tidy({VPC + "keys?": {"keys": [], "next": {"href": VPC + "keys?start=x"}}},
                        regions=("us-south", "eu-de"))
        self.assertEqual(self.scopes(out), ["sweep 2 read only the first page of keys in us-south"])
        self.assertIn("later pages", out["unchecked"][0]["reason"])

    def test_each_of_the_lists_sweep_2_reads_is_checked(self):
        more = {"next": {"href": "https://x/next"}}
        routes = {VPC + "keys?": {"keys": [], **more},
                  VPC + "security_groups?": {"security_groups": [], **more},
                  VPC + "subnets?": {"subnets": [], **more},
                  VPC + "instances?": {"instances": [], **more},
                  VPC + "bare_metal_servers?": {"bare_metal_servers": [], **more},
                  "iam.cloud.ibm.com/v1/serviceids": {"serviceids": [], **more},
                  "iam.cloud.ibm.com/v2/groups?": {"groups": [], **more}}
        out = self.tidy(routes)
        mine = [x for x in self.scopes(out) if x.startswith("sweep 2 read only")]
        self.assertEqual(sorted(mine), sorted(
            f"sweep 2 read only the first page of {n} in {r}" for n, r in [
                ("keys", "us-south"), ("security groups", "us-south"), ("subnets", "us-south"),
                ("instances", "us-south"), ("bare metal servers", "us-south"),
                ("service IDs", "global"), ("access groups", "global")]))

    def test_a_total_beyond_the_page_counts_as_a_next_page(self):
        out = self.tidy({"iam.cloud.ibm.com/v2/groups?": {
            "groups": [{"id": "AccessGroupId-1", "name": "g"}], "total_count": 120, "offset": 0}})
        self.assertEqual(self.scopes(out), ["sweep 2 read only the first page of access groups in global"])

    def test_a_whole_list_adds_nothing(self):
        out = self.tidy({"iam.cloud.ibm.com/v2/groups?": {
            "groups": [{"id": "AccessGroupId-1", "name": "g"}], "total_count": 1, "offset": 0},
            VPC + "keys?": {"keys": [], "next": None}})
        self.assertEqual(out["unchecked"], [])

    def test_the_page_check_uses_the_same_urls_and_page_sizes_as_sweep_2(self):
        self.tidy()
        urls = self.cloud.calls
        for tail in ("/v1/keys?version=2026-08-07&generation=2&limit=100",
                     "/v1/security_groups?version=2026-08-07&generation=2&limit=100",
                     "/v1/subnets?version=2026-08-07&generation=2&limit=100",
                     "/v1/instances?version=2026-08-07&generation=2&limit=100"):
            self.assertGreaterEqual(sum(u.endswith(tail) for u in urls), 2, tail)   # sweep 2, then the check
        self.assertEqual(sum("v1/serviceids?account_id=" in u and u.endswith("&pagesize=100") for u in urls), 2)

    def test_an_aborted_sweep_2_is_not_read_again(self):
        out = self.tidy({"/subnets?": OSError("HTTP 500")})
        self.assertEqual([u["scope"] for u in out["unchecked"]], ["sweep 2"])


class SharedTokenTests(TidyCase):
    def test_one_run_mints_one_token(self):
        mints = []
        self.tidy()                       # installs the fakes
        with mock.patch.object(self.vc, "mint", lambda k: (mints.append(k), jwt())[1]):
            run_tidy.run(KEY, tmp_parent=self.parent)
        self.assertEqual(len(mints), 1)


if __name__ == "__main__":
    unittest.main()
