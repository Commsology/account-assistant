import json
import unittest

from fakes import ACCOUNT, crn, fixture
import activity_tracker as at

ATR = "https://us-south.atracker.cloud.ibm.com/api/v2/"
EU = "https://eu-de.atracker.cloud.ibm.com/api/v2/"
G1 = "11111111-2222-4333-8444-555555555555"
G2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
LOGS1 = f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:{G1}::"
LOGS2 = f"crn:v1:bluemix:public:logs:us-south:a/{ACCOUNT}:{G2}::"
SUBNET = crn("is", "subnet", "0717-sn1", "us-south-1")
VOL = crn("is", "volume", "r006-v1", "us-south-1")


def target(tid, logs_crn=None, ttype="cloud_logs"):
    t = {"id": tid, "name": f"tgt-{tid}", "target_type": ttype}
    if logs_crn:
        t["cloudlogs_endpoint"] = {"target_crn": logs_crn}
    else:
        t["cos_endpoint"] = {"target_crn": "crn:cos", "bucket": "b"}
    return t


def sse(*records):
    return "".join(
        ": success\ndata: " + json.dumps({"result": {"results": [
            {"metadata": [], "labels": [], "user_data": json.dumps(r)}]}}) + "\n\n"
        for r in records)


def rec(target_crn, action, when, iid="IBMid-1", ituri="service/security/account/user",
        outcome="success"):
    return {"target": target_crn, "action": action, "iid": iid, "initiator": "n",
            "ituri": ituri, "outcome": outcome, "eventTime": when}


class Getter:
    def __init__(self, routes):
        self.routes = routes
        self.urls = []

    def __call__(self, url, tok):
        self.urls.append(url)
        for prefix, v in self.routes.items():
            if url.startswith(prefix):
                if isinstance(v, Exception):
                    raise v
                return v
        raise AssertionError(url)


