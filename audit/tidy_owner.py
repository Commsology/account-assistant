"""Owner-tag and default-group findings for the tidy-up finder.

Both classes come from the audit's inventory (run_audit.inventory: search + resource
controller + Classic orders + Activity Tracker, tags from the tagging API), so the
evidence is the same evidence the audit shows. Reads only.

owner-tag-missing. A resource with any `owner:` tag gets no finding. Otherwise:
  yes + suggested_owner when the evidence is a recorded creator, one of
      created_by        Resource Controller created_by, an IBMid in this account
      ssh_key           an instance with no recorded creator whose injected SSH keys
                        were all made by the same person
      activity_tracker  a create event by a person
  yes + "automation" (evidence "platform") when the creator is a service ID or the
      create event was automation: the owner is not a person, as the attribution
      skill's PLATFORM bucket (rule 3) has it.
  unverified, with the reason, for anything weaker: a Classic order user, a kind IBM
      records no creator for, nothing recorded, a creator who is not an account user,
      or tags that could not be read (an owner tag might be hiding there).
suggested_owner is the value after `owner:`. A person's value is their display name
lowercased with spaces removed, exactly attribution_worklist.normalise_name, so the tag
agrees with what owner_mismatch compares. A name that would not be a valid tag value
after that is unverified instead.

in-default-group. One unverified finding per resource in the account's default resource
group. The finding has no fix: IBM Cloud cannot move most resources between groups.
"""
import concurrent.futures as cf
import re
import urllib.parse

import run_audit
import sweep_vpc

OWNER_CLASS = "owner-tag-missing"
DEFAULT_CLASS = "in-default-group"
DEFAULT_REASON = "IBM Cloud cannot move most resources between groups"
WORKERS = 10
VALUE_OK = re.compile(r"^[a-z0-9][a-z0-9_.-]*$")


def normalise_owner(name):
    """attribution_worklist.normalise_name: "SAMI KURONEN" -> "samikuronen"."""
    return (name or "").lower().replace(" ", "")


def _parts(crn):
    return crn.split(":")


def _rid(crn):
    p = _parts(crn)
    return p[-1] or (p[7] if len(p) > 7 else "") or crn


def _add(unchecked, entry):
    if entry not in unchecked:
        unchecked.append(entry)


ADVICE = ("Leave it and add a project: tag, or re-create it in the right group "
          "when it is next rebuilt.")


NOT_KNOWN = "not known"


def _group_name(row):
    g = row.get("resource_group")
    return g if g and g != "-" else NOT_KNOWN


def _finding(cls, item, row, verdict, reason, **extra):
    return {"class": cls, "id": _rid(item["crn"]), "crn": item["crn"],
            "region": row["region"], "name": item.get("name") or "",
            "resource_group": _group_name(row),
            "verdict": verdict, "reason": reason, **extra}


def _owner_unverified(item, row, reason):
    return _finding(OWNER_CLASS, item, row, "unverified", reason,
                    suggested_owner=None, evidence=None)


def _owner_yes(item, row, owner, evidence, reason):
    return _finding(OWNER_CLASS, item, row, "yes", reason,
                    suggested_owner=owner, evidence=evidence)


def _person(item, row, who, iam_id, evidence, how, users_complete):
    name = who.get(iam_id)
    if not name and not users_complete:
        return _owner_unverified(
            item, row, f"{how} is {iam_id}, but the account's user list could not be read "
                       "in full, so there is no name to use as the owner")
    if not name:
        return _owner_unverified(
            item, row, f"{how} is {iam_id}, who is not an account user, so there is no "
                       "name to use as the owner")
    value = normalise_owner(name)
    if not VALUE_OK.match(value):
        return _owner_unverified(
            item, row, f"{how} is {name}, whose name cannot be used as an owner tag value")
    return _owner_yes(item, row, value, evidence, f"{how} is {name}")


def _is_platform_id(iam_id):
    return iam_id.startswith(("iam-ServiceId", "crn-"))


def _ssh_creator(bi, truth, tok, item):
    """(iam_id, None) when every injected SSH key of this instance was made by one
    person, else (None, why). Raises on an unreadable instance read."""
    p = _parts(item["crn"])
    region = re.sub(r"-\d+$", "", p[5])
    url = (f"https://{region}.iaas.cloud.ibm.com/v1/instances/"
           f"{urllib.parse.quote(_rid(item['crn']), safe='')}/initialization?{sweep_vpc.VER}")
    keys = bi.get(url, tok).get("keys") or []
    if not keys:
        return None, "the instance has no injected SSH key"
    made = set()
    for k in keys:
        code, body = truth._req(f"{truth.RC}/{urllib.parse.quote(k.get('crn') or '', safe='')}", tok)
        by = body.get("created_by") if code == 200 and isinstance(body, dict) else None
        if not by:
            return None, "an injected SSH key has no recorded creator"
        made.add(by)
    if len(made) != 1:
        return None, "the injected SSH keys were made by different people"
    only = made.pop()
    if not only.startswith("IBMid-"):
        return None, "the injected SSH key was not made by a person"
    return only, None


