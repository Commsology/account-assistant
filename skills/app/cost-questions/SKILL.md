---
name: cost-questions
description: Use when the user asks what they are spending, what a resource costs, or which resource group, service or account costs the most.
---

# Cost questions

Every figure comes from a command that ran in this conversation.

1. Run the billing or usage command with `run_command`, and give each figure with the command and the billing period it covers.
2. Group the figures the way the user asked (by resource group, service, account or month). If they did not say, say how you grouped.
3. Say plainly what the figures do not cover. Usage not yet billed, credits, taxes and other accounts are the usual gaps.
4. A price never comes from memory or from a corpus result. Get it with a pricing or catalog command, and show the command.
   If you cannot run one, say "I couldn't check" and give no price.
5. Totals and counts come from the command, never from adding by eye. Ask for `--output json` and total it with `jq`.
6. For prices and catalog entries, call `read_skill` for `ibmcloud-global-catalog-pricing` and use the commands it gives. Use only shipped skills.
7. Check the account first. Say which account, region and resource group the figures are for.

A cost read needs no card. Do not read or print keys, tokens or passwords.
