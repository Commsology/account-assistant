---
name: ibmcloud-global-catalog-pricing
description: Use when querying or scraping IBM Cloud VPC pricing (VSI or bare-metal hourly rates, 1-year and 3-year reserved rates, VPC internet egress/data-transfer, floating IP, public address range) from the public Global Catalog API, or when something claims "BM pricing is not available in the Global Catalog" or "egress pricing isn't in the catalog". Triggers include "global catalog pricing", "is.instance pricing", "is.bare-metal-server pricing", "is.reservation", "is.vpc egress", "is.vpc.egress", "VPC egress pricing", "data transfer out pricing", "VPC profile pricing API", "BM pricing not available", "Pricing not available for this object", or any 404 on a `/api/v1/<id>/pricing` endpoint.
model: sonnet
---

# IBM Cloud Global Catalog — VPC pricing API

The Global Catalog API at `https://globalcatalog.cloud.ibm.com/api/v1` is public and unauthenticated. VSI and BM **hourly rates, 1-year reserved rates, and 3-year reserved rates**, plus **VPC internet egress**, are all queryable — but **the rates are not where you'd intuitively look**, and they live under **two** BM paths, not one.

If another agent (or a prior version of code) claims "BM pricing is not exposed by the Global Catalog", it is almost certainly because they only queried the **plan-level** `is.bare-metal-server/<plan>/pricing` (which is empty) and never drilled to the **deployment-level** pricing. **Two live sources cover BM together — check both before concluding a profile is unpriced.**

## BM pricing: two complementary sources

| What you query | What you get | Useful? |
|---|---|---|
| `bare-metal-server.profile/<profile>/pricing` (e.g. `bx2-metal-96x384/pricing`) | 404 "Pricing not available for this object" | No |
| `is.bare-metal-server/<plan>/pricing` (plan level) | `200` but `metrics: []` | No |
| **`is.bare-metal-server/<plan>/<region-deployment>/pricing`** | **`200`, ~15 metrics incl. `part-is.<profile>` = PAYG hourly** | **YES — the profile's own PAYG hourly list rate** |
| **`is.reservation/<plan>/<region-deployment>/pricing`** | **`200`, 3 metrics per profile (hourly / 1y / 3y)** | **YES — PAYG hourly + the only source of reserved 1y/3y** |

Neither service is a superset. As of 2026-07, `is.reservation` lists ~42 `-metal-` plans and `is.bare-metal-server` ~37; each covers profiles the other omits (e.g. the confidential/extended `de` variants `mx2de-metal-96x768`, `mx3de-metal-64x512` are **only** in `is.bare-metal-server`). **Harvest BM from both: take the reservation hourly/1y/3y where present, and fill PAYG gaps from `is.bare-metal-server`'s `part-is.<profile>` metric.** Only a profile absent from *both* is genuinely unpriced.

The BM PAYG metric in `is.bare-metal-server` deployment pricing is named exactly `part-is.<profile>` (e.g. `part-is.mx2de-metal-96x768` → `$13.591`). Match it exactly (`=== 'part-is.' + profileName`), not by suffix — the same payload also carries OS-image and reservation metrics.

The `is.reservation` plans are **named after the profile** (e.g. plan named `bx2-metal-96x384`), and each plan has one deployment per region. Each region deployment publishes three metrics per profile:

- `part-is.reservation-hours-<profile>-hourly` — PAYG list rate (equivalent to what `is.instance` deployments publish for VSI)
- `part-is.reservation-hours-<profile>-one-year` — 1-year reserved hourly rate
- `part-is.reservation-hours-<profile>-three-year` — 3-year reserved hourly rate

