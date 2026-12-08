---
name: ibmcloud-cli-scripting-patterns
description: >
  Use when writing IBM Cloud CLI automation scripts, deployment scripts, or
  teardown scripts. Keyword triggers: "ibmcloud script", "deploy script",
  "destroy script", "ibmcloud automation", "ibmcloud json", "ibmcloud jq",
  "wait for resource", "ibmcloud REST API", "ibmcloud interactive prompt",
  "idempotent teardown".
---

# IBM Cloud CLI Scripting Patterns

Reusable patterns for writing robust `ibmcloud` CLI automation scripts.

## Resource ID Lookup by Name

The CLI returns human-readable output by default. Always use `--output json | jq`
to extract IDs programmatically:

```bash
# Standard pattern: look up ID by name
VPC_ID=$(ibmcloud is vpcs --output json \
  | jq -r ".[] | select(.name==\"${VPC_NAME}\") | .id")

# Service instances use a different structure (array with [0])
KP_INSTANCE_ID=$(ibmcloud resource service-instance "$KP_NAME" --output json \
  | jq -r '.[0].guid')

# Nested lookups (e.g., default security group from VPC)
DEFAULT_SG_ID=$(ibmcloud is vpc "$VPC_ID" --output json \
  | jq -r '.default_security_group.id')
```

**Gotcha:** `ibmcloud is` commands return a flat array. `ibmcloud resource`
commands return an array where the instance is at index `[0]`.

## REST API for Operations the CLI Can't Do

Some operations require the REST API. Common case: creating a multi-zone cluster
(CLI only accepts one `--zone` flag; API accepts a zones array).

```bash
# Get IAM token for API calls
IAM_TOKEN=$(ibmcloud iam oauth-tokens --output json | jq -r '.iam_token')

# Get resource group ID
RG_ID=$(ibmcloud resource group "$RESOURCE_GROUP" --output json \
  | jq -r '.[0].id // .id')

# Make API call
curl -s -X POST "https://containers.cloud.ibm.com/global/v2/vpc/createCluster" \
  -H "Authorization: ${IAM_TOKEN}" \
  -H "X-Auth-Resource-Group: ${RG_ID}" \
  -H "Content-Type: application/json" \
  -d @- << EOF
{
  "name": "${CLUSTER_NAME}",
  ...
}
EOF
```

**IAM tokens expire after ~60 minutes.** For long-running scripts, re-fetch
before each API call or at the start of each major step.

## Wait-for-State Polling

Long-running operations (cluster creation, service provisioning) need polling:

```bash
wait_for_state() {
  local description=$1
  local command=$2
  local target_state=$3
  local interval=${4:-30}
  local max_attempts=${5:-360}

  local attempt=0
  while true; do
    local current_state
    current_state=$(eval "$command") || true
    if [[ "$current_state" == "$target_state" ]]; then
      echo "${description} reached '${target_state}'"
      return 0
    fi
    attempt=$((attempt + 1))
    if [[ $attempt -ge $max_attempts ]]; then
      echo "ERROR: ${description} did not reach '${target_state}'"
      return 1
    fi
    echo "  ${description}: '${current_state}' (${attempt}/${max_attempts})"
    sleep "$interval"
  done
}

# Usage:
wait_for_state "Cluster" \
  "ibmcloud oc cluster get --cluster ${CLUSTER_NAME} --output json | jq -r '.state'" \
  "normal" 60 240
```

### Wait-for-deletion variant

For resources that disappear rather than reaching a target state:

```bash
# Poll until the command fails (resource gone)
while ibmcloud oc cluster get --cluster "$CLUSTER_NAME" &>/dev/null; do
  echo "Still deleting..."
  sleep 30
done
```

## Interactive Prompt Bypass

Several `ibmcloud` commands have interactive confirmation prompts. Most accept
`-f` / `--force`, but some don't:

```bash
# Most delete commands: use -f flag
ibmcloud is vpc-delete "$VPC_ID" -f
ibmcloud resource service-instance-delete "$NAME" -f

# Transit Gateway connection-create: pipe "y"
echo "y" | ibmcloud tg connection-create "$TGW_ID" \
  --name "$CONN_NAME" \
  --network-type vpc \
  --network-id "$VPC_CRN"

# For scripts using read -p confirmation prompts
echo "destroy" | ./destroy.sh
```

## Idempotent Teardown Scripts

Teardown scripts must be re-runnable — a partial failure shouldn't prevent a
second run from completing. Two techniques:

### Pre-check existence

```bash
if ibmcloud resource service-instance "$SVC_NAME" &>/dev/null; then
  ibmcloud resource service-instance-delete "$SVC_NAME" -f --recursive
else
  echo "'${SVC_NAME}' not found — skipping"
fi
```

### Suppress errors on deletion

```bash
# For commands where "not found" is acceptable
ibmcloud is subnet-delete "$SUBNET_ID" -f 2>/dev/null || true
```

