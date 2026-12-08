---
name: ibmcloud-vpc-network-troubleshooting
description: >
  Use when user can't reach an IP address, VPN connectivity fails, transit gateway
  routing is broken, or CIDR overlaps are suspected. Also use for routing tables and
  custom routes, ingress routing, network ACLs, Direct Link BGP, VPN tunnels and
  Power VS connectivity. Keyword triggers: "can't reach", "can't ping", "unreachable",
  "no connectivity", "TGW", "transit gateway", "CIDR overlap", "security group
  blocking", "connection refused", "timeout", "routing table", "custom route",
  "ingress routing", "ACL", "Direct Link", "BGP", "VPN tunnel", "Power VS".
---

# IBM Cloud VPC Network Troubleshooting

Systematic diagnostic workflow for IBM Cloud VPC connectivity issues. Follow the
numbered steps in order — each step eliminates a category of problems before moving
to the next.

## Reference files

Read a file when the step points to it. Do not read them all up front.

| File | Read it when |
|------|--------------|
| `references/routing-rules.md` | A route, routing table, TGW, Direct Link or VPN rule decides the answer. Covers precedence, actions, ECMP, ingress tables and limits. |
| `references/failure-patterns.md` | The step-by-step flow finds nothing, or the symptom matches one of 8 known patterns (custom drop route, prefix filter, ingress loop, BGP down, VPN down, Power VS, ACL, ECMP). |
| `references/flow-types.md` | You know the source and the destination (for example Power VS to on-premises) and need the path, the data to collect and the failure modes. |
| `references/test-questions.md` | You are testing this skill. |
| `check-references.sh` | You edit the reference files. It fails on commands or `jq` shapes that do not match `ibmcloud is` 17.1.0. |

Output shape: `ibmcloud is`, `tg` and `dl` list commands return a bare JSON array. Use `.[]`, not `.routes[]`.

## 1. Diagnostic Flowchart — "I can't reach \<IP\>"

### Step 1: Find the target resource

The most common mistake is targeting the wrong resource group. Always search across
all resource groups.

```bash
# Find which VSI owns the IP (search ALL resource groups)
ibmcloud is instances --all-resource-groups --output json \
  | jq -r '.[] | select(.network_interfaces[].primary_ip.address == "<IP>") | {name, id, status, vpc: .vpc.name, zone: .zone.name, resource_group: .resource_group.name}'

# If no result, check if it's a subnet address
ibmcloud is subnets --all-resource-groups --output json \
  | jq -r '.[] | select(.ipv4_cidr_block | split("/")[0] as $net | "<IP>" | startswith($net | split(".")[0:3] | join("."))) | {name, id, ipv4_cidr_block, vpc: .vpc.name}'

# List all instances with their IPs for manual inspection
ibmcloud is instances --all-resource-groups --output json \
  | jq -r '.[] | "\(.name)\t\(.status)\t\(.network_interfaces[0].primary_ip.address)\t\(.vpc.name)\t\(.resource_group.name)"'
```

**What to look for:** If the instance isn't found, you may be in the wrong region
(`ibmcloud target`) or the IP is on classic infrastructure.

**Fix:** `ibmcloud target -r <region> -g <resource-group>`

### Step 2: Check resource status

```bash
# Is the instance running? (VSI)
ibmcloud is instance <instance-name-or-id> --output json | jq '{status, lifecycle_state}'

# Is the bare metal server running?
ibmcloud is bare-metal-server <bm-name-or-id> --output json | jq '{status, lifecycle_state}'

# Check the instance's network interface
ibmcloud is instance <instance-name-or-id> --output json \
  | jq '.network_interfaces[] | {name, primary_ip, subnet: .subnet.name, security_groups: [.security_groups[].name]}'
```

**What to look for:** Status must be `running`. If `stopped` or `starting`, that's
your problem.

**Fix:** `ibmcloud is instance-start <instance-id>` or `ibmcloud is bare-metal-server-start <bm-id>`

**Bare metal note:** If the IP isn't found via `ibmcloud is instances`, check
`ibmcloud is bare-metal-servers` — BM servers are a separate resource type.

