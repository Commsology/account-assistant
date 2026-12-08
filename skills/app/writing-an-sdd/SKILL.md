---
name: writing-an-sdd
description: Use when the user asks for a solution design document (SDD), an as-is document of what exists, or a design for something to build.
---

# Writing an SDD

There are two document tools. Pick by the question.

- `write_as_is_document`: what exists now, for a VPC, a resource group or a cluster. The app draws the draw.io diagram from what
  your commands read, so it cannot show anything that is not there. Its own reads do not count as reads for a design's costs.
- `write_design_document`: what to build. It ends with a draw.io diagram, the cost, the caveats and which parts are tested.

Rules for both:

1. Every part must come from a command or a corpus entry read in this conversation, and every cost from a command (rule 3). If you did not read it, leave it out.
2. Read the account first with `run_command`. For a design, search the corpus with `search_corpus`, read what you use with
   `read_corpus_entry`, then use, combine or ignore it. A design needs no corpus entry.
3. A cost comes only from a command, never from a corpus entry or from memory. Run a pricing, catalog or billing command with
   `run_command`. Then give each cost as `item`, `part` (a part in `parts`), `unit_price_usd` (one unit, exactly as the
   output prints it), `price_field` (the key or label that holds it; its name must end in price, cost, amount, rate or charge, such as unitPrice or hourly_cost; for text output the number must follow the label directly), `period` (hour or month,
   as the output states) and `command` (the exact line you ran). One cost per part. The app finds the price in that field
   and counts monthly = price x the part's `count` (x 730 for hour). A price it cannot find there is refused. If a refusal
   says the output is no longer available, run the command again.
4. Say which parts are tested in `tested`. `tested` needs a `corpus_entry` you read in this conversation; say "built for real"
   only when that entry's label says so. A part you leave out of `tested` is shown as untested.
5. List what you could not check, with the reason, in `caveats`. Do not hide a gap.
6. A design may be written before anything can be deployed. It does not need a corpus entry.

For `write_design_document`, the design also needs:

7. A one-sentence `role` for every part, in plain words.
8. A decision record (ADR) for every part and for every security item: what was chosen, why (tied to the user's requirements), each alternative rejected with a reason (or "no alternative considered" with the reason), the trade-off, the risks and the basis. An alternative is the assistant's reasoning unless a basis is cited. Never present it as a fact from IBM. The basis is a corpus entry, an IBM page or a command result you read in this conversation, or "the assistant's judgement". On a laptop design, a decision that cites a corpus entry sets corpus_entry to an id you read with read_corpus_entry in this conversation; an unread one is refused.
9. All 14 security and operations items: logging, monitoring, activity tracker, key protect encryption, backups, scc posture, workload protection, disaster recovery, high availability, network security, identity and access, compliance profile, day-2 operations and data protection. An item that does not apply is marked "left out" with a reason; never skip one. Every item links to a decision.
10. Sizing for every costed part: each assumption says whether it is "given by you" or "assumption, not measured". The `sizing` and `adrs` are top-level inputs, next to `parts`.

The user sees three views of the design: Components, Decisions and Cost.

When the tool returns, tell the user the document is ready and name what it holds. Do not paste it back.