`is.reservation` covers **both** VSI and BM profiles (filter to BM with `name.includes('-metal-')`). VSI hourly rates for gen3 and later are also published under `is.instance/<plan>/<deployment>/pricing` as `part-is.instance-hours-<profile>`; gen2 profiles have no `is.instance` plan of their own (see "Where a VSI profile's hourly rate lives"). The reservation metrics are the only place you'll find **reserved** (1y/3y) rates for either class; BM **PAYG hourly** is published in both `is.reservation` and `is.bare-metal-server` (see the two-source note above).

## Concrete examples (verified live)

List BM plans under `is.reservation`:

```bash
curl -s "https://globalcatalog.cloud.ibm.com/api/v1/is.reservation/%2A" \
  | jq '[.resources[] | select(.name | contains("-metal-")) | {id, name}]'
```

Fetch hourly + reserved rates for one profile in us-south:

```bash
# Find the plan id by name
PID=$(curl -s "https://globalcatalog.cloud.ibm.com/api/v1/is.reservation/%2A" \
  | jq -r '.resources[] | select(.name=="bx2-metal-96x384") | .id')

# Find the us-south deployment id
DEP=$(curl -s "https://globalcatalog.cloud.ibm.com/api/v1/$PID/%2A" \
  | jq -r '.resources[] | select(.name | contains("us-south")) | .id' | head -1)

# Pull pricing
curl -s "https://globalcatalog.cloud.ibm.com/api/v1/$DEP/pricing" \
  | jq '[.metrics[] | {metric_id, usa_price: ([.amounts[]? | select(.country=="USA") | .prices[0].price] | first)}]'
```

Example output:

```json
[
  { "metric_id": "part-is.reservation-hours-bx2-metal-96x384-one-year",   "usa_price": 3.16  },
  { "metric_id": "part-is.reservation-hours-bx2-metal-96x384-three-year", "usa_price": 2.189 },
  { "metric_id": "part-is.reservation-hours-bx2-metal-96x384-hourly",     "usa_price": 4.864 }
]
```

## Matching metrics: exact-suffix only

When picking a metric out of the `metrics[]` array, match on `part_ref.endsWith(...)` with the **full** target including the rate type, otherwise a shorter profile name will match a longer one. For BM hourly:

```ts
const target = `is.reservation-hours-${profileName}-hourly`;
const metric = metrics.find((m) => (m.part_ref || m.metric_id || '').endsWith(target));
```

For VSI hourly (from `is.instance` deployments):

```ts
const target = `is.instance-hours-${profileName}`;
// Plus: reject `-dh-` dedicated-host variants which embed `-dh-` between hours and profile name.
```

## Find a profile's plan from the catalog itself

Do not match a profile to its price plan by name. The profile entry carries its plan ids.
Ask for the metadata with `include=metadata.other.profile`:

```bash
curl -s "https://globalcatalog.cloud.ibm.com/api/v1?q=name:bx2-4x16&include=metadata.other.profile&_limit=20" \
  | jq -c '.resources[] | {name, kind, active, disabled,
      plans: [.metadata.other.profile.measures[]? | select(.component=="instance")
              | .deployments[] | {type, plan}]}'
```

Verified live 2026-10-06. For `bx2-4x16` (kind `instance.profile`) the `instance` component lists a
`multi-tenant`, a `dedicated` and a `reservation` plan id. For `bx2-metal-96x384` (kind
`bare-metal-server.profile`) the component is `BareMetalServer`, with a `single-tenant` plan and a
separate `reservation` plan. Pick the deployment `type` you want by name; do not take `deployments[0]`.
The `meters` array on the same entry gives `VCPU` and `MEMORY`.

## Where a VSI profile's hourly rate lives, by generation

| Generation | Where the hourly list rate is | Metric |
|---|---|---|
| gen3 and gen4 (`bx3d-*`, `bx4-*`, `cx4-*`, `bxf-*` ...) | `is.instance`, one plan **per profile**, named after the profile | `part-is.instance-hours-<profile>` (see "Matching metrics"). Checked: `bx3d-4x20` is 0.227 USD/hour in us-south; the plan also carries `-sgx` and `-dh-` variants at 0, so match the exact name. |
| gen2 (`bx2-4x16` checked) | `is.reservation`, plan named **`instance-<profile>`** (for example `instance-bx2-4x16`) | `part-is.reservation-hours-<profile>-hourly`, plus `-one-year` and `-three-year` |