Use pre-check for top-level steps (clearer logs). Use `|| true` for sub-steps
within a loop.

## Multi-Zone Resource Management

Use bash arrays and associative arrays to manage per-zone resources:

```bash
ZONES=(us-south-1 us-south-2 us-south-3)
declare -A SUBNET_CIDRS=(
  [us-south-1]=10.20.10.0/24
  [us-south-2]=10.20.20.0/24
  [us-south-3]=10.20.30.0/24
)
declare -A SUBNET_IDS=()

# Create resources per zone
for zone in "${ZONES[@]}"; do
  subnet_name="${NAME_PREFIX}-subnet-${zone}"
  ibmcloud is subnet-create "$subnet_name" "$VPC_ID" \
    --zone "$zone" --ipv4-cidr-block "${SUBNET_CIDRS[$zone]}"

  SUBNET_IDS[$zone]=$(ibmcloud is subnets --output json \
    | jq -r ".[] | select(.name==\"${subnet_name}\") | .id")
done
```

**Naming convention:** Embed the zone in resource names (`${PREFIX}-subnet-${zone}`)
so teardown scripts can reconstruct names without storing IDs.

## Script Skeleton

```bash
#!/usr/bin/env bash
set -euo pipefail

# Config block — all tunables at the top
IBMCLOUD_API_KEY="${IBMCLOUD_API_KEY:?Set IBMCLOUD_API_KEY}"
ACCOUNT_ID="${ACCOUNT_ID:?Set ACCOUNT_ID}"   # never rely on the CLI's default
REGION="us-south"
RESOURCE_GROUP="my-rg"
NAME_PREFIX="my-project"

# Derived names
CLUSTER_NAME="${NAME_PREFIX}-cluster"
VPC_NAME="${NAME_PREFIX}-vpc"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

# Login — always pin the account and region, then read the target back.
# This is necessary but NOT sufficient: the target can move between later
# commands if anything else on the machine touches the CLI. See
# "Treating the CLI target as session state" below.
ibmcloud login --apikey "$IBMCLOUD_API_KEY" -c "$ACCOUNT_ID" -r "$REGION"
ibmcloud target -g "$RESOURCE_GROUP"
ibmcloud target --output json | jq -e --arg a "$ACCOUNT_ID" \
  '.account.guid == $a' >/dev/null || { echo "ERROR: wrong account"; exit 1; }

# ... steps ...
```

## Quick Reference

| Pattern | When |
|---------|------|
| `--output json \| jq` | Every time you need an ID |
| `login -c "$ACCOUNT_ID"` | Every login, when the key can reach >1 account |
| `REST API + IAM_TOKEN` | CLI doesn't support the operation |
| `wait_for_state` | Cluster creation, service provisioning, ODF |
| `echo "y" \|` | Interactive prompts without `-f` flag |
| `2>/dev/null \|\| true` | Deletion in teardown scripts |
| `declare -A` + zone loop | Multi-zone resource management |
| `${NAME_PREFIX}-<type>-${zone}` | Naming convention for teardown discoverability |

## Bare Metal Server Lifecycle

Bare metal servers have a different lifecycle from VSIs. Key differences:

### Create-time-only flags

These flags can ONLY be set at create time — they cannot be added later:

```bash
ibmcloud is bare-metal-server-create \
    --name "$BM_NAME" \
    --zone "$ZONE" \
    --profile "$PROFILE" \
    --image "$IMAGE_ID" \
    --keys "$KEY_ID" \
    --pnic-subnet "$SUBNET_ID" \
    --pnic-name "pnic-01" \
    --pnic-sgs "$SG_ID" \
    --metadata-service true \
    --user-data "$user_data" \
    --resource-group-name "$RG" \
    --output json
```

- **`--metadata-service true`** — Enables HTTP metadata endpoint (169.254.169.254)
  for Cloudbase-Init. Without it, user-data never runs on BM.
- **`--pnic-sgs`** — Security group on the physical NIC. Cannot be added after creation.

### Stop before delete (required)

Unlike VSIs, bare metal servers MUST be stopped before deletion:

```bash
ibmcloud is bare-metal-server-stop "$BM_ID" --type hard -f
# Wait for stopped state
wait_for_state "BM server" \
  "ibmcloud is bare-metal-server $BM_ID --output json | jq -r '.status'" \
  "stopped" 10 60
# Now delete
ibmcloud is bare-metal-server-delete "$BM_ID" -f
```

### Orphaned network interfaces after BM deletion

BM network interfaces can linger after server deletion, blocking subnet deletion.
The error message references NICs that no longer have a parent server:

```
Error: subnet_in_use_network_interface_exists
Cannot delete the subnet while it is in use by one or more network interfaces.
```

**Fix:** Wait for BM deletion to fully propagate (~2 minutes), then retry:

