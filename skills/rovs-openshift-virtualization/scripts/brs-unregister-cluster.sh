#!/usr/bin/env bash
# Takes a ROVS cluster out of IBM Backup and Recovery, in IBM's documented order, and removes the
# cluster-admin account that brs-register-cluster.sh made:
# protection groups (with their snapshots), source registration, data source connection, the
# connector on the cluster, then the service account, its role binding and its token secret.
#
#   brs-unregister-cluster.sh -i INSTANCE -g RESOURCE_GROUP -c CLUSTER [-r REGION] [-a]
#
#   -a  allow it when the instance holds more than this cluster. Everything in the instance is then
#       deleted: every protection group, registration and connection, other clusters' included.
#       Without -a the script stops if the instance holds anything but this cluster.
#
# It does NOT delete the instance. The instance is billed until you do:
#   ibmcloud resource service-instance-delete INSTANCE -g RESOURCE_GROUP
# (it then waits seven days in pending_reclamation; `ibmcloud resource reclamation-restore` brings
# it back until then).
# Removing the registration deleted the 13 `velero.io` CRDs, OADP's too, on 3 of 3 removals on one cluster
# (28 September, 20 and 21 October 2026), and OLM did not recreate them in 12 hours. The script saves them first
# and applies them again if they are gone afterwards. That save and restore is not tested as written; the
# export command was checked with `oc apply --dry-run=server` and applying a saved copy was run by hand.
# Backups kept by the groups' snapshots are deleted. Locked backups (the built-in Gold, Silver,
# Bronze and Basic policies lock for 30 days) cannot be deleted before the lock ends.
# Generalised on 21 October 2026 from a measured order. The
# protection-group list field name was read from an empty list only, and this parameterised
# version has not been run as written.
set -uo pipefail
usage() { sed -n '2,10p' "$0" >&2; exit 2; }
REGION=eu-de; ALL=no
while getopts "i:g:c:r:a" o; do
  case $o in i) INST=$OPTARG;; g) RG=$OPTARG;; c) CL=$OPTARG;; r) REGION=$OPTARG;; a) ALL=yes;; *) usage;; esac
done
for v in INST RG CL; do [ -n "${!v:-}" ] || usage; done
[ "$(oc config current-context | cut -d/ -f1)" = "$CL" ] || { echo "oc is not pointed at $CL" >&2; exit 1; }

CRDS=$(mktemp); trap 'rm -f "$CRDS"' EXIT
oc get crd -o json | jq '{apiVersion:"v1",kind:"List",items:[.items[]|select(.spec.group=="velero.io")|del(.status,.metadata.uid,.metadata.resourceVersion,.metadata.creationTimestamp,.metadata.generation,.metadata.managedFields)]}' > "$CRDS"
SAVED=$(jq '.items|length' "$CRDS")
echo "saved $SAVED velero.io CRDs"

ibmcloud target -r "$REGION" -g "$RG" >/dev/null || exit 1
T="$(ibmcloud resource service-instance "$INST" --output json | jq -r '.[0].extensions["tenant-id"]')/"

CONNS=$(ibmcloud backup-recovery data-source-connection list --xibm-tenant-id "$T" --output json | jq -r '(.connections // [])[]|"\(.connectionId) \(.connectionName)"')
REGS=$(ibmcloud backup-recovery protection-source registrations-list --xibm-tenant-id "$T" --output json | jq -r '(.registrations // [])[]|"\(.id) \(.dataSourceConnectionId)"')
MYCONN=$(echo "$CONNS" | awk -v n="$CL" '$2==n{print $1}')
[ -n "$MYCONN" ] || { echo "no connection named $CL in $INST" >&2; exit 1; }
if [ "$ALL" != yes ]; then
  [ "$(echo "$CONNS" | grep -c .)" = 1 ] && [ "$(echo "$REGS" | grep -c .)" -le 1 ] \
    || { echo "$INST holds more than $CL. Nothing was deleted. Re-run with -a to delete everything in it." >&2; exit 1; }
fi

# Groups are not filtered by cluster: the instance holds only this cluster here, or -a was given.
for g in $(ibmcloud backup-recovery protection-group list --xibm-tenant-id "$T" --output json | jq -r '(.protectionGroups // [])[]|.id'); do
  ibmcloud backup-recovery protection-group delete --id "$g" --xibm-tenant-id "$T" --delete-snapshots=true --force
done
for r in $(echo "$REGS" | awk -v c="$MYCONN" -v all="$ALL" 'all=="yes"||$2==c{print $1}'); do
  ibmcloud backup-recovery protection-source registration-delete --id "$r" --xibm-tenant-id "$T" --force
done
sleep 20   # the service removes the brs-backup-agent-<uuid> namespace itself; a leftover one breaks a later registration
for c in $(echo "$CONNS" | awk -v c="$MYCONN" -v all="$ALL" 'all=="yes"||$1==c{print $1}'); do
  ibmcloud backup-recovery data-source-connection delete --connection-id "$c" --xibm-tenant-id "$T" --force
done

helm uninstall dsc -n ibm-brs-data-source-connector
oc delete ns ibm-brs-data-source-connector       # helm uninstall leaves the empty namespace
oc delete secret brs-sa-token -n default
oc delete clusterrolebinding brs-cl-role
oc delete serviceaccount brs-sa -n default
oc get ns | grep brs-backup-agent || true         # should print nothing

# The CRDs go when the registration goes. Put them back if they did.
NOW=$(oc get crd -o name | grep -c velero.io || true)
if [ "$SAVED" -gt 0 ] && [ "$NOW" -lt "$SAVED" ]; then
  echo "velero.io CRDs: $NOW of $SAVED left. Applying the saved copy."
  oc apply -f "$CRDS"
fi
