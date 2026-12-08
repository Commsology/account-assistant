# IBM Cloud VPC Routing Rules

> Adapted from `IAAS-Solutions/skills-vpc-net` (ibm-vpc-net-ops-skill). Commands and `jq`
> shapes were checked against `ibmcloud is` 17.1.0 on 2026-10-06: list commands return bare
> arrays (`.[]`), not wrapped objects. Routing behaviour is the source's, cross-checked
> against IBM's "About routing tables and routes" for: custom table checked first, 14 unique
> prefix lengths per table, ECMP on equal prefix and priority, and the ingress next hop in
> the same zone. A route report must be created first (`ibmcloud tg route-report-create`,
> then `tg route-reports`); its JSON shape has not been checked here.

Authoritative reference for IBM Cloud VPC routing precedence, conflict resolution, and edge cases.
These rules differ significantly from standard IP routing in several ways — know them well.

---

## Routing Table Architecture

Every VPC subnet is attached to exactly one routing table (custom or the VPC default).
A routing table can be either:

- **Egress routing table** — evaluates traffic originating from subnets attached to it
- **Ingress routing table** — evaluates traffic arriving from TGW or DL (enabled via flags):
  - `route_transit_gateway_ingress=true` — intercepts TGW-sourced traffic
  - `route_direct_link_ingress=true` — intercepts DL-sourced traffic
  - `route_vpc_zone_ingress=true` — intercepts cross-zone VPC traffic

A routing table can serve both egress and ingress roles simultaneously.

---

## Routing Precedence: The Critical Rules

### Rule 1: Custom Table vs System-Implicit Table

IBM Cloud checks the **custom routing table first**. The system-implicit table is only consulted when:
- No custom route matches the destination, OR
- The matching custom route has action `delegate` or `delegate_vpc`

**This means a broad custom route (`10.0.0.0/8`) overrides a more specific system-implicit route (`10.20.1.0/24 local`), unlike standard IP routing.**

### Rule 2: Actions

| Action | Effect |
|--------|--------|
| `deliver` | Forward to the next hop (IP address) |
| `drop` | Silently discard the packet (blackhole) |
| `delegate` | Fall through to system-implicit table for this destination |
| `delegate_vpc` | Same as delegate — fall through to system-implicit |

### Rule 3: Route Priority (within custom table)

When multiple custom routes match the same destination:
1. **Longest prefix match** wins first
2. If same prefix length: **lowest priority value** wins (priority 0 beats priority 5)
3. If same prefix length and same priority: **ECMP** — traffic is load-balanced across all equal next hops

```bash
# View route priorities
ibmcloud is vpc-routing-table-routes <VPC_ID> <RT_ID> --output json | \
  jq '.[] | {destination, priority, action, next_hop, zone}'
```

### Rule 4: System-Implicit Precedence

Within the system-implicit table, the order of precedence is:
1. **Local subnet routes** — all subnet CIDRs in the same VPC (highest system priority)
2. **TGW-learned BGP routes** — from Transit Gateway connections
   - Local TGW preferred over Global TGW
3. **DL-learned BGP routes** — from Direct Link (only visible in TGW context; DL connects to TGW, not directly to VPCs)
4. **Public Gateway default** — `0.0.0.0/0` via PGW (lowest priority)

### Rule 5: Zone Scope on Routes

Custom routes can be scoped to a specific zone. A route with `zone = us-south-1` only applies to traffic originating from subnets in zone `us-south-1`.

Routes without a zone scope apply to all zones.

```bash
# Check zone scope on routes
ibmcloud is vpc-routing-table-routes <VPC_ID> <RT_ID> --output json | \
  jq '.[] | select(.zone != null) | {name, destination, zone: .zone.name}'
```

**Ingress routing table zone constraint**: In ingress routing tables, the next hop (VNF/NLB IP) must reside in the **same zone** as the route's zone scope. Cross-zone next hops cause asymmetric routing because return traffic uses the zone-local ingress route, not the one that forwarded the ingress flow.

---

## Transit Gateway Routing Rules

### Classic Infrastructure Connection

Classic Infrastructure connects to TGW as a routed connection — **not bridged, not Layer 2**. All traffic between Classic and VPC (or Classic and on-premises via DL/VPN) is routed at Layer 3 through the TGW.

Key implications:
- Classic subnets appear as BGP routes in the TGW route report, same as VPC or DL routes
- There is no Layer 2 adjacency between Classic and VPC — MAC addresses are not shared
- Never label a Classic TGW connection as "bridged" — it is Layer 3 routed, same as all other TGW connection types; no connection-type label is needed in topology diagrams
- Classic Infrastructure connected to TGW uses the `classic` connection type (not `vpc`)

