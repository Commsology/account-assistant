# IBM Cloud VPC — Network Flow Types

> Adapted from `IAAS-Solutions/skills-vpc-net` (ibm-vpc-net-ops-skill). Commands and `jq`
> shapes were checked against `ibmcloud is` 17.1.0 on 2026-10-06: list commands return bare
> arrays (`.[]`), not wrapped objects. Routing behaviour is the source's, cross-checked
> against IBM's "About routing tables and routes" for: custom table checked first, 14 unique
> prefix lengths per table, ECMP on equal prefix and priority, and the ingress next hop in
> the same zone. A route report must be created first (`ibmcloud tg route-report-create`,
> then `tg route-reports`); its JSON shape has not been checked here.

Reference for all 10 supported flow patterns. Each section describes the routing path, the CLI
commands to gather relevant data, and the most common failure modes.

---

## Flow: VPC Subnet → VPC Subnet (same or different VPCs)

**Same VPC (intra-VPC):**
```
Source Subnet → custom RT (longest prefix match) → system-implicit (local route) → Destination Subnet
```

**Cross-VPC via TGW:**
```
Source Subnet → custom RT / system-implicit (TGW route) → TGW → VPC ingress RT (if configured) → Destination Subnet
```

### CLI Data Collection
```bash
# Source subnet routing table
ibmcloud is subnet <SRC_SUBNET_ID> --output json | jq '.routing_table'
ibmcloud is vpc-routing-table <SRC_VPC_ID> <SRC_RT_ID> --output json
ibmcloud is vpc-routing-table-routes <SRC_VPC_ID> <SRC_RT_ID> --output json

# Destination VPC address prefixes (what prefixes exist in dest VPC)
ibmcloud is vpc-address-prefixes <DEST_VPC_ID> --output json

# TGW connections (if cross-VPC)
ibmcloud tg connections <TGW_ID> --output json | jq '.[] | select(.network_type=="vpc")'

# Ingress routing table at destination VPC
ibmcloud is vpc-routing-tables <DEST_VPC_ID> --output json | \
  jq '.[] | select(.route_transit_gateway_ingress==true)'
```

### Failure Modes
- **Custom route overrides local route**: A broad custom route (e.g., `10.0.0.0/8 → drop`) on the source subnet's routing table overrides the system-implicit local subnet route. Traffic is dropped even though destination is in the same VPC.
- **Missing TGW connection**: Source VPC or destination VPC not connected to TGW.
- **TGW prefix filter deny**: Destination VPC's CIDR is blocked by a `deny` prefix filter on the TGW connection.
- **Ingress routing table drops traffic**: Destination VPC has ingress RT with `route_transit_gateway_ingress=true` and a `drop` action for the source CIDR.

---

## Flow: VPC Subnet → Power VS Network

```
Source Subnet → custom RT / system-implicit (TGW BGP route for Power VS CIDR) → TGW → Power VS Workspace
```

### CLI Data Collection
```bash
# Check TGW has Power VS connection
ibmcloud tg connections <TGW_ID> --output json | \
  jq '.[] | select(.network_type=="power_virtual_server")'

# Get Power VS network CIDRs
ibmcloud pi workspace target <PVS_WORKSPACE_CRN>
ibmcloud pi subnet list --output json   # shape not checked here

# TGW route report — confirm Power VS CIDRs appear as used routes
ibmcloud tg route-report <TGW_ID> <REPORT_ID> --output json | \
  jq '.connections[] | select(.type=="power_virtual_server") | .bgps[] | select(.is_used==true)'
```

### Failure Modes
- **No TGW route for Power VS CIDR**: Power VS network CIDR not learned via TGW BGP. Check that the TGW connection to the Power VS workspace is `attached` status.
- **TGW prefix filter blocking**: `deny` prefix filter on the Power VS TGW connection blocks the CIDR.
- **Custom route override**: A custom route on the source subnet matches the Power VS CIDR and overrides the system-implicit TGW route — especially if it points to wrong next hop or drops.
- **Public Gateway route intercepts**: If source subnet has a PGW and destination is non-RFC1918, the `0.0.0.0/0` via PGW might match before the TGW route. Verify with explicit route or more specific prefix.

