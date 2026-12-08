import unittest

from fakes import FakeCloud
import sweep_vpc

REGIONS = ["us-south", "eu-de"]


def url(region, path):
    return f"https://{region}.iaas.cloud.ibm.com/v1/{path}?"


def sweep(routes, regions=REGIONS):
    return sweep_vpc.sweep(FakeCloud(routes), "tok", regions)


def classes(rows):
    return sorted((r["region"], r["class"], r["id"]) for r in rows)


class MissingKeyTests(unittest.TestCase):
    def test_a_200_without_the_collection_key_is_unchecked_not_empty(self):
        rows, un = sweep({url("us-south", "volumes"): {"limit": 100}}, ["us-south"])
        self.assertEqual(rows, [])
        self.assertEqual([u["scope"] for u in un], ["VPC sweep: us-south volumes"])
        self.assertIn("volumes", un[0]["reason"])

    def test_an_empty_collection_is_not_a_problem(self):
        _, un = sweep({url("us-south", "volumes"): {"volumes": []}}, ["us-south"])
        self.assertEqual([u for u in un if u["scope"].endswith("volumes")], [])


class RuleTests(unittest.TestCase):
    def test_unattached_available_volume_is_a_candidate(self):
        rows, un = sweep({url("us-south", "volumes"): {"volumes": [
            {"id": "v1", "name": "free", "capacity": 10, "profile": {"name": "general"},
             "volume_attachments": [], "status": "available"},
            {"id": "v2", "name": "used", "volume_attachments": [{"id": "a"}],
             "status": "available"},
            {"id": "v3", "name": "pending", "volume_attachments": [], "status": "pending"},
        ]}}, ["us-south"])
        self.assertEqual(classes(rows), [("us-south", "volume-unattached", "v1")])
        self.assertEqual(rows[0]["name"], "free")
        self.assertEqual(rows[0]["detail"], "10GB general")
        self.assertEqual(un, [])

    def test_floating_ip_with_no_target_key_is_a_candidate(self):
        rows, _ = sweep({url("us-south", "floating_ips"): {"floating_ips": [
            {"id": "f1", "name": "loose", "address": "1.2.3.4"},
            {"id": "f2", "name": "bound", "address": "1.2.3.5", "target": {"id": "n"}},
        ]}}, ["us-south"])
        self.assertEqual(classes(rows), [("us-south", "floating-ip-unbound", "f1")])
        self.assertEqual(rows[0]["detail"], "1.2.3.4")

    def test_file_share_without_mount_targets(self):
        rows, _ = sweep({url("us-south", "shares"): {"shares": [
            {"id": "s1", "name": "a", "size": 20, "mount_targets": []},
            {"id": "s2", "name": "b", "size": 20, "mount_targets": [{"id": "m"}]},
        ]}}, ["us-south"])
        self.assertEqual(classes(rows), [("us-south", "file-share-unmounted", "s1")])

    def test_dedicated_host_without_instances(self):
        rows, _ = sweep({url("us-south", "dedicated_hosts"): {"dedicated_hosts": [
            {"id": "h1", "name": "a", "profile": {"name": "bx2-host"}, "instances": []},
            {"id": "h2", "name": "b", "profile": {"name": "bx2-host"},
             "instances": [{"id": "i"}]},
        ]}}, ["us-south"])
        self.assertEqual(classes(rows), [("us-south", "dedicated-host-empty", "h1")])

    def test_load_balancer_without_pools(self):
        rows, _ = sweep({url("us-south", "load_balancers"): {"load_balancers": [
            {"id": "l1", "name": "a", "provisioning_status": "active", "pools": []},
            {"id": "l2", "name": "b", "provisioning_status": "active", "pools": [{"id": "p"}]},
        ]}}, ["us-south"])
        self.assertEqual(classes(rows), [("us-south", "load-balancer-no-pools", "l1")])

    def test_vpn_gateway_without_connections(self):
        rows, _ = sweep({url("us-south", "vpn_gateways"): {"vpn_gateways": [
            {"id": "g1", "name": "a", "status": "available", "connections": []},
            {"id": "g2", "name": "b", "status": "available", "connections": [{"id": "c"}]},
        ]}}, ["us-south"])
        self.assertEqual(classes(rows), [("us-south", "vpn-gateway-no-connections", "g1")])

    def test_endpoint_gateway_unsettled_or_without_ips(self):
        rows, _ = sweep({url("us-south", "endpoint_gateways"): {"endpoint_gateways": [
            {"id": "e1", "name": "a", "lifecycle_state": "stable", "ips": []},
            {"id": "e2", "name": "b", "lifecycle_state": "suspended", "ips": [{"id": "i"}]},
            {"id": "e3", "name": "c", "lifecycle_state": "stable", "ips": [{"id": "i"}]},
        ]}}, ["us-south"])
        self.assertEqual(sorted(r["id"] for r in rows), ["e1", "e2"])
        self.assertTrue(all(r["class"] == "endpoint-gateway-suspect" for r in rows))

    def test_every_public_gateway_vpc_instance_and_private_image_is_listed(self):
        rows, _ = sweep({
            url("us-south", "public_gateways"): {"public_gateways": [
                {"id": "p1", "name": "a", "status": "available"}]},
            url("us-south", "vpcs"): {"vpcs": [{"id": "vpc1", "name": "a", "status": "available"}]},
            url("us-south", "instances"): {"instances": [
                {"id": "i1", "name": "a", "status": "running", "vpc": {"name": "a"}}]},
            url("us-south", "images") + "version": {"images": [
                {"id": "im1", "name": "a", "status": "available"}]},
        }, ["us-south"])
        self.assertEqual(sorted(r["class"] for r in rows),
                         ["custom-image", "instance", "public-gateway", "vpc"])

    def test_images_are_asked_for_private_only(self):
        cloud = FakeCloud()
        sweep_vpc.sweep(cloud, "tok", ["us-south"])
        self.assertTrue(any("/images?" in u and "visibility=private" in u for u in cloud.calls))

    def test_only_stable_snapshots(self):
        rows, _ = sweep({url("us-south", "snapshots"): {"snapshots": [
            {"id": "n1", "name": "a", "size": 5, "lifecycle_state": "stable",
             "source_volume": {"name": "v"}},
            {"id": "n2", "name": "b", "size": 5, "lifecycle_state": "pending"},
        ]}}, ["us-south"])
        self.assertEqual(classes(rows), [("us-south", "snapshot", "n1")])