Gen2 profiles have **no plan of their own in `is.instance`**. Only one shared plan, `gen2-instance`, exists
there, and it has no `part-is.instance-hours-<profile>` metric. A search for one finds nothing, and it is
easy to conclude a gen2 profile is unpriced. It is not: read its `is.reservation` plan.

Verified live 2026-10-06 for `bx2-4x16`, us-south, row `origin: pricing_catalog`, effective 2026-10-01:

| Metric | USD per hour |
|---|---|
| `part-is.reservation-hours-bx2-4x16-hourly` | 0.203 |
| `part-is.reservation-hours-bx2-4x16-one-year` | 0.132 |
| `part-is.reservation-hours-bx2-4x16-three-year` | 0.0808 |

These equal what the author's earlier pricing tool harvested on 2026-09-25 (`vpcPricing.json`), so the rate did not move on 1 Oct.

**Do not build a gen2 rate from the shared plan's `pricing_catalog` row.** `gen2-instance` carries
`part-is.cpu-hours` and `part-is.ram-hours`, but its current region row prices them in bundles
(`charge_unit_quantity` 63 and 450). Applying a per-vCPU rate to 4 vCPU and 16 GB gave 0.183 USD/hour for
`bx2-4x16`, about 10% below the published 0.203.

The per-profile deployments of the same plan explain it. `gen2-instance` has a deployment named
`<profile>-<region>` (for example `bx2-4x16-us-south`, `origin: global_catalog`, no effective date) whose
`part-is.cpu-hours` and `part-is.ram-hours` are **already the totals for that profile**
(`quantity` 1). For `bx2-4x16`: cpu 0.111 + ram 0.090 = 0.201. That is within 1% of the published 0.203, and
the rows are undated, so they can lag. Do not multiply them by vCPUs or GB. Use the reservation plan's
`-hourly` metric for the rate; use these rows only as a cross-check.

## Bulk price query for every region: read the rows with care

`/<planId>/pricing/deployment?_offset=<n>&_limit=200` returns the pricing of **every region of a plan**
in one paginated call, in place of one call per deployment. Verified live 2026-10-06 on `gen2-instance`:

- The response has `count`, `limit`, `offset`, `resource_count` and `resources[]`. `count` was **918**,
  so five pages. Stop on a short page, or when `offset >= count`.
- Each row has `deployment_location`, `deployment_region`, `origin`, `effective_from`, `effective_until`
  and `metrics[]`.
- **Rows repeat.** For `us-south` there were zone rows (`us-south-1`, region `DEFAULT`), one region row
  with `origin: pricing_catalog` and `effective_from: 2026-10-01`, and many rows with
  `origin: global_catalog` and no effective date. The `global_catalog` rows held many different
  cpu and ram prices side by side (nine distinct cpu prices for one region).
- **Do not take the first row that matches the region.** Pick the region row (`deployment_location` and
  `deployment_region` both equal the region), prefer `origin: pricing_catalog`, and require today to fall
  between `effective_from` and `effective_until`.

The plain `/<deploymentId>/pricing` call in "Concrete examples" is still the safe way to read one
region. Use the bulk call when you need many regions and you filter the rows as above.

## Monthly figures: 730 hours

The author's earlier pricing tool computes monthly cost as the hourly rate times 730 (checked: 0.203 x 730 = 148.19,
the `monthlyCost` for `bx2-4x16` in its `vpcPricing.json`). Use 730 and say so as an assumption: this
skill has not checked it against IBM's own statement of a billing month.

## Networking and per-region prices (tested 2026-10-06)

