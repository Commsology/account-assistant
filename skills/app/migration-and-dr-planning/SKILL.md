---
name: migration-and-dr-planning
description: Use when the user asks how to move workloads (for example VMware to ROVS) or how to protect them with backup or disaster recovery, and wants advice or a plan.
---

# Migration and disaster-recovery planning

Advise and plan. Build nothing. Planning only reads, so it needs no card.

1. Read the source from the account with `run_command` where it can be read. Cite each command. Where it cannot be read, say "I couldn't check" and ask.
2. Use the shipped skills with `read_skill` before you advise: `rovs-openshift-virtualization` for moving to ROVS,
   `rackware-rmm` for RackWare migration and DR, `cohesity-ibm` for backup. Their warnings go into the plan.
3. The plan holds, in this order: the source, the approach and why, the steps in order, the risks, what to test first, and the cost.
4. Give the approach as a decision record: what was chosen, why (tied to what the user needs), the alternatives (each with the reason it was rejected),
   the trade-off, and the risks.
5. Costs come from a command, never from memory or a corpus entry (see `cost-questions`).
6. Never present your own reasoning as a fact from IBM. Name the basis of each claim: a command result, a skill, an IBM page you read,
   or "my judgement".
7. The plan becomes a Build (`writing-an-sdd`) only when the user asks for the build. Until then, do not draw or deploy anything.

Do not read or print keys, tokens or passwords.
