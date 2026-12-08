"""Shared fakes for the audit tests. No network: every IBM call is answered here."""
import base64
import json
import os
import sys
import tempfile
import urllib.parse

AUDIT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
if AUDIT_DIR not in sys.path:
    sys.path.insert(0, AUDIT_DIR)

import run_audit  # noqa: E402

ACCOUNT = "acct0000000000000000000000000001"


def fixture(name):
    with open(os.path.join(FIXTURES, name)) as fh:
        return fh.read()


def jwt(account=ACCOUNT):
    def b64(o):
        return base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")
    return f"{b64({'alg': 'none'})}.{b64({'account': {'bss': account}})}.sig"


_VENDOR = None


def vendor():
    """Import the vendored modules once, the way the adapter does, in a throwaway dir."""
    global _VENDOR
    if _VENDOR is None:
        old = os.getcwd()
        tmp = tempfile.mkdtemp(prefix="aa-test-")
        try:
            _VENDOR = run_audit.import_vendor(tmp, ACCOUNT)
        finally:
            os.chdir(old)
    return _VENDOR


def crn(service, rtype, rid, region="us-south"):
    return f"crn:v1:bluemix:public:{service}:{region}:a/{ACCOUNT}::{rtype}:{rid}"


class FakeIBM:
    """Routes GET and POST by URL prefix. A value that is an Exception is raised."""

    def __init__(self, gets=None, search_pages=None, tags=None):
        self.gets = dict(gets or {})
        self.search_pages = list(search_pages or [{"items": []}])
        self.tags = dict(tags or {})
        self.calls = []

    def get(self, url, tok):
        self.calls.append(("GET", url))
        bi = vendor()[0]
        if url.startswith(bi.TAGAPI + "?attached_to="):
            c = urllib.parse.unquote(url.split("attached_to=", 1)[1])
            v = self.tags.get(c, [])
            if isinstance(v, Exception):
                raise v
            return {"items": [{"name": t} for t in v]}
        hits = [p for p in self.gets if url.startswith(p)]
        if hits:
            v = self.gets[max(hits, key=len)]      # the most specific prefix wins
            if isinstance(v, Exception):
                raise v
            return v
        raise AssertionError(f"unexpected GET {url}")

    def post(self, url, tok, payload):
        self.calls.append(("POST", url))
        i = 1 if payload.get("search_cursor") else 0
        if payload.get("search_cursor") == "c2":
            i = 2
        return self.search_pages[i]


class FakeGraph:
    """Stands in for relationships.Graph: the stages exist and record that they ran."""
    fail_stage = None
    instances = []

    def __init__(self, key_var):
        self.key_var = key_var
        self.ran = []
        self.edges = [("crn:a", "attached-to", "crn:b", "")]
        self.nodes = {}

    def _stage(self, name):
        self.ran.append(name)
        if name == FakeGraph.fail_stage:
            raise RuntimeError(f"{name} blew up")

    def _resource_controller(self): self._stage("_resource_controller")
    def _vpc(self): self._stage("_vpc")
    def _clusters(self): self._stage("_clusters")
    def _keyprotect(self): self._stage("_keyprotect")
    def _observability(self): self._stage("_observability")
    def _transit(self): self._stage("_transit")
    def _iam(self): self._stage("_iam")

    def get(self, url):
        return {}

    def dangling(self):
        return [("crn:a", "snapshot-of", "MISSING:volume:v1", "source volume deleted",
                 "DELETED", "source recorded but no longer exists")]


class FakeCloud:
    """Answers the sweeps' GETs (req(url, tok)) by URL substring; the longest match wins.

    A value that is an Exception is raised; a callable is called with the url. A URL no
    route matches answers an empty collection named by the last path segment, e.g.
    {"volumes": []} (a bare {} is a response with no collection, which the sweeps report). The signature
    has no method or data, so any attempt to write through it is a TypeError.
    """

    def __init__(self, routes=None):
        self.routes = dict(routes or {})
        self.calls = []

    def __call__(self, url, tok=None):
        self.calls.append(url)
        hits = [p for p in self.routes if p in url]
        if not hits:
            return {urllib.parse.urlsplit(url).path.rstrip("/").rsplit("/", 1)[-1]: []}
        v = self.routes[max(hits, key=len)]
        if isinstance(v, Exception):
            raise v
        return v(url) if callable(v) else v


_TIDY = None


def tidy_vendor():
    """orphan_sweep2 and verify_candidates, imported the way run_tidy does."""
    global _TIDY
    if _TIDY is None:
        import run_tidy
        old = os.getcwd()
        tmp = tempfile.mkdtemp(prefix="aa-test-")
        try:
            _TIDY = run_tidy.import_vendor(tmp, ACCOUNT)
        finally:
            os.chdir(old)
    return _TIDY