```bash
# Wait for BM to disappear from API
while ibmcloud is bare-metal-server "$BM_ID" --output json &>/dev/null; do
  echo "BM still deleting..."
  sleep 10
done
# Wait additional time for NIC cleanup propagation
sleep 30
# Retry subnet deletion
ibmcloud is subnet-delete "$SUBNET_ID" -f
```

### Never use reinitialize

`bare-metal-server-initialization-replace` (reinitialize) breaks networking —
even Ubuntu loses connectivity after reinitialize. Always delete and create fresh.

### Provisioning time

BM provisioning takes ~10-15 minutes (vs ~2-5 for VSIs). Continuous billing —
no suspend/resume billing like VSIs.

## Common Mistakes

### Not quoting jq select expressions

```bash
# Wrong — shell expands $VPC_NAME before jq sees it, breaks on special chars
jq ".[] | select(.name==$VPC_NAME)"

# Right — escape the inner quotes
jq ".[] | select(.name==\"${VPC_NAME}\")"
```

### Forgetting --recursive on service-instance-delete

Without `--recursive`, instances with bindings, keys, or aliases fail to delete.
Always include it for teardown scripts.

### Logging in without pinning the account

An API key that can reach several accounts does not make `ibmcloud login` pick the
one you mean. Without `-c`, the CLI selects a default, and every later command runs
somewhere you did not intend.

```bash
# Wrong — lands on whichever account the CLI defaults to
ibmcloud login --apikey "$IBMCLOUD_API_KEY"

# Right — pin the account, then verify
ibmcloud login --apikey "$IBMCLOUD_API_KEY" -c "$ACCOUNT_ID"
ibmcloud target   # read the Account line back before any write
```

This is worst on deletes. A `group-delete` aimed at the wrong account fails with
**"Resource group 'x' was not found"** — which reads exactly like "already deleted,
nothing to do". If the name happens to exist in the account you landed on, it
succeeds instead, against the wrong resource. Re-read `ibmcloud target` after every
login, and again after any command that reports "not logged in" and forces you to
re-authenticate mid-script.

### Treating the CLI target as session state

**It is not.** Region and resource group live in a single file, `~/.bluemix/config.json`
(`{"Region": "eu-de", "ResourceGroup": {...}}`), shared by every process running as that
user. Any other shell, script, agent session or CI job on the same machine can move your
target **between two of your own commands** — not just at login.

`ibmcloud login --apikey` without `-r` is the worst offender: it rewrites the config
wholesale rather than setting one field, so a concurrent session logging in repeatedly
will silently drag your region wherever its own defaults point.

Observed 15 September 2026: a session logged in with `-r eu-de`, listed eu-de resources
successfully, and two commands later `ibmcloud is key-create` created the key in
**eu-gb** under a resource group it had never targeted. A second session's bare
`ibmcloud login --apikey` between the two commands was the cause.

```bash
# Wrong — the target may have moved since the last command
ibmcloud is key-create my-key @key.pub

# Right — pin region and RG in the SAME shell invocation as the command
ibmcloud target -r "$REGION" -g "$RESOURCE_GROUP" >/dev/null
ibmcloud is key-create my-key @key.pub --resource-group-name "$RESOURCE_GROUP"
```

**`ibmcloud is` subcommands have no region flag.** Verified on `is key-create`: it accepts
`--resource-group-id` / `--resource-group-name` and nothing for region. Config is the only
lever, which is why the pinning has to be adjacent rather than at the top of the script.

**Verify region from the CRN, not from your intent.** Every created resource returns a CRN
whose fifth field is the region. That is the cheapest post-condition there is:

```bash
CRN=$(ibmcloud is key-create my-key @key.pub --output json | jq -r .crn)
[[ "$(cut -d: -f6 <<<"$CRN")" == "$REGION" ]] || { echo "ERROR: landed in $(cut -d: -f6 <<<"$CRN")"; exit 1; }
```

### IBMCLOUD_HOME does not isolate concurrent sessions

The obvious fix — give each session its own config directory — **does not work**, and it
fails in a way that looks like a broken install:

```
'is' is not a registered command. Check your list of installed plug-ins.
```

Plugins are resolved relative to `IBMCLOUD_HOME`, so pointing it at a fresh directory
loses the plugin registry. Symlinking `~/.bluemix/plugins` into the new location does
**not** restore it (tried; same error). There is no supported per-session config isolation.

So concurrency has to be handled by coordination, not by sandboxing: agree who owns the
CLI for a window, pin adjacently, and verify the CRN of anything created. When two
sessions are both creating billable resources, the safer answer is for one to wait.

### Using -uall with git status in IBM Cloud repos

IBM Cloud repos can be enormous. Never use `git status -uall`. Use `git status`
without the flag.

### Assuming resource group exists

In deploy scripts, always create-if-not-exists:

```bash
if ! ibmcloud resource group "$RESOURCE_GROUP" &>/dev/null; then
  ibmcloud resource group-create "$RESOURCE_GROUP"
fi
ibmcloud target -g "$RESOURCE_GROUP"
```