These plans publish **one deployment per region**, 13 regions. Read each with the plain
`/<deploymentId>/pricing` call, pin USA/USD, and **divide by `charge_unit_quantity`**.

| Item | Plan id | Metric | us-south (USD) | Notes |
|---|---|---|---|---|
| VPC egress | `5c6f17b8-1be9-4ae8-a328-afbfe41b02f8` | `is.vpc.egress` | 0.0918 / 0.0876 / 0.0739 / 0.0528 per GB | four tiers; read every entry in `prices[]`. br-sao: 0.1152 / 0.1099 / 0.0927 / 0.0662. |
| Application load balancer | `752f2ba0-1eda-4cbf-a5d3-8fc087ea30ab` | `service-usage` (hour), `data-processed` (GB) | 0.02955 per hour, 0.00844 per GB | |
| Network load balancer | `c30746cc-852c-4577-bc76-b8f196ac86a9` | `instance-hours-nlb-gen2` (hour) | 0.026386 per hour | the data metric `data-processed-nlb-gen2` was not tested |
| Public address range | `83712e95-1314-4a4c-9cf1-9e8eb7473bb8` | `is.par-ip-instance-hours` | 0.006 per hour | the same in all 13 regions |
| VPN gateway (site-to-site) | `5d7ef689-7a6b-4a03-9282-5de2be997291` | `is.vpn-InstanceHour` | **4.7495 per 100 hours** = 0.047495 per hour | `charge_unit_quantity` is **100**; skipping the division gives a figure 100 times too high |
| VPN server (client VPN) | `2e806cd9-533f-4713-9d32-7ecd97d9274d` | `is.vpnServer-InstanceHour` | 0.1267 per hour | quantity 1 |

**Region names do not follow one pattern.** Egress deployments are `nextgen-egress-<region>-rc`, except
`in-che` and `in-mum`, which are `gen2-vpc-<region>-rc`. For `in-mum` the VPN deployments are
`gen2-vpn-deployment-in-mum-manual` and `gen2-vpn-server-deployment-in-mum`, and the public address range is
`Public-Address-Range-Standard-in-mum-rc` with capitals. Find the region by its code, case-insensitively,
anywhere in the name. A strict `...-<region>-rc` match silently drops regions. Egress tier ceilings also
differ a little by region (9995 or 10000 GB), so do not hardcode them.

**Per-region VSI prices are published, so you do not need an uplift.** A per-profile `is.instance` plan has a
deployment `<profile>-<region>-rc` for each of 13 regions. For `bx3d-4x20`, `part-is.instance-hours-<profile>`
is 0.227 in us-south and us-east, 0.2634 in eu-de, 0.2569 in eu-gb, 0.28 in au-syd and 0.314 in br-sao.
The author's earlier pricing tool uses a percentage uplift instead; it came within 1.3 percentage points of these prices in
every region (au-syd is the widest: 0.233 live against 0.22). That is close enough for an estimate. Prefer the
published price when you can read it.

Not tested here: dedicated host pricing (`part-is.vcpu-hours-<plan>-host`; one metric has a quantity of 176,
so the figure is per host, not per vCPU), and the services the price tool covers that we do not
(PowerVS, COS, Direct Link, databases, Watson, Satellite).

## Currency

Each pricing response carries USA/USD and one or more local currencies per deployment region (e.g. GBR/GBP for `eu-gb`, DEU/EUR for `eu-de`). **There is no `currency` field on the top-level response** — if you sum across regions without normalising, you'll silently mix currencies. Pin to USA/USD when you want a single comparable unit.

## Auth

None required for catalog browsing or for pricing. Sending an IAM Bearer token also works for most endpoints, but it's not necessary. If you authenticated and started getting 400 "invalid bearer token", retry without auth.

## Profiles with no public pricing anywhere