---

## Flow: Power VS Network → VPC Subnet

```
Power VS Workspace → TGW → VPC ingress RT (if configured) → system-implicit (local route) → Destination Subnet
```

Power VS workspaces have no user-configurable routing tables. All non-local traffic exits to the TGW.

### CLI Data Collection
```bash
# Check ingress routing table at destination VPC
ibmcloud is vpc-routing-tables <DEST_VPC_ID> --output json | \
  jq '.[] | select(.route_transit_gateway_ingress==true) | {id, name}'

# Ingress RT routes
ibmcloud is vpc-routing-table-routes <DEST_VPC_ID> <INGRESS_RT_ID> --output json

# TGW route report — confirm VPC CIDR appears in Power VS connection's learned routes
ibmcloud tg route-report <TGW_ID> <REPORT_ID> --output json | \
  jq '.connections[] | select(.type=="vpc") | .routes'
```

### Failure Modes
- **Ingress RT drops traffic**: `route_transit_gateway_ingress=true` RT has a `drop` action matching the destination CIDR.
- **Cross-zone next hop in ingress RT**: Ingress RT route's next hop (VNF/NLB IP) is in a different zone than the route's zone scope — causes asymmetric routing. Both must be in the same zone.
- **TGW not connected to Power VS workspace**: Check `ibmcloud tg connections`.
- **Routing loop**: Ingress RT delegates destination to system-implicit table, but system-implicit routes back to TGW (no VNF break-out) — requires explicit next hop in ingress RT.

---

## Flow: On-Premises → VPC Subnet (via Direct Link or VPN)

```
On-Premises → Direct Link (BGP) → TGW → VPC ingress RT (TGW or DL ingress) → Destination Subnet
```

### CLI Data Collection
```bash
# Direct Link status and BGP
ibmcloud dl gws --output json | jq '.[] | {name, bgp_status, operational_status, location_name}'

# DL route report — on-prem routes advertised to IBM Cloud
ibmcloud dl route-report-create <DL_ID> --output json  # creates report
ibmcloud dl route-report <DL_ID> <REPORT_ID> --output json | \
  jq '.on_prem_routes[] | {prefix, next_hop, as_path}'

# VPN connection status
ibmcloud is vpn-gateway-connection <VPN_GW_ID> <CONN_ID> --output json | \
  jq '{status, peer_address, peer_cidrs, tunnels}'

# Destination VPC ingress RT
ibmcloud is vpc-routing-tables <DEST_VPC_ID> --output json | \
  jq '.[] | select(.route_direct_link_ingress==true or .route_transit_gateway_ingress==true)'
```

### Failure Modes
- **DL BGP not established**: `bgp_status != "established"`. Check physical circuit and BGP configuration.
- **On-prem not advertising prefix**: Source IP prefix not in DL route report's `on_prem_routes`. Customer router must advertise via BGP.
- **Ingress RT not accepting DL source**: RT must have `route_direct_link_ingress=true` for DL-sourced traffic.
- **TGW not connected to DL**: No `directlink` type connection in TGW connections.
- **Prefix filter blocking on TGW connection**: DL connection on TGW has `deny` filter for the on-prem prefix.

---

## Flow: VPC Subnet → On-Premises (via Direct Link or VPN)

```
Source Subnet → custom RT / system-implicit (TGW/DL BGP route) → TGW → Direct Link / VPN → On-Premises
```

### CLI Data Collection
```bash
# Check that DL on-prem prefix is in TGW route report
ibmcloud tg route-report <TGW_ID> <REPORT_ID> --output json | \
  jq '.connections[] | select(.type=="directlink") | .bgps[] | select(.is_used==true) | .prefix'

# Check source subnet custom routes — any matching on-prem CIDR?
ibmcloud is vpc-routing-table-routes <VPC_ID> <RT_ID> --output json | \
  jq '.[] | {name, destination, action, next_hop, zone}'

# DL route report — virtual connection routes (IBM Cloud prefixes advertised to on-prem)
ibmcloud dl route-report <DL_ID> <REPORT_ID> --output json | \
  jq '.virtual_connection_routes[] | {virtual_connection_name, routes}'
```

