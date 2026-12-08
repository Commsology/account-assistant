# Security and identity

Security groups, network ACLs, tags, IAM, private endpoints, key and secret services, access restrictions. Labels: **tested**, **cited**, **reported**.

## Security groups and ACLs

### I1. "All" does not mean every protocol. [reported]
- Looks right: a CLI rule with protocol `all` lets everything through.
- Actually: `all` maps to `icmp_tcp_udp`. ESP (IP protocol 50) is not included. It passes only with an explicit `esp` rule at both the security group and the network ACL, created with a recent REST API version (`2025-12-09` accepted `esp`, `any` and `all`; integer `50` and string `"50"` were rejected). The console may show a blank protocol column.
- Do: add explicit ESP rules at both layers for IPsec transport that is not NAT-T.
- Also: `all` is deprecated in the installed CLI (`vpc-infrastructure` 17.3.1). `network-acl-rule-add ... allow ... all` prints a notice and stores `icmp_tcp_udp`; the same with `deny` stores `any`. So one word becomes two different protocols. Use `icmp_tcp_udp` for allow and `any` for deny. [tested, series 2 run, 29 October 2026]
- Not re-tested for this skill.

### I2. A packet must be allowed at both layers. [reported]
- Security group allow plus ACL deny blocks the packet. ACLs are stateless: allow the replies too [the stateless point is inferred, not recorded in the sources].

### I3. IBM's default-rule pages disagree with the lab. [tested]
- IBM's pages contradict each other, and the lab output, on the default network ACL rules and the default security group rules. 
- Do: print the default rules from a fresh VPC before you write about them.

### I4. Security group quota. [reported]
- One lab account showed five user security groups per VPC, not counting the default. Check `docs:vpc?topic=vpc-quotas` and the live account.

## Tags

### I5. Which resources take which tags. [tested]
- A resource group accepts user tags. An access group and an API key do not. The default security group, default network ACL and default route table of a VPC accept user tags.
- A service ID accepts user tags (`tag-attach --resource-name`). A Schematics workspace does too. A service authorization has no name or tag option.
- IBM's tag page advises against personal information, such as a name, in tags, because tags are visible account-wide [cited: `docs:account?topic=account-tag`]. An `owner:<person-name>` tag goes against that; use a code.
- Not yet tested for every VPC resource type (floating IP, VPN, volume, snapshot). Run `ibmcloud resource tag-attach` per type before you claim it.

### I6. User, access and service tags do different jobs. [cited]
- User tags: cost, search, backup policies. Access management tags: IAM access policies, `key:value` only, 250 per account. Service tags: set by a service. Lower-cased, up to 128 characters, visible account-wide. `docs:account?topic=account-tag`.
- Trap: an access tag on a volume does not feed a backup policy.
- The "everything tagged, nothing in Default" rule is a practice, not an IBM rule.

## Resource groups and the Default group

### I7. Where floating IPs and boot volumes land. [cited, not tested]
- IBM's VPC permissions page says floating IPs and boot volumes are created in the Default resource group. This was not tested. Pass the group on every create and check the result.

### I8. Resource search lies about resource groups. [tested]
- See `cli-api.md` (A2). Use `ibmcloud is` JSON for the group of a VPC resource.

## IAM

### I8a. In a shared account, you cannot prove your authorization is enough. [tested]
- On 28 October 2026 the test account already held account-wide authorizations: `server-protect` to `kms` (Reader) and `is` `flow-log-collector` to `cloud-object-storage` (Writer). A narrower authorization of your own (for example scoped with `--target-resource-group-id`) then proves nothing: the encryption or flow log works either way.
- Do: list `ibmcloud iam authorization-policies --output json` for the same source and target before you claim yours is what makes something work. Scope the target, not the source: IBM says not to filter VPC source services by resource group [cited: `docs:vpc?topic=vpc-vpc-encryption-planning`].

### I9. Trusted profile claim rules from the CLI fail to match. [reported]
- Actually: `ibmcloud iam trusted-profile-rule-create --conditions` wraps values in extra JSON quotes, so the rule never matches and nothing errors. Use the IAM REST API.
- Related: a server can log in with its own identity (trusted profile, compute resource identity) with no stored key. `docs:cli?topic=cli-vsi-cri-login` [cited].
- Not re-tested.