### Step 3: Check Transit Gateway connectivity

If source and target are in different VPCs (or classic-to-VPC), they need a transit
gateway connection.

```bash
# List all transit gateways
ibmcloud tg gateways --output json | jq -r '.[] | "\(.name)\t\(.id)\t\(.status)"'

# List connections on a specific TGW
ibmcloud tg connections <tgw-id> --output json \
  | jq -r '.[] | "\(.name)\t\(.network_type)\t\(.status)\t\(.network_id // .network_account_id // "n/a")"'

# Find which TGW connects a specific VPC (search all TGWs)
for tgw_id in $(ibmcloud tg gateways --output json | jq -r '.[].id'); do
  match=$(ibmcloud tg connections "$tgw_id" --output json 2>/dev/null \
    | jq -r --arg vpc "<vpc-name>" '.[] | select(.name == $vpc) | .id // empty')
  if [[ -n "$match" ]]; then
    echo "VPC '<vpc-name>' connected to TGW: $tgw_id (connection: $match)"
    ibmcloud tg connections "$tgw_id" --output json | jq '.[] | select(.name == "<vpc-name>")'
    break
  fi
done
```

**What to look for:**
- Both VPCs must be connected to the **same** TGW
- Connection status must be `attached` (not `pending` or `failed`)
- New connections take ~30 seconds to transition from `pending` to `attached`

**Fix — add missing connection:**
```bash
# Pipe "y" to handle the interactive confirmation prompt
echo "y" | ibmcloud tg connection-create <tgw-id> \
  --name <vpc-name> \
  --network-type vpc \
  --network-id <vpc-crn>
```

### Step 4: Check for CIDR overlaps

Default VPC address prefixes (10.243.x.x/18 in Dallas, similar in other regions)
silently break transit gateway routing when multiple VPCs have them.

```bash
# List address prefixes for a VPC
ibmcloud is vpc-address-prefixes <vpc-id> --output json \
  | jq -r '.[] | "\(.name)\t\(.cidr)\t\(.is_default)"'

# Compare prefixes across two VPCs
echo "=== VPC 1 ===" && ibmcloud is vpc-address-prefixes <vpc1-id> --output json | jq -r '.[].cidr'
echo "=== VPC 2 ===" && ibmcloud is vpc-address-prefixes <vpc2-id> --output json | jq -r '.[].cidr'

# Run the bundled CIDR overlap detection script
python3 ~/.claude/skills/ibmcloud-vpc-network-troubleshooting/cidr-overlap.py
```

**What to look for:** Two VPCs on the same TGW with overlapping CIDRs — especially
the auto-generated defaults like `10.243.0.0/18`.

**Fix — delete unused default prefixes:**
```bash
# Delete ALL default address prefixes from a VPC
while IFS= read -r prefix_id; do
  [[ -z "$prefix_id" ]] && continue
  ibmcloud is vpc-address-prefix-delete <vpc-id> "$prefix_id" -f 2>/dev/null || true
done < <(ibmcloud is vpc-address-prefixes <vpc-id> --output json \
  | jq -r '.[] | select(.is_default == true) | .id')
```

**Prevention:** Always delete default address prefixes immediately after VPC creation
and create only the prefix you need:

```bash
ibmcloud is vpc-address-prefix-create <name> <vpc-id> <zone> <cidr> --is-default true
```

### Step 4b: Check routing tables and routes

A custom route can send traffic away even when the TGW and CIDRs are correct. IBM
checks the custom routing table first and uses the system routes only when no custom
route matches, so a broad custom route (such as `10.0.0.0/8 drop`) also catches traffic
inside the VPC.

```bash
# Which routing table does the source subnet use, and which zone is it in?
ibmcloud is subnet <subnet-id> --output json | jq '{routing_table: .routing_table.name, zone: .zone.name, ipv4_cidr_block}'

# List its routes (empty list = no custom routes)
ibmcloud is vpc-routing-table-routes <vpc-id> <routing-table-id> --output json \
  | jq '.[] | {name, destination, action, next_hop, priority, zone: .zone.name}'

# Routing tables that also act on traffic arriving from a TGW or Direct Link
ibmcloud is vpc-routing-tables <vpc-id> --output json \
  | jq '.[] | select(.route_transit_gateway_ingress or .route_direct_link_ingress) | {id, name}'
```

