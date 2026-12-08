---
name: ibm-cloud-infrastructure-domain
description: Use when working with IBM Cloud Classic Infrastructure concepts — VLANs, VPCs, transit gateways, NAS storage, bare metal servers, virtual guests, security groups, or migration assessment. Applies to any project, not one app.
---

# IBM Cloud Infrastructure Domain Knowledge

## Overview

IBM Cloud Classic Infrastructure data shows up across the analyser and migration projects. Understanding the domain model is essential for correct data interpretation and feature development.

## Core Concepts

### Network Architecture

**Datacenters**: Physical locations (e.g., `dal10`, `lon06`). All devices belong to a datacenter.

**VLANs** (Virtual LANs): Network segments within a datacenter.
- **FCR (Frontend Customer Router)**: Public-facing VLANs — connect devices to the internet
- **BCR (Backend Customer Router)**: Private VLANs — internal IBM Cloud communication
- Each device typically has both a public VLAN and a private VLAN
- VLANs are identified by numeric IDs and associated with a router (e.g., `fcr01a.dal10`, `bcr01a.dal10`)

**Transit Gateways**: Connect VLANs across datacenters and to VPCs.
- Can be **global** (cross-region) or **local** (single region)
- Have connections with types: `classic`, `vpc`, `gre_tunnel`
- Status: typically `available` when operational

**IBM Cloud Private Network**: The backbone connecting all BCR VLANs.

### Compute

**Bare Metal Servers**: Dedicated physical servers.
- Have hardware chassis, motherboard, processor type/count, RAID controller
- Memory reported as string (e.g., "64 GB")
- Provision date, OS, rack location tracked

**Virtual Guests (VSIs)**: Virtual servers on shared hardware.
- Memory reported as number (MB — divide by 1024 for GB)
- `localDiskFlag` indicates local vs SAN storage
- `blockDevices` lists attached storage

Both types share: hostname, domain, datacenter, public/private IP, public/private VLAN, public/private router, core count.

### Storage

**NAS (Network Attached Storage)**: File-level storage volumes.
- Summary: per-datacenter available/provisioned capacity
- Volumes: individual storage allocations with capacity (GB), IOPS, utilization %
- `nasType`: indicates storage tier (e.g., `NAS`, `ISCSI`)
- `storageType`: `Endurance` or `Performance`
- `totalBytesUsed`: raw bytes (convert to GB by dividing by 1024^3), can be null

### Security

**Security Groups**: Firewall rulesets applied to network interfaces.
- `attachedNetworkComponents`: number of NICs using this group
- `attachedVirtualHosts`: number of VSIs using this group
- Groups with 0 attachments are potentially orphaned

### Migration (Classic to VPC)

**VPC Migration Assessment**: Evaluates readiness to move from Classic Infrastructure to VPC.
- Maps classic server specs to VPC instance profiles
- Considers: CPU cores, memory, OS compatibility, network configuration
- VPC profiles defined in `src/utils/vpcPricing.ts`
- Migration analysis logic in `src/utils/migrationAnalysis.ts`

## File Format Reference

| Type | Pattern | Format | Sections |
|------|---------|--------|----------|
| NAS | `{id}_nas.csv` | CSV | Summary (line 0-1), Volumes (line 2+) |
| Security Groups | `{id}_securitygroups.csv` | CSV | Single section (header + data) |
| Gateways | `{id}_gw.csv` | CSV | Transit Gateways, then Connections |
| Device Inventory | `{id}_deviceinventory.xlsx` | XLSX | Sheet: "Bare Metal Servers", Sheet: "Virtual Guests" |

## Data Quirks

- Gateway file has typo in source: `Local Gatway` (not `Gateway`)
- NAS CSV has no blank line between summary and volume sections
- Security Groups CSV has title row "Security Groups" before headers
- Device inventory memory is string for bare metal, number (MB) for virtual guests
- Set notation fields like `{'dal10', 'dal12'}` require special parsing
- "None" string values represent null in Python-generated CSVs
