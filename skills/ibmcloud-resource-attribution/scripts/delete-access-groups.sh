#!/usr/bin/env bash
# Delete named access groups from an account, by name.
#
#   ~/.claude/skills/ibmcloud-resource-attribution/ic delete-groups <account n> "Name One" "Name Two" ...
#
# Refuses to delete a group that has any members — an empty group is clutter, a populated
# one is someone's access. Refuses to run at all unless a snapshot of the account's groups
# exists at data/history/snapshots/access-groups-acct<N>-*.json, so the policies deleted
# alongside the group are recoverable.

set -uo pipefail

# THE REPO IS THE WORKING DIRECTORY, never this file's parent. This script lives in the
# skill, which is shared across repos and holds no estate data; `ic` is run FROM the
# repo root and asserts it is there before dispatching, and the snapshot path is relative to that repo.
[ -f .env ] || { echo "no .env in $PWD — run this as ~/.claude/skills/ibmcloud-resource-attribution/ic delete-groups from the repo"; exit 1; }
ACCTN=${1:?usage: ic delete-groups <account n> "<group name>" ...}
shift
[ $# -gt 0 ] || { echo "no group names given"; exit 1; }
set -a; . ./.env; set +a

# WHICH accounts is data, not code: data/current/accounts.json, read through the sibling
# accounts.py so this file carries no IDs and needs no jq. An unknown account number is
# fatal here rather than an empty $A, which would make the token-scope assertion below
# compare against nothing — on a script that deletes.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROW=$(python3 "$HERE/accounts.py" --tuples | awk -F'\t' -v n="$ACCTN" '$1==n') || exit 1
[ -n "$ROW" ] || { echo "account '$ACCTN' is not in data/current/accounts.json"; exit 1; }
A=$(printf '%s' "$ROW" | cut -f3)
# The key's ENV VAR NAME comes from the list too. Composing a variable name by gluing the
# account number onto a fixed prefix would work only on an estate that happens to number
# its keys the way this one does.
KEYVAR=$(printf '%s' "$ROW" | cut -f4)
eval "K=\${${KEYVAR}:-}"
[ -n "$K" ] || { echo "$KEYVAR is not set in .env"; exit 1; }

ls data/history/snapshots/access-groups-acct${ACCTN}-*.json >/dev/null 2>&1 \
  || { echo "no snapshot for account ${ACCTN} — refusing"; exit 1; }

TOKEN=$(curl -s -X POST https://iam.cloud.ibm.com/identity/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=urn:ibm:params:oauth:grant-type:apikey" \
  --data-urlencode "apikey=${K}" | jq -r '.access_token')
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "IAM token failed"; exit 1; }
tok_acct=$(printf '%s' "$TOKEN" | cut -d. -f2 | tr '_-' '/+' \
  | awk '{l=length($0)%4; if(l==2)$0=$0"=="; else if(l==3)$0=$0"="; print}' \
  | base64 -d 2>/dev/null | jq -r '.account.bss')
[ "$tok_acct" = "$A" ] || { echo "wrong account: $tok_acct"; exit 1; }

GJSON=$(mktemp)
trap 'rm -f "$GJSON"' EXIT
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://iam.cloud.ibm.com/v2/groups?account_id=${A}&limit=100" -o "$GJSON"
jq -e '.groups|length > 0' "$GJSON" >/dev/null || { echo "could not list access groups"; exit 1; }

rc=0
for name in "$@"; do
  gid=$(jq -r --arg n "$name" '.groups[]|select(.name==$n)|.id' "$GJSON")
  if [ -z "$gid" ]; then echo "SKIP  '$name' — not found"; rc=1; continue; fi

  mem=$(curl -s -H "Authorization: Bearer $TOKEN" \
    "https://iam.cloud.ibm.com/v2/groups/${gid}/members?account_id=${A}" | jq -r '.members|length // 0')
  if [ "$mem" != "0" ]; then echo "ABORT '$name' — has $mem members"; rc=1; continue; fi

  npol=$(curl -s -H "Authorization: Bearer $TOKEN" \
    "https://iam.cloud.ibm.com/v1/policies?account_id=${A}&access_group_id=${gid}" | jq -r '.policies|length // 0')

  # force=true removes the group's policies along with it
  code=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -H "Authorization: Bearer $TOKEN" \
    "https://iam.cloud.ibm.com/v2/groups/${gid}?force=true")
  case "$code" in
    20*|404) echo "ok    '$name' deleted (was 0 members, $npol policies) — HTTP $code";;
    *)       echo "FAIL  '$name' — HTTP $code"; rc=1;;
  esac
done

echo "---"
[ $rc -eq 0 ] && echo "done" || echo "one or more not deleted"
exit $rc
