"""Who ordered each Classic infrastructure device, read from SLAPI.

The orderer is billingItem.orderItem.order.userRecord.username. It is often absent on
older items; then the username is "" and the caller records no creator. The order date
is billingItem.createDate, falling back to the device's own createDate (SoftLayer_Hardware
has no createDate property; asking for it fails the whole call with HTTP 500).

Each device carries a CRN in the shape Global Search uses for Classic
(crn:v1:bluemix:public:<kind>:<datacenter>:a/<account>:<id>::), so a device that search
does not list can still be added to the inventory.
"""
import base64
import json
import urllib.parse
import urllib.request

import net

SLAPI_HOST = "api.softlayer.com"
SLAPI = "https://api.softlayer.com/rest/v3.1/SoftLayer_Account/"
ORDER = "billingItem.createDate,billingItem.orderItem.order.userRecord.username"
SOURCES = (
    ("getVirtualGuests", f"mask[id,hostname,createDate,datacenter.name,{ORDER}]"),
    ("getHardware", f"mask[id,hostname,provisionDate,datacenter.name,{ORDER}]"),
    ("getNetworkStorage",
     f"mask[id,username,nasType,createDate,serviceResource.datacenter.name,{ORDER}]"),
)
KIND = {"getVirtualGuests": "virtual-server", "getHardware": "bare-metal"}
STORAGE_KIND = {"ISCSI": "block-storage", "NAS": "file-storage"}
CLASSIC_KINDS = {"virtual-server", "bare-metal", "block-storage", "file-storage",
                 "network-storage"}


def slapi_get(method, mask, api_key):
    """One read-only SLAPI GET, HTTP Basic with the literal user 'apikey'."""
    url = f"{SLAPI}{method}?objectMask={urllib.parse.quote(mask)}"
    net.check_url(url, host=SLAPI_HOST)   # Basic auth carries the raw key: SLAPI only
    r = urllib.request.Request(url)
    auth = base64.b64encode(f"apikey:{api_key}".encode()).decode()
    r.add_header("Authorization", "Basic " + auth)
    r.add_header("Accept", "application/json")
    r.add_header("User-Agent", "curl/8.7.1")
    with urllib.request.urlopen(r, timeout=120) as fh:
        return json.load(fh)


def key_of(crn):
    """(kind, id) for a Classic CRN, or None for anything else."""
    p = (crn or "").split(":")
    if len(p) > 7 and p[4] in CLASSIC_KINDS and p[7]:
        return p[4], p[7]
    return None


def _device(method, d, account_id):
    if method == "getNetworkStorage":
        kind = STORAGE_KIND.get(d.get("nasType"), "network-storage")
        dc = ((d.get("serviceResource") or {}).get("datacenter") or {}).get("name") or ""
        name = d.get("username") or str(d.get("id"))
    else:
        kind = KIND[method]
        dc = (d.get("datacenter") or {}).get("name") or ""
        name = d.get("hostname") or str(d.get("id"))
    bill = d.get("billingItem") or {}
    user = (((bill.get("orderItem") or {}).get("order") or {}).get("userRecord") or {})
    created = bill.get("createDate") or d.get("createDate") or d.get("provisionDate") or ""
    return {"kind": kind, "id": str(d["id"]), "name": name, "region": dc.lower(),
            "crn": f"crn:v1:bluemix:public:{kind}:{dc.lower()}:a/{account_id}:{d['id']}::",
            "username": user.get("username") or "", "created": created[:10]}


def owners(api_key, account_id):
    """Every Classic device with its orderer. Returns (devices, unchecked).

    A failed source is recorded in unchecked and the others are still read. An account
    with no Classic devices returns no devices and nothing unchecked.
    """
    devices, unchecked = [], []
    for method, mask in SOURCES:
        try:
            items = slapi_get(method, mask, api_key)
            if not isinstance(items, list):
                raise ValueError(f"unexpected response shape {type(items).__name__}")
            devices += [_device(method, d, account_id) for d in items]
        except Exception as e:  # noqa: BLE001 - every failure is recorded, never dropped
            unchecked.append({"scope": f"classic: {method}", "reason": _reason(e, api_key)})
    return devices, unchecked


def _reason(e, api_key):
    return str(e).replace(api_key, "[key]") if api_key else str(e)