```bash
# Verify Classic connection type in TGW
ibmcloud tg connections <TGW_ID> --output json | \
  jq '.[] | select(.network_type=="classic") | {name, network_type, status}'
```

### Connection Types
- `vpc` — VPC connection
- `classic` — Classic Infrastructure connection (routed, Layer 3)
- `directlink` — Direct Link connection
- `power_virtual_server` — Power VS workspace connection
- `vpn_gateway` / `vpn` — VPN gateway connection
- `gre_tunnel` / `unbound_gre_tunnel` / `redundant_gre` — GRE tunnel connection (`redundant_gre` seen on a live gateway)

### TGW Route Selection
1. **TGW route report** (`is_used=true` BGP routes) is authoritative — use route report data when available
2. **Longest prefix match** among BGP routes in the route report
3. **Local TGW preferred over Global TGW** — if same prefix learned from both a local and global TGW, the local TGW's route takes precedence
4. **Prefix filters** on connections — evaluated before routes are advertised:
   - `prefix_filters_default: "permit"` — all prefixes permitted unless explicitly denied
   - `prefix_filters_default: "deny"` — all prefixes denied unless explicitly permitted
   - Individual prefix filter rules override the default

```bash
# Check prefix filters on a TGW connection
ibmcloud tg connection <TGW_ID> <CONN_ID> --output json | \
  jq '{name, prefix_filters_default, prefix_filters}'
```

### TGW Route Report Interpretation

```bash
# Get route report — full structure
ibmcloud tg route-report <TGW_ID> <REPORT_ID> --output json | jq '
  .connections[] | {
    name,
    type,
    active_bgp_routes: [.bgps[] | select(.is_used==true) | .prefix],
    inactive_bgp_routes: [.bgps[] | select(.is_used==false) | .prefix],
    connected_routes: [.[] | .prefix]
  }
'
```

Fields:
- `bgps[].is_used` — whether this BGP route is actively used for forwarding
- `bgps[].as_path` — BGP AS path (can indicate route origin)
- `bgps[].local_preference` — BGP local preference (higher = preferred within same AS)
- `routes[]` — connected (directly attached) routes

---

## Direct Link Routing Rules

### BGP Configuration
- IBM ASN is always `13884` for DL Connect / Dedicated
- Customer ASN (`bgp_asn`) must be different from IBM ASN
- BGP peering IPs: `bgp_ibm_cidr` (IBM side) and `bgp_cer_cidr` (customer/CE side)

### Route Advertisement
- Customer advertises on-prem prefixes to IBM via BGP → appears in DL route report `on_prem_routes`
- IBM Cloud advertises VPC CIDRs to customer via BGP → appears in DL route report `virtual_connection_routes`

### Default Export/Import Filters
- `default_export_route_filter` — what IBM advertises to customer by default (`permit` or `deny`)
- `default_import_route_filter` — what IBM accepts from customer by default (`permit` or `deny`)

```bash
ibmcloud dl gw <DL_ID> --output json | \
  jq '{bgp_status, default_export_route_filter, default_import_route_filter, bgp_asn, bgp_ibm_asn}'
```

---

## VPN Routing Rules

### Policy-Based vs Route-Based VPN
- **Policy-based**: Uses `local_cidrs` and `peer_cidrs` to match traffic. Static, no BGP.
- **Route-based**: Uses BGP to exchange routes. `peer_asn` and `local_asn` must differ.

### Tunnel Status
```bash
ibmcloud is vpn-gateway-connection <VPN_GW_ID> <CONN_ID> --output json | \
  jq '.tunnels[] | {status, local_gateway_ip, remote_gateway_ip}'
```

Both tunnels in an active-active VPN gateway configuration handle traffic. In active-standby, only one tunnel is active at a time.

---

## Conflict and Shadow Route Detection

### Duplicate Routes (same prefix, multiple sources)
- Winner is determined by precedence: custom route > local > TGW-BGP > DL-BGP > PGW
- Among custom routes of equal prefix: lower priority value wins
- ECMP: multiple custom routes with same prefix and same priority → all are used (load balanced)

### Overlapping Routes (one prefix contains another)
- **Within system-implicit table**: longest prefix match (most specific wins) — standard behavior
- **Custom route overlaps system route**: Custom route wins even if less specific (IBM Cloud specificity)
- **Exception**: If the custom route has action `delegate`, the more specific system route wins within the system-implicit table

