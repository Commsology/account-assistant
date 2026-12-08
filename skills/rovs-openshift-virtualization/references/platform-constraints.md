# What you may and may not change on a ROVS cluster

ROVS is OpenShift Virtualization delivered as an **add-on** (`openshift-vs`) on
ROKS. The add-on **cannot be disabled and has no configuration options**. That
single fact drives most of what follows.

## Objects IBM owns

**Do not edit the `HyperConverged` CR.** It carries
`app.kubernetes.io/created-by: addon-openshift-virtualization`. Edits are liable
to be reverted on the next add-on reconcile, and you are modifying an
IBM-managed resource.

**Ask the cluster rather than trusting a list.** Every object the add-on created
is labelled:

```bash
oc get subscription -A -o custom-columns=\
NS:.metadata.namespace,NAME:.metadata.name,OWNER:.metadata.labels.app\.kubernetes\.io/created-by
```

An absence in a manifest is the weakest kind of evidence. The label is direct.

### When you need to change migration behaviour

Use a **`MigrationPolicy`** — cluster-scoped, customer-owned, and it applies to
both compute live migration and the storage copy:

```yaml
apiVersion: migrations.kubevirt.io/v1alpha1
kind: MigrationPolicy
metadata: { name: throttle }
spec:
  bandwidthPerMigration: 512Mi
  completionTimeoutPerGiB: 300
  selectors:
    namespaceSelector: { kubernetes.io/metadata.name: my-project }
```

Verified applying as a normal cluster administrator on ROVS 4.21.27, and the
spec persisted. Fields: `bandwidthPerMigration`, `completionTimeoutPerGiB`,
`allowAutoConverge`, `allowPostCopy`, `allowWorkloadDisruption`, `selectors`.

⚠️ **The throttle is real and large.** The same 40 GiB volume: ~95 seconds with
no policy, **69 minutes 52 seconds** at `bandwidthPerMigration: 10Mi` — 9.77
MiB/s against a 10 MiB/s cap. And **the copy is the whole volume, not the used
space**: 13 GiB written to a 40 GiB disk still transfers 40 GiB.

## Operators

**Blocked from OperatorHub:** OpenShift Virtualization, NMState, and Node
Maintenance. The add-on owns those three exclusively.

**Everything else installs normally** — OADP, Veeam Kasten, MTV, monitoring,
logging. Only those three are blocked.

**MTV is not installed.** If you are migrating off vSphere, installing it is
your job, and you own its lifecycle. It installs cleanly.

**ODF is not part of this add-on.** It is a separate create-time choice when you
order the cluster, against File Storage for VPC, and appears under its own
add-on in `openshift-storage`.

## Things that look broken and are not

**`HyperConverged.spec.vmStateStorageClass` is empty**, and that is fine.
Persistent vTPM works anyway — KubeVirt falls back to the default virtualization
storage class on its own. A reader who sees the empty field, remembers "do not
edit HyperConverged", and concludes vTPM is impossible has been misled by the
combination. It needs no edit.

**There is no in-cluster OAuth.** ROKS does not run `oauth-openshift`, so that
hostname does not resolve and a 503 against it is not a fault.

**`oc` hanging is usually a network restriction.** The cluster API can sit
behind an IBM Cloud context-based restriction allowing only named IPs and the
cluster's own VPC. From a new network or machine it times out. That is not
credentials and not a dead cluster — compare your public IP with the CBR zone
first.

Re-enabling such a rule replaces it **in its entirety**. Dump it, change the one
field, and apply the whole thing back:

```bash
ibmcloud cbr rule <id> --output json > rule.json
# edit enforcement_mode, keep contexts and resources exactly
ibmcloud cbr rule-update <id> --file rule.json
```

Check your own IP is in the zone **before** enabling, or you lock yourself out.

### ⚠️ A CBR rule needs the VPC's public gateway IPs, not just the VPC

**Measured: adding a CBR rule broke the OpenShift web console silently, and it
took six days to notice.** Sign-in gave only *"Authentication error"*. Nothing
named the restriction, and everything else looked healthy — `oc` worked, the
console route returned 200, the `console` cluster operator said `Available=True`,
and the allowed zone contained the user's IP and the cluster's VPC.

The console pods' own log named it:

```
failed a caching attempt: request to OAuth issuer endpoint
https://<master>:31809/oauth/token failed: context deadline exceeded
```

**Port 31809 is the OAuth issuer, not 31228 which is the API.** The console pods
reach it **over the public network**, so they arrive from the subnet's **public
gateway** — which a `vpc` entry in the zone does not cover.

IBM documents this requirement. The fix is one address:

```bash
ibmcloud is subnets --output json     # find the subnet's public_gateway
ibmcloud is public-gateways           # read its floating IP
# add that IP to the CBR zone as type ipAddress, then restart the console pods
```

**A working `oc` is not evidence the restriction is correctly scoped.** The API
and the OAuth issuer are different ports on different traffic paths.

## Metrics

KubeVirt metrics may show zero series until the `ServiceMonitor` scraping them
exists. If VM dashboards are empty, check that before concluding the metrics are
unavailable on ROVS.