### Failure Modes
- **Custom route overrides TGW route**: A custom route on source subnet matches the on-prem CIDR with a different action (drop or wrong next hop), overriding the system-implicit TGW-learned route.
- **TGW not connected to DL**: No `directlink` connection in TGW.
- **DL not advertising VPC prefix to on-prem**: Check `virtual_connection_routes` in DL route report — VPC subnet CIDRs must be present and `active=true`.
- **On-prem firewall blocking return traffic**: Routing works but on-prem firewall drops return traffic from IBM Cloud.

---

## Flow: On-Premises → Power VS (via VNF/NLB in transit VPC)

This is a two-stage flow. Power VS cannot be reached directly from on-prem without a transit VPC acting as a routing intermediary.

**Stage 1:**
```
On-Premises → DL → TGW → Hub VPC ingress RT → VNF/NLB (next hop IP in ingress RT)
```
**Stage 2:**
```
VNF/NLB subnet → custom RT / system-implicit (TGW route for Power VS CIDR) → TGW → Power VS
```

### CLI Data Collection
```bash
# Hub VPC ingress RT — must have route for Power VS CIDR → VNF/NLB IP
ibmcloud is vpc-routing-table-routes <HUB_VPC_ID> <INGRESS_RT_ID> --output json | \
  jq '.[] | select(.action=="deliver") | {destination, next_hop, zone}'

# VNF subnet routing table — must have TGW route to Power VS CIDR
ibmcloud is subnet <VNF_SUBNET_ID> --output json | jq '.routing_table.id'
ibmcloud is vpc-routing-table-routes <HUB_VPC_ID> <VNF_RT_ID> --output json

# Confirm same-zone constraint: ingress route zone == VNF subnet zone
ibmcloud is subnet <VNF_SUBNET_ID> --output json | jq '.zone.name'
```

### Failure Modes
- **Ingress RT routes to wrong IP or missing route**: Power VS CIDR not in ingress RT with a VNF/NLB next hop.
- **VNF subnet has no TGW route to Power VS**: After traffic reaches VNF, it cannot be forwarded to Power VS because the VNF subnet's routing table lacks the TGW-learned route.
- **Cross-zone next hop**: Ingress RT route is scoped to zone A but VNF/NLB is in zone B — causes asymmetric routing.
- **IP forwarding disabled on VNF VSI**: VSI acts as next hop but drops packets because IP forwarding is not enabled on the NIC. Enable via: `ibmcloud is instance-network-interface-update <INSTANCE_ID> <NIC_ID> --allow-ip-spoofing true`.
- **NLB not in route mode**: NLB must be created with `--route-mode true` to forward routed traffic.
- **NLB missing failsafe bypass (standalone pattern)**: When RMNLB is used as a standalone routing device (no firewall pool), the pool must be created with `--failsafe-policy bypass` and no members. Without this, traffic is dropped when the pool has no healthy members.
- **Missing IAM service-to-service authorization**: Route mode requires an IAM authorization policy: source = VPC Infrastructure Services (Load Balancer for VPC) → target = VPC Infrastructure Services (Virtual Private Cloud), role = Editor. Without it, the NLB will not activate route mode. 

---

## Flow: Power VS → On-Premises (via VNF/NLB in transit VPC)

Mirror of Flow 6 in reverse direction.

**Stage 1:** Power VS → TGW → Hub VPC ingress RT → VNF/NLB  
**Stage 2:** VNF/NLB subnet → TGW → DL/VPN → On-Premises

