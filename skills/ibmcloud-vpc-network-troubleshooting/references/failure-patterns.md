# IBM Cloud VPC Network Flow — Troubleshooting Reference

> Adapted from `IAAS-Solutions/skills-vpc-net` (ibm-vpc-net-ops-skill). Commands and `jq`
> shapes were checked against `ibmcloud is` 17.1.0 on 2026-10-06: list commands return bare
> arrays (`.[]`), not wrapped objects. Routing behaviour is the source's, cross-checked
> against IBM's "About routing tables and routes" for: custom table checked first, 14 unique
> prefix lengths per table, ECMP on equal prefix and priority, and the ingress next hop in
> the same zone. A route report must be created first (`ibmcloud tg route-report-create`,
> then `tg route-reports`); its JSON shape has not been checked here.

Decision trees, diagnostic patterns, and CLI-based remediation for common network failures.

---

## Diagnostic Decision Tree

```
Traffic not reaching destination?
│
├─ Is the destination in the same VPC?
│   ├─ YES → Check custom routing table for DROP or OVERRIDE routes
│   │          Check ACL rules (stateless — both directions)
│   │          Check Security Group rules at destination
│   └─ NO  → Is there a TGW connection between source and destination?
│               ├─ NO  → Add TGW connection
│               └─ YES → Check TGW route report
│                          Is destination prefix in report with is_used=true?
│                          ├─ NO  → Check prefix filters and TGW connection status
│                          └─ YES → Check VPC ingress routing table at destination
│                                   Check ACL/SG at destination
│
├─ Is source a Power VS workspace?
│   └─ Check TGW connection for workspace exists and is "attached"
│      Check destination VPC ingress routing table
│      For on-prem: check hub VPC VNF/NLB intermediate hop (Flow 7)
│
└─ Is destination on-premises?
    └─ Check DL BGP status (must be "established")
       Check DL route report: on-prem prefix in on_prem_routes?
       Check TGW DL connection exists
       Check source subnet has path to TGW (no custom DROP route)
```

---

## Pattern 1: Traffic Dropped by Custom Route

**Symptom**: Connectivity fails between subnets that should be able to communicate directly in the same VPC, or reachability to TGW-connected networks is broken.

**Diagnosis**:
```bash
# List all custom routes on source subnet's routing table
SUBNET_ID="<subnet-id>"
VPC_ID=$(ibmcloud is subnet $SUBNET_ID --output json | jq -r '.vpc.id')
RT_ID=$(ibmcloud is subnet $SUBNET_ID --output json | jq -r '.routing_table.id')

ibmcloud is vpc-routing-table-routes $VPC_ID $RT_ID --output json | \
  jq '.[] | {name, destination, action, next_hop}'

# Check for broad custom routes that might override system routes
ibmcloud is vpc-routing-table-routes $VPC_ID $RT_ID --output json | \
  jq '.[] | select(.action=="drop")'
```

**Root cause**: A custom route with action `drop` or a broad custom route (e.g., `0.0.0.0/0 → drop` or `10.0.0.0/8 → ip`) overrides the system-implicit local subnet route.

**Fix**:
```bash
# Delete the offending route
ibmcloud is vpc-routing-table-route-delete $VPC_ID $RT_ID $ROUTE_ID

# Or add a more specific delegate route to restore system-implicit behavior for that prefix
ibmcloud is vpc-routing-table-route-create $VPC_ID $RT_ID \
  --destination 10.20.1.0/24 --action delegate --zone us-south-1
```

---

## Pattern 2: TGW Prefix Filter Blocking Traffic

**Symptom**: Traffic to a remote VPC, Power VS workspace, or on-premises is unreachable despite TGW connections existing.

**Diagnosis**:
```bash
TGW_ID="<tgw-id>"
CONN_ID="<connection-id>"

# Check prefix filter configuration
ibmcloud tg connection $TGW_ID $CONN_ID --output json | \
  jq '{name, status, prefix_filters_default, prefix_filters}'

# Look for DENY filters that might block the destination
ibmcloud tg connection $TGW_ID $CONN_ID --output json | \
  jq '.prefix_filters[] | select(.action=="deny")'
```