**What to look for:** a `drop` route, a broad `deliver` route, or a route scoped to a
different zone that matches the destination. In an ingress table, the next hop must be in
the same zone as the route.

**Next:** `references/routing-rules.md` for the precedence rules and
`references/failure-patterns.md`, patterns 1, 3 and 8.

### Step 5: Validate security group rules

```bash
# List all rules on the instance's security group
ibmcloud is security-group <sg-name-or-id> --output json \
  | jq '.rules[] | {direction, protocol, remote: (.remote.cidr_block // .remote.address // .remote.security_group.name // "any"), port_min, port_max}'

# Check if a specific source CIDR is allowed
ibmcloud is security-group <sg-name-or-id> --output json \
  | jq --arg cidr "<source-cidr>" '.rules[] | select(.direction == "inbound") | select(.remote.cidr_block // "" | startswith($cidr | split("/")[0] | split(".")[0:2] | join(".")))'
```

**What to look for:**
- Inbound rule must match the **source** CIDR, not the destination
- VPN client source IPs vary — use broad CIDR like `10.0.0.0/8` not a specific /22
- Missing protocol-specific rules (ICMP for ping, TCP 3389 for RDP, TCP 22 for SSH)
- Remember: SG rules are stateful — you only need inbound OR outbound, not both

**Fix — add broad inbound rule:**
```bash
ibmcloud is security-group-rule-add <sg-id> inbound all --remote "10.0.0.0/8" --output json
```

### Step 5b: Check network ACLs

Network ACLs are stateless and sit on the subnet. Security groups can be correct and an
ACL can still block the flow, because a return packet needs its own rule.

```bash
ibmcloud is subnet <subnet-id> --output json | jq '.network_acl | {id, name}'
ibmcloud is network-acl-rules <acl-id> --output json \
  | jq '[.[] | {name, direction, action, source, destination, protocol, before: .before.name}]'
```

**What to look for:** check four rules for a TCP flow: source ACL outbound, destination
ACL inbound, destination ACL outbound (return) and source ACL inbound (return). The first
matching rule wins. See `references/failure-patterns.md`, pattern 7.

### Step 6: Check OS-level firewall

Even if VPC networking is correct, the guest OS may block traffic.

**Windows — ICMP (ping) is disabled by default:**
```powershell
# Enable ICMP echo (ping)
netsh advfirewall firewall add rule name="ICMP Allow" protocol=icmpv4 dir=in action=allow

# Or via PowerShell
Enable-NetFirewallRule -DisplayName "File and Printer Sharing (Echo Request - ICMPv4-In)"

# Check if RDP firewall rules are enabled
Get-NetFirewallRule -DisplayGroup 'Remote Desktop' | Select Name, Enabled

# Enable RDP firewall rules
Enable-NetFirewallRule -DisplayGroup 'Remote Desktop'
```

**Windows — WinRM:**
```powershell
# Both service AND client need AllowUnencrypted for cross-machine WinRM
winrm set winrm/config/service '@{AllowUnencrypted="true"}'
winrm set winrm/config/client '@{AllowUnencrypted="true"}'
```

### Step 7: Client-side checks

```bash
# Is VPN connected? (check for VPN interface with VPC subnet route)
ifconfig | grep -A 2 utun
netstat -rn | grep 10.10

# Test TCP connectivity to specific port
nc -zv <IP> 3389   # RDP
nc -zv <IP> 22     # SSH
nc -zv <IP> 5985   # WinRM HTTP

# Test ICMP
ping -c 3 <IP>
```

**What to look for:** If `nc` connects but the application doesn't work, the problem
is application-level (service not running, wrong credentials). If `nc` times out,
the problem is network-level (SG, TGW, firewall).

---

## 2. Quick Reference — Diagnostic CLI Commands