### Key checks (in addition to Flow 6 checks)
```bash
# VNF subnet must have TGW/DL route for on-prem CIDR
ibmcloud is vpc-routing-table-routes <HUB_VPC_ID> <VNF_RT_ID> --output json | \
  jq '.[] | {destination, action, next_hop}'

# DL advertises on-prem prefix — verify in DL route report
ibmcloud dl route-report <DL_ID> <REPORT_ID> --output json | \
  jq '.on_prem_routes[] | select(.prefix | startswith("10."))'
```

---

## Flow: Power VS → Power VS

```
Source Power VS Workspace → TGW → Destination Power VS Workspace
```

Both workspaces must be connected to the same TGW. If they are connected to different TGWs, then the flow will follow the similar two-stage pattern as Power VS → On-Premises requiring transit VPC, and VNF/NLB must exist in transit VPC.

```bash
# Both workspaces must appear in TGW connections
ibmcloud tg connections <TGW_ID> --output json | \
  jq '.[] | select(.network_type=="power_virtual_server") | {name, network_id, status}'

# Verify route report — source workspace's network CIDRs visible to destination connection
ibmcloud tg route-report <TGW_ID> <REPORT_ID> --output json | \
  jq '.connections[] | {name, type, bgps: [.bgps[] | select(.is_used==true) | .prefix]}'
```

---

## Flow: Power VS → Internet (mandatory two-stage via VNF + PGW)

Power VS has no direct internet access. This is a mandatory two-stage flow.

**Stage 1:** Power VS → TGW → Hub VPC ingress RT → VNF/Firewall (next hop for `0.0.0.0/0`)  
**Stage 2:** VNF subnet → system-implicit (`0.0.0.0/0` via PGW) → Public Gateway → Internet

```bash
# Hub VPC ingress RT must have 0.0.0.0/0 → VNF IP
ibmcloud is vpc-routing-table-routes <HUB_VPC_ID> <INGRESS_RT_ID> --output json | \
  jq '.[] | select(.destination=="0.0.0.0/0")'

# VNF subnet must have PGW attached
ibmcloud is subnet <VNF_SUBNET_ID> --output json | jq '.public_gateway'

# Public Gateway exists
ibmcloud is public-gateways --output json | jq '.[] | {name, vpc, zone, floating_ip}'
```

### Failure Modes
- **No ingress RT on hub VPC**: TGW traffic skips ingress routing; without explicit route to VNF, destination is unreachable.
- **Ingress RT has no `0.0.0.0/0` route**: Power VS internet traffic not directed to VNF.
- **VNF subnet has no PGW attached**: No internet egress — the `0.0.0.0/0` system-implicit route via PGW does not exist.
- **VNF subnet has custom `0.0.0.0/0 → drop` route**: Overrides PGW default route, drops all internet traffic.

---

## Flow: VPC Subnet → Internet

Three possible paths:
- **Path A — Direct PGW**: Source subnet has PGW attached → system-implicit `0.0.0.0/0` via PGW
- **Path B — VNF + PGW**: Custom route `0.0.0.0/0 → VNF_IP` on source subnet → VNF subnet has PGW
- **Path C — No egress**: Neither PGW on source subnet nor custom route → unreachable

```bash
# Check PGW on source subnet
ibmcloud is subnet <SUBNET_ID> --output json | jq '.public_gateway'

# Check custom 0.0.0.0/0 route
ibmcloud is vpc-routing-table-routes <VPC_ID> <RT_ID> --output json | \
  jq '.[] | select(.destination=="0.0.0.0/0")'

# If VNF path — check VNF subnet PGW
ibmcloud is subnet <VNF_SUBNET_ID> --output json | jq '.public_gateway'
```

### Failure Modes
- **No PGW and no custom default route**: No internet egress.
- **Custom `0.0.0.0/0 → drop`**: Internet traffic explicitly dropped.
- **Custom `0.0.0.0/0 → TGW`**: Invalid — TGW cannot provide internet egress.
- **VNF subnet has no PGW (Path B)**: Two-stage path fails at second stage.

> **Note on Floating IPs**: If a VSI has a Floating IP attached, its internet traffic bypasses routing tables entirely (handled at hypervisor/NAT level). Floating IP paths are not traceable via routing table analysis.
