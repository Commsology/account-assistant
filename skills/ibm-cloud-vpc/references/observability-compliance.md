# Monitoring agent and the compliance scan

Run in a lab on 3 November 2026 (us-east). Every item is **tested** unless it says otherwise.

## O1. The monitoring agent works with no route to the internet. [tested]
- Send metrics over the private collector `ingest.private.us-east.monitoring.cloud.ibm.com`, port 6443, service endpoint range `166.9.0.0/16`. Allow it in the server's network ACL both ways.
- The default agent package needs `dkms` and downloads a probe, so it fails offline. Use the **slim** package (no dependencies, about 330 MB) and set `SYSDIG_AGENT_DRIVER=universal_ebpf` (kernel 5.8 or later). Copy the package through a jump host.
- In `/etc/default/dragent` the line must not start with `export`, or the driver setting is ignored.

## O2. The compliance scan needs three things, and one policy is easy to miss. [tested]
- App Configuration with its configuration aggregator (All regions, periodic collection on), a trusted profile, and the account added under Sources in the Workload Protection console. No command was found for the Sources step.
- The trusted profile trusts the Workload Protection instance CRN. It needs Configuration Aggregator Reader and Manager on App Configuration **and Viewer and Usage Report Viewer on the Enterprise service**. Without the Enterprise policy the source stayed `Configuring` for over 25 minutes while the account showed `Connected`. After adding it the source went `Active` within about ten minutes, and Inventory showed the account's resources.
- There is no role named Configuration Aggregator Manager. Use the generic Manager role.
- A session that blocks "permission grants" refuses the console Save on Define an aggregation and every `trusted-profile-*` command. Run them yourself.

## O3. Results follow the aggregator's schedule, which is once a day. [tested]
- After a fix, the control stays failed until the next periodic run (the page shows the time). Switching collection off and on does not start a run. On-demand collection needs the Enterprise plan [cited from the console banner].
- [tested, 4 November 2026] The aggregator's next run came 24 hours after the first (11:43 UTC against 11:48 UTC the day before). A VPC rebuilt under the same name with a flow log passed the flow log control in that run, with its new VPC id. Per-control query: `GET /api/cspm/v1/cloud/resources?controlId=<id>&providerType=IBM&resourceKind=vpc`, which returns `passed` and `lastSeenDate` for every VPC in the account.
- Results API: `GET /api/cspm/v1/compliance/requirements`, and per control the `resourceApiEndpoint` it returns. Header `IBMInstanceID`. Results hold every team's resources in the account.

## O4. IBM's pages disagree on the Lite plan. [cited, conflict]
- App Configuration's aggregator page says all plans except Lite have the aggregator. The CSPM page says it is included in Lite. A Lite instance shows the **Define an aggregation** button; saving on Lite was not tested.
