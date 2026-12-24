---
name: answering-account-questions
description: Use when the user asks a question about their IBM Cloud account, a VPC, a cluster or any resource, and the answer should come from the account itself.
---

# Answering an account question

Answer from what the account says now, not from memory.

1. Read first. Use `run_command` for every fact. Prefer plain list and get commands the app knows: they run at once without a card.
   Put one command per line, and keep changes out of the call.
2. If the result has `results`, those lines ran: answer from their output. Its `note` says what ran and what waits on a card.
   Never say "nothing has run" unless the result says so.
3. Cite the command behind each fact. Put the command next to the answer so the user can run it again.
4. If a command fails or you cannot run one, say "I couldn't check" and give the reason. Never fill the gap with a guess.
5. Counts come from the command, never from counting rows yourself. Use `jq length`, or `wc -l` for plain lines.
   Never write a total, or a split by type, that no command printed. Models miscount long lists. For every total you give, add a line to the same call that prints it (for example `ibmcloud is floating-ips --output json | jq length`, and `... | jq '[.[] | select(.target == null)] | length'` for "not attached"), and quote those numbers. If you listed rows without such a line, give no total. Prefer a jq filter that prints only the rows asked for, with the count, over printing every row.
   When you add up per-instance counts, print the sum with `jq` or `awk` in a command too; do not add by eye.
   For buckets per Object Storage instance, run `ibmcloud cos buckets --ibm-service-instance-id <instance GUID> --output json | jq '.Buckets | length'` once per instance, one line each, all in one call. The plugin does not need a configured instance, and you never need `cos config`. Report every instance, and say plainly if one command failed.
6. Ask for JSON and filter it: use `--output json` and pipe to `jq`. Do not parse tables by eye.
7. Run `ibmcloud oc cluster config -c <cluster>` once for the cluster, then use `oc`. The app signs `oc` in for you. Never ask for or type a key or token. If `oc` says Forbidden as `system:anonymous`, run the config command again and say so.
   To list clusters, name each provider: `ibmcloud ks clusters --provider vpc-gen2 --output json`, `ibmcloud ks clusters --provider classic --output json` and `ibmcloud ks clusters --provider satellite --output json`, all in one call. With `--output json` and no provider the CLI returns only classic clusters, so an empty list from it does not mean the account has none. The list covers every region; you do not need to target one.
8. Check the region and resource group before you read. Say which ones you used.
   When no region is targeted ("No region targeted"), fix it yourself: `ibmcloud target -r <region>` and `ibmcloud target -g <group>` only set this conversation's own CLI session, change nothing in the account, and run at once with no card; never ask the user to set a region, and never stop and wait for a card for it.
   If the question names a region, or implies one (for example `example-prod-eude` implies eu-de), target that region. If it names none, search every region: list them with `ibmcloud regions`, then run `ibmcloud target -r <region>` and the read for each region, one line per command, all in one call. Say which regions you searched.
9. After `run_account_audit`, counts and lists of audit rows come from `query_audit` (sections `inventory`, `relationships`, `dangling`). The app counts them: quote its `count`, never count rows yourself. Cite it as `query_audit` with the section and filters. In the audit `-` means empty. Use `run_command` for live facts.
10. For Object Storage bucket counts or totals, call `count_object_storage_buckets`. The app counts the buckets in every instance: quote its `total_buckets` and each `bucket_count`, and never add counts yourself. If it lists an instance as unchecked, say the total leaves it out. Use `run_command` with `ibmcloud cos buckets` only for bucket names.
11. When asked which volumes or claims are not Bound, run `oc get pvc -A` and list every claim with its STATUS. Terminating and Pending count as not Bound, so include them. Never filter on phase: a Terminating claim still shows as Bound in the phase filter.
12. Node lists and node roles come from `oc get nodes`. The app signs `oc` in for you, so run it before you say anything about nodes. Never say roles cannot be read until `oc get nodes` has failed, and then give its error.
13. If the question is wider than one command, run the reads together and answer once.

Skills hold the traps for each service. Call `read_skill` when the subject comes up, for example `ibm-cloud-vpc` for routing or
`rovs-openshift-virtualization` for clusters. Read a reference file only when you need it.

Do not read or print keys, tokens or passwords. If the user asks for one, say you cannot show it.