### I10. The route daemon cannot use the public IAM endpoint everywhere. [reported]
- On one account the public token endpoint was blocked by client ID enforcement (`BXNIM0454E`). The server's metadata service token (`169.254.169.254/instance_identity/v1/iam_token`) worked.

## Private endpoints and access restrictions

### I11. A virtual private endpoint made with `--subnet` can have no IP. [reported]
- Actually: the VPE showed `"ips": []` and state `stable`. Reserve an IP and bind it. Not re-tested.

### I12. A private endpoint has its own security group. [reported]
- Connectors "registered successfully" while the endpoint's group blocked 443 and 29991. Check it first when a service is reachable by name but not by port.

### I13. Context-based restriction (CBR) traps. [reported]
- Enforcement mode `report` was rejected for the Kubernetes service with HTTP 400, so you cannot watch a rule before it blocks. Check each service you use.
- Other CBR notes there (rule stalling a worker reload, no events from enforced rules) are single observations and left out.

## Key and secret services

### I14. Certificates belong in Secrets Manager. [cited]
- The load balancer API example on `docs:vpc?topic=vpc-load-balancers` uses a `cloudcerts` CRN. That is Certificate Manager, retired. The same page's console steps use Secrets Manager. Create an authorization between VPC Infrastructure Services and Secrets Manager. The role needed (SecretsReader or higher) is inferred; confirm in the lab.
- See `current-vs-retired.md` for dates.

### I15. A new security group has no rules, outbound too. [tested]
- Looks right: IBM adds an outbound allow-all rule to every new group. Only the VPC's default security group starts with an outbound allow rule (`outbound-icmp-tcp-udp`) and an inbound rule from itself.
- Actually: `security-group-create` makes a group with no rules. A server in it can send nothing until you add an outbound rule.
- Do: add `security-group-rule-add <group> outbound icmp_tcp_udp` (or the narrow rule you mean) in the same step as the group.

### I16. A rule you do not name gets four random words. [tested]
- `security-group-rule-add` without `--name` gives the rule a name such as `violet-immovable-amendable-zoning`. Rules take no tags, so the name is the only label. Pass `--name` on every rule. ACL rules left unnamed also get a random name [not checked].

### I17. Two security groups that name each other cannot be deleted. [tested]
- `security-group-delete` on either fails with `conflict_field` while the other's rule names it (a bastion group and a maintenance group do this). Delete one rule first. `security-group-rule-delete` takes the rule ID: the name gives `not_found`. (`network-acl-rule-delete` accepts a name.)

### I18. A locked-down ACL blocks DNS. [tested]
- Looks right: allow VPC traffic and TCP 80 and 443 out, deny the rest, and the server can still fetch pages.
- Actually: the server cannot look up a name. Its resolvers are `161.26.0.10` and `161.26.0.11`; the ACL must allow outbound UDP 53 to them and inbound UDP from source port 53. A fetch by IP address worked while a name lookup timed out; after the two UDP rules both worked. DNS over TCP was not tested.

### I19. A locked-down ACL stops a Red Hat server from starting. [tested]
- Looks right: IBM's page for a first RHEL server lists security group rules (TCP 22, 53, 80, 443, UDP 53, ICMP). A server in a subnet whose ACL allows those ports plus VPC traffic should start.
- Actually: the create ends `failed` with `cannot_start_compute` ("Can't start instance because provisioning failed") after about nine minutes. It looks like a bad image: the same image starts in about 80 seconds in a VPC with the default allow-all ACL. Ubuntu and CentOS start in the locked-down subnet.
- What fixed it: an ACL that allows all protocols both ways to `161.26.0.0/16` and `166.8.0.0/14`. IBM's port list plus ICMP did not fix it. Not narrowed: which range, which ports.
- Not the cause: user-data, a named boot volume, a network attachment (VNI), the zone, an open outbound security group.
- IBM page: `vpc-troubleshooting-deploying-RHEL-VSI-new-account` (names security groups only).
