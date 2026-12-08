---
name: ibm-cloud-vpc
description: >
  Use when working on IBM Cloud VPC in any project: routing tables, ingress
  routing, route advertisement, Transit Gateway, VPN, Direct Link, VNIs,
  IP spoofing, security groups, ACLs, public gateways, floating IPs, public
  address ranges, load balancers, DNS sharing, block and file storage, backup,
  tags and resource groups, or a FortiGate firewall. Keyword triggers:
  "advertise a route", "route priority", "standby route", "VNI detach",
  "IP spoofing", "FortiGate tile", "SDN connector", "sdp", "access control mode",
  "Backup for VPC", "resource search", "No resource group", "IBMCLOUD_HOME",
  "which offering is current". Also use BEFORE concluding that a VPC feature
  is broken or that an IBM page is right: several IBM pages mix current and
  retired offerings, contradict the CLI, or contradict themselves.
---

# IBM Cloud VPC: traps and the current offering

Known traps that look right and are wrong, and the current offering where IBM's
docs mix it with a retired one. It records what happened, with a label.
It does not teach VPC.

**Load a reference when its subject comes up. Do not read them all.**

| Reference | Read it when |
|---|---|
| `references/networking-routing.md` | Route tables, ingress, advertisement, public gateway, floating IP, PAR, IBM's routing page |
| `references/compute-interfaces.md` | VNIs, network attachments, IP spoofing, MAC checks, bare metal, images, placement groups, templates, instance groups, dedicated hosts, cloud-init |
| `references/storage-backup.md` | Block and file generations, encryption, snapshots, custom images, Backup for VPC, Backup and Recovery |
| `references/security-identity.md` | Security groups, ACLs, tags, resource groups, trusted profiles, endpoints, CBR, certificates |
| `references/connectivity.md` | Transit Gateway, prefix filters, GRE, VPN, Direct Link, DNS Services and DNS sharing |
| `references/observability-compliance.md` | Monitoring agent without internet access, Workload Protection compliance scan, App Configuration aggregator |
| `references/firewalls-fortigate.md` | Which FortiGate tile, how HA works, what the tile does not build |
| `references/cli-api.md` | CLI home, `resource search`, help flags, key variables, load balancer CLI, Object Storage deletion |
| `references/current-vs-retired.md` | "Is X still current?" Retired logging, certificates, encryption, GRE, Direct Link, and so on |
| `references/naming-and-tagging.md` | Naming, tagging and resource group practice |

**Other skills. Do not repeat them.** Faults ("I cannot reach X"): `ibmcloud-vpc-network-troubleshooting`.
Scripts (ID lookup, waits, teardown, REST calls, CLI target drift): `ibmcloud-cli-scripting-patterns`.
Writing a page: `ibm-cloud-writing`.

## Evidence labels

- **tested**: run in the lab, with date and place.
- **cited**: an IBM page, the IBM CLI help or catalogue, read but not run.
- **reported**: seen once by someone, not re-tested here.

Never state a reported trap as tested. Say "reported", and re-run it before you build on it.
If a trap costs you time, test it and update the label.

## The traps that matter most

1. **A route that is `stable` can go nowhere.** [reported] The API does not check the next hop.
   `--advertise true` in the default table advertises to nothing, because its `advertise_routes_to` is empty.
   Check the table's property and the Transit Gateway route report.
2. **Route priority is not a standby.** [reported] The lower number always wins, even when its next hop is dead.
   Failover needs a watchdog or a vendor connector. Priority gives primary and backup only for routes
   advertised to Transit Gateway or Direct Link.
3. **Detaching a VNI is asynchronous.** [reported] DELETE returns 202. An attach sent at once fails with 400 `bad_field`.
   Wait for the detach, then attach.
4. **A firewall next hop needs IP spoofing on, and a role.** [cited] Only `IP Spoofing Operator` can set it, even for admins.
   The FortiGate tile builds every interface with spoofing off.
5. **`ibmcloud resource search` is wrong about resource groups.** [tested, 28 Oct 2026] VPC resources in a group show
   `No resource group`. Read the group from `ibmcloud is ... --output json`.
6. **Use your own `IBMCLOUD_HOME`.** [tested, 28 Oct 2026] One unguarded command changed the shared CLI target.
   A written brief did not stop it. A guard did.
7. **For FortiGate HA across zones, order "Cross Zone A/P HA (IBM reseller)".** [cited] Name
   `ibm-fortigate-AP-HA-CZ-terraform-payg`. HA is FGCP plus the SDN connector, not a load balancer.
   You build the hub ingress table and spoke routes. Nobody has shown the connector updates a custom ingress table. Run the failover.
8. **Block volume generations do not mix.** [cited] `sdp` and tiered snapshots, consistency groups and encrypted images do not cross.
   File shares in VPC access mode end support on 6 May 2027.
9. **`all` in a security group rule excludes ESP.** [reported] ESP needs an explicit rule at both the group and the ACL. `all` is deprecated: the CLI stores it as `icmp_tcp_udp` (allow) or `any` (deny). [tested]
    **A new security group has no rules, outbound too, and a locked-down ACL blocks DNS.** [tested]
10. **A VPC joins one global Transit Gateway only.** [reported] The second gets `invalid_state`.
11. **A public gateway is outbound only.** [cited] A floating IP on a server replaces its gateway address.
    A public gateway cannot front a firewall: it is outbound only. Use a floating IP or a public address range, one per zone. [reported]
12. **The network interface style is fixed when a server is created.** [cited] No mixing. Use VNIs for new builds.
13. **Only user tags drive backup policies.** [cited] An access tag does not. "Backup" names four products.
14a. **A RHEL server that fails with `cannot_start_compute` may be an ACL, not the image.** [tested, 6 Nov 2026] The subnet ACL must allow `161.26.0.0/16` and `166.8.0.0/14` both ways. IBM's page names only security groups. See `references/security-identity.md` I19.
14. **IBM pages that are wrong or stale:** the custom routes page (public ingress "console only", priority direction,
    VPN next hop), `vpn-ha` (no regional VPN), `configure-dns-resolver` (wrong CLI), the load balancer API example
    (Certificate Manager CRN), `par-planning` (BYOIP). All [cited]; details in the references.

## Before you write "IBM says" or "this is broken"

1. Check the label. A reported trap is a lead, not a fact.
2. Check the CLI help for the plug-in version you have: `ibmcloud is <command> -h`. It beats the docs page.
3. Check the artefact, not the status. A `stable` route, a `registered successfully` message and an empty listing
   can all be wrong.
4. If IBM's pages disagree, say so and cite both. Do not pick one silently.
5. Not in any source: Private Path, Security and Compliance Center, reservations, scheduled scaling,
   and several access-tag questions. Research and test before you write.