def _ssh_creators(bi, truth, tok, wanted, unchecked):
    """crn -> (iam_id, None) or (None, why) for instances with no other evidence."""
    def one(item):
        try:
            return item["crn"], _ssh_creator(bi, truth, tok, item)
        except Exception as e:  # noqa: BLE001
            _add(unchecked, {"scope": f"ssh keys: {item['crn']}", "reason": str(e)})
            return item["crn"], (None, "the instance's SSH keys could not be read")

    with cf.ThreadPoolExecutor(WORKERS) as ex:
        return dict(ex.map(one, wanted))


def _is_instance(item):
    p = _parts(item["crn"])
    return len(p) > 8 and p[4] == "is" and p[8] == "instance"


def _decide(item, row, who, ssh, unreadable, users_complete):
    if any(t.lower().startswith("owner:") for t in row["tags"]):
        return None
    if item["crn"] in unreadable:
        return _owner_unverified(item, row, "the resource's tags could not be read, so an "
                                            "existing owner tag cannot be ruled out")
    source, iam, label = row["created_by_source"], row["iam_id"], row["created_by"]
    if source == "resource-controller":
        if _is_platform_id(iam):
            return _owner_yes(item, row, "automation", "platform",
                              "created by a service ID, not a person")
        if iam.startswith("IBMid-"):
            return _person(item, row, who, iam, "created_by", "the Resource Controller records the creator", users_complete)
        return _owner_unverified(item, row, f"the recorded creator {label} is neither a person "
                                            "nor a service ID")
    if source == "activity-tracker":
        if _is_platform_id(iam):
            return _owner_yes(item, row, "automation", "platform",
                              "the Activity Tracker create event was by a service ID")
        if iam.startswith("IBMid-"):
            return _person(item, row, who, iam, "activity_tracker", "the Activity Tracker create event", users_complete)
        return _owner_unverified(item, row, f"the Activity Tracker create event was by {iam or 'an unknown initiator'}, "
                                            "which is neither a person nor a service ID")
    if source == "classic-order":
        return _owner_unverified(item, row, f"only the Classic order user {label} is recorded, "
                                            "and a Classic user is not matched to an account user")
    if source == "not-recorded-by-ibm":
        return _owner_unverified(item, row, "IBM Cloud records no creator for this kind of resource")
    if item["crn"] in ssh:
        iid, why = ssh[item["crn"]]
        if iid:
            return _person(item, row, who, iid, "ssh_key", "the owner of the injected SSH key", users_complete)
        return _owner_unverified(item, row, f"no creator is recorded and {why}")
    return _owner_unverified(item, row, "no creator is recorded by the Resource Controller, "
                                        "Classic orders or Activity Tracker")


def _default_group_id(bi, tok, account_id, unchecked):
    seen = []          # inventory read the same list; its failure is already in unchecked
    groups = run_audit._lookup(
        bi, tok, "https://resource-controller.cloud.ibm.com/v2/resource_groups"
        f"?account_id={account_id}", "resources", "resource groups", seen)
    for u in seen:
        _add(unchecked, u)
    return next((g["id"] for g in groups if g.get("default")), None)


def findings(bi, truth, tok, account_id, api_key, unchecked, group_by_id=None):
    """Every owner-tag-missing and in-default-group finding, sorted. Failed reads go to
    `unchecked`; they never turn into an empty answer. When `group_by_id` is given it is
    filled with resource id -> group name for every inventory resource, for the sweeps'
    findings that the VPC API gave no group."""
    items, rows, who = run_audit.inventory(bi, truth, tok, account_id, api_key, unchecked)
    if group_by_id is not None:
        for i, r in zip(items, rows):
            if i.get("crn") and _group_name(r) != NOT_KNOWN:
                group_by_id[_rid(i["crn"])] = r["resource_group"]
    unreadable = {u["scope"][len("tags: "):] for u in unchecked if u["scope"].startswith("tags: ")}
    pairs = [(i, r) for i, r in zip(items, rows) if i.get("crn")]
    ssh = _ssh_creators(bi, truth, tok,
                        [i for i, r in pairs if r["created_by_source"] == "unknown"
                         and _is_instance(i) and not any(t.lower().startswith("owner:") for t in r["tags"])
                         and i["crn"] not in unreadable], unchecked)

    users_complete = not any(u["scope"] == "account users" for u in unchecked)
    out = [f for f in (_decide(i, r, who, ssh, unreadable, users_complete) for i, r in pairs) if f]
    default_id = _default_group_id(bi, tok, account_id, unchecked)
    if default_id:
        out += [_finding(DEFAULT_CLASS, i, r, "unverified", DEFAULT_REASON, advice=ADVICE)
                for i, r in pairs if i.get("resource_group_id") == default_id]
    out.sort(key=lambda f: (f["class"], f["region"], f["name"], f["id"]))
    return out
