# Networking and routing

Traps in VPC routing tables, ingress routing, advertisement and internet access. For a live "I cannot reach X" fault, use `ibmcloud-vpc-network-troubleshooting` first (route precedence, ECMP, ingress tables, default address prefix overlap are there).

Labels: **tested** = run in the lab, **cited** = an IBM page or the IBM CLI help, **reported** = not re-tested. Short forms: `docs:` = `https://cloud.ibm.com/docs/`.

## Routes that look fine and do nothing

### N1. A stable route can point at nothing. [reported]
- Looks right: `route-create` succeeds and the route shows `lifecycle_state: stable`.
- Actually: the API does not check the next hop. A route to an address with no reserved IP or VNI behind it was accepted as `stable`. Packets are dropped.
- Do: before creating a route, confirm the next hop is a reserved IP or VNI that exists and is bound. After a VNI is detached, the route stays and keeps dropping.
- Not re-tested for this skill.

### N2. `--advertise true` can advertise to nothing. [reported]
- Looks right: the route reports `advertise: true`.
- Actually: the flag means "advertise to the places this routing table advertises to". The default table had `advertise_routes_to: []`, so the route goes nowhere and no error appears.
- Do: read `advertise_routes_to` on the table (`ibmcloud is vpc-routing-tables VPC --output json | jq '.[] | {name, advertise_routes_to}'`). Then check the Transit Gateway route report for the prefix. A route whose next hop is not real also did not appear in the report.
- CLI help text for `--advertise` is cited from the same run.

### N3. Route priority is not a standby. [reported]
- Looks right: priority 1 to FW1, priority 2 to FW2 for the same destination.
- Actually: lower number wins, always. The priority-2 route is never used while the priority-1 route exists, even if its next hop is dead. Equal priority gives ECMP, at most two routes per zone. VPC does not check next-hop health.
- Do: for failover, move the route with a watchdog or the vendor's connector (FortiGate does this, see `firewalls-fortigate.md`). Priority works as primary and backup only for routes advertised to Transit Gateway or Direct Link.
- The `ibmcloud-vpc-network-troubleshooting` skill states the lower-wins rule but not the no-standby consequence.

### N4. Routes and next-hop VNIs are zone-scoped. [reported]
- Actually: a VNI cannot move to a server in another zone. A multi-zone design needs a route and a next hop in each zone. For ingress, the next hop must be in the same zone [cited: `docs:vpc?topic=vpc-about-custom-routes`].
- Do: plan one next hop per zone. Do not plan to float a VNI across zones.

## IBM's routing page is out of date

All on `docs:vpc?topic=vpc-about-custom-routes`, read 28 October 2026.

### N5. The page says things the CLI and release notes contradict. [cited]
| The page says | What is true | Source |
|---|---|---|
| Public ingress routing is "console only; CLI and API forthcoming" | The CLI has `--internet-ingress` and Terraform has `route_internet_ingress` | CLI `vpc-routing-table-create` |
| "highest priority value is used" | Lower number wins (the same page says so elsewhere) | CLI help |
| A table with a VPN-connection next hop cannot be an ingress table | A VPN connection can be an ingress next hop since June 2026 | VPC release notes, June 2026 |
| (silent) | Action `delegate_vpc` exists. The page names only `delegate` | CLI `route-create` |
- Do: trust the CLI help and the release notes, then say where IBM differs.

### N6. Ingress sources and tables. [cited]
- The default table cannot be an ingress table. A custom table is egress or ingress, not both. One table per ingress source per VPC (`--transit-gateway-ingress`, `--direct-link-ingress`, `--internet-ingress`, `--vpc-zone-ingress`).
- Limits: 50 tables per VPC, 200 routes per table, 70 advertised routes per VPC, 14 unique prefix lengths per table. Advertised routes and address prefixes together cannot exceed 120 per VPC. Source: VPC quotas page.

### N7. The vpc-transit tutorial is frozen. [cited]
- The IBM tutorial pages (`solution-tutorials ... vpc-transit1`, `-transit2`) still tell the reader to clone `IBM-Cloud/vpc-transit`. IBM archived that repo on 1 September 2026. Do not build on its Terraform.

## Internet access

### N8. Public gateway, floating IP and public address range are different tools. [cited]
- Public gateway: outbound only, per subnet, one per zone per VPC. A reader who expects inbound traffic gets none.
- Floating IP: inbound and outbound, one interface. It overrides the gateway for that server, so the server's outbound address silently changes. `docs:vpc?topic=vpc-about-public-gateways`.
- Public address range (PAR): a block of 1 to 16 public IPs bound to one VPC and one zone. You cannot assign a PAR address to a server. You route to it with a public-ingress table. `docs:vpc?topic=vpc-par-planning`.
- Infrastructure NAT on a VNI: on means one floating IP per VNI. Off is for bare metal only.
- IBM's wording errors: the floating IP page says "assigned to ... subnet" (it means a public gateway). The gateway page says "assign to a virtual server instance" (it attaches to a subnet). `par-planning` says bring-your-own IP is unsupported while `vpc-about-par` calls it beta.

### N9. A public gateway cannot front a firewall. [reported]
- Actually: IBM does the NAT, so a firewall cannot do its own, and inbound is not possible. Use a PAR. A PAR is zone-scoped, so use one per zone and fail over with DNS, or accept lost ingress in the other zone.
- Consistent with the cited PAR page. Reasoning: IBM's text says a gateway "provides only outbound connectivity", so internet traffic cannot reach a firewall through it; the firewall's interface needs a floating IP or a PAR. Not tested.

### N10. Public gateway limits. [reported]
- Default quota is one public gateway per zone (`over_quota`). There is no empty `--pgw ""` to detach one; the CLI fails before the API call.

## Address prefixes and subnets

### N11. Subnet names are unique per region, not per VPC. [reported]
- Actually: a typo in a subnet name can resolve to a subnet in another VPC. Use IDs in scripts.

### N12. Default address prefixes overlap between VPCs. [reported]
- Covered in `ibmcloud-vpc-network-troubleshooting` (delete the defaults, create only what you need). Not repeated here.

## The VPC fabric is not an L2 network

### N13. Only IP and ARP frames cross the fabric. [reported]
- Actually: no broadcast, no multicast, other ethertypes dropped (0x88B5 and 0x0842 tested), gratuitous ARP never leaves the sender, and ARP is answered by the fabric. Only IPs registered in the VPC API answer.
- Do: do not design a bridge, VRRP-style failover or gratuitous-ARP move inside a VPC. Move an IP with the API.
- Not re-tested.

### N14. A public gateway's floating IP is named after the gateway. [tested]
- The address that `public-gateway-create demo-x ...` makes is named `demo-x`, in the group you named, not four random words. No rename is needed. A floating IP overrides a gateway on one server (cited; not tested).