class ActivityTrackerTests(unittest.TestCase):
    def run_at(self, targets, responses, routes_extra=None):
        routes = {ATR + "targets": {"targets": targets}, ATR + "routes": {"routes": []}}
        routes.update(routes_extra or {})
        get = Getter(routes)
        posted = []

        def post(url, tok, body):
            posted.append((url, body))
            v = responses[url]
            if isinstance(v, Exception):
                raise v
            return v
        found, unchecked = at.creators("tok", get=get, post=post,
                                       now="2026-10-29T12:00:00Z")
        return found, unchecked, posted

    def test_activity_tracker_fills_creator_by_crn(self):
        url = f"https://{G1}.api.eu-de.logs.cloud.ibm.com/v1/query"
        found, unchecked, posted = self.run_at(
            [target("t1", LOGS1)],
            {url: sse(rec(SUBNET, "is.subnet.subnet.create", "2026-10-20T08:00:00.00+0000"))})
        self.assertEqual(unchecked, [])
        self.assertEqual(found[SUBNET]["iid"], "IBMid-1")
        self.assertEqual(found[SUBNET]["time"], "2026-10-20T08:00:00.00+0000")
        body = posted[0][1]
        self.assertEqual(body["metadata"]["syntax"], "dataprime")
        self.assertEqual(body["metadata"]["tier"], "archive")
        self.assertEqual(body["metadata"]["end_date"], "2026-10-29T12:00:00Z")
        for f in ("$d.initiator.name", "$d.action", "$d.target.id", "$d.eventTime"):
            self.assertIn(f, body["query"])

    def test_activity_tracker_unreachable_instance_goes_to_unchecked(self):
        ok = f"https://{G1}.api.eu-de.logs.cloud.ibm.com/v1/query"
        bad = f"https://{G2}.api.us-south.logs.cloud.ibm.com/v1/query"
        found, unchecked, _ = self.run_at(
            [target("t1", LOGS1), target("t2", LOGS2)],
            {ok: sse(rec(SUBNET, "is.subnet.subnet.create", "2026-10-20T08:00:00.00+0000")),
             bad: OSError("HTTP Error 403: Forbidden")})
        self.assertIn(SUBNET, found)
        self.assertEqual(len(unchecked), 1)
        self.assertIn(LOGS2, unchecked[0]["scope"])
        self.assertIn("403", unchecked[0]["reason"])

    def test_crafted_target_crn_is_unchecked_and_never_posted(self):
        bad = [
            f"crn:v1:bluemix:public:logs:x.evil.example/:a/{ACCOUNT}:{G1}::",
            f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:evil.example/x::",
            f"crn:v1:bluemix:public:logs:eu-de:a/{ACCOUNT}:guid-1::",
            f"crn:v1:bluemix:public:logs:mars-1:a/{ACCOUNT}:{G1}::",
        ]
        targets = [target(f"t{i}", c) for i, c in enumerate(bad)]
        found, unchecked, posted = self.run_at(targets, {})
        self.assertEqual(posted, [])
        self.assertEqual(found, {})
        self.assertEqual(len(unchecked), len(bad))
        for u in unchecked:
            self.assertIn("refused", u["reason"])

    def test_targets_unreadable_is_unchecked(self):
        get = Getter({ATR: OSError("HTTP Error 500"), EU: OSError("HTTP Error 500")})
        found, unchecked = at.creators("tok", get=get, post=None, now="2026-10-29T12:00:00Z")
        self.assertEqual(found, {})
        self.assertEqual([u["scope"] for u in unchecked], ["activity tracker: targets"])

    def test_non_cloud_logs_target_is_unchecked(self):
        found, unchecked, posted = self.run_at([target("t3", ttype="cloud_object_storage")], {})
        self.assertEqual(posted, [])
        self.assertEqual(len(unchecked), 1)
        self.assertIn("tgt-t3", unchecked[0]["scope"])
        self.assertIn("not a Cloud Logs instance", unchecked[0]["reason"])

    def test_query_error_event_is_unchecked(self):
        url = f"https://{G1}.api.eu-de.logs.cloud.ibm.com/v1/query"
        err = "data: " + json.dumps({"error": {"message": "bad query"}}) + "\n"
        _, unchecked, _ = self.run_at([target("t1", LOGS1)], {url: err})
        self.assertIn("bad query", unchecked[0]["reason"])

    def test_row_limit_reached_is_unchecked(self):
        url = f"https://{G1}.api.eu-de.logs.cloud.ibm.com/v1/query"
        old = at.LIMIT
        at.LIMIT = 2
        try:
            r = rec(SUBNET, "is.subnet.subnet.create", "2026-10-20T08:00:00.00+0000")
            found, unchecked, _ = self.run_at([target("t1", LOGS1)], {url: sse(r, r)})
        finally:
            at.LIMIT = old
        self.assertIn(SUBNET, found)
        self.assertIn("limit", unchecked[0]["reason"])

    def test_sse_fixture_from_live_shape_parses(self):
        records = at.parse_sse(fixture("cloud_logs_query.sse"))
        self.assertEqual(len(records), 2)
        self.assertEqual(records[0]["action"], "is.subnet.subnet.create")


class PickCreatorTests(unittest.TestCase):
    def test_action_must_name_the_target_type(self):
        # a snapshot create names the SHARE as its target; it is not the share's creator
        share = crn("is", "share", "r010-s1", "eu-de")
        got = at.pick_creators([rec(share, "is.share.snapshot.create", "2026-10-01T00:00:00Z")])
        self.assertEqual(got, {})

    def test_failed_and_platform_events_are_ignored(self):
        got = at.pick_creators([
            rec(SUBNET, "is.subnet.subnet.create", "2026-10-01T00:00:00Z", outcome="failure"),
            rec(VOL, "is.volume.volume.create", "2026-10-01T00:00:00Z",
                iid="IBM", ituri="service/security/account/service"),
        ])
        self.assertEqual(got, {})

    def test_earliest_create_wins(self):
        got = at.pick_creators([
            rec(SUBNET, "is.subnet.subnet.create", "2026-10-05T00:00:00Z", iid="IBMid-2"),
            rec(SUBNET, "is.subnet.subnet.create", "2026-10-01T00:00:00Z", iid="IBMid-1",
                outcome="Success"),
        ])
        self.assertEqual(got[SUBNET]["iid"], "IBMid-1")


if __name__ == "__main__":
    unittest.main()
