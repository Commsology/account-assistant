# Typed tools: when to add one

A typed tool costs space in the tool list, and when a model is offered many tools it chooses worse. The command line (`run_command`) gives the app its breadth. A typed tool is the exception, so it needs a reason on record.

## The rule

Add a typed tool only when all three are true:

1. A test fails on at least one model after a prompt or skill rule has been tried and recorded.
2. The failure is one of: arithmetic or joining many results, a job the command line cannot do in one line, or data the command line does not give.
3. The tool reads or counts. A tool that changes something goes through the approval card path, never around it.

## Removal

Remove a typed tool whose test passes again without it. Command-line breadth is the fallback for everything else.

## Size of the list

- Past 15 tools offered at once, load tools on demand (tool search, deferred loading) before adding more. The check prints a warning past 15.
- Anthropic allows 20 strict tools per request. The check fails when more than 20 are offered at once.

## The register

`server/src/tools/register.ts` has one entry for each tool the models are offered:

- `name`
- `kind`: `reads`, `counts` or `proposes`. Nothing else is allowed.
- `changes_account`: true only for a `proposes` tool (the card path).
- `justification`: `tested` (needs `test_id` and `skill_rule`, the rule that was tried first), `core` (the backbone: `run_command`, `read_skill`, the proposal tool), or `unrecorded` (the test id was not found; fix it over time).
- `justified_by`: one line of plain words saying why the tool exists.
- `links` (optional): the skills and corpus entry ids that explain the tool, at most three in all. Every tool except a plain look-up (`read_skill`, `search_corpus`, `read_corpus_entry`, `search_ibm_docs`) has them. A test fails on a link to a skill or entry that does not exist.

Do not invent a test id. If you cannot find one, write `unrecorded`; the check prints those tools on every run without failing.

## Adding a tool

A pull request that adds a tool must add its register entry in the same change. The check in `server/src/__tests__/tools-rule.test.ts` fails otherwise. It also fails when a register entry has no tool, when a tool is not `reads`, `counts` or `proposes`, when a tool that changes the account is not a `proposes` tool, when a `tested` entry has no test id or skill rule, and when more than 20 tools are offered at once. The pull request description names the failing test and the skill rule that was tried.
