import unittest
from unittest import mock

from fakes import ACCOUNT
import classic_owner as co


def order(user):
    return {"orderItem": {"order": {"userRecord": {"username": user}}}}


class ClassicOwnerTests(unittest.TestCase):
    def run_owners(self, data):
        calls = []

        def slapi(method, mask, api_key):
            calls.append((method, mask))
            v = data.get(method, [])
            if isinstance(v, Exception):
                raise v
            return v
        with mock.patch.object(co, "slapi_get", slapi):
            devices, unchecked = co.owners("key", ACCOUNT)
        return devices, unchecked, calls

    def test_no_classic_devices_is_zero_rows_not_unchecked(self):
        devices, unchecked, calls = self.run_owners({})
        self.assertEqual(devices, [])
        self.assertEqual(unchecked, [])
        self.assertEqual([c[0] for c in calls],
                         ["getVirtualGuests", "getHardware", "getNetworkStorage"])
        for _, mask in calls:
            self.assertIn("billingItem.orderItem.order.userRecord.username", mask)

    def test_devices_carry_crn_orderer_and_order_date(self):
        devices, _, _ = self.run_owners({
            "getHardware": [{"id": 3572696, "hostname": "esx001", "datacenter": {"name": "fra02"},
                             "billingItem": dict(order("DSW1"),
                                                 createDate="2025-09-02T12:06:56-06:00")}],
            "getNetworkStorage": [
                {"id": 756025004, "username": "DSW02SEL", "nasType": "ISCSI",
                 "createDate": "2026-04-04T23:55:39-06:00",
                 "serviceResource": {"datacenter": {"name": "lon02"}}, "billingItem": order("DSW2")},
                {"id": 710989865, "username": "DSW02SEV", "nasType": "NAS",
                 "serviceResource": {"datacenter": {"name": "fra02"}}},
            ],
        })
        by = {d["crn"]: d for d in devices}
        bm = by[f"crn:v1:bluemix:public:bare-metal:fra02:a/{ACCOUNT}:3572696::"]
        self.assertEqual((bm["username"], bm["created"], bm["name"]),
                         ("DSW1", "2025-09-02", "esx001"))
        blk = by[f"crn:v1:bluemix:public:block-storage:lon02:a/{ACCOUNT}:756025004::"]
        self.assertEqual((blk["username"], blk["created"]), ("DSW2", "2026-04-04"))
        nas = by[f"crn:v1:bluemix:public:file-storage:fra02:a/{ACCOUNT}:710989865::"]
        self.assertEqual(nas["username"], "")

    def test_one_failed_source_is_unchecked_others_still_read(self):
        devices, unchecked, _ = self.run_owners({
            "getHardware": OSError("HTTP Error 500"),
            "getVirtualGuests": [{"id": 1, "hostname": "v", "datacenter": {"name": "dal10"}}],
        })
        self.assertEqual(len(devices), 1)
        self.assertEqual(unchecked, [{"scope": "classic: getHardware",
                                      "reason": "HTTP Error 500"}])

    def test_key_of_matches_search_crn(self):
        self.assertEqual(
            co.key_of(f"crn:v1:bluemix:public:bare-metal:FRA02:a/{ACCOUNT}:3572696::"),
            ("bare-metal", "3572696"))
        self.assertIsNone(co.key_of("crn:v1:bluemix:public:is:us-south-1:a/x::subnet:1"))


if __name__ == "__main__":
    unittest.main()
