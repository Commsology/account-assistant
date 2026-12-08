#!/usr/bin/env bash
# Registers a ROVS cluster with an IBM Backup and Recovery instance.
#
#   brs-register-cluster.sh -i INSTANCE -g RESOURCE_GROUP -c CLUSTER [-r REGION]
#
# WARNING: IBM's registration needs a service account bound to cluster-admin. IBM's service then
# has full control of the cluster for as long as the token secret exists. This script creates
# `brs-sa` in the `default` namespace and leaves it there. brs-unregister-cluster.sh removes it.
# Run it with the cluster owner's approval. The token goes to a temporary file and is never printed.
# Registration took about three minutes in the run it was taken from.
# Generalised on 21 October 2026 from a run on one cluster; this parameterised version has not
# been run as written.
set -uo pipefail
usage() { sed -n '2,6p' "$0" >&2; exit 2; }
REGION=eu-de
while getopts "i:g:c:r:" o; do
  case $o in i) INST=$OPTARG;; g) RG=$OPTARG;; c) CL=$OPTARG;; r) REGION=$OPTARG;; *) usage;; esac
done
for v in INST RG CL; do [ -n "${!v:-}" ] || usage; done
[ "$(oc config current-context | cut -d/ -f1)" = "$CL" ] || { echo "oc is not pointed at $CL" >&2; exit 1; }

ibmcloud target -r "$REGION" -g "$RG" >/dev/null || exit 1
T="$(ibmcloud resource service-instance "$INST" --output json | jq -r '.[0].extensions["tenant-id"]')/"
CONN=$(ibmcloud backup-recovery data-source-connection list --xibm-tenant-id "$T" --output json \
  | jq -r --arg n "$CL" '[.connections[]?|select(.connectionName==$n)][0].connectionId')
[ -n "$CONN" ] && [ "$CONN" != null ] || { echo "no connection named $CL" >&2; exit 1; }

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT; chmod 700 "$TMP"
oc create serviceaccount brs-sa -n default
oc create clusterrolebinding brs-cl-role --clusterrole=cluster-admin --serviceaccount=default:brs-sa
oc apply -f - <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: brs-sa-token
  namespace: default
  annotations:
    kubernetes.io/service-account.name: brs-sa
type: kubernetes.io/service-account-token
EOF
sleep 5
oc get secret brs-sa-token -n default -o jsonpath='{.data.token}' | base64 --decode > "$TMP/token"
# Register with the cluster's PRIVATE endpoint.
EP=$(ibmcloud ks cluster get --cluster "$CL" --output json | jq -r .serviceEndpoints.privateServiceEndpointURL)
jq -n --rawfile t "$TMP/token" --arg ep "$EP" '{endpoint:$ep, clientPrivateKey:($t|rtrimstr("\n")),
  kubernetesDistribution:"kROKS", kubernetesType:"kCluster", datamoverServiceType:"kHostPort"}' > "$TMP/params.json"
ibmcloud backup-recovery protection-source register --xibm-tenant-id "$T" --environment kKubernetes \
  --name "$CL" --data-source-connection-id "$CONN" --kubernetes-params @"$TMP/params.json"
sleep 60
ibmcloud backup-recovery protection-source registrations-list --xibm-tenant-id "$T"   # authenticationStatus: Finished
