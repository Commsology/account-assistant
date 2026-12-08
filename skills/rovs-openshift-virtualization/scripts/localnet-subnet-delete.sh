#!/usr/bin/env bash
# Removes what localnet-subnet-create.sh made. Same -n -g -v -z -c values.
#
#   localnet-subnet-delete.sh -n NAME -g RESOURCE_GROUP -v VPC -z ZONE -c CLUSTER
#
# Order matters: detach the VNI (an attachment made with --auto-delete deletes the VNI),
# then the reserved IP, the subnet, the security group, and last the address prefix.
# Delete the VMs and the localnet CUDN first.
# Generalised on 21 October 2026 from a script that ran once; this parameterised version has not
# been run as written.
set -uo pipefail
usage() { sed -n '2,10p' "$0" >&2; exit 2; }
while getopts "n:g:v:z:c:" o; do
  case $o in n) N=$OPTARG;; g) RG=$OPTARG;; v) VPC=$OPTARG;; z) ZONE=$OPTARG;; c) CL=$OPTARG;; *) usage;; esac
done
for v in N RG VPC ZONE CL; do [ -n "${!v:-}" ] || usage; done
REGION=${ZONE%-*}

ibmcloud target -r "$REGION" -g "$RG" >/dev/null || exit 1
CID=$(ibmcloud ks clusters | awk -v n="$CL" '$1==n{print $2}')
[ -n "$CID" ] || { echo "cluster $CL not found in resource group $RG" >&2; exit 1; }
VNI=$(ibmcloud is virtual-network-interface "ls-$N-vni" --output JSON | jq -r .id)

ibmcloud ks vni detach --cluster-id "$CID" --vni "$VNI" -f
sleep 20
RIP=$(ibmcloud is subnet-reserved-ips "ls-$N-subnet" --output JSON | jq -r --arg n "ls-$N-rip" '.[]|select(.name==$n)|.id')
ibmcloud is subnet-reserved-ip-delete "ls-$N-subnet" "$RIP" -f
sleep 10
ibmcloud is subnet-delete "ls-$N-subnet" -f
sleep 30
ibmcloud is security-group-delete "ls-$N-sg" -f
PFX=$(ibmcloud is vpc-address-prefixes "$VPC" --output JSON | jq -r --arg n "ls-$N-prefix" '.[]|select(.name==$n)|.id')
ibmcloud is vpc-address-prefix-delete "$VPC" "$PFX" -f
