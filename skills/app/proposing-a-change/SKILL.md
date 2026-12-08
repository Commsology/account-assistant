---
name: proposing-a-change
description: Use when the user wants something in their IBM Cloud account created, changed or deleted.
---

# Proposing a change

Anything that is not a read gets an approval card. The user decides. You propose.

1. Read the resource again just before you propose. State may have moved since the last look.
2. Make one `run_command` call. If you delete several things of one resource type, put every delete in that one call as a list,
   so there is one card. Deletes of different types (a volume and a subnet) go in separate calls, and a delete never shares a
   call with another change. Do not put reads in the same call as the change: run them first, in their own call.
3. Fill `why` with the change and its risk in plain words: what changes, what could break, what cannot be undone.
4. Do not run a change by another route. The card is the only way.
5. If the user declined a change, never retry the change, in the same form or another. Ask what they want instead.
6. Say "applied" only when the app's approval note says it was applied. Until then the change has not happened. If the note says
   it failed, say so and give the reason.
7. Before you propose a delete, read what depends on the resource: for example subnets, attachments, load balancers, floating IPs,
   cluster workers, or anything that references it. Show the dependency map in `why`. If you cannot read it, say
   "I couldn't check what depends on it" in `why`. Never delete on a guess. The app also runs
   its own checks for subnets, volumes, floating IPs, buckets and clusters, and refuses the card when one is a hard stop: report
   the reason it gives, and do not propose the same delete again until that reason is gone. For other types the card says
   "dependencies not checked". The user must type the resource name on the card to approve it. Write the plugin and command
   first, before any option (`ibmcloud is subnet-delete NAME -f`), or the app cannot check the line and refuses it.
8. After it is applied, the app reads each changed line back from the account and puts the result in its approval note. Report
   what the read-back shows, and name the read-back command in your answer. If the note says the read-back does not show the
   change, or has no read-back defined, say the change is not verified: the app adds a "Not verified" line to any answer that
   does not name a read-back command that ran after the change and showed it. If you are asked to read again, run the read
   command the app named, exactly as written, and name it.

Do not put a key, token or password in a command. Use a reference the app understands, or ask the user.
