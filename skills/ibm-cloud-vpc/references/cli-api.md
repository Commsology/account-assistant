# CLI and API behaviour

Labels: **tested** (run in the lab), **cited**, **reported**. Scripting patterns (ID lookup, waits, idempotent teardown, REST calls) are in `ibmcloud-cli-scripting-patterns`. Do not repeat them here.

## Tested in the lab on 28 October 2026

### A1. Your own CLI home, or you change someone else's target. [tested]
- One command that ran without a private configuration changed the shared configuration's target. A written brief did not stop it; a guard did.
- Do: `export IBMCLOUD_HOME=<folder of your own>` before login. A wrapper script can refuse to run unless it is set to a private folder. Pin account, region and resource group, and read them back (see `ibmcloud-cli-scripting-patterns`, "Treating the CLI target as session state").
- `IBMCLOUD_HOME` gives the CLI its own `.bluemix` folder, plug-ins included. Every plug-in downloads again (about 200 MB for nine). Linking the shared plug-ins is not needed.

### A2. `ibmcloud resource search` is wrong about resource groups. [tested]
- Looks right: `Resource Group ID: No resource group` means the VPC resource sits outside any group.
- Actually: VPC resources that are in a group show that text. Read the group from `ibmcloud is ... --output json` (`.resource_group`).
- Also: search can print `No resources found` for some seconds after a resource group is created. And it lists access groups with `family: iam`, `type: groups`, which made a hygiene check report the lab's access group as outside the lab group.
- Do: build hygiene checks on JSON from `ibmcloud is` and `tg`, not on the text output of search.

### A3. Help flags. [tested]
- `--help` fails on two-word commands; `-h` works. Plug-in commands (`ibmcloud is ...`) need a login even for help.
- Schematics is worse: `ibmcloud schematics workspace upload -h` (and `list`, `get`, `delete`) fails with `'workspace upload' is not a registered command`. `ibmcloud schematics workspace help upload` works. `ibmcloud schematics plan -h` works.

### A4. Which variable holds the key. [tested]
- The CLI reads `IBMCLOUD_API_KEY`. The Terraform provider reads `IC_API_KEY` first and also `IBMCLOUD_API_KEY` [cited: provider 2.8.1 docs]. A Terraform run with only `IBMCLOUD_API_KEY` set worked. One variable is enough for both tools.

### A5. Names are reusable at once. [tested]
- A deleted resource group's name and an access group's name can be used again immediately.

### A5a. `ibmcloud is zones <region>` ignores the region. [tested]
- Looks right: `ibmcloud is zones us-south` lists us-south's zones.
- Actually: the argument is ignored with no error, and the targeted region's zones are listed. `-h`: "List all zones in the target region", usage `ibmcloud is zones [--output JSON] [-q, --quiet]`.
- Do: `ibmcloud target -r <region>` first, and read the region from the output's first line.

### A5b. `access-group-service-id-add` takes the UUID, not the name. [tested]
- With the service ID's name it fails with `Service ID '<name>' was not found.`, even long after creation. Usage is `GROUP_NAME SERVICE_ID_UUID`. Use `$(ibmcloud iam service-id <name> --uuid)`.

### A5c. Schematics: wait for `INACTIVE`, and expect its own tag. [tested]
- A plan sent while the workspace is `CONNECTING` (scanning an upload) fails with 409, message ID M1005, "The workspace was temporarily locked". Poll `workspace get --output json | jq -r .status` until `INACTIVE`.
- A job's status starts as `CREATED`, not `INPROGRESS`; a wait loop that stops on anything but `INPROGRESS` stops too early.
- Schematics adds a user tag `schematics:<workspace-id>` to the workspace and to resources it creates directly (the VPC got it; resources tagged through `ibm_resource_tag` did not).
- No API key goes into the workspace: jobs run with the caller's login, and the job log names the caller as owner.
- IBM's version page names Terraform 1.12 the default while its own schedule restricts new 1.12 workspaces from 31 July 2026 [cited]. Set `type` explicitly (`terraform_v1.14` worked).

### A5d. Tag changes reach search in under a minute. [tested]
- After `tag-attach` and `tag-detach` on a resource group, search showed the old tags three seconds later and the new ones within a minute. Wait and re-read before you check tags by search.
- `name:demo-* AND NOT tags:"project:demo"` works as a search query: it found the one untagged resource (an access group, which cannot take tags).

## Reported, not re-tested

