#!/usr/bin/env python3
"""
IBM Cloud CIDR Overlap Detector

Scans all transit gateways and their connected networks (VPC + classic)
for overlapping CIDR ranges that break routing.

Requirements: ibmcloud CLI authenticated and targeting correct region.
No external dependencies — stdlib only.
"""

import json
import subprocess
import sys
from ipaddress import ip_network


def run(cmd):
    """Run a shell command and return parsed JSON, or None on failure."""
    try:
        result = subprocess.run(
            cmd, shell=True, capture_output=True, text=True, timeout=30
        )
        if result.returncode != 0:
            return None
        return json.loads(result.stdout)
    except (json.JSONDecodeError, subprocess.TimeoutExpired):
        return None


def get_vpc_cidrs(vpc_id):
    """Gather all CIDRs for a VPC (address prefixes + subnets)."""
    cidrs = set()

    prefixes = run(f"ibmcloud is vpc-address-prefixes {vpc_id} --output json 2>/dev/null")
    if prefixes:
        for p in prefixes:
            cidrs.add(p.get("cidr", ""))

    subnets = run(f"ibmcloud is subnets --output json 2>/dev/null")
    if subnets:
        for s in subnets:
            if s.get("vpc", {}).get("id") == vpc_id:
                cidrs.add(s.get("ipv4_cidr_block", ""))

    cidrs.discard("")
    return cidrs


def get_classic_cidrs():
    """Gather CIDRs from classic infrastructure subnets."""
    cidrs = set()
    subnets = run("ibmcloud sl subnet list --output json 2>/dev/null")
    if subnets:
        for s in subnets:
            cidr = s.get("networkIdentifier")
            mask = s.get("cidr")
            if cidr and mask:
                cidrs.add(f"{cidr}/{mask}")
    return cidrs


def check_overlaps(networks):
    """Check all network pairs for CIDR overlaps. Returns list of overlap tuples."""
    overlaps = []
    names = list(networks.keys())
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            name_a = names[i]
            name_b = names[j]
            for cidr_a in networks[name_a]["cidrs"]:
                for cidr_b in networks[name_b]["cidrs"]:
                    try:
                        net_a = ip_network(cidr_a, strict=False)
                        net_b = ip_network(cidr_b, strict=False)
                        if net_a.overlaps(net_b):
                            overlaps.append((name_a, cidr_a, name_b, cidr_b))
                    except ValueError:
                        continue
    return overlaps


def main():
    print("IBM Cloud CIDR Overlap Detector")
    print("=" * 60)

    # Get all transit gateways
    tgws = run("ibmcloud tg gateways --output json 2>/dev/null")
    if not tgws:
        print("\nERROR: Could not list transit gateways.")
        print("Check: ibmcloud login --sso && ibmcloud target -r <region>")
        sys.exit(1)

    if not tgws:
        print("\nNo transit gateways found.")
        sys.exit(0)

    all_overlaps = []

    for tgw in tgws:
        tgw_name = tgw["name"]
        tgw_id = tgw["id"]
        print(f"\nTransit Gateway: {tgw_name} ({tgw['status']})")
        print("-" * 50)

        connections = run(f"ibmcloud tg connections {tgw_id} --output json 2>/dev/null")
        if not connections:
            print("  No connections found.")
            continue

        # Gather CIDRs for each connection
        networks = {}
        for conn in connections:
            conn_name = conn.get("name", "unnamed")
            net_type = conn.get("network_type", "unknown")
            status = conn.get("status", "unknown")
            print(f"  Connection: {conn_name} ({net_type}, {status})")

            if net_type == "vpc":
                # Extract VPC ID from CRN
                network_id = conn.get("network_id", "")
                vpc_id = network_id.split("/")[-1] if "/" in network_id else network_id
                cidrs = get_vpc_cidrs(vpc_id)
                for c in sorted(cidrs):
                    print(f"    CIDR: {c}")
                networks[conn_name] = {"type": "vpc", "cidrs": cidrs, "tgw": tgw_name}

            elif net_type == "classic":
                cidrs = get_classic_cidrs()
                for c in sorted(cidrs):
                    print(f"    CIDR: {c}")
                networks[conn_name] = {"type": "classic", "cidrs": cidrs, "tgw": tgw_name}

            else:
                print(f"    (skipped — unsupported network type: {net_type})")

        # Check for overlaps within this TGW
        overlaps = check_overlaps(networks)
        for name_a, cidr_a, name_b, cidr_b in overlaps:
            all_overlaps.append(("CRITICAL", tgw_name, name_a, cidr_a, name_b, cidr_b))

    # Summary
    print("\n" + "=" * 60)
    if all_overlaps:
        print(f"OVERLAPS FOUND: {len(all_overlaps)}")
        print()
        print(f"{'Severity':<10} {'TGW':<20} {'Network A':<20} {'CIDR A':<18} {'Network B':<20} {'CIDR B':<18}")
        print("-" * 110)
        for severity, tgw, na, ca, nb, cb in all_overlaps:
            print(f"{severity:<10} {tgw:<20} {na:<20} {ca:<18} {nb:<20} {cb:<18}")
        print()
        print("CRITICAL: Both networks on same TGW — routing is broken NOW.")
        print("Fix: Delete unused default address prefixes from one or both VPCs:")
        print("  ibmcloud is vpc-address-prefixes <vpc-id> --output json | jq '.[] | select(.is_default) | .id'")
        print("  ibmcloud is vpc-address-prefix-delete <vpc-id> <prefix-id> -f")
    else:
        print("No CIDR overlaps detected. Routing should be clean.")

    return 1 if all_overlaps else 0


if __name__ == "__main__":
    sys.exit(main())
