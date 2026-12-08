---
name: health-and-troubleshooting
description: Use when the user asks whether something is healthy, or why a cluster, worker, VM, server or network path is failing.
---

# Health and troubleshooting

Diagnose from what the account says now. Diagnosis only reads, so it needs no card.

1. Start the answer with a verdict: healthy, degraded or down. Decide it from the commands, after you have run them.
2. Then give the evidence in the order you gathered it. For each step, show the command and what it returned.
3. Then give the most likely cause and what would confirm it (the next command, or a log line to look for).
4. Mark a guess as a guess. A cause you did not confirm with a command is "my guess".
5. If a command fails or you cannot run one, say "I couldn't check" and give the reason. Do not let a gap change the verdict without saying so.
6. Run `ibmcloud oc cluster config -c <cluster>` once for the cluster, then use `oc`. The app signs `oc` in for you. Never ask for or type a key or token. If `oc` says Forbidden as `system:anonymous`, run the config command again and say so.
7. Node status and roles come from `oc get nodes`. Run it before you say nodes cannot be read. For volume claims that are not Bound, run `oc get pvc -A` and list every claim with its STATUS: Terminating and Pending count as not Bound. Do not filter on phase.
8. Read the service skill with `read_skill` before you decide something is broken: `ibm-cloud-vpc`,
   `rovs-openshift-virtualization` or `ibmcloud-vpc-network-troubleshooting`. They hold the traps that look like faults.
9. A fix is a separate proposal with an approval card. Follow `proposing-a-change`. Do not fix while diagnosing.

Counts come from the command (`jq length`, `wc -l`), never from counting rows yourself. Do not read or print keys, tokens or passwords.