### A6. An empty listing is not proof of nothing. [reported]
- A `Not logged in` message parsed as an empty list gave a false teardown report. Check the exit status and the login before you trust an empty result.

### A7. The CLI target moves between commands. [reported]
- When another session touches the shared configuration, a `group-delete` can hit the wrong account. Covered in `ibmcloud-cli-scripting-patterns`. The tested trap above (A1) is the same failure seen in the lab.

### A8. CLI help and the API disagree sometimes. [reported]
- Examples: VNI and spoofing flags. Prefer a command you ran, and say so.
- Load balancers: health arguments are positional in the order `HEALTH_DELAY HEALTH_RETRIES HEALTH_TIMEOUT HEALTH_TYPE`; there is no `--health-delay`. `--default-pool` needs the pool ID, though `--help` shows a name (`pool_not_found`). Back-to-back changes fail with `load_balancer_update_conflict` until the load balancer is `active`. A network load balancer rejects reserved-IP members (`member_invalid_nlb_target`) although the CLI offers `--target-type reserved_ip`; IBM's comparison chart is right.
- A route-mode NLB is one zone; a single NLB is one zone too [cited, `network-load-balancers`].

### A9. `ibmcloud cos` setup side effects. [reported]
- COS create stops to ask which deployment to use. COS set-up overwrote the local `ibmcloud cos` CRN setting. Appending a key to `.env` joined it to the previous line. An rclone upload with the IAM API key got 403.

### A10. Deleting Object Storage is slow. [reported]
- A deleted COS instance sits in a 7-day reclamation window, and its resource group cannot be deleted until reclamation clears. Reclamation can be forced early (`GET /v1/reclamations` to check).

### A11. Logging CLI. [reported]
- `ibmcloud logs query --tier frequent_search` returned nothing for queries that `--tier archive` answered. Activity Tracker events from the `global` location fell to a dead default target for six weeks; add `global` to the route.

### A12. Terraform. [reported]
- `TF_VAR_` environment variables override `terraform.tfvars` silently (reported, not re-tested). Plan-time checks help.

## Tested in the lab

### A13. Deprecated option names still exist, and one of them fails. [tested]
- `network-acl-rule-add --before-rule-id` works and prints a deprecation notice; the current option is `--before-rule`. `network-acl-create --source-acl-id` prints the notice and then fails with `No resource found with ID or name:`, as if the value were empty. The help text of `network-acl-rule-add` still shows `--before-rule-id` in one example.

### A14. A shell loop that splits a string on spaces fails in zsh. [tested]
- `for r in "a b"; do set -- $r ...` works in bash and gives one argument in zsh (macOS default). Write explicit commands or a function.

### A15. `ssh -i` does not reach the jump host of `-J`. [tested]
- With a key that is not a default name, `ssh -i key -J user@bastion user@target` fails at the bastion with `Too many authentication failures`. Put the key in an ssh config file (`IdentityFile`, `IdentitiesOnly yes`) and use `-F`. An agent with many keys causes the same failure on a direct connection: add `-o IdentitiesOnly=yes`.

### A16. A script that runs `ssh host` with no command hangs. [tested]
- It opens a shell and waits on stdin. Add a command (`hostname`) in scripted runs. A scripted run of this form stalled for thirty minutes.

### A17. Image names on 29 October 2026. [tested]
- `ibmcloud is images | grep ubuntu` lists the stock images. Newest Ubuntu: `ibm-ubuntu-26-04-1-minimal-amd64-2`. Others: 24.04 and 22.04 minimal. The minimal image has `python3` (3.14.4).

### A18. The `ibmcloud cos` configuration is shared by every session on the machine. [tested]
- It lives in `~/.bluemix/plugins/cloud-object-storage/config.json`, reached through the plug-in folder that `IBMCLOUD_HOME/.bluemix/plugins` links to. `bucket-create` with no CRN of its own used another session's instance. Make a real `plugins` folder in your own `IBMCLOUD_HOME`, link every plug-in except `cloud-object-storage`, and copy that one, so `cos config crn` changes only your copy. `cos objects`, `object-delete` and `bucket-delete` need `--region <region>`; without it they look in the default region and say the bucket is missing.

### A19. A hook that guards `rm` can stop a script. [tested]
- A pre-command hook blocked a command with `rm -f $VAR/*` and one with any `rm` while the worktree was dirty. Use a literal absolute path, or write to a fresh output folder instead of deleting.