### Detecting Issues
```bash
# Find all routes for a VPC routing table and sort by prefix length
ibmcloud is vpc-routing-table-routes <VPC_ID> <RT_ID> --output json | \
  jq '[.[] | {destination, action, next_hop, priority, zone: .zone.name}] | sort_by(.destination)'

# Find routes that might shadow local subnet routes
ibmcloud is subnets --output json | jq '[.[] | select(.vpc.id=="<VPC_ID>") | .ipv4_cidr_block]'
```

---

## Power VS Routing Constraints

- Power VS workspaces have **no user-configurable routing tables**
- All non-local traffic is automatically routed to the attached TGW connection
- Local traffic (within the same Power VS network) is delivered locally
- Internet access from Power VS requires a transit VPC with VNF and PGW (Flow 9)
- Power VS-to-Power VS (Flow 8) uses the TGW as the transit, no intermediate VPC needed

---

## Address prefixes vs subnet CIDRs

See `SKILL.md`, "Subnet vs. address prefix confusion", and Step 4. Transit gateway routing uses address prefixes.

---


## Routing considerations for IANA-registered IP assignments

IBM Cloud VPC supports the use of RFC-1918 assigned addresses privately as VPC subnets. The following use cases require additional route configurations to designate the Internet Assigned Numbers Authority (IANA) assigned ranges for use in a VPC when a floating IP or a public gateway is attached to a resource within the VPC.

- Use case 1: VPC is connected to your Enterprise with IBM Cloud Direct Link and requires communication with IANA-assigned networks on that Enterprise.
- Use case 2: VPC is connected to another VPC through IBM Cloud Transit Gateway and requires communication to IANA-assigned networks in the connected VPCs.
- Use case 3: VPC is connected to a classic infrastructure network by using BCR peering to announce IANA-assigned ranges to the classic network.

In these scenarios, each subnet in the VPC must have a routing table attached with routes designating the IANA-assigned ranges as targets for private routing, or all traffic to these publicly routable ranges is forwarded toward the public backbone, and not toward the intended private network destination. This applies to VPC subnets using RFC-1918 "and" IANA assigned prefixes. As with all custom route additions, the routing table must include a route for each Availability Zone (AZ) requiring connectivity.

Options include:

- If the VPC default (egress) routing table is attached to all VPC subnets, create a route for each IANA prefix or aggregate per zone in the VPC default table with the Delegate-VPC action. This defers to the VPC system routing table for forwarding action.
- If you use custom routing tables, create a route for each IANA prefix or aggregate per zone in each custom routing table with the Delegate-VPC action.

Using IANA ranges works only with custom routes having the Delegate-VPC action, not Delegate. Both custom route actions of Delegate-VPC and Delegate defer to the VPC system routing table. The only difference is that Delegate uses any floating IP or public gateway when forwarding traffic to IANA destinations; Delegate-VPC does not, and assumes that IANA destinations are in the VPC (not the internet).

---

## VPC routing with RFC-1918 and non-RFC-1918 prefixes

Multiple routing tables can exist for each zone in your VPC. For egress traffic, when a packet leaves a subnet, the system evaluates its destination against the routing table in the subnet's zone to determine where to send the packet next. Each VPC has a default routing table that is attached to every subnet, unless the subnet was explicitly attached to a different one by the user.

A VPC custom route has four main components:

- The destination CIDR
- The next hop where the packet will route (when the action is Deliver)
- The zone
- Action

Any traffic that originates in the specified zone of the VPC and has a destination address within the specified destination CIDR routes to the next hop. If the destination address is within the destination CIDR for multiple VPC routes, the most specific route is used. If the VPC has two or more equally specific routes, the traffic is round-robin that is distributed between each route.

Each route has a destination property, which includes a prefix length (/24 in 10.2.0.0/24). The number of unique prefix lengths that are supported per custom routing table is 14. Multiple routes with the same prefix count as only one unique prefix.

VPC address prefixes are not restricted to RFC-1918 addresses. You must configure VPCs that use both non-RFC-1918 addresses and have public connectivity (floating IP addresses or public gateways) by using a custom route that contains the Delegate-VPC action. You must specify this action for destination CIDRs that are non-RFC-1918 compliant and also outside of the VPC, such as for destinations that are reachable through Direct Link or Transit Gateway. 

The Delegate-VPC action is required if both are true:

- The VPC uses non-RFC-1918 addresses
- The VPC has public connectivity

The Delegate-VPC action is NOT required if:

- The VPC uses only RFC-1918 addresses
- The VPC has no public connectivity

---
