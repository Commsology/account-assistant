#!/usr/bin/env bash
# Periodic refresh — run this whenever you want a current picture of every account in
# data/current/accounts.json. Everything here is READ-ONLY. Nothing is tagged, nothing
# is deleted.
#
#   ~/.claude/skills/ibmcloud-resource-attribution/ic refresh
#
# Produces, all undated in data/cache/ (rebuilt every run — see data/cache/inventory-prev.csv
# for the previous generation, used for the delta below):
#   data/cache/inventory.csv   every resource, with owner/project tags
#   data/cache/audit.tsv       owner tags vs IBM's recorded creator
#   data/cache/orphans.tsv     resources costing money while attached to nothing
#   data/cache/orphans2.tsv    the classes the first sweep does not cover
#
# Every file the standing procedure asks you to verify is rebuilt here. A file this
# script does not produce is a file the staleness probe reads from some earlier run,
# which is how a 10 Aug number gets reported beside an 11 Aug inventory.
#
# Then read the summary it prints and decide what to act on. To fix ownership drift:
#   1. build a plan JSON:  [{crn, name, detach:[...], attach:[...]}]
#   2. ~/.claude/skills/ibmcloud-resource-attribution/ic retag <plan.json> <account n>
#
# Ownership convention: owner is WHO DEPLOYED IT, not who pays.

set -uo pipefail

# THE REPO IS THE WORKING DIRECTORY, never this file's parent. This script lives in the
# skill now, which is shared across repos and holds no estate data; `ic` is run FROM the
# repo root and asserts it is there before dispatching, and everything below writes into that repo's data/cache/.
[ -f .env ] || { echo "no .env in $PWD — run this as ~/.claude/skills/ibmcloud-resource-attribution/ic refresh from the repo"; exit 1; }

# Its four steps are SIBLINGS in this same directory, not repo files. Resolved from
# BASH_SOURCE rather than named as scripts/X (which would find the repo's `ic` and nothing
# else) and rather than a hardcoded ~/.claude path (which would ignore IC_SKILL_DIR and
# break the moment the skill is installed anywhere else).
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==============================================================="
echo " Refresh — $(date +%F)"
echo "==============================================================="

echo
echo "--- 1/4  inventory ---"
python3 "$HERE/build_inventory.py" || { echo "inventory FAILED"; exit 1; }

echo
echo "--- 2/4  owner-tag audit ---"
python3 "$HERE/audit_owner_tags.py" || { echo "audit FAILED"; exit 1; }

echo
echo "--- 3/4  orphan sweep ---"
bash "$HERE/orphan-sweep.sh" > "data/cache/orphans.tsv" || { echo "orphan sweep FAILED"; exit 1; }
echo "wrote data/cache/orphans.tsv ($(( $(wc -l < "data/cache/orphans.tsv") - 1 )) candidate rows, all unverified)"

echo
echo "--- 4/4  second-pass orphan sweep ---"
# Read-only, exactly like the three above. It writes data/cache/orphans2.tsv itself.
python3 "$HERE/orphan_sweep2.py" || { echo "second-pass orphan sweep FAILED"; exit 1; }

echo
echo "==============================================================="
echo " Summary"
echo "==============================================================="

INV="data/cache/inventory.csv"
AUD="data/cache/audit.tsv"
ORP="data/cache/orphans.tsv"
ORP2="data/cache/orphans2.tsv"

echo
echo "  resources:        $(($(wc -l < "$INV") - 1))"
echo "  no owner tag:     $(tail -n +2 "$INV" | awk -F, '$8=="-"' | wc -l | tr -d ' ')"
echo "  owner:unknown:    $(tail -n +2 "$INV" | awk -F, '$8=="unknown"' | wc -l | tr -d ' ')"
echo "  tag disagrees with recorded creator: $(awk -F'\t' '$2=="ANOMALY"' "$AUD" | wc -l | tr -d ' ')"
echo "  unknown but has a recorded creator:  $(awk -F'\t' '$2=="ATTRIBUTABLE"' "$AUD" | wc -l | tr -d ' ')"
echo
echo "  orphan CANDIDATES by class — unverified, NOT findings:"
# FNR>1, not NR>1: NR keeps counting across files, so the second file's header row
# would be counted as a candidate class called "class".
awk -F'\t' 'FNR>1 {print $3}' "$ORP" "$ORP2" | sort | uniq -c | sort -rn | sed 's/^/     /'
echo
echo "  These are candidates. Probe them before acting on any of them:"
echo "     ~/.claude/skills/ibmcloud-resource-attribution/ic verify $ORP --actionable-only"
echo "     ~/.claude/skills/ibmcloud-resource-attribution/ic verify $ORP2 --actionable-only"


echo
echo "  Compare with the previous run:"
PREV="data/cache/inventory-prev.csv"
if [ -f "$PREV" ]; then
  echo "     previous: $PREV  ($(($(wc -l < "$PREV") - 1)) resources)"
  echo "     delta:    $(( $(wc -l < "$INV") - $(wc -l < "$PREV") )) resources"
else
  echo "     (no earlier inventory to compare against)"
fi
echo

# --- retention -------------------------------------------------------------
# Nothing to prune. data/cache/ holds exactly one current generation per file (build_inventory.py
# rotates the previous inventory to inventory-prev.csv itself); audit.tsv and orphans*.tsv are
# overwritten in place each run. A run no longer accumulates a dated set — that accumulation is
# what made data/ unreadable in the first place. Anything worth keeping forever is a deliberate
# move into data/history/, not a side effect of this script.