**Root cause**: 
- `prefix_filters_default: "deny"` with no explicit `permit` for the target prefix
- Explicit `deny` prefix filter matching the target CIDR

**Fix**:
```bash
# Add a permit prefix filter
ibmcloud tg prefix-filter-create $TGW_ID $CONN_ID \
  --action permit --prefix 10.1.0.0/16

# Or change default to permit
ibmcloud tg connection-update $TGW_ID $CONN_ID --default-prefix-filter permit
```

---

## Pattern 3: Missing or Misconfigured Ingress Routing Table

**Symptom**: Traffic from TGW (Power VS, remote VPC, or on-premises via DL) enters a VPC but is not forwarded correctly — either dropped or sent to wrong next hop.

**Diagnosis**:
```bash
VPC_ID="<vpc-id>"

# Find ingress routing tables
ibmcloud is vpc-routing-tables $VPC_ID --output json | \
  jq '.[] | select(.route_transit_gateway_ingress==true or .route_direct_link_ingress==true) | {id, name, route_transit_gateway_ingress, route_direct_link_ingress}'

# List routes in ingress RT
ibmcloud is vpc-routing-table-routes $VPC_ID $INGRESS_RT_ID --output json | \
  jq '.[] | {name, destination, action, next_hop, zone: .zone.name}'

# Check for routing loop: does the system route for the destination point back to TGW?
# If ingress RT delegates to system-implicit, and system-implicit routes back to TGW = LOOP
ibmcloud is vpc-routing-table-routes $VPC_ID $INGRESS_RT_ID --output json | \
  jq '.[] | select(.action=="delegate" or .action=="delegate_vpc")'
```

**Root cause: Routing loop**
- Ingress RT delegates destination to system-implicit table
- System-implicit table's TGW route for that CIDR routes traffic back to TGW
- Traffic loops: TGW → VPC ingress → delegate → system TGW route → TGW → ...

**Fix**: Add explicit route in ingress RT pointing to VNF/NLB instead of delegating:
```bash
ibmcloud is vpc-routing-table-route-create $VPC_ID $INGRESS_RT_ID \
  --destination 10.50.0.0/16 \
  --action deliver \
  --next-hop <VNF_IP> \
  --zone us-south-1
```

**Root cause: Cross-zone next hop**
- Ingress RT route zone = `us-south-1` but next hop VNF is in `us-south-2`
- Return traffic uses zone-local ingress route → asymmetric routing

**Fix**: Deploy VNF in same zone as ingress RT route, or create per-zone routes each pointing to zone-local VNF:
```bash
# Create zone-specific routes, each with same-zone VNF as next hop
ibmcloud is vpc-routing-table-route-create $VPC_ID $INGRESS_RT_ID \
  --destination 10.50.0.0/16 --action deliver --next-hop 10.10.1.4 --zone us-south-1

ibmcloud is vpc-routing-table-route-create $VPC_ID $INGRESS_RT_ID \
  --destination 10.50.0.0/16 --action deliver --next-hop 10.10.2.4 --zone us-south-2
```

---

## Pattern 4: Direct Link BGP Not Established

**Symptom**: On-premises connectivity completely down. DL exists but no routes exchanged.

**Diagnosis**:
```bash
DL_ID="<dl-id>"

ibmcloud dl gw $DL_ID --output json | \
  jq '{name, bgp_status, operational_status, bgp_cer_cidr, bgp_ibm_cidr, bgp_asn, bgp_ibm_asn}'
```

**Status interpretation**:
- `bgp_status: "established"` + `operational_status: "provisioned"` → fully operational
- `bgp_status: "idle"` or `"active"` → BGP session not established (check CE router config)
- `operational_status: "create_pending"` → DL circuit provisioning in progress (can take days for Dedicated)
- `operational_status: "delete_pending"` → being deleted

**Fix (configuration-side)**:
```bash
# Update BGP ASN if misconfigured
ibmcloud dl gateway-update $DL_ID --bgp-asn <NEW_ASN>

# Update BGP peer IPs if CE router using different addresses
ibmcloud dl gateway-update $DL_ID --bgp-cer-cidr 169.254.0.2/30
```

Customer-side BGP configuration is outside IBM's control — provide the customer with:
- IBM BGP IP: `bgp_ibm_cidr` network address
- IBM BGP ASN: `bgp_ibm_asn`
- Required routes to advertise: the on-premises prefixes the customer wants IBM to know about

