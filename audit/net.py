"""The only way the audit reaches the network: IBM Cloud hosts over https, no redirects.

install() replaces urllib's global opener, so every urllib.request.urlopen call in the
adapter AND in the vendored scripts (logic unchanged, see audit/vendor/SOURCE.md) goes through it:

- check_url runs before every request. It allows https only, no port, no userinfo, and a
  host that ends in .cloud.ibm.com or .appdomain.cloud, or is exactly api.softlayer.com.
  Anything else raises RefusedURL and no connection is made.
- Every redirect is refused (HTTPError "redirect refused"). urllib would otherwise copy
  the Authorization header (a bearer token, or for SLAPI the raw API key) to the new host.
- Only the https handler is present: no file:, ftp:, data: or proxy handlers.

Callers record a refusal as an unchecked scope; it is never retried elsewhere.
"""
import urllib.error
import urllib.parse
import urllib.request

ALLOWED_SUFFIXES = (".cloud.ibm.com", ".appdomain.cloud")
SOFTLAYER = "api.softlayer.com"


class RefusedURL(urllib.error.URLError):
    """A URL the audit will not request. No connection was made."""

    def __init__(self, why):
        super().__init__(f"refused: {why}")

    def __str__(self):
        return self.reason


def check_url(url, host=None):
    """Raise RefusedURL unless url is https to an allowed host (or exactly `host`)."""
    try:
        p = urllib.parse.urlsplit(url)
        port = p.port
    except ValueError:
        raise RefusedURL("not a valid URL") from None
    name = (p.hostname or "").lower()
    if p.scheme != "https":
        raise RefusedURL(f"scheme {p.scheme or 'none'} is not https")
    if port is not None or p.username is not None or p.password is not None:
        raise RefusedURL("URL carries a port or user information")
    if host is not None:
        if name != host:
            raise RefusedURL(f"host {name} is not {host}")
        return
    if name != SOFTLAYER and not name.endswith(ALLOWED_SUFFIXES):
        raise RefusedURL(f"host {name} is not an IBM Cloud host")


class _Guard(urllib.request.BaseHandler):
    """Runs check_url on every request before it is sent."""
    handler_order = 100

    def _check(self, req):
        check_url(req.full_url)
        return req

    http_request = https_request = _check


class _RefuseRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code,
                                     f"redirect refused (HTTP {code})", headers, fp)


class _RefuseOtherSchemes(urllib.request.BaseHandler):
    handler_order = 10000

    def unknown_open(self, req):
        raise RefusedURL(f"scheme {req.type} is not https")


def build_opener(https_handler=None):
    """The guarded opener. https_handler is replaceable for tests."""
    opener = urllib.request.OpenerDirector()
    for h in (_Guard(), https_handler or urllib.request.HTTPSHandler(), _RefuseRedirects(),
              urllib.request.HTTPDefaultErrorHandler(), urllib.request.HTTPErrorProcessor(),
              _RefuseOtherSchemes()):
        opener.add_handler(h)
    return opener


def install():
    urllib.request.install_opener(build_opener())
