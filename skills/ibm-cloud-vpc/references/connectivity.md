# Connectivity: Transit Gateway, VPN, Direct Link, DNS

Labels: **tested**, **cited**, **reported**. Short form `docs:` = `https://cloud.ibm.com/docs/`. For a fault, start with `ibmcloud-vpc-network-troubleshooting`.

## Transit Gateway

### X1. A VPC can join only one global gateway. [reported]
- Looks right: attach the hub VPC to a second global Transit Gateway.
- Actually: a VPC (also Direct Link, classic) can join many local gateways and one global one. The API rejects a second global attach with `invalid_state: The requested network is already connected to an existing transit gateway`. The CLI may then fail in a `jq` parse because it prints `FAILED` text. IBM's Helpful tips page states the rule. Confirmed in a lab on 2026-05-09.
- Do: count the global slot before you design. A dedicated gateway for a prototype avoids leaking filters to shared connections.

### X2. A gateway is regional. [reported]
- A global gateway still lives in one region and its config is not replicated. Codify it as code. IBM's HA page: `docs:transit-gateway?topic=transit-gateway-ha-dr-transit-gateway` .

### X3. Prefix filter order and limits. [reported, limit cited]
- Order matters: a `permit /32` placed below a `deny /24` permits nothing. Put permits above denies.
- Only 2 connections with prefix filters per gateway; 10 filters per connection [cited: `docs:transit-gateway?topic=transit-gateway-service-limits`].
- Prefix filters drop a route and the route report does not show the dropped route [reported].
- The CLI command is `prefix-filter-create`. The older `connection-prefix-filter-create` is no longer registered in the `tg` plug-in [reported, same project].

### X4. Two connections can silently advertise the same prefix. [reported]
- No warning from the API. One side loses the tie-break. Check the route report before you attach anything.
- With overlapping CIDRs the standby side's `/24` must be filtered out. Withdraw the active side's `/32` first, advertise the new side second. A leftover `/32` after a DR test diverts traffic forever; cleanup is mandatory.

### X5. `tg connection-create` prompts. [reported]
- Scripts need `echo y |` and long waits. Covered by `ibmcloud-cli-scripting-patterns` (prompt bypass).

### X6. Which GRE, and which names. [cited]
- Bound GRE (`gre_tunnel`, over a classic connection) is deprecated. Use unbound GRE (`unbound_gre_tunnel`, needs a zone). Redundant GRE has its own command `connection-rgre-create`.
- The IBM CLI examples use `connection-create-gre`, which the installed plug-in marks deprecated (use `connection-gre-create`). Source: `docs:transit-gateway?topic=transit-gateway-gre-connection` and `-unbound-gre-connection`, plug-in tg-cli 0.8.29.
- "Transit Gateway Connect" was not found in IBM docs, the CLI or the connection types. The curriculum names it. Probably Direct Link Connect or a classic connection; unconfirmed.

### X7. Classic access. [cited]
- `vpc-create --classic-access` is deprecated. No console option since 31 Oct 2024. Accounts with no classic-access VPC could not create one after 31 Dec 2024. Accounts that already have one can still create them by CLI and API. So the flag works on some accounts and fails on others (the last sentence is inferred).

## Direct Link

### X8. Two generations on one docs site. [cited]
- Current: Direct Link Dedicated and Direct Link Connect, pages under `docs:dl?topic=dl-...`, CLI `dl dedicated-gateway-create`, `dl connect-gateway-create`. Direct Link on Classic (1.0) is end of market with no migration path; its pages sit under `docs:direct-link?topic=direct-link-...`. The date 15 September 2025 came from a web search summary only; treat as a lead.

## VPN

### X9. Regional VPN gateways exist, and IBM's HA page denies it. [cited]
- `docs:vpc?topic=vpc-vpn-ha` says a VPN gateway is confined to one zone, then documents the regional gateway further down. Regional: route mode only, two subnets (may be in different zones), no conversion from zonal, migration is API-only. New in the October 2026 release notes. `vpn-gateway-create --mode route --availability-mode regional --members-private-ip-subnet S1,S2`.
- Policy mode has no BGP, no custom routes, no regional option. Dynamic (BGP) route mode needs a Transit Gateway. Quota: one route-mode VPN per zone per VPC; three regional per region per VPC.
- The same page says a zonal gateway reaches servers only in its zone. `using-vpn` says it carries traffic from any zone. Read `using-vpn`.
- A VPN gateway in a hub VPC beats BGP-learned routes. IBM advises a separate VPC for it, joined by Transit Gateway [cited, `pattern-transit-vpc`].

### X10. Client-to-site VPN and NAT. [reported]
- With `action=translate`, the target sees the hub VPC's post-NAT address, not the client pool. Set security groups for that.

## DNS

### X11. IBM's DNS-sharing CLI examples are wrong. [cited]
- `docs:vpc?topic=vpc-configure-dns-resolver` shows `vpc-create ... --dns-resolver-type delegate`. The real command is `vpc-update`, the value is `delegated`, and `--delegate-to-vpc HUB` is needed. `vpc-vpe-dns-sharing-configure-hub` uses `vpc-create` where `vpc-update` is meant. Terraform resource: `ibm_is_vpc_dns_resolution_binding`.
- Order: hub on (`vpc-update --dns-enable-hub true`), a resolution binding on each spoke, a custom resolver in the hub, then `delegated` on each spoke. Same region only. One hub per spoke. A spoke cannot be a hub.

### X12. DNS Services CLI and behaviour. [reported]
Run on a live DNS Services instance:
- Record content flag is per type: `--ipv4`, not `--rdata`. A PTR record goes in the forward zone with the whole IP as `--name` and `--ptrdname` for the target; reverse-zone labels give a schema error that reads like a restriction. `--ttl` takes only fixed values (60 ... 43200).
- A zone with no permitted network resolves for nobody.
- VPC DHCP gives nameservers but no search domain. Unqualified names return SERVFAIL until you set it.
- A new custom resolver reads `CRITICAL` for about 1.5 to 2 minutes and cannot be enabled until it is healthy. A missing resolver can show up an hour later as a silent bare metal registration failure (reported).