class ContractTests(unittest.TestCase):
    def test_every_row_is_unverified_and_has_the_full_shape(self):
        rows, _ = sweep({url("us-south", "vpcs"): {"vpcs": [
            {"id": "vpc1", "name": "a", "status": "available"}]}})
        self.assertTrue(rows)
        for r in rows:
            self.assertEqual(set(r), {"region", "class", "name", "detail", "id", "resource_group", "verified"})
            self.assertEqual(r["verified"], "unverified")

    def test_only_reads_are_made(self):
        cloud = FakeCloud()
        sweep_vpc.sweep(cloud, "tok", REGIONS)       # a write would be a TypeError
        self.assertTrue(cloud.calls)
        self.assertTrue(all(u.startswith("https://") and ".iaas.cloud.ibm.com/" in u
                            for u in cloud.calls))

    def test_every_region_is_read(self):
        cloud = FakeCloud()
        sweep_vpc.sweep(cloud, "tok", REGIONS)
        for r in REGIONS:
            self.assertTrue(any(f"//{r}.iaas" in u for u in cloud.calls))

    def test_next_page_is_followed(self):
        nxt = url("us-south", "vpcs") + "start=p2"
        rows, un = sweep({
            url("us-south", "vpcs") + "version": {"vpcs": [{"id": "a", "name": "a", "status": "x"}],
                                                  "next": {"href": nxt}},
            "start=p2": {"vpcs": [{"id": "b", "name": "b", "status": "x"}]},
        }, ["us-south"])
        self.assertEqual(sorted(r["id"] for r in rows), ["a", "b"])
        self.assertEqual(un, [])

    def test_next_page_failure_keeps_earlier_rows_and_is_unchecked(self):
        nxt = url("us-south", "vpcs") + "start=p2"
        rows, un = sweep({
            url("us-south", "vpcs") + "version": {"vpcs": [{"id": "a", "name": "a", "status": "x"}],
                                                  "next": {"href": nxt}},
            "start=p2": OSError("HTTP 500"),
        }, ["us-south"])
        self.assertEqual([r["id"] for r in rows], ["a"])
        self.assertEqual([u["scope"] for u in un], ["VPC sweep: us-south vpcs"])

    def test_next_page_on_another_host_is_not_followed(self):
        rows, un = sweep({url("us-south", "vpcs") + "version": {
            "vpcs": [{"id": "a", "name": "a", "status": "x"}],
            "next": {"href": "https://evil.example.com/v1/vpcs?start=x"}}}, ["us-south"])
        self.assertEqual([r["id"] for r in rows], ["a"])
        self.assertEqual(len(un), 1)
        self.assertIn("another host", un[0]["reason"])

    def test_a_failed_collection_is_reported_and_the_rest_still_read(self):
        rows, un = sweep({
            url("us-south", "volumes"): OSError("HTTP 500"),
            url("us-south", "vpcs"): {"vpcs": [{"id": "vpc1", "name": "a", "status": "x"}]},
        }, ["us-south"])
        self.assertEqual([r["id"] for r in rows], ["vpc1"])
        self.assertEqual([u["scope"] for u in un], ["VPC sweep: us-south volumes"])
        self.assertIn("HTTP 500", un[0]["reason"])

    def test_a_region_that_does_not_answer_is_reported_and_others_survive(self):
        rows, un = sweep({
            "//us-south.iaas": OSError("timed out"),
            url("eu-de", "vpcs"): {"vpcs": [{"id": "vpc9", "name": "a", "status": "x"}]},
        })
        self.assertEqual(classes(rows), [("eu-de", "vpc", "vpc9")])
        self.assertTrue(un)
        self.assertTrue(all(u["scope"].startswith("VPC sweep: us-south") for u in un))


if __name__ == "__main__":
    unittest.main()
