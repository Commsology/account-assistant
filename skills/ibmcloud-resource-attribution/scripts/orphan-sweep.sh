#!/usr/bin/env bash
# Orphan sweep — every account, every VPC region, the resource classes that cost money while
# attached to nothing. Read-only.
#
# Emits TSV with a header: account, region, class, name, detail, id, verified
#
# THESE ARE CANDIDATES, NOT FINDINGS. Every row is written with verified=unverified and
# this script has no code path that can write anything else. A row becomes actionable only
# after `~/.claude/skills/ibmcloud-resource-attribution/ic verify` probes it against the API authoritative for its class.
#
# This exists because on 7 August two rows from this sweep were presented as safe to delete:
# one was a live VPC's default security group, the other belonged to a running cluster.
# "Attached to nothing" is a reason to look, never a reason to act.
#
# Usage: ~/.claude/skills/ibmcloud-resource-attribution/ic sweep > data/cache/orphans.tsv
#
# NOTE: zsh does not word-split unquoted variables — this uses bash arrays deliberately.

set -uo pipefail

# THE REPO IS THE WORKING DIRECTORY, never this file's parent. This script lives in the
# skill now, which is shared across repos and holds no estate data; `ic` is run FROM the
# repo root and asserts it is there before dispatching. A `cd "$(dirname "$0")/.."` here would land in the
# skill root and source a .env that is not there.
[ -f .env ] || { echo "no .env in $PWD — run this as ~/.claude/skills/ibmcloud-resource-attribution/ic sweep from the repo" >&2; exit 1; }
set -a; . ./.env; set +a

# WHICH accounts is data, not code: data/current/accounts.json, read through the sibling
# accounts.py so this file carries no account list of its own. It used to loop `for n in
# 1 2 3`, which is a three-account estate written into a tool that claims to work against
# any of them. accounts.py exits non-zero and says why if the list is missing; an empty
# result is fatal here rather than a sweep over no accounts that finds no orphans and
# exits 0.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACCTS=$(python3 "$HERE/accounts.py" --tuples) || exit 1
[ -n "$ACCTS" ] || { echo "no accounts in data/current/accounts.json" >&2; exit 1; }

V="version=2026-08-07&generation=2"
REGIONS=(us-south us-east eu-de eu-gb eu-es jp-tok jp-osa au-syd ca-tor ca-mon br-sao)

tok() {
  curl -s -X POST https://iam.cloud.ibm.com/identity/token \
    -H "Content-Type: application/x-www-form-urlencoded" \
    -d "grant_type=urn:ibm:params:oauth:grant-type:apikey" \
    --data-urlencode "apikey=$1" | jq -r '.access_token'
}

sweep_region() { # $1=acct label  $2=token  $3=region
  local a=$1 t=$2 r=$3 base="https://$3.iaas.cloud.ibm.com/v1"
  local H="Authorization: Bearer $t"

  # unattached block volumes
  curl -s -H "$H" "$base/volumes?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.volumes[]? | select((.volume_attachments|length)==0 and .status=="available")
     | [$a,$r,"volume-unattached",.name,"\(.capacity)GB \(.profile.name)",.id]|@tsv'

  # floating IPs bound to nothing
  curl -s -H "$H" "$base/floating_ips?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.floating_ips[]? | select(.target==null)
     | [$a,$r,"floating-ip-unbound",.name,.address,.id]|@tsv'

  # file shares with no mount targets
  curl -s -H "$H" "$base/shares?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.shares[]? | select((.mount_targets|length)==0)
     | [$a,$r,"file-share-unmounted",.name,"\(.size)GB",.id]|@tsv'

  # dedicated hosts with no instances
  curl -s -H "$H" "$base/dedicated_hosts?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.dedicated_hosts[]? | select((.instances|length)==0)
     | [$a,$r,"dedicated-host-empty",.name,.profile.name,.id]|@tsv'

  # load balancers with no pool members
  curl -s -H "$H" "$base/load_balancers?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.load_balancers[]? | select((.pools|length)==0)
     | [$a,$r,"load-balancer-no-pools",.name,.provisioning_status,.id]|@tsv'

  # VPN gateways and servers
  curl -s -H "$H" "$base/vpn_gateways?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.vpn_gateways[]? | select((.connections|length)==0)
     | [$a,$r,"vpn-gateway-no-connections",.name,.status,.id]|@tsv'

  # VPC endpoint gateways
  curl -s -H "$H" "$base/endpoint_gateways?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.endpoint_gateways[]? | select(.lifecycle_state!="stable" or (.ips|length)==0)
     | [$a,$r,"endpoint-gateway-suspect",.name,.lifecycle_state,.id]|@tsv'

  # public gateways attached to no subnet is not directly visible; report all, cross-checked later
  curl -s -H "$H" "$base/public_gateways?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.public_gateways[]? | [$a,$r,"public-gateway",.name,.status,.id]|@tsv'

  # snapshots
  curl -s -H "$H" "$base/snapshots?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.snapshots[]? | select(.lifecycle_state=="stable")
     | [$a,$r,"snapshot",.name,"\(.size)GB src=\(.source_volume.name // "GONE")",.id]|@tsv'

  # VPCs holding no instances (cross-checked by caller)
  curl -s -H "$H" "$base/vpcs?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.vpcs[]? | [$a,$r,"vpc",.name,.status,.id]|@tsv'

  curl -s -H "$H" "$base/instances?$V&limit=100" | jq -r --arg a "$a" --arg r "$r" \
    '.instances[]? | [$a,$r,"instance",.name,"\(.status) vpc=\(.vpc.name)",.id]|@tsv'

  # custom images
  curl -s -H "$H" "$base/images?$V&limit=100&visibility=private" | jq -r --arg a "$a" --arg r "$r" \
    '.images[]? | [$a,$r,"custom-image",.name,.status,.id]|@tsv'
}

printf 'account\tregion\tclass\tname\tdetail\tid\tverified\n'

{
  # n<TAB>label<TAB>account_id<TAB>key_var, in file order. The account column of the TSV is
  # "acct<n>", derived from the list's own `n` — verify_candidates.py's --account <n> and
  # orphan_sweep2.py both spell it that way.
  while IFS=$'\t' read -r n _label _acct keyvar; do
    [ -n "$n" ] || continue
    eval "K=\${${keyvar}:-}"
    [ -n "$K" ] || { echo "acct$n: $keyvar is not set in .env" >&2; continue; }
    T=$(tok "$K")
    [ -n "$T" ] && [ "$T" != "null" ] || { echo "acct$n token failed" >&2; continue; }
    for r in "${REGIONS[@]}"; do
      sweep_region "acct$n" "$T" "$r" &
    done
    wait
  done <<< "$ACCTS"
# The verified column is stamped here, in one place, and only ever with this value.
# Nothing upstream chooses it, so no future edit to a jq filter can accidentally
# promote a candidate to a finding.
} | awk -F'\t' -v OFS='\t' 'NF {print $0, "unverified"}'
