import email.message
import io
import unittest
import urllib.error
import urllib.request
import urllib.response
from unittest import mock

from fakes import vendor
import classic_owner
import net


class FakeHTTPS(urllib.request.BaseHandler):
    """Answers every https request with one canned status and Location, and records it."""

    def __init__(self, code, location=None):
        self.code, self.location, self.urls = code, location, []

    def https_open(self, req):
        self.urls.append(req.full_url)
        headers = email.message.Message()
        if self.location:
            headers["Location"] = self.location
        resp = urllib.response.addinfourl(io.BytesIO(b"{}"), headers, req.full_url, self.code)
        resp.msg = "Found"
        return resp


class HostCheckTests(unittest.TestCase):
    def test_ibm_hosts_and_softlayer_are_allowed(self):
        for url in ("https://iam.cloud.ibm.com/identity/token",
                    "https://us-south.iaas.cloud.ibm.com/v1/vpcs",
                    "https://x.private.eu-de.codeengine.appdomain.cloud/",
                    "https://api.softlayer.com/rest/v3.1/SoftLayer_Account/getHardware"):
            net.check_url(url)

    def test_other_hosts_schemes_ports_and_userinfo_are_refused(self):
        for url in ("https://evil.example/x",
                    "https://evilcloud.ibm.com/x",
                    "https://cloud.ibm.com.evil.example/x",
                    "https://guid.api.x.evil.example/.logs.cloud.ibm.com/v1/query",
                    "http://iam.cloud.ibm.com/identity/token",
                    "file:///etc/passwd",
                    "https://iam.cloud.ibm.com:8443/x",
                    "https://user@iam.cloud.ibm.com/x",
                    "https://api.softlayer.com.evil.example/x"):
            with self.assertRaises(net.RefusedURL, msg=url):
                net.check_url(url)

    def test_exact_host_limits_a_url_to_that_host(self):
        net.check_url("https://api.softlayer.com/x", host="api.softlayer.com")
        with self.assertRaises(net.RefusedURL):
            net.check_url("https://iam.cloud.ibm.com/x", host="api.softlayer.com")


class OpenerTests(unittest.TestCase):
    def test_redirect_is_refused_and_its_target_never_requested(self):
        fake = FakeHTTPS(302, "https://evil.example/steal")
        opener = net.build_opener(https_handler=fake)
        req = urllib.request.Request("https://iam.cloud.ibm.com/x")
        req.add_header("Authorization", "Bearer tok")
        with self.assertRaises(urllib.error.HTTPError) as cm:
            opener.open(req, timeout=5)
        cm.exception.close()
        self.assertIn("redirect refused", str(cm.exception))
        self.assertEqual(fake.urls, ["https://iam.cloud.ibm.com/x"])

    def test_redirect_to_an_ibm_host_is_refused_too(self):
        fake = FakeHTTPS(301, "https://other.cloud.ibm.com/x")
        with self.assertRaises(urllib.error.HTTPError) as cm:
            net.build_opener(https_handler=fake).open("https://iam.cloud.ibm.com/x", timeout=5)
        cm.exception.close()
        self.assertEqual(len(fake.urls), 1)

    def test_off_host_url_is_refused_before_any_request(self):
        fake = FakeHTTPS(200)
        with self.assertRaises(net.RefusedURL):
            net.build_opener(https_handler=fake).open("https://evil.example/x", timeout=5)
        self.assertEqual(fake.urls, [])

    def test_the_audit_installs_the_guarded_opener_globally(self):
        import run_audit  # noqa: F401 - importing the adapter installs the opener
        for url in ("https://evil.example/x", "http://iam.cloud.ibm.com/x", "file:///etc/passwd"):
            with self.assertRaises(net.RefusedURL, msg=url):
                urllib.request.urlopen(url, timeout=5)

    def test_vendored_requests_go_through_the_guard(self):
        truth = vendor()[2]
        code, body = truth._req("https://evil.example/v2/x", "tok")
        self.assertEqual(code, 0)
        self.assertIn("refused", body["__error__"])


class SoftLayerTests(unittest.TestCase):
    def test_slapi_requests_go_only_to_api_softlayer_com(self):
        seen = []

        def fake_urlopen(req, timeout=None):
            seen.append(req.full_url)
            return io.BytesIO(b"[]")
        with mock.patch.object(classic_owner.urllib.request, "urlopen", fake_urlopen):
            classic_owner.slapi_get("getHardware", "mask[id]", "KEY")
        self.assertEqual(len(seen), 1)
        self.assertTrue(seen[0].startswith("https://api.softlayer.com/rest/v3.1/"))

    def test_slapi_basic_auth_is_never_sent_to_another_host(self):
        sent = []
        for base in ("https://evil.example/rest/", "https://iam.cloud.ibm.com/rest/"):
            with mock.patch.object(classic_owner, "SLAPI", base), \
                 mock.patch.object(classic_owner.urllib.request, "urlopen",
                                   lambda req, timeout=None: sent.append(req)):
                with self.assertRaises(net.RefusedURL):
                    classic_owner.slapi_get("getHardware", "mask[id]", "KEY")
        self.assertEqual(sent, [])


if __name__ == "__main__":
    unittest.main()