---

## Pattern 5: VPN Tunnel Down

**Symptom**: VPN-connected on-premises site is unreachable. Tunnel was working before.

**Diagnosis**:
```bash
VPN_GW_ID="<vpn-gw-id>"
CONN_ID="<conn-id>"

# Overall connection status
ibmcloud is vpn-gateway-connection $VPN_GW_ID $CONN_ID --output json | \
  jq '{status, peer_address, establish_mode, dead_peer_detection}'

# Individual tunnel status
ibmcloud is vpn-gateway-connection $VPN_GW_ID $CONN_ID --output json | \
  jq '.tunnels[] | {status, local_gateway_ip, remote_gateway_ip, zone}'

# Status reasons if connection is down
ibmcloud is vpn-gateway-connection $VPN_GW_ID $CONN_ID --output json | \
  jq '.status_reasons[] | {code, message}'
```

**Common causes**:
- Pre-shared key mismatch between IBM and customer VPN appliance
- IKE or IPsec policy mismatch (encryption algorithm, DH group, lifetime)
- DPD (Dead Peer Detection) timeout — remote peer not responding to keepalives
- Customer VPN appliance IP changed (update `peer_address`)

**Fix**:
```bash
# Update peer address if customer IP changed
ibmcloud is vpn-gateway-connection-update $VPN_GW_ID $CONN_ID \
  --peer-address <NEW_PEER_IP>

# Update PSK if key rotated
ibmcloud is vpn-gateway-connection-update $VPN_GW_ID $CONN_ID \
  --psk <NEW_PSK>
```

---

## Pattern 6: Power VS Workspace Not Reachable

**Symptom**: Cannot reach Power VS instances from VPC or on-premises.

**Diagnosis**:
```bash
# List Power VS workspaces
ibmcloud resource service-instances --service-name power-iaas --output json | \
  jq '.[] | {name, guid, region_id, state}'

# Check TGW connection for this workspace
ibmcloud tg connections <TGW_ID> --output json | \
  jq '.[] | select(.network_type=="power_virtual_server") | {name, status, network_id}'

# Set Power VS target and list networks
CRN="<workspace-crn>"
ibmcloud pi workspace target $CRN
ibmcloud pi subnet list --output json   # shape not checked here
```

**Common causes**:
- TGW connection to workspace is `pending` or not `attached`
- Power VS network CIDR conflicts with another TGW connection (BGP route shadowed)
- Power VS network is private type but workspace not connected to TGW

**Fix**:
```bash
# If connection stuck in pending, may need to delete and recreate
ibmcloud tg connection-delete $TGW_ID $CONN_ID
ibmcloud tg connection-create $TGW_ID \
  --name pvs-connection \
  --network-type power_virtual_server \
  --network-id <WORKSPACE_CRN>
```

---

## Pattern 7: Security Group or ACL Blocking

**Symptom**: Routing path is correct (no route failures) but traffic is still blocked.

### ACL Diagnosis (stateless — check all 4 directions)
```bash
# Get ACL for source subnet
SRC_SUBNET_ID="<src-subnet-id>"
ibmcloud is subnet $SRC_SUBNET_ID --output json | jq '.network_acl'
ACL_ID="<acl-id>"

ibmcloud is network-acl-rules $ACL_ID --output json | \
  jq '[.[] | {name, direction, action, source, destination, protocol, before: .before.name}]'
```

For traffic from `SRC_IP:SRC_PORT` to `DST_IP:DST_PORT` (protocol TCP):
1. **Source subnet ACL, outbound**: must have rule permitting `src→dst` on TCP port `DST_PORT`
2. **Destination subnet ACL, inbound**: must have rule permitting `src→dst` on TCP port `DST_PORT`
3. **Destination subnet ACL, outbound**: must have rule permitting `dst→src` on TCP src port `DST_PORT` (return)
4. **Source subnet ACL, inbound**: must have rule permitting `dst→src` on TCP src port `DST_PORT` (return)

Rules are evaluated in list order; first match wins. The `before` field names the rule that follows. A new ACL has allow-all rules by default; a custom ACL usually ends with `deny all`.

