#!/usr/bin/env bash
# Target-state check: no command or jq shape in the new reference files may be one
# that fails on ibmcloud vpc-infrastructure 17.1.0. Exit 1 on any stale pattern.
d="$(dirname "$0")/references"
bad=0
chk() { if grep -n -E "$1" "$d"/*.md; then echo "STALE ($2): $1"; bad=1; fi; }
chk '\.routes\[\]\s*\|' 'routes list is a bare array; use .[]'
chk "jq '\.routes\[\]" 'routes list is a bare array; use .[]'
chk '\.routing_tables\[\]' 'routing-tables is a bare array'
chk '\.address_prefixes\[\]' 'address-prefixes is a bare array'
chk '\.subnets\[\]' 'subnets is a bare array'
chk '\.vpcs\[\]' 'vpcs is a bare array'
chk '\.gateways\[\]' 'dl gws is a bare array'
chk '\.transit_gateways\[\]' 'tg gateways is a bare array'
chk '\.public_gateways\[\]' 'public-gateways is a bare array'
chk 'connection-prefix-filter' 'command is tg prefix-filter-create / prefix-filters'
chk 'prefix-filters-default' 'flag is --default-prefix-filter'
chk 'pi network-list' 'use: ibmcloud pi subnet list'
chk 'pi target' 'use: ibmcloud pi workspace target'
chk 'route-create .*--destination [0-9./]+ --action [a-z_]+$' 'route-create needs --zone'
exit $bad
