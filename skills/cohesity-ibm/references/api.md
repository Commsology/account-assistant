# Cohesity and IBM: REST API reference

Sections: [1 Cohesity cluster REST v1/v2](#1-cohesity-cluster-rest-v1v2) · [2 Helios and IBM Defender DMS](#2-helios-and-ibm-defender-dms) · [3 BRS (IBM Cloud Backup and Recovery)](#3-brs-ibm-cloud-backup-and-recovery)

**How to read the labels.** Each example has one provenance line:
- `Tested: <version>` means the example was run against that version.
- `From docs, not run` means it has not been run. Check it before relying on it.

Every value in `<ANGLE_BRACKETS>` is a placeholder. Never put real passwords, tokens or IP addresses in a command that is saved or shared. Take secrets from the environment.

Most tested calls ran in 2023 against 7.1 (the BaaS PoC cluster and its Hybrid Extender). The v2 paths are unchanged in BRS today. Check each on 7.4.1 before use.

| API | Base URL | Auth |
|---|---|---|
| Cohesity cluster (self-managed, Defender Data Protect) | `https://<CLUSTER_VIP>` then `/irisservices/api/v1/...` or `/v2/...` | Bearer token from `accessTokens`, or an API key |
| Hybrid Extender (BaaS PoC) | `https://<HYEX_IP>`, same paths | Same as the cluster; proxies to the SaaS |
| Helios / IBM DMS | `https://helios.cohesity.com` / `https://usea-prod.storage-defender.ibm.com` | API key (not tested here) |
| BRS | `https://<INSTANCE_ID>.<REGION>.backup-recovery.cloud.ibm.com/v2` | IBM Cloud IAM bearer token + `X-IBM-Tenant-Id` |

All cluster examples use `-k` / `--insecure` because the clusters had self-signed certificates. Drop it once a CA-signed certificate is in place.

---

## 1. Cohesity cluster REST v1/v2

### 1.1 Get a bearer token (v1 `accessTokens`)

Tested: 7.1

```bash
ACCESS_TOKEN=$(curl -s -k -X POST "https://${CLUSTER_VIP}/irisservices/api/v1/public/accessTokens" \
  -H 'Accept: application/json' -H 'Content-type: application/json' \
  --data-raw "{\"domain\": \"LOCAL\", \"username\": \"${USERNAME}\", \"password\": \"${PASSWORD}\"}" \
  | jq -r '.accessToken')
# Use it as:  -H "Authorization: Bearer ${ACCESS_TOKEN}"
# For an AD user, set "domain" to the AD domain name.
```

PowerShell version: same URL, with `Invoke-RestMethod`. Tested: 7.1.

### 1.2 Get a bearer token (v2 `access-tokens`)

Tested: 7.1 (via Hybrid Extender)

```bash
ACCESS_TOKEN=$(curl -k -s -X POST "https://${CLUSTER_VIP}/v2/access-tokens" \
  -H 'Accept: application/json' -H 'Content-type: application/json' \
  --data-raw "{\"username\": \"${USERNAME}\", \"password\": \"${PASSWORD}\"}" \
  | jq -r '.accessToken')
```

### 1.3 Use an API key instead of a token

From docs, not run: Cohesity REST API convention; not run here. Confirm the header name on your cluster.

```bash
# Create the key in the UI (Settings > Access Management > API Keys). It is shown once only.
curl -k "https://${CLUSTER_VIP}/v2/data-protect/policies" -H "apiKey: ${API_KEY}"
```

### 1.4 Register a vCenter source

Tested: 7.1

```bash
curl -k -X POST "https://${CLUSTER_VIP}/v2/data-protect/sources/registrations" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H 'Accept: application/json' -H 'Content-type: application/json' \
  --data-raw "{
    \"environment\": \"kVMware\",
    \"name\": \"<SOURCE_NAME>\",
    \"vmwareParams\": {
      \"type\": \"kVCenter\",
      \"vCenterParams\": {
        \"username\": \"${VCENTER_USERNAME}\",
        \"password\": \"${VCENTER_PASSWORD}\",
        \"endpoint\": \"${VCENTER_FQDN}\"
      }
    }
  }"
```

### 1.5 Download an agent installer

Tested: 7.1

```bash
# v2, Linux RPM
curl -k -X POST "https://${CLUSTER_VIP}/v2/data-protect/agents/download" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" -H 'Content-type: application/json' \
  --data-raw '{"platform": "kLinux", "linuxParams": {"packageType": "kRPM"}}' \
  --output cohesity_agent_linux_installer

# v1, Windows (hostType=kWindows)
curl -k "https://${CLUSTER_VIP}/irisservices/api/v1/public/physicalAgents/download?hostType=kWindows" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" --output Cohesity_Agent_Installer.exe
```

No token needed for a plain file fetch: `https://<CLUSTER_VIP>/files/bin/installers/<FILE>` (see `cli.md` 3.1).

### 1.6 Register a physical host (agent already installed)

Tested: 7.1

```bash
# hostType: kLinux or kWindows.
# Add "applications": ["kSQL"] or ["kOracle"] to register the database too.
# Add "forceRegister": true if the agent is still registered to another cluster.
curl -k -X POST "https://${CLUSTER_VIP}/v2/data-protect/sources/registrations" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H 'Accept: application/json' -H 'Content-type: application/json' \
  --data-raw "{
    \"environment\": \"kPhysical\",
    \"physicalParams\": {
      \"endpoint\": \"${HOST_FQDN}\",
      \"hostType\": \"kLinux\",
      \"physicalType\": \"kHost\"
    }
  }"
```

The cluster must resolve `HOST_FQDN` and reach it on TCP 50051. Do not put `${FQDN}` inside single quotes: the shell never expands it. Use double quotes, as above.

### 1.7 Unregister a source

Tested: 7.1

```bash
curl -k -X DELETE "https://${CLUSTER_VIP}/v2/data-protect/sources/registrations/<SOURCE_ID>" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}"
```

### 1.8 List protection policies

Tested: 7.1

```bash
curl -k -G "https://${CLUSTER_VIP}/v2/data-protect/policies" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" -H 'Accept: application/json' \
  | jq -r '.policies[] | "\(.id)  \(.name)"'
```

Some write-ups call this with POST. That is wrong; use GET.

### 1.9 Create a protection group

From docs, not run: Cohesity agent install steps (a draft; a variable-name typo means it cannot have worked as written), 7.1

```bash
# environment: kPhysicalFiles for file-based Linux backup; kPhysical for block; kVMware for VMs.
# A real group also needs the objects to protect (a *Params block per environment). This is the minimum shape.
curl -k -X POST "https://${CLUSTER_VIP}/v2/data-protect/protection-groups" \
  -H "Authorization: Bearer ${ACCESS_TOKEN}" \
  -H 'Accept: application/json' -H 'Content-type: application/json' \
  --data-raw "{\"name\": \"${GROUP_NAME}\", \"policyId\": \"${POLICY_ID}\", \"environment\": \"kPhysicalFiles\"}"
```

---

## 2. Helios and IBM Defender DMS

DMS (Data Management Service) is IBM's instance of Cohesity Helios. It is reached at `*.storage-defender.ibm.com`. The examples here use `usea-prod`. No IBM document lists other regions.

### 2.1 What a claim sets on the cluster

Tested: Data Protect (build not recorded, runs Oct 2023 and Jan 2024)

`claim_to_ibm.sh` sets these gflags, then restarts `iris` and `eagle_agent`. They show which endpoints the cluster talks to:

| Gflag | Value |
|---|---|
| `iris_cohesity_multi_cluster_manager_env` | `custom` |
| `iris_cohesity_multi_cluster_manager_url` | `https://usea-prod.storage-defender.ibm.com` |
| `iris_cohesity_multi_cluster_manager_data_url` | `usea-prod-data.storage-defender.ibm.com:443` |
| `iris_salesforce_single_sign_on_portal_url` | `https://my.cohesity.com` |
| `iris_cohesity_salesforce_client_id` | set by the script (not recorded here) |
| `mcm_force_cluster_reclaim` | `true` |
| `eagle_agent_cloud_server_uri` (service `eagle_agent`) | `https://usea-prod.storage-defender.ibm.com` |

So the cluster needs outbound TCP 443 to `usea-prod.storage-defender.ibm.com` and `usea-prod-data.storage-defender.ibm.com`. `cli.md` 2.3 has a reachability check.

### 2.2 Claim token

Tested: Data Protect 7.2.1 (Defender 2.0.13)

- Create it in DMS: Clusters > Tokens > Create. Some write-ups use type "Cohesity"; the Aug 2026 DMS guide (p29) says "Data Protect".
- It is a JWT. Its claims name issuer "Helios" and carry the Helios URL (`https://usea-prod.storage-defender.ibm.com`) and data URL (`usea-prod-data.storage-defender.ibm.com:443`). That is how the cluster learns where to connect.
- It expires quickly. Copy it before you close the window, then use it at once (`cli.md` 2.2).

### 2.3 DMS REST API

From docs, not run: Cohesity SaaS user guide (the Helios user guide) for the Helios paths; the DMS mapping is an inference

- Cohesity Helios serves its API under `https://helios.cohesity.com/v2/mcm/...` (for example `/v2/mcm/idp/authenticate` for SSO). API keys are per user and shown once (user guide p.253–254).
- **Not known:** whether DMS exposes the same `/v2/mcm/...` API at `https://usea-prod.storage-defender.ibm.com`, and how it authenticates. No DMS API call has been run. The IBM DMS guide documents the UI only.
- If you need it, test a read-only call first, for example `GET https://usea-prod.storage-defender.ibm.com/v2/mcm/...` with an API key made in DMS, and record the result.

---

## 3. BRS (IBM Cloud Backup and Recovery)

BRS is Cohesity's v2 API behind an IBM hostname. The `/v2/data-protect/...` paths match section 1. Two things differ: IAM tokens, not Cohesity tokens; and a tenant header on every call. Nothing here has been run.

### 3.1 Get an IAM bearer token

From docs, not run: IBM Cloud IAM docs; BRS `sdk-gs` (2025-12-12)

```bash
IAM_TOKEN=$(curl -s -X POST https://iam.cloud.ibm.com/identity/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d "grant_type=urn:ibm:params:oauth:grant-type:apikey&apikey=${IC_API_KEY}" \
  | jq -r '.access_token')
# Or, when logged in with the CLI:  IAM_TOKEN=$(ibmcloud iam oauth-tokens --output json | jq -r '.iam_token' | sed 's/^Bearer //')
```

### 3.2 Find the instance endpoint

From docs, not run: BRS `endpoints` (2025-08-27), `backup-recovery-cli-intro` (2026-09-08)

```bash
# Public:  https://<INSTANCE_ID>.<REGION>.backup-recovery.cloud.ibm.com/v2
# Private: https://<INSTANCE_ID>.private.<REGION>.backup-recovery.cloud.ibm.com/v2  (also TCP 29991 for data)
ibmcloud resource service-instance <INSTANCE_NAME> --output json | jq '.[0].extensions.endpoints'
```

- Both endpoints are always on. Neither can be turned off.
- The dashboard UI is public only. A VPE covers the API and CLI only.
- CBR rules on `backup-recovery` cover this API.

### 3.3 List protection groups

From docs, not run: BRS `sdk-gs` (2025-12-12), `at_events` (2025-08-27)

```bash
BRS=https://${INSTANCE_ID}.${REGION}.backup-recovery.cloud.ibm.com/v2
curl -s "${BRS}/data-protect/protection-groups" \
  -H "Authorization: Bearer ${IAM_TOKEN}" \
  -H "X-IBM-Tenant-Id: ${TENANT_ID}/" \
  -H 'Accept: application/json'
# The tenant ID value ends in "/".
```

### 3.4 Other BRS-specific paths

From docs, not run: BRS `migrate-dsc-to-connector-agent` (2026-06-26), Go SDK page (2026-08-05)

| Path | What it is |
|---|---|
| `/v2/data-protect/...` | Same as the Cohesity cluster (sources, policies, protection groups, runs, recoveries) |
| `/v2/data-source-connections` | Connections that group Data Source Connectors |
| `/v2/data-source-connectors` | The connectors (VPC VSI, VMware OVA, Kubernetes Helm) |
| `/v2/connector-agents` | The newer Connector Agent (Jun 2026) |
| `https://manager.backup-recovery.cloud.ibm.com/heliosreporting/api/v1` | Reporting (Manager) API, one for all instances |

- API reference: `https://cloud.ibm.com/apidocs/backup-recovery`. It did not load when tried on 24 Sep 2026, so rate limits and the full endpoint list are unchecked.
- SDK: Go only, `github.com/IBM/ibm-backup-recovery-sdk-go`, package `backuprecoveryv1`.
- CLI and Terraform equivalents: `cli.md` section 6.