### Security Group Diagnosis (stateful)
```bash
# Find security groups attached to target instance NIC
INSTANCE_ID="<instance-id>"
ibmcloud is instance $INSTANCE_ID --output json | \
  jq '.network_interfaces[] | {name, primary_ip, security_groups: [.security_groups[] | .name]}'

# Get SG rules
ibmcloud is security-group-rules $SG_ID --output json | \
  jq '.[] | {direction, protocol, remote, port_min, port_max}'   # port_* only on tcp/udp rules
```

SGs are stateful — only need to check:
- **Inbound rule** at destination: allows traffic from source IP/CIDR on correct protocol/port
- **Outbound rule** at source (if source is also an instance with SG): allows traffic to destination

**Fix examples**:
```bash
# Add ACL rule to permit TCP 443 inbound
ibmcloud is network-acl-rule-add $ACL_ID allow inbound tcp 10.0.0.0/8 10.20.1.0/24 \
  --destination-port-min 443 --destination-port-max 443 \
  --before-rule <RULE_ID_OR_NAME_OF_DENY_ALL>

# Add SG rule to permit inbound TCP 443
ibmcloud is security-group-rule-add $SG_ID inbound tcp \
  --port-min 443 --port-max 443 --remote 10.0.0.0/8
```

---

## Pattern 8: ECMP and Asymmetric Routing

**Symptom**: Intermittent connectivity — some flows work, some don't. Stateful connections (TCP) break.

**Diagnosis**:
```bash
# Find ECMP routes (same destination, same priority)
ibmcloud is vpc-routing-table-routes $VPC_ID $RT_ID --output json | \
  jq '[.[] | {destination, priority, next_hop}] | group_by(.destination) | 
      .[] | select(length > 1)'
```

**Root cause**: ECMP distributes flows across multiple next hops. If the return path uses a different next hop than the forward path (asymmetric), stateful firewalls or connection tracking drop the return packets.

**Fix options**:
1. Use route-mode NLB as the ECMP next hop — NLB provides symmetric flow hashing
2. Ensure all VNF instances in ECMP group share connection state (cluster mode)
3. Remove ECMP by assigning different priorities to the routes

---

## Useful Debugging One-Liners

```bash
# Find which routing table a subnet is using
ibmcloud is subnet <SUBNET_ID> --output json | jq '{routing_table, vpc, zone, ipv4_cidr_block}'

# Find all routes matching a given destination CIDR
ibmcloud is vpc-routing-table-routes <VPC_ID> <RT_ID> --output json | \
  jq --arg dest "10.1.2.3" \
     '.[] | select(.destination | . as $cidr | ($dest | split(".") | map(tonumber)) | . as $ip |
      ($cidr | split("/") | .[1] | tonumber) as $prefix | true)'

# List all TGW connections across all TGWs
ibmcloud tg gateways --output json | jq -r '.[].id' | \
  while read TGW_ID; do
    echo "=== TGW: $TGW_ID ===";
    ibmcloud tg connections $TGW_ID --output json | \
      jq '.[] | {name, network_type, status}';
  done

# Check all DL BGP statuses
ibmcloud dl gws --output json | \
  jq '.[] | {name, bgp_status, operational_status, location_name}'

# Find subnets with no public gateway (can't reach internet without custom route)
ibmcloud is subnets --output json | \
  jq '.[] | select(.public_gateway==null) | {name, ipv4_cidr_block, vpc: .vpc.name, zone: .zone.name}'

# Find routing tables with route_transit_gateway_ingress=true
for VPC_ID in $(ibmcloud is vpcs --output json | jq -r '.[] | .id'); do
  ibmcloud is vpc-routing-tables $VPC_ID --output json | \
    jq --arg vpc "$VPC_ID" '.[] | select(.route_transit_gateway_ingress==true) |
    {vpc: $vpc, name, id, route_transit_gateway_ingress}';
done

# Summarize TGW route report
ibmcloud tg route-report <TGW_ID> <REPORT_ID> --output json | jq '
  {
    created_at,
    connections: [.connections[] | {
      name,
      type,
      bgp_routes: [.bgps[] | select(.is_used==true) | .prefix] | length,
      connected_routes: [.[] | .prefix] | length
    }]
  }
'
```
