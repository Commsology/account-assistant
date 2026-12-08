# Current against retired offerings

Where IBM's pages mix a live offering with a retired one. Read 28 October 2026 unless noted. Labels: **cited** (IBM page, CLI or catalogue read), **reported** (not re-tested). Nothing here was created or run in the cloud. Short form `docs:` = `https://cloud.ibm.com/docs/`.

| Area | Use now | Retired, deprecated or misleading |
|---|---|---|
| Server interfaces | Virtual network interface with network attachment | Legacy network interface (still works, no new features; fixed at server create) |
| Audit events | Activity Tracker Event Routing to Cloud Logs, Object Storage, App Configuration or Event Streams | Activity Tracker instances and IBM Log Analysis: deprecated 28 March 2024, end of service 30 March 2025 (blog; the Log Analysis date is a search summary) |
| Platform logs | Logs Routing to Cloud Logs | Log Analysis. Flow logs are separate and write only to Object Storage |
| Monitoring | Cloud Monitoring; one agent shared with Workload Protection | Three names for one agent (Monitoring, Sysdig, Workload Protection). Do not install two |
| Certificates | Secrets Manager | Certificate Manager (`cloudcerts` CRN): deprecated 10 Feb 2022, end of support 31 Dec 2022 (search summary). Still in an IBM API example |
| Encryption | Key Protect Standard or Dedicated | Hyper Protect Crypto Services and Unified Key Orchestrator: end of marketing 28 March 2026; existing instances to March 2027. IBM gives 20 and 28 March 2027 on different pages |
| Block volumes | Pick a generation on purpose (`sdp` against tiered) | Mixing generations (see `storage-backup.md`) |
| File shares | Security group access mode, `dp2` | VPC access control mode: end of support 6 May 2027 |
| Backup | Say "Backup for VPC" or "Backup and Recovery" | The bare word "backup"; the `baas_comp_chart` page |
| VPN | Route-mode, zonal or regional gateway | The `vpn-ha` page text that denies regional gateways; client-to-site page lists Classic access |
| Transit Gateway GRE | Unbound GRE; redundant GRE | Bound GRE (`gre_tunnel`); CLI `connection-create-gre` |
| Classic link | Transit Gateway classic connection | `vpc-create --classic-access` (works only where a VPC already had it) |
| Direct Link | Dedicated, Connect (`docs:dl?topic=dl-...`) | Direct Link on Classic 1.0 (`docs:direct-link?...`), end of market |
| Automation | Terraform provider, Terraform IBM Modules, deployable architectures, Projects, Schematics (no one is marked legacy) | "VPC landing zone" is now "Cloud foundation for VPC" and "Landing zone for applications with virtual servers", on three URL trees |
| Tutorials | IBM's current docs | `IBM-Cloud/vpc-transit` repo, archived 1 Sep 2026, still cloned by the transit tutorial |
| Firewalls | FortiGate PayGo tiles (see `firewalls-fortigate.md`) | Classic FortiGate 10 Gbps (ends 31 Dec 2026); Classic vFSA; BYOL tiles still listed; the 2022 `cloud-design-dev` lab repo |
| Images | Look up by OS family at run time | Hard-coded stock names: 1,210 deprecated and obsolete public images were listed in us-east, hidden by default |
| DNS | DNS Services; custom resolver; DNS sharing hub | IBM CLI examples with `vpc-create` and `delegate` (wrong) |

Sources behind the table: `docs:atracker?topic=atracker-about`, `docs:vpc?topic=vpc-logging`, `docs:hs-crypto?topic=hs-crypto-faqs-deprecation-of-ibm-cloud-hyper-protect-crypto-services`, `docs:vpc?topic=vpc-vpc-encryption-planning`, `docs:vpc?topic=vpc-fs-migrate-access-mode`, `docs:vpc?topic=vpc-byol-vpc-about`, `docs:account?topic=account-tag`, `docs:transit-gateway?topic=transit-gateway-gre-connection`.

## Images and licences [cited]
- 66 public images were listed in us-east (Windows Server, RHEL, SLES, Ubuntu, Rocky, CentOS Stream, Debian, Fedora CoreOS, z/OS, Hyper Protect, Red Hat AI). `ibmcloud is images --visibility public --status deprecated,obsolete` shows the old ones with `deprecation_at`.
- Windows, RHEL and SLES stock images include the licence in the hourly price (inferred from the BYOL page; pricing not read). Bring your own licence: import a custom image and pick a BYOL operating system entry (RHEL 7 to 9, SLES 15 and 16, Windows 2012 to 2022). `docs:vpc?topic=vpc-byol-vpc-about`. Whether Windows 2025 is covered was not checked.
- One report says an imported image's boot volume needs the `general-purpose` profile in the virt-v2v method [reported, not re-tested].

## Old notes
- Notes written before 2026 (routing tables, Transit Gateway, flow logs using Data Engine) are leads. Run the command before you rely on it.
