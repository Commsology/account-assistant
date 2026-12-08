#!/usr/bin/env bash
# Generic retag applier. Reads a plan JSON: [{crn, name, detach:[...], attach:[...]}, ...]
#
#   ~/.claude/skills/ibmcloud-resource-attribution/ic retag data/current/my-plan.json 3
#
# Arg 2 is the `n` of the account in data/current/accounts.json whose API key authorises
# the change. Asserts the token is scoped to that account, then asserts every tagging call
# returned exactly one non-error result — a wholly rejected call returns no
# .results array at all and would otherwise read as success.

set -uo pipefail

# THE REPO IS THE WORKING DIRECTORY, never this file's parent. This script lives in the
# skill now, which is shared across repos and holds no estate data; `ic` is run FROM the
# repo root and asserts it is there before dispatching, and the plan path is given relative to that repo.
[ -f .env ] || { echo "no .env in $PWD — run this as ~/.claude/skills/ibmcloud-resource-attribution/ic retag from the repo"; exit 1; }
PLAN=${1:?usage: ic retag <plan.json> <account n>}
ACCTN=${2:?usage: ic retag <plan.json> <account n>}
set -a; . ./.env; set +a

# WHICH accounts is data, not code: data/current/accounts.json, read through the sibling
# accounts.py so this file carries no IDs and needs no jq. accounts.py exits non-zero and
# says why if the list is missing; an unknown account number is fatal here rather than an
# empty $A, which would make the token-scope assertion below compare against nothing.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROW=$(python3 "$HERE/accounts.py" --tuples | awk -F'\t' -v n="$ACCTN" '$1==n') || exit 1
[ -n "$ROW" ] || { echo "account '$ACCTN' is not in data/current/accounts.json"; exit 1; }
A=$(printf '%s' "$ROW" | cut -f3)
# The key's ENV VAR NAME comes from the list too. Composing a variable name by gluing
# the account number onto a fixed prefix would work only on an estate that happens to
# number its keys the way this one does.
KEYVAR=$(printf '%s' "$ROW" | cut -f4)
TAGURL=https://tags.global-search-tagging.cloud.ibm.com/v3/tags
eval "K=\${${KEYVAR}:-}"
[ -n "$K" ] || { echo "$KEYVAR is not set in .env"; exit 1; }

TOKEN=$(curl -s -X POST https://iam.cloud.ibm.com/identity/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=urn:ibm:params:oauth:grant-type:apikey" \
  --data-urlencode "apikey=${K}" | jq -r '.access_token')
[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "IAM token failed"; exit 1; }
tok_acct=$(printf '%s' "$TOKEN" | cut -d. -f2 | tr '_-' '/+' \
  | awk '{l=length($0)%4; if(l==2)$0=$0"=="; else if(l==3)$0=$0"="; print}' \
  | base64 -d 2>/dev/null | jq -r '.account.bss')
[ "$tok_acct" = "$A" ] || { echo "wrong account: $tok_acct != $A"; exit 1; }

call() { # $1=detach|attach  $2=json array of tags  $3=crn
  local body res cnt errs
  body=$(jq -nc --argjson t "$2" --arg c "$3" '{tag_names:$t,resources:[{resource_id:$c}]}')
  res=$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    "$TAGURL/$1" -d "$body")
  cnt=$(printf '%s' "$res" | jq -r '.results|length // 0')
  errs=$(printf '%s' "$res" | jq -r '[.results[]?|select(.is_error==true)]|length // 0')
  [ "$cnt" = "1" ] && [ "$errs" = "0" ] && return 0
  echo "    FAIL $1 $2 -> results=$cnt errors=$errs"
  printf '    raw: %s\n' "$(printf '%s' "$res" | head -c 250)"
  return 1
}

n=$(jq 'length' "$PLAN"); rc=0; ok=0
for i in $(seq 0 $((n-1))); do
  crn=$(jq -r ".[$i].crn" "$PLAN")
  nm=$(jq -r ".[$i].name" "$PLAN")
  det=$(jq -c ".[$i].detach" "$PLAN")
  att=$(jq -c ".[$i].attach" "$PLAN")
  # An empty tag_names list is not a valid tagging call — it returns HTTP 400
  # "must NOT have fewer than 1 items". Skip BOTH sides when empty, not just detach.
  #
  # Guarding only detach caused a run on 10 Aug 2026 to report "5 of 20 retagged" when
  # all 20 had in fact succeeded: every row that merely dropped a placeholder and had
  # nothing to attach hit the empty-attach 400 AFTER its detach had already landed. A
  # script that reports failure on success is worse than a noisy one — it invites a
  # re-run, or makes correct work look broken.
  ndet=$(printf '%s' "$det" | jq 'length')
  natt=$(printf '%s' "$att" | jq 'length')
  if { [ "$ndet" = "0" ] || call detach "$det" "$crn"; } \
  && { [ "$natt" = "0" ] || call attach "$att" "$crn"; }; then
    ok=$((ok+1))
    if [ "$natt" = "0" ]; then
      printf "ok   %-46s (detached %s; nothing to attach)\n" "${nm:0:45}" \
        "$(printf '%s' "$det" | jq -r 'join(" ")')"
    else
      printf "ok   %-46s %s\n" "${nm:0:45}" "$(printf '%s' "$att" | jq -r 'join(" ")')"
    fi
  else
    rc=1; printf "FAIL %s\n" "$nm"
  fi
done
echo "---"
echo "$ok of $n retagged"
exit $rc
