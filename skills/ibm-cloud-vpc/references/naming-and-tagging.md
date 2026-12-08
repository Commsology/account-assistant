# Naming and tagging: a pattern to copy

A practice, not an IBM rule. Label: **reported**.

## The rule
Nothing in the Default resource group, everything tagged, and no names IBM made up.

- Pass the resource group on every create command (`--resource-group-name`, or `-g` for service instances), even when `ibmcloud target -g` is set. Many commands use the targeted group, or Default, when none is given. In Terraform set `resource_group` on every resource that takes it.
- Name every resource: `<prefix>-<vpc>-<what>[-<zone>][-<nn>]`, lower case, at most 63 characters. Examples: `demo-prod-web-z1`, `demo-prod-web-sg`, `demo-prod-web-z1-01-boot`, `demo-prod-web-z1-01-vni0`, `demo-tgw-us-east`.
- Service instances (Key Protect, Secrets Manager, Object Storage, DNS, Cloud Logs, Monitoring, Backup and Recovery, Transit Gateway) go in the same group.
- Pin region and resource group in the same command as any write.
- Use user tags for the project and a code for the owner. Which resources take which tags is in `security-identity.md` (I5, I6).
- Example tags: `project:<name>` and `owner:<code>`.

## Checks to build
- A wrapper around `ibmcloud` that refuses to run unless `IBMCLOUD_HOME` is a folder of your own.
- A collector that only reads and writes JSON.
- Checks that read a saved JSON file, so they can be tested offline: a resource outside the expected group, a name without the prefix, a missing tag. Access groups appear in search with `family: iam` and take no tags.

## For other projects
- Read the group from `ibmcloud is` JSON, never from `resource search` text (`cli-api.md`, A2).
- Filter listings to your own resources (`... | grep <prefix>`); in a shared account, listings show other teams' names and the console shows the account number.