| What | Command |
|------|---------|
| List all VSIs (all RGs) | `ibmcloud is instances --all-resource-groups --output json \| jq -r '.[] \| "\(.name)\t\(.status)\t\(.network_interfaces[0].primary_ip.address)\t\(.vpc.name)"'` |
| List subnets | `ibmcloud is subnets --all-resource-groups --output json \| jq -r '.[] \| "\(.name)\t\(.ipv4_cidr_block)\t\(.vpc.name)"'` |
| List address prefixes | `ibmcloud is vpc-address-prefixes <vpc-id> --output json \| jq -r '.[] \| "\(.name)\t\(.cidr)\t\(.is_default)"'` |
| List all TGWs | `ibmcloud tg gateways --output json \| jq -r '.[] \| "\(.name)\t\(.id)\t\(.status)"'` |
| List TGW connections | `ibmcloud tg connections <tgw-id> --output json \| jq -r '.[] \| "\(.name)\t\(.network_type)\t\(.status)"'` |
| List SG rules | `ibmcloud is security-group <sg> --output json \| jq '.rules[]'` |
| Check current target | `ibmcloud target` |
| List classic subnets | `ibmcloud sl subnet list --output json` |
| Instance details | `ibmcloud is instance <name> --output json` |
| VPC details | `ibmcloud is vpc <name> --output json` |

---

## 3. CIDR Overlap Detection

### Using the bundled script

```bash
python3 ~/.claude/skills/ibmcloud-vpc-network-troubleshooting/cidr-overlap.py
```

**What it checks:**
1. Enumerates all transit gateways and their connections
2. For each VPC connection: gathers subnets and address prefixes
3. For classic infrastructure connections: gathers classic subnets
4. Tests all CIDR pairs using `ipaddress.ip_network().overlaps()`
5. Reports overlaps with severity levels

**Severity levels:**
- **CRITICAL** — Both networks are on the same TGW. Routing is broken NOW.
- **WARNING** — Networks would conflict if connected to the same TGW in the future.

### Manual check (two VPCs)

```bash
# Quick visual comparison
diff <(ibmcloud is vpc-address-prefixes <vpc1> --output json | jq -r '.[].cidr' | sort) \
     <(ibmcloud is vpc-address-prefixes <vpc2> --output json | jq -r '.[].cidr' | sort)
```

### Prevention

Delete default address prefixes immediately after VPC creation. Provision scripts
should include this cleanup as a standard step:

```bash
# After VPC creation — delete all default prefixes
while IFS= read -r default_prefix_id; do
    [[ -z "$default_prefix_id" ]] && continue
    ibmcloud is vpc-address-prefix-delete "$VPC_ID" "$default_prefix_id" -f 2>/dev/null || true
done < <(ibmcloud is vpc-address-prefixes "$VPC_ID" --output json 2>/dev/null \
    | jq -r '.[].id' 2>/dev/null)

# Create only the prefix you need
ibmcloud is vpc-address-prefix-create "${PREFIX}-prefix" "$VPC_ID" "$ZONE" "10.10.0.0/24" --is-default true
```

---

## 4. Common Mistakes

### Wrong resource group targeting

**Symptom:** `ibmcloud is instances` returns empty or doesn't show the expected VSI.

**Cause:** CLI targets a default resource group; your resources are in a different one.

**Fix:** Use `--all-resource-groups` flag, or `ibmcloud target -g <group-name>`.

### Missing TGW connection

**Symptom:** Can reach VPN but not resources in a specific VPC. Other VPCs work fine.

**Cause:** The VPC was never connected to the transit gateway, or the connection was
deleted during teardown of a different environment.

**Diagnosis:** Check if the VPC appears in any TGW's connection list (see Step 3).

### Default address prefix overlaps

**Symptom:** TGW shows both VPCs as `attached` but traffic doesn't flow between them.

**Cause:** Both VPCs have auto-generated default prefixes in the same zone
(e.g., `10.243.0.0/18` in `us-south-1`). TGW can't route overlapping CIDRs.

**Key insight:** IBM Cloud creates default address prefixes (one per zone) when you
create a VPC. These use shared ranges like `10.243.0.0/18`. If two VPCs on the same
TGW both have these defaults, routing silently fails — no error, just dropped packets.

### Narrow VPN CIDR in security group rules

