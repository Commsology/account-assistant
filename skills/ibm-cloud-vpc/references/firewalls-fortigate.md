# Firewalls: FortiGate on VPC

Research of 28 October 2026 against the live IBM catalogue API, IBM pages, Fortinet's guide and the tile's Terraform source (version 8.0.2). Nothing was created in the cloud. **No failover has been run.** So every item here is **cited** unless it says otherwise. For Juniper vSRX, use the `juniper-vsrx` skill.

## Pick the tile

### F1. For HA across two zones, order the Cross Zone tile. [cited]
- Catalogue name `ibm-fortigate-AP-HA-CZ-terraform-payg`, title "Fortinet FortiGate VM NGFW - Cross Zone A/P HA (IBM reseller)", version 8.0.2 (created 21 Oct 2026). Licence is in the hourly price (PayGo). IBM labels the PayGo tiles "(recommended)". `docs:classic-to-vpc?topic=classic-to-vpc-vpc-firewall-options`.
- It is the only tile with a public address range (PAR), which lets the public entry address move between zones. A floating IP cannot cross zones.
- HA is FortiGate's own active/passive cluster (FGCP), unicast heartbeat on port3. Failover is done by the FortiOS IBM Cloud SDN connector, which calls the VPC API. It is not a route-mode network load balancer.

### F2. Near-identical names. [cited]
- Single-zone: "A/P HA (IBM reseller)" (`ibm-fortigate-AP-HA-terraform-payg`). Cross-zone: "Cross Zone A/P HA (IBM reseller)". BYOL versions use the same words without "(IBM reseller)". IBM's firewall-options page links the single-zone row to the cross-zone catalogue ID in at least one place.
- Do: check the offering name and the tile title, not the link.

### F3. "vFSA" means two products. [cited]
- 2026 blogs call the VPC PayGo FortiGate "vFSA". IBM's `docs/vfsa` is the Classic gateway appliance (FortiOS 7.4.3). The Classic FortiGate 10 Gbps takes no orders since 17 Dec 2025 and has no support after 31 Dec 2026.
- Fortinet's guide says the cross-zone setup "supports only BYOL". It predates the PayGo tiles. IBM's text is newer.

## What the tile does not build

### F4. No hub ingress table and no spoke routes. [cited]
- The tile creates one route table (the PAR table). You build the hub's Transit Gateway ingress table and the spoke routes. Subnets come first: eight for cross-zone (four per zone, one per port), `/24` unless you change `NETMASK`. Static IPs are inputs.

### F5. IP spoofing is off on every interface. [cited]
- The tile sets `allow_ip_spoofing = false` on all eight interfaces and `enable_infrastructure_nat = true`. Transit traffic on port2 is dropped until spoofing is on (IBM VPC docs and two blogs; one blog also sets `src-check disable` in FortiOS). You need the `IP Spoofing Operator` role (see `compute-interfaces.md`, C5).
- Open and untested: whether spoofing can be on with infrastructure NAT on; whether the next Terraform or Schematics apply resets your change (inferred yes).

### F6. No rule lets spoke traffic in. [cited]
- The private security group allows traffic only from itself. Add rules for spoke CIDRs on port2. Management on port4 has a floating IP but the group blocks it until you add TCP 443 and 22 from your address. IBM's docs, the troubleshooting page and the tile source disagree on the heartbeat rules; the tile uses self-referencing all-protocol rules.

## Failover

### F7. Nobody has shown the connector updates a custom ingress table. [cited, unresolved]
- IBM's transit page, firewall-options page and the 2 Oct 2026 blog say the connector rewrites next hops in the hub's Transit Gateway ingress table. Fortinet's HA guide (3 Feb 2026, BYOL, 7.6.0 text) says route failover works only for the VPC default route table. The IBM text is newer; calling Fortinet's line old is an inference.
- Which tables the connector scans is not documented. On failover it deletes and recreates each route with the new node's next hop and zone (a route's zone cannot be patched). Blog downtime 15 to 70 seconds on one test.
- Do: before a page claims it, run `execute ha failover set 1` and capture `ibmcloud is vpc-routing-table-routes` for the ingress table before and after.

### F8. The original node takes over again. [cited]
- The tile's bootstrap has `override disable` and priorities 50 against 25. The original active node resumes when it returns, causing a second short outage in a failover demo (behaviour inferred from the bootstrap). The connector update interval is 60 seconds.

### F9. Route-mode NLB is an alternative, not the HA for this tile. [cited]
- IBM still recommends a route-mode NLB with FGSP for active/active built from the Single tile. It is private traffic only, about 10 Gbps, and accepts only VNF back ends. An older Fortinet "load balancer sandwich" is BYOL. `docs:vpc?topic=vpc-nlb-vs-elb` says route mode has no multi-zone support; the newer `network-load-balancers` page documents multi-zone route-mode NLBs (GA August 2026).
- A bypass-mode route-mode NLB in front of a VPE makes VPE return traffic honour the egress route.

## Licence, plan, key

### F10. Licence activation needs outbound access. [cited]
- Egress UDP 53, TCP 443, TCP 8890 (the tile also opens TCP 853). With a network ACL on the public subnet, allow those outbound and the replies. Activation takes minutes to an hour. After 30 days without contact the VM stops forwarding. Check `get system status` and `diagnose debug cloudinit show`. The metadata service must be on with HTTPS (the tile sets it).

### F11. The plan is fixed at deploy. [cited]
- The smallest plan is 2 vCPU ATP (profile cx2-2x4, 4 Gbps, up to 5 interfaces, so four ports fit). ATP has no web filtering. You can resize the VM; the licence stays. The ATP install on the cross-zone tile was not run. List price from IBM docs: $0.17 per vCPU-hour for ATP, about $248 a month per firewall. The docs' UTP price table has an oddity that was not checked against the pricing API.
- VPC volume snapshots are unsupported for these VMs.

### F12. Connector API key. [cited]
- The tile takes one `IBMCLOUD_API_KEY`, written into the FortiGate config as the connector key. If you rotate it, change it in FortiOS or failover stops. A least-privilege service ID is not documented; a proposal to use Editor on VPC Infrastructure plus PAR rights is untested.

### F13. Tile inputs differ from the docs. [cited]
- HA tiles use `RESOURCE_GRP` (default `Default`); the Single tile uses `RESOURCE_GROUP`. `CLUSTER_NAME` must be lower case and gets a random suffix. SSH key input is `SSH_PUBLIC_KEY` on single-zone and `SSH_PUBLIC_KEY_NAME` on cross-zone. The Schematics workspace has its own resource group and a Location that is only where state is stored; Schematics runs in a subset of regions, not necessarily the deploy region. The tile looks up the VPC by name.
- Cross-zone uses four floating IPs per pair; check the quota.

### F14. Old material. [cited]
- `IBM-Cloud/vpc-transit` was archived 1 Sep 2026. IBM's transit page dated 10 Sep 2025 says the connector does not officially support regional failover; the Oct 2026 pages say it does with a PAR.

## Spoke routes after a failover (3 November 2026)

### F16. The connector moves the hub's Transit Gateway ingress routes, not the spoke routes. [tested]
- A failover moved the hub routes and the public address range to the other zone's node. Routes in spoke VPCs kept the old next hop, so spoke traffic to the other spoke bypassed or lost the firewall. A small loop that reads the next hop of a hub route and updates the spoke routes restored traffic about 20 seconds after the failover command and about 28 seconds after the active server was stopped.
- Spoke routes exist in one zone only in the tested setup, so servers in the other zone skip the firewall. Where the loop runs and with which rights is an open decision.
