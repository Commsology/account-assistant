#!/usr/bin/env bash
# Creates an IBM Backup and Recovery instance (if it is missing), a data source connection for one
# ROVS cluster, and installs the connector on that cluster. It does NOT register the cluster:
# brs-register-cluster.sh does that, and it creates a cluster-admin account.
#
#   brs-connect-cluster.sh -i INSTANCE -g RESOURCE_GROUP -c CLUSTER [-r REGION]
#
#   -i  instance name. Plan `premium`, region -r (default eu-de). THE INSTANCE IS BILLED.
#   -c  the cluster name. Your KUBECONFIG must already point at it. The script checks.
#
# Facts it relies on (measured on ROVS, September to October 2026):
#  - the tenant ID prints without a trailing slash and every call needs one;
#  - IBM's install command names a VPC Block storage class that ROVS does not have, so the
#    connector's volume is put on ocs-storagecluster-ceph-rbd;
#  - `helm pull` first, then `helm install` from the file: the direct install failed on a flaky pull.
# The registration token is written to a temporary file (never printed, never on a command line) and given to
# helm with --set-file. `helm template --set-file` put it in the chart's output, checked on 21 October 2026.
# Generalised on 21 October 2026 from a run on one cluster; this parameterised version has not
# been run as written.
set -uo pipefail
usage() { sed -n '2,15p' "$0" >&2; exit 2; }
REGION=eu-de
while getopts "i:g:c:r:" o; do
  case $o in i) INST=$OPTARG;; g) RG=$OPTARG;; c) CL=$OPTARG;; r) REGION=$OPTARG;; *) usage;; esac
done
for v in INST RG CL; do [ -n "${!v:-}" ] || usage; done
[ "$(oc config current-context | cut -d/ -f1)" = "$CL" ] || { echo "oc is not pointed at $CL" >&2; exit 1; }
CHART_VERSION=${CHART_VERSION:-7.3.12-release-20260713-2e7241a2}   # the version that was tested

ibmcloud target -r "$REGION" -g "$RG" >/dev/null || exit 1
if ! ibmcloud resource service-instance "$INST" >/dev/null 2>&1; then
  ibmcloud resource service-instance-create "$INST" backup-recovery premium "$REGION" -g "$RG" || exit 1
fi
for _ in $(seq 1 30); do
  state=$(ibmcloud resource service-instance "$INST" --output json | jq -r '.[0].state')
  [ "$state" = active ] && break; sleep 10
done
[ "$state" = active ] || { echo "instance is $state, not active" >&2; exit 1; }
GUID=$(ibmcloud resource service-instance "$INST" --output json | jq -r '.[0].guid')
T="$(ibmcloud resource service-instance "$INST" --output json | jq -r '.[0].extensions["tenant-id"]')/"
ibmcloud backup-recovery config set service-url "https://$GUID.$REGION.backup-recovery.cloud.ibm.com/v2"

CONN=$(ibmcloud backup-recovery data-source-connection create --xibm-tenant-id "$T" \
  --connection-name "$CL" --connection-env-type kRoksVpc --output json | jq -r '.connectionId // .id')
[ -n "$CONN" ] || { echo "no connection id" >&2; exit 1; }
echo "tenant $T connection $CONN"

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
ibmcloud backup-recovery data-source-connection registration-token-generate \
  --xibm-tenant-id "$T" --connection-id "$CONN" --output json | jq -rj . > "$TMP/token"
( cd "$TMP" && helm pull oci://icr.io/brs-charts/brs-ds-connector-chart --version "$CHART_VERSION" ) || exit 1
helm upgrade --install dsc "$TMP"/brs-ds-connector-chart-*.tgz \
  --set-file secrets.registrationToken="$TMP/token" \
  --set volumeClaimTemplate.storageClass=ocs-storagecluster-ceph-rbd \
  --namespace ibm-brs-data-source-connector --create-namespace | grep -iv token
echo "Wait until both connector pods are Ready, then run brs-register-cluster.sh -i $INST -g $RG -c $CL -r $REGION"