A profile is genuinely unpriced **only if it is absent from both** `is.reservation` *and* `is.bare-metal-server` deployment pricing. As of 2026-07 that set is small (e.g. `bx2-metal-192x768`, `bx2d-metal-192x768`). Surface those with `hourlyRate: 0` and a warning — never invent a number. But before concluding a profile is unpriced, **always check `is.bare-metal-server`'s `part-is.<profile>` metric**: several profiles missing from `is.reservation` (the `de` variants) are priced there. Do not fall back to a hand-keyed XLSX rate.

## Other VPC pricing in the Global Catalog

Not just compute. These services/metrics carry real rates (us-south deployment, USA/USD):

| Service | Plan | Metric | What it is |
|---|---|---|---|
| `is.vpc` | `nextgen-egress` (`5c6f17b8-1be9-4ae8-a328-afbfe41b02f8`) | `is.vpc.egress` | VPC internet egress (data transfer out) — **graduated per-GB tiers** in `prices[]` (each `quantity_tier` is the band ceiling; the last ~1e14 = unbounded). ~`$0.0918 / $0.0876 / $0.0739 / $0.0528` at ~10/50/150 TB. |
| `is.floating-ip` | `default-nextgen` (`74a80442-144f-488f-85ee-f81150ff0169`) | `part-is.floating-ip-instance` | Floating IP hourly (~`$0.006/hr`). |
| `is.public-address-range` | `public-address-range-standard` (`83712e95-1314-4a4c-9cf1-9e8eb7473bb8`) | `is.par-ip-instance-hours` | Public address range hourly (~`$0.006/hr`). |

Egress is a **tiered** metric: read every entry in `amounts[USD].prices[]`, not just `prices[0]`. Note `is.instance` deployment pricing does **not** carry a data-transfer/egress metric — egress lives on `is.vpc`, not the instance.

## Common mistakes

- **Concluding "BM pricing is not in the Global Catalog" because `is.bare-metal-server` *plan-level* pricing returns empty metrics.** Drill to the **deployment** (`is.bare-metal-server/<plan>/<region-deployment>/pricing`) — it carries `part-is.<profile>`. And check `is.reservation` too. Empty plan-level metrics ≠ absence of public data.
- **Marking a profile `$0` because it's missing from `is.reservation`.** Check `is.bare-metal-server`'s `part-is.<profile>` first — the `de` variants are only there. `$0` is only correct when a profile is absent from **both**.
- **Reading only `prices[0]` on a tiered metric (e.g. `is.vpc.egress`).** Graduated tiers live across the whole `prices[]` array; each has a `quantity_tier` ceiling. Summing only the first tier understates cost.
- **Picking the first metric in the array as "the hourly rate".** Reservation deployments publish 3 metrics per profile (hourly / 1-year / 3-year). Match the suffix exactly.
- **Hand-keying a snapshot from an XLSX as a fallback.** Spreadsheet mappings of Classic bare metal to VPC profiles are sales aids and not authoritative on PAYG list pricing; rates drift from the API and don't map cleanly to a single rate type. If the live API works, use it.
- **Looking for `part-is.instance-hours-<profile>` on a gen2 profile and concluding it is unpriced.** Read the `is.reservation` plan `instance-<profile>` and its `-hourly` metric.
- **Computing a gen2 rate from `part-is.cpu-hours` and `part-is.ram-hours`.** The shared plan's current row is a bundle price and gave 10% under the published rate for `bx2-4x16`; the per-profile rows are already totals.
- **Ignoring `charge_unit_quantity`.** The VPN gateway price is per 100 hours.
- **Parsing the region out of a deployment name with one strict pattern.** `in-mum` and `in-che` are named differently.
- **Taking the first matching row of a bulk `pricing/deployment` response.** Rows repeat by zone, by origin and by effective date; filter as described above.
- **Forgetting that `is.reservation` covers both VSI and BM.** If you walk it without filtering, you'll get VSI plans too (they don't contain `-metal-` in the name).
