#!/usr/bin/env bash
# Builds a test subnet for a localnet VM in one VPC and attaches a floating VNI to a ROVS cluster:
# address prefix, subnet, security group (open both ways), reserved IP, VNI, `ks vni attach baremetal`.
#
#   localnet-subnet-create.sh -n NAME -g RESOURCE_GROUP -v VPC -z ZONE -c CLUSTER \
#                             -p PREFIX_CIDR -s SUBNET_CIDR -i RESERVED_IP -l VLAN
#
#   -n  prefix for every object it makes (ls-NAME-prefix, -subnet, -sg, -rip, -vni)
#   -p  address prefix to add to the VPC, for example 192.168.240.0/24
#   -s  subnet inside that prefix, for example 192.168.240.0/26
#   -i  reserved IP in the subnet that the VNI takes, for example 192.168.240.20
#   -l  VLAN id. It must match the localnet CUDN. Use 2 to 500.
#
# It creates real VPC objects and changes the cluster's VNI attachments.
# Generalised on 21 October 2026 from a script that ran on a ROVS cluster pair (one run); this
# parameterised version has not been run as written.
# Undo it with localnet-subnet-delete.sh and the same -n -g -v -c values.
# Two VPCs can share one range (a DR pair): run it once per VPC with different -n values,
# because the IBM Cloud CLI resolves names across VPCs and resource groups.
set -uo pipefail
usage() { sed -n '2,19p' "$0" >&2; exit 2; }
while getopts "n:g:v:z:c:p:s:i:l:" o; do
  case $o in n) N=$OPTARG;; g) RG=$OPTARG;; v) VPC=$OPTARG;; z) ZONE=$OPTARG;; c) CL=$OPTARG;;
    p) PFX=$OPTARG;; s) SUB=$OPTARG;; i) IP=$OPTARG;; l) VLAN=$OPTARG;; *) usage;; esac
done
for v in N RG VPC ZONE CL PFX SUB IP VLAN; do [ -n "${!v:-}" ] || usage; done
REGION=${ZONE%-*}

ibmcloud target -r "$REGION" -g "$RG" >/dev/null || exit 1
# `ibmcloud ks clusters --output json` printed [] here; the table is reliable.
CID=$(ibmcloud ks clusters | awk -v n="$CL" '$1==n{print $2}')
[ -n "$CID" ] || { echo "cluster $CL not found in resource group $RG" >&2; exit 1; }
echo "cluster $CL = $CID"

ibmcloud is vpc-address-prefix-create "ls-$N-prefix" "$VPC" "$ZONE" "$PFX"
ibmcloud is subnet-create "ls-$N-subnet" "$VPC" --zone "$ZONE" --ipv4-cidr-block "$SUB"
ibmcloud is security-group-create "ls-$N-sg" "$VPC"
# A security group made with the CLI has no outbound rule: nothing leaves until you add one.
ibmcloud is security-group-rule-add "ls-$N-sg" inbound all
ibmcloud is security-group-rule-add "ls-$N-sg" outbound all
ibmcloud is subnet-reserved-ip-create "ls-$N-subnet" --name "ls-$N-rip" --address "$IP"
RIP=$(ibmcloud is subnet-reserved-ips "ls-$N-subnet" --output JSON | jq -r --arg n "ls-$N-rip" '.[]|select(.name==$n)|.id')
# --rip takes the reserved IP's ID and must not be combined with --subnet.
ibmcloud is virtual-network-interface-create --name "ls-$N-vni" --vpc "$VPC" --rip "$RIP" \
  --sgs "ls-$N-sg" --auto-delete false
VNI=$(ibmcloud is virtual-network-interface "ls-$N-vni" --output JSON | jq -r .id)
ibmcloud ks vni attach baremetal --cluster-id "$CID" --vni "$VNI" --vlan "$VLAN" --auto-delete
ibmcloud ks vni ls --cluster-id "$CID"
