import unittest

import vpc_links

V = "crn:v1:bluemix:public:is:eu-de:a/acc::vpc:r010-vpc1"
SN = "crn:v1:bluemix:public:is:eu-de-1:a/acc::subnet:sn1"
INST = "crn:v1:bluemix:public:is:eu-de-1:a/acc::instance:i1"
CL = "crn:v1:bluemix:public:containers-kubernetes:eu-de:a/acc:cl1::"


def getter(routes):
    def get(url):
        hits = [p for p in routes if p in url]
        return routes[max(hits, key=len)] if hits else {}
    return get


ROUTES = {
    "/vpcs?": {"vpcs": [{"crn": V}]},
    "/subnets?": {"subnets": [{"crn": SN, "vpc": {"crn": V}}]},
    "/bare_metal_servers?": {"bare_metal_servers": [{"crn": "bm1", "vpc": {"crn": V}}]},
    "/load_balancers?": {"load_balancers": [{"crn": "lb1", "subnets": [{"crn": SN}]},
                                            {"crn": "lb-orphan", "subnets": [{"crn": "gone"}]}]},
    "/vpn_gateways?": {"vpn_gateways": [{"crn": "vpn1", "subnet": {"crn": SN}}]},
    "/shares?": {"shares": [{"crn": "sh1", "id": "s1", "mount_targets": [{"id": "m"}]},
                            {"crn": "sh-none", "id": "s2", "mount_targets": []}]},
    "/shares/s1/mount_targets": {"mount_targets": [{"vpc": {"crn": V}}]},
    "/volumes?": {"volumes": [{"crn": "vol1", "volume_attachments": [{"instance": {"crn": INST}}]},
                              {"crn": "vol-free", "volume_attachments": []}]},
    "getClusters": [{"crn": CL, "vpcs": ["r010-vpc1"]}, {"crn": "cl-other", "vpcs": ["nope"]}],
}


class VpcLinks(unittest.TestCase):
    def test_edges_for_each_kind(self):
        out = vpc_links.links(getter(ROUTES), ["eu-de"], [(INST, "in-vpc", V, "")])
        got = {e["src"]: e["dst"] for e in out}
        for src in ("bm1", "lb1", "vpn1", "sh1", "vol1", CL):
            self.assertEqual(got[src], V, src)
        for src in ("lb-orphan", "sh-none", "vol-free", "cl-other"):
            self.assertNotIn(src, got)
        self.assertTrue(all(e["rel"] == "in-vpc" and e["note"] == "" for e in out))

    def test_every_page_of_a_kind_is_followed(self):
        def get(url):
            if "/bare_metal_servers" in url:
                if "start=p2" in url:
                    return {"bare_metal_servers": [{"crn": "bm2", "vpc": {"crn": V}}]}
                return {"bare_metal_servers": [{"crn": "bm1", "vpc": {"crn": V}}],
                        "next": {"href": url.split("?")[0] + "?start=p2&limit=100"}}
            return getter(ROUTES)(url)
        got = {e["src"] for e in vpc_links.links(get, ["eu-de"])}
        self.assertTrue({"bm1", "bm2"} <= got)

    def test_a_failed_read_gives_no_edges(self):
        self.assertEqual(vpc_links.links(lambda url: "boom", ["eu-de"]), [])


if __name__ == "__main__":
    unittest.main()
