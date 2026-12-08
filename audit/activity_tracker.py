"""Fill creator gaps from Activity Tracker history held in Cloud Logs.

1. Read the account's Activity Tracker targets. Routes and targets are account-wide, so
   the first regional endpoint that answers is enough. The endpoint host is
   <region>.atracker.cloud.ibm.com (atracker.<region>... has no DNS record).
2. Each target of type cloud_logs names a Cloud Logs instance. Anything else is recorded
   in unchecked: its events cannot be queried here.
3. One DataPrime query per instance, on the archive tier, over the whole retention. The
   archive tier holds everything the instance stored in its data bucket; the
   frequent_search (Priority insights) tier caps a query at 8 days and holds only
   high-priority logs. The query groups by target, action and initiator so a noisy
   action (44,000 share-snapshot events in one month on the live account) costs one row
   per resource, not one per event.
4. pick_creators() keeps only evidence that names the creator:
   - outcome is success
   - the action's object is the target's own resource type (is.subnet.subnet.create for
     a subnet). is.share.snapshot.create names the SHARE as its target; reading it as
     the share's creator would name whoever took a snapshot.
   - the initiator is a user or service ID, not an IBM platform service acting for
     someone (BSS metering, "Storage service for VPC"): that is not who ordered it.
   The earliest such event per CRN wins.

Every failure is returned in unchecked; nothing here is fatal.
"""
import datetime
import json
import re
import urllib.request

import net

TARGET_REGIONS = ("us-south", "eu-de")
TIER = "archive"
LIMIT = 50000
START = "2015-01-01T00:00:00Z"
QUERY = ("source logs | filter $d.action ~ '\\\\.create$' "
         "| groupby $d.target.id as target, $d.action as action, "
         "$d.initiator.id as iid, $d.initiator.name as initiator, "
         "$d.initiator.typeURI as ituri, $d.outcome as outcome "
         "aggregate min($d.eventTime) as eventTime")
PLATFORM = "service/security/account/service"
# The query host is built from an account-controlled target CRN, so its parts are checked
# before any token is sent: the instance id must be a UUID and the region a known one.
GUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
LOGS_REGIONS = frozenset({"au-syd", "br-sao", "ca-mon", "ca-tor", "eu-de", "eu-es", "eu-gb",
                          "in-che", "jp-osa", "jp-tok", "us-east", "us-south"})


class QueryFailed(RuntimeError):
    """Cloud Logs answered the query with an error event."""


def post_query(url, tok, body):
    """POST a Cloud Logs query and return the raw server-sent-event text."""
    r = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST")
    r.add_header("Authorization", "Bearer " + tok)
    r.add_header("Content-Type", "application/json")
    r.add_header("Accept", "text/event-stream")
    r.add_header("User-Agent", "curl/8.7.1")
    with urllib.request.urlopen(r, timeout=300) as fh:
        return fh.read().decode("utf-8", errors="replace")


def parse_sse(text):
    """The user_data records in a query response. Raises QueryFailed on an error event."""
    out = []
    for line in text.splitlines():
        if not line.startswith("data:"):
            continue
        d = json.loads(line[5:])
        if "error" in d:
            err = d["error"]
            msg = err.get("message") if isinstance(err, dict) else None
            raise QueryFailed(msg or json.dumps(err)[:300])
        for x in (d.get("result") or {}).get("results") or []:
            ud = x.get("user_data")
            if ud:
                out.append(json.loads(ud))
    return out


def _resource_type(crn):
    p = (crn or "").split(":")
    return p[8] if len(p) > 9 else ""


def pick_creators(records):
    """{crn: {"iid", "initiator", "ituri", "time"}} from the earliest trustworthy create."""
    best = {}
    for r in records:
        crn = r.get("target") or ""
        action = (r.get("action") or "").split(".")
        rtype = _resource_type(crn)
        if (r.get("outcome") or "").lower() != "success" or not rtype:
            continue
        if len(action) < 3 or action[-1] != "create" or action[-2] != rtype:
            continue
        if (r.get("ituri") or "") == PLATFORM or not r.get("iid"):
            continue
        when = r.get("eventTime") or ""
        if crn not in best or when < best[crn]["time"]:
            best[crn] = {"iid": r["iid"], "initiator": r.get("initiator") or "",
                         "ituri": r.get("ituri") or "", "time": when}
    return best


def _targets(get, tok):
    last = None
    for region in TARGET_REGIONS:
        try:
            return get(f"https://{region}.atracker.cloud.ibm.com/api/v2/targets",
                       tok).get("targets") or []
        except Exception as e:  # noqa: BLE001
            last = e
    raise last


def creators(tok, get, post=None, now=None):
    """Returns (found, unchecked). `get(url, tok)` returns parsed JSON or raises."""
    post = post or post_query
    now = now or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    unchecked = []
    try:
        targets = _targets(get, tok)
    except Exception as e:  # noqa: BLE001
        return {}, [{"scope": "activity tracker: targets", "reason": str(e)}]

    instances = {}
    for t in targets:
        logs = (t.get("cloudlogs_endpoint") or {}).get("target_crn") or ""
        p = logs.split(":")
        if t.get("target_type") != "cloud_logs" or len(p) < 8 or not p[7]:
            unchecked.append({"scope": f"activity tracker target {t.get('name')}",
                              "reason": f"type {t.get('target_type')}: not a Cloud Logs "
                                        "instance, so its events cannot be queried"})
            continue
        instances.setdefault(logs, (p[7], p[5]))

    records = []
    for logs, (guid, region) in instances.items():
        url = f"https://{guid}.api.{region}.logs.cloud.ibm.com/v1/query"
        try:
            if not GUID.match(guid):
                raise net.RefusedURL("the Cloud Logs instance id is not a UUID")
            if region not in LOGS_REGIONS:
                raise net.RefusedURL("the Cloud Logs region is not a known region")
            net.check_url(url)
        except net.RefusedURL as e:
            unchecked.append({"scope": f"activity tracker: Cloud Logs {logs}", "reason": str(e)})
            continue
        body = {"query": QUERY, "metadata": {
            "tier": TIER, "syntax": "dataprime", "start_date": START, "end_date": now,
            "limit": LIMIT, "strict_fields_validation": False}}
        try:
            got = parse_sse(post(url, tok, body))
        except Exception as e:  # noqa: BLE001
            unchecked.append({"scope": f"activity tracker: Cloud Logs {logs}",
                              "reason": str(e)})
            continue
        if len(got) >= LIMIT:
            unchecked.append({"scope": f"activity tracker: Cloud Logs {logs}",
                              "reason": f"query reached the {LIMIT}-row limit; some create "
                                        "events may be missing"})
        records += got
    return pick_creators(records), unchecked
