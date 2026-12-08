---
name: security-and-compliance-review
description: Use when the user asks what is exposed, who has access, how the account scores against a benchmark, or for a security or compliance review.
---

# Security and compliance review

Read the posture and list what is wrong. The review only reads, so it needs no card.

1. Read with `run_command` first, and cite the command behind every finding. Say which account, region and resource group you read.
2. List findings ranked by risk, highest first. Each finding has its evidence (the command and what it returned), the resource, and the fix.
3. Label anything that is only a possible problem as "possible problem", and say what would confirm it. Do not rank it as a fact.
4. If a command fails or is refused, say "I couldn't check" and give the reason. Never fill the gap with a guess.
5. Never print a secret: a key, token, password or certificate body. If a read is refused because it would show one, explain that to the user.
   Do not work around the refusal by another command.
6. Each fix is a separate proposal with its own approval card. Follow `proposing-a-change`. Do not fix while reviewing.
7. For who-owns questions (owner, creator, orphaned resources), call `read_skill` for `ibmcloud-resource-attribution` first.
8. Counts come from the command (`jq length`, `wc -l`), never from counting rows yourself.