**Symptom:** Sometimes can connect, sometimes can't. Works from one machine but not
another.

**Cause:** SG rule uses specific VPN CIDR (e.g., `10.234.0.0/22`) but VPN client
source IP varies across sessions or users.

**Fix:** Use `10.0.0.0/8` for the inbound remote CIDR to cover all RFC 1918 space.

### Windows ICMP disabled by default

**Symptom:** `nc -zv <IP> 3389` succeeds but `ping <IP>` fails.

**Cause:** Windows Firewall blocks ICMP by default. This is normal — it doesn't mean
the network is broken.

**Fix:** Enable ICMP on the Windows host (see Step 6), or just test with `nc` instead.

### Bare metal: pingable but can't login (ports open, auth fails)

**Symptom:** BM is pingable, WinRM/SSH ports are open, but SSH/WinRM authentication
fails. VNC console shows Windows at login screen.

**Cause:** Cloudbase-Init user-data never ran because:
1. BM has **no ConfigDrive partition** — Cloudbase-Init only had `ConfigDriveService`
   configured, so it couldn't find metadata
2. `--metadata-service true` was not set on `bare-metal-server-create`, so the HTTP
   metadata endpoint (169.254.169.254) was unavailable
3. Without user-data execution: admin password not set, SSH not configured, RDP not
   configured

**Fix (in image build):**
- Add `HttpService` as fallback metadata service in Cloudbase-Init configs:
  `metadata_services=...ConfigDriveService,...HttpService`
- Set a temp admin password in Sysprep oobeSystem `<UserAccounts>` (overwritten by user-data)
- Bake `LocalAccountTokenFilterPolicy=1` into the image for remote WinRM
- Bake WinRM auto-start + AllowUnencrypted into the image

**Fix (in provision script):**
- Add `--metadata-service true` to `bare-metal-server-create`

### Stale CLI session

**Symptom:** Commands fail with authentication errors or return unexpected results.

**Fix:**
```bash
ibmcloud login --sso   # Re-authenticate
ibmcloud target         # Verify region + resource group
```

### Subnet vs. address prefix confusion

- **Address prefix**: Defines the IP range the VPC *can* use. Like reserving a block.
- **Subnet**: Actually allocates IPs from a prefix for instances.
- Deleting a prefix doesn't delete the subnet (and vice versa).
- TGW routing uses address prefixes, not subnets.
- If you delete a prefix but leave the subnet, the TGW won't advertise routes for
  that subnet's CIDR.

---

## 5. Transit Gateway Reference

### Connection lifecycle

```
connection-create → pending (~5s) → attached (~30s total)
```

Always verify status after creating:
```bash
ibmcloud tg connection <tgw-id> <conn-id> --output json | jq '.status'
```

### The `echo "y"` pipe trick

`ibmcloud tg connection-create` has an interactive confirmation prompt. Pipe `echo "y"`
to bypass it in scripts:

```bash
echo "y" | ibmcloud tg connection-create <tgw-id> \
  --name <vpc-name> \
  --network-type vpc \
  --network-id <vpc-crn>
```

### Naming convention

Name TGW connections after the VPC they connect. This makes it easy to find connections
by VPC name when troubleshooting:

```bash
# Find connection by VPC name (loops all TGWs)
for tgw_id in $(ibmcloud tg gateways --output json | jq -r '.[].id'); do
  conn=$(ibmcloud tg connections "$tgw_id" --output json 2>/dev/null \
    | jq -r --arg n "<vpc-name>" '.[] | select(.name == $n) | .id // empty')
  [[ -n "$conn" ]] && echo "Found on TGW $tgw_id: $conn" && break
done
```

### Teardown ordering

When destroying infrastructure with TGW connections:

1. Delete TGW connection first (`ibmcloud tg connection-delete <tgw-id> <conn-id> -f`)
2. Wait ~10 seconds for connection state to clear
3. Delete address prefixes (`ibmcloud is vpc-address-prefix-delete <vpc-id> <prefix-id> -f`)
4. Delete subnets (must wait for all VSIs in subnet to be deleted first)
5. Delete VPC last

Reversing this order causes dependency errors.
