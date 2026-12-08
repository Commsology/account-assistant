# Account Assistant API

This is the HTTP API of the two parts of Account Assistant: the app on the laptop (started by `aa`, used by the web page and the command line) and the local service that runs inside it, on `127.0.0.1`. Every call is a plain HTTP request. The laptop app reads the user's keys from its own environment; the local service takes only a random per-run token, in a header, never in the body or the address.

**Two parts.** The local service serves the routes in the table below, on a random port on `127.0.0.1` only. It takes one random 32-byte token (`Authorization: Bearer <service token>`) and nothing else. `aa` makes the token again at every start and holds it in memory only. The laptop app passes it to its own service inside the same program, and it is never written to disk, logged or returned by any call. A request with no token, a wrong token (including one from an earlier start) or an IBM Cloud IAM token gets `401`; an `X-IBM-API-Key` header alone is also `401`, and no key is looked up. The service checks no IAM token per request. It still knows one user: the IAM ID and account of the IBM Cloud key that started `aa`, read from the key once at start, so records carry the same IAM ID as before. The app on the laptop (started by `aa`) serves the chat, the session and the report downloads described under "Laptop app"; it reads the user's keys from its own environment and guards every route with its session. The service has no `/api/chat`, `/api/session`, `/api/permissions`, `/api/report.xlsx`, `/api/report-diagram.docx` or `/api/report-diagram.drawio` (all `404`).

## Endpoints

| Method | Path | Headers | Body | Success response |
| --- | --- | --- | --- | --- |
| GET | `/health` | none | none | `200` JSON `{ "status": "ok", "version": "<string>" }` |
| GET | `/health/ready` | none | none | `200` JSON `{ "status": "ready", "checks": ... }`, or `503` `{ "status": "not_ready", "checks": ... }` when the record store or another check fails. The result is cached for a short time. Open, but reachable only from this computer. |
| GET | `/api/corpus/status` | none | none | `200` JSON `{ "parts": [{ "part", "count", "refreshed_at", "last_error" }], "total" }` |
| POST | `/api/tools/:name` | `Authorization: Bearer <service token>`, `Content-Type: application/json` | `{ "input": <the tool's input>, "model": "claude" \| "openrouter" \| "bob", "conversation_id"?, "model_version"? }` | `200` JSON `{ "result": <tool result>, "events": [...] }`. Runs one of the service's seven tools (the corpus and build tools). The tool acts on IBM Cloud with an IAM token the service gets from the user's own key; the key itself is never given to the tool. `conversation_id` and `model_version` only name the conversation and model in the records the tool writes. `404` `{ "error": "No such tool." }` for any other name; `400` for an input that is not valid; `413` when the input is over the size limit; `401` and `403` as below. |
| POST | `/api/records` | `Authorization: Bearer <service token>`, `Content-Type: application/json` | `{ "type", "model", "detail": {...}, "timings"?, "conversation_id"?, "model_version"? }` | `204`. The laptop writes its records here; the user and the time come from the service, never the body. `400` for a body that is not in the expected shape; `413` when the record is too large; `503` `{ "error": "Records are unavailable right now." }` |
| POST | `/api/approve` | `Authorization: Bearer <service token>`, `Content-Type: application/json` | `{ "token", "decision": "approve" \| "decline" }` | `200` JSON (see Approvals) |
| GET | `/api/records` | `Authorization: Bearer <service token>` | none (query `day`, `limit`, `conversation`) | `200` JSON `{ "records": [...] }` (see Records) |
| GET | `/api/records/approvals` | `Authorization: Bearer <service token>` | none (query `day`, `limit`) | `200` JSON `{ "approvals": [...] }`, one row per approval (see Records) |
| GET | `/api/records/costs` | `Authorization: Bearer <service token>` | none (query `day`, `limit`) | `200` JSON `{ "months": [...], "questions": [...], "bob_cap_bobcoins": 3 }`, cost per month and model and per question (see Records) |
| GET | `/api/autonomy` | `Authorization: Bearer <service token>` | none | `200` JSON `{ "actions": [...], "levels": {...}, "note" }`: each action's autonomy level and what a move up still needs (see Autonomy ladder) |
| POST | `/api/autonomy/promote` | `Authorization: Bearer <service token>`, `Content-Type: application/json` | `{ "action", "to_level", "confirm": true }` and nothing else | `200` JSON `{ "action", "level", "previous_level", "note" }`; `400` for any other body; `403` with the reason when the move is refused (see Autonomy ladder) |
| POST | `/api/autonomy/demote` | `Authorization: Bearer <service token>`, `Content-Type: application/json` | `{ "action" }` and nothing else | `200` JSON `{ "action", "level", "previous_level", "note" }`; `400` for any other body; `409` when the action is already at level 1 |
| GET | `/api/deployments` | `Authorization: Bearer <service token>` | none | `200` JSON `{ "deployments": [{ "id", "name", "state", "created", "entry_id", "region" }] }` (see Deployments) |
| GET | `/api/deployments/:id` | `Authorization: Bearer <service token>` | none | `200` JSON, the deployment |
| GET | `/api/deployments/:id/sdd/:version` | `Authorization: Bearer <service token>` | none | `200` an HTML design document |
| GET | `/api/deployments/:id/as-built` | `Authorization: Bearer <service token>` | none | `200` an HTML as-built document (the latest version), once the deployment has one |
| GET | `/api/deployments/:id/as-built/:version` | `Authorization: Bearer <service token>` | none | `200` an HTML as-built document for that version (digits, 1 to 6; `404` if there is no such version) |
| POST | `/api/deployments/:id/as-built/regenerate` | `Authorization: Bearer <service token>` | none | `200` JSON `{ "version": N, "changes": M }` (plus `"reused": true` when the existing version under a minute old is returned) after reading the account again and appending a new as-built version with a "Changes since the build" section compared with version 1 (version 1 is never changed); `404` for no such deployment or not the caller's; `409` when the deployment is not `deployed` or is busy; a regenerate within a minute of the last version returns that version (`200`, `reused: true`, no new read); `502` when IBM Cloud cannot be read, or the tag search finds nothing while version 1 had resources (nothing is added, and nothing is recorded as removed). Each error is `{ "error": "..." }` in plain words |
| GET | `/api/deployments/:id/sdd/:version/word` | `Authorization: Bearer <service token>` | none | `200` the design as a Word file (`.docx`, attachment named `<name>-design-v<N>.docx`), with the diagram as an SVG with a PNG fallback, alt text and a text equivalent; same content as the HTML page (`404` if there is no such design version or it is not the caller's) |
| GET | `/api/deployments/:id/as-built/:version/word` | `Authorization: Bearer <service token>` | none | `200` the as-built document as a Word file, named `<name>-as-built-v<N>.docx` (`404` if there is no such version) |
| GET | `/api/deployments/:id/sdd/:version/diagram` | `Authorization: Bearer <service token>` | none | `200` the planned architecture diagram as `image/svg+xml`, sent as an attachment named `<name>-planned.drawio.svg`; the draw.io source is in the SVG's `content` attribute, so draw.io opens it for editing (`404` if there is no such design version or it is not the caller's) |
| GET | `/api/deployments/:id/as-built/:version/diagram` | `Authorization: Bearer <service token>` | none | `200` the as-built architecture diagram, same format, named `<name>-as-built-v<N>.drawio.svg` (`404` if there is no such version) |
| GET | `/api/deployments/:id/sdd/:version/comments` | `Authorization: Bearer <service token>` | none | `200` JSON `{ "sections": [heading, ...], "comments": [Comment] }`: the sections of that design version and every comment on the deployment (`404` if there is no such design version or it is not the caller's) |
| POST | `/api/deployments/:id/sdd/:version/comments` | `Authorization: Bearer <service token>` | JSON `{ "section", "text" }` | `201` the new comment `{ id, sdd_version, section, text, time, status: "open" }`; `400` with the reason for a section that is not in that version or a text that is empty or over 1000 characters (or a deployment with 100 open comments or 1000 comments in all, or a removed one); `404` for no such deployment or version; `409` when the deployment is busy |

`/api/corpus/status` says how much of the verified-source corpus the app holds. `part` is `curated`, `catalog`, `refarch` or `archcenter`. `count` is `null` for a part that has never loaded; it is never `0` for a part that has not been checked. `refreshed_at` is when the part was last fetched (`null` for `curated`, which ships with the app). `last_error` is a short, fixed message when the last refresh failed and the app is serving an older copy, else `null`. It needs no key because it returns counts, dates and errors only, never entry text.

Any other path under `/api` returns `404` with `{ "error": "Not found" }`.

## Errors

These come back as JSON, `{ "error": "<text>" }`, with a status code. The text is safe to show; it never holds a key or a token.

| Status | When |
| --- | --- |
| 400 | The body is not in the expected shape, or is not valid JSON. On `/api/approve` also: the token is not valid (bad signature, expired, or a risk that does not match), the `decision` is anything but `approve` or `decline`, or the card is for a kind of change the app no longer makes ("That card is for a kind of change the app no longer makes. Ask for the change again to get a new card."). |
| 401 | `{ "error": "This service answers only to the app that started it. Start aa again." }`: the `Authorization: Bearer` service token is missing, malformed or not this run's, or only an `X-IBM-API-Key` header was sent. |
| 403 | The refusal that says the user is not listed. It is a second check that cannot normally fire, because the service's only user is the owner of the key `aa` was started with. There are no lists of users. |
| 413 | The body is over the size limit. |
| 500 | Anything else that went wrong. |
| 502 | IBM Cloud could not be reached or failed when the service asked it for the user's IBM Cloud token. Only `/api/tools/:name` and `/api/approve` ask; no route checks a token with IBM Cloud. |
| 503 | The record store could not be reached (see the routes below). |

## Laptop app

The routes in this section are served by the app on the laptop only, behind its session (the browser's cookie and `X-AA-Session`, or the run token for the `aa` command line). The keys come from the app's environment, never from the request. A request that carries `X-IBM-API-Key` or `X-Model-Key` has them ignored.

| Method | Path | Body | Success response |
| --- | --- | --- | --- |
| GET | `/api/health` | none | `200` JSON `{ "status": "ok", "version": "<string>" }` (behind the Host check and the session) |
| GET | `/api/records` | none (query `day`, `limit`, `conversation`) | Forwarded to the local service with the per-run service token; the same answer as the service's `GET /api/records` (see Records) |
| GET | `/api/records/approvals` | none (query `day`, `limit`) | Forwarded to the service the same way; the same answer as the service's `GET /api/records/approvals` (see Records) |
| GET | `/api/records/costs` | none (query `day`, `limit`) | Forwarded to the service the same way; the same answer as the service's `GET /api/records/costs` (see Records) |
| GET | `/api/autonomy` | none | Forwarded to the service the same way; the same answer as the service's `GET /api/autonomy` |
| POST | `/api/autonomy/promote`, `/api/autonomy/demote` | as on the service | Forwarded to the service the same way; the same answer as the service's routes |
| GET | `/api/discount/:deployment` | none | `200` JSON `{ "text": "<expected-bill sentence>" }` when the user's own key could read the account's usage report and the deployment has a price, otherwise `{}` (never an error for a billing failure); `404` for an id that is not 1 to 100 letters, digits, `_` or `-`. See Prices and the account's discount. |
| GET | `/api/work/:conversation/:file` | none | `200` a document the app wrote into that conversation's work folder (`.html`, `.docx` or `.drawio`, named like `design-<name>-v1.html`); `404` for any other name, a link, or a file outside the folder |
| GET | `/api/session` | none | `200` JSON `{ "identity", "accountName", "models", "claude": { "default", "choices": [{ "id", "label" }] }, "service" }`; `401` "That IBM Cloud key was not accepted."; `502` when IBM Cloud cannot be reached |
| POST | `/api/chat` | `{ "history": [...], "message": "<1 to 20000 characters>", "model": "claude" \| "openrouter" \| "bob", "conversation_id": "<8 to 64 letters, digits or dashes>", "claude_model"?: "<one of the Claude model ids in /api/session>", "spend_limit_usd"?: <number>, "spent_usd"?: <number> }` (the last two are the web app's spending limit and what the conversation has spent so far; they only let the cost record say whether this question reached the limit) | `200` event stream (see Events) |
| POST | `/api/approve` | `{ "token", "decision": "approve" \| "decline", "confirm"? }` | `200` JSON; a command card is run on the laptop, a licence card is refused with `400` (it is not an approval), any other card is sent to the service. `confirm` is the names the user typed on a delete card. |
| POST | `/api/bob/licence` | `{ "token", "decision": "accept" \| "decline" }` | `200` JSON `{ "ok": true, "accepted": true }`, `{ "ok": true, "declined": true, "message" }` or `{ "ok": false, "reason" }` (Bob did not save the licence as accepted). `token` is the string from a `licence_card` event. Only this route accepts Bob's licence (see Bob's licence). |
| POST | `/api/report.xlsx`, `/api/report-diagram.docx`, `/api/report-diagram.drawio` | an audit result (the `result` of an `audit` event) | `200` an Excel workbook, or the account diagram as a Word or draw.io file, with a `Content-Disposition` file name; `400` `{ "error": "The audit result is not in the expected shape." }` |

`/api/chat` errors, all `400` JSON: `{ "error": "Malformed request." }` for a `model` other than `claude`, `openrouter` or `bob`, a history message with the role `system` (never accepted) or any role the model does not use, or a history message that starts with `Approval result from the app:` and is longer than 1000 characters; `{ "error": "This conversation was started with another model. Start a new task." }` for a history in the other model's format (see Choosing the model); `{ "error": "No key for <model>: set <ENV VAR> and restart aa." }` when the app has no key for the chosen model; and the pasted-secret refusal. The chat body limit is 5 MB (`413`), and the report routes take 25 MB.

Once `/api/chat` has sent `200`, a failure arrives as an `error` event instead (see below).

The laptop offers every model the same tools: `run_command`, `read_skill`, `run_account_audit`, `find_tidy_ups`, and the seven service tools (`search_corpus`, `read_corpus_entry`, `search_ibm_docs`, `plan_deployment`, `get_deployment`, `write_design`, `propose_deployment`).

### Prices and the account's discount

Every price on a build card, a design, an as-built record and a laptop design document is an IBM list price and says so ("at list price; your account may have a discount"). The laptop app, not the local service, works out the account's effective discount:

- It reads `GET https://billing.cloud.ibm.com/v4/accounts/{account_id}/usage/{YYYY-MM}` with an IAM token of the user's own key (`IC_API_KEY`). The read key (`IC_API_KEY_READ`, identity `aa-reader`) is never used and is not given billing access, because every command the model writes runs with it. The call needs the Billing service's Viewer role; `aa-reader` gets `403`.
- The month is the last complete calendar month in UTC; on days 1 to 4 of a month, the month before last.
- The request carries `_names=true`; a `400` to that is asked once more without it, and only that answer is kept.
- Per service (`resource_id`): `1 - sum(cost) / sum(rated_cost)` over its billable plans (a plan with `billable: false` is left out) (`cost` is billed, `rated_cost` is list), as a whole percent. Plans with `rated_cost` 0 are ignored. The overall figure is the same sum over all services. A figure below 0% or above 100% is dropped. A report with more than one currency, no `currency_code`, or another month gives no figure.
- At most one call a day per user, whatever the answer (a `403` included), also when the cache file cannot be written. The file is replaced by rename, never written or read through a link, and a file of another shape is ignored. The result is kept in `<AA_HOME>/discount-<hash>.json` (mode 0600, one file per account and user) and holds only the day checked, the month, the overall percentage and per service its id, name and percentage. No cost, total or key is stored or logged.
- A ROVS cluster uses the `containers-kubernetes` figure, a Transit Gateway build the `transit.gateway` figure, and a catalog package (or a service with no figure) the overall figure. The sentence is shown by the web app under a deploy card, under the price on the Deployments page and above a design or as-built page, and never written into a document file: service designs, their Word downloads and laptop design documents carry only the list-price label.

## Events

`/api/chat` (laptop app) answers with `Content-Type: text/event-stream`. Each event is two lines, `event: <name>` and `data: <JSON>`, followed by a blank line. Lines that start with `:` are keep-alive comments; ignore them.

| Event | `data` | Meaning |
| --- | --- | --- |
| `progress` | `{ "text" }` | A status line, for example during a long audit. |
| `tool_start` | `{ "call_id", "tool_name", "tool_input" }` | The model started a read-only tool. |
| `tool_result` | `{ "call_id", "tool_name", "count"?, "unchecked": [{ "scope", "reason" }], "calls": [...], "is_error" }` | The tool finished. `count` is worked out in code. `unchecked` lists what could not be checked. `calls` lists the IBM API calls made. |
| `audit` | `{ "summary": { "headline", "tiles", "unchecked" }, "result": <audit result> }` | A full account audit finished. Send `result` to `/api/report.xlsx` to get a workbook. |
| `proposal` | `{ "token", "proposal" }` | The model proposed a change. Nothing has changed yet. Show `proposal` (what, where, risk, summary) and send `token` to `/api/approve` if the user decides. The token is signed and expires after 30 minutes. |
| `text_delta` | `{ "delta", "trim"? }` | The next piece of the answer text. Join the pieces in order. `trim` is set only on the closing Sources piece (see Corpus answers and sources), and only when the model's own answer already ended with a list under a "Sources" heading. It is the number of characters at the end of the text joined so far that make up that list. Cut that many characters from the end before adding this piece, so the sources are listed once. |
| `usage` | `{ "input_tokens", "output_tokens", "cost_usd", "model"?, "cache_read_tokens"?, "cache_write_tokens"?, "bobcoins"? }` | Token use and the estimated cost. `model` (Claude only) is the model that answered. `input_tokens` is the whole prompt, including cache reads and writes; `cache_read_tokens` and `cache_write_tokens` (Claude only) show how much of it was read from or written to the prompt cache, and the cost prices them at the cache rates. With `bob`, `cost_usd` is `0` (Bob's dollar cost is not known) and `bobcoins` holds Bob's own cost figure; `cap_hit: true` comes with a run that stopped at Bob's 3 Bobcoin cap. More than one can arrive in a turn; add them up. |
| `licence_card` | `{ "token", "card": { "id", "kind": "bob_licence", "files", "conversation_id", "iam_id", "account_id", "exp" } }` | Bob would not start because its licence has not been accepted. `files` are the licence file paths from `bob --show-license`. Show them with an Accept and a Decline button, and send `token` to `/api/bob/licence` with the user's choice. Nothing is accepted without that click. The turn then ends with `history_append` (empty) and `done`. |
| `history_append` | `{ "messages": [...] }` | The messages to add to the history (see below). |
| `error` | `{ "message", "recoverable" }` | The turn failed. `message` is safe to show. |
| `done` | `{ "turn_count" }` | The turn is complete. |

A turn that finished well ends with `usage`, `history_append`, `done`. A turn that failed ends with `error`, `usage`, `history_append`, `done`: `usage` counts the tokens already spent, and `history_append` holds the question plus any tool turns that completed (it is empty after a refusal). A turn the user stopped ends with nothing more. A stream that ends with no `done` and no `error` was cut off, for example by a dropped connection or the request limit. Treat it as a failure.

## Bob's licence

The app never accepts Bob's licence by itself, and the model cannot accept it: Bob is started without `--accept-license`, and no tool reaches the licence route. When Bob refuses to start with "A license agreement is required", the app sends a `licence_card` event instead of an error. The card is signed by the laptop like a command card, bound to the user, the account and a 30-minute expiry, and used once. Its own `lic.` prefix is inside the signature, so it cannot approve a command, and a command card cannot accept a licence.

`POST /api/bob/licence` takes the card only from the signed-in user it was made for (`403` otherwise; `400` for a command card, a bad signature, an expired card or a `decision` other than `accept` or `decline`; `409` once used; `400` when no Bob key is set). The decision is recorded first: a `decision` record with `detail: { kind: "bob_licence", licence_card_id, decision: "accept" | "decline", files }`. It has no `card_id` or `proposal_id`, so it is never listed as an approval. If the record cannot be written, the answer is `503` and nothing runs. On `accept` the app runs exactly `bob acp --accept-license`, with Bob's key, the licence home and PATH in its environment, no stdin, and no text from the request; at its time limit the whole process group is stopped. The file paths come from `bob --show-license --prompt show-license`, run with no key in an empty temporary home. (`bob --accept-license` alone needs a terminal; without one it reads a question from stdin and would run it.) Bob saves the consent in its own settings in `<AA_HOME>/bob`. Each later Bob run's temporary home is given only the consent value from those settings. A command line from the model (`run_command`) or on a command card that runs `bob` is refused: directly, by its path, through a wrapper such as `sudo`, `nohup` or `xargs`, through a shell, or after `find -exec`, `-execdir`, `-ok` or `-okdir`, in any letter case. The check reads only the words of the line, so a copy of Bob under another name is a card, and a card's lines run with the session's own home, never `<AA_HOME>/bob`; `<AA_HOME>/bob` is part of the app home, which commands cannot read or write. The page then asks the refused question again, once. A second refusal shows an error, not a second card.

`aa ask` and `aa chat` print the licence file paths. At a terminal they ask the user to type `accept`; anything else declines. With `--json`, or when stdin is not a terminal, they never accept: they print the paths and end with exit code 1.

## Approvals

The model never makes a change. It proposes one, and the user decides. There are two kinds of card.

A **command card** (a `command_card` event) is made and signed by the laptop app. `POST /api/approve` on the laptop runs its lines there, after the decision is recorded, and answers with each line's exit code and output. After the lines run, the app reads each changed resource back with the read identity and the answer must cite it or end "Not verified". A command card can only be approved or declined. When the app makes the card it also reads, with the read identity only, the resource each `ibmcloud`, `oc` or `kubectl` line names, and puts a plain-words `preview` and a short `fingerprint` of the stable part of that state in the signed card. `terraform`, create and other lines with no single resource to read get `preview: "no preview available"`; a read that fails or times out gives `"preview unavailable"`. Both have `fingerprint: null`, and the card is still made. On Approve, a card with a fingerprint has the same resource read again; if the fingerprint differs, or the read fails, the answer is `{ ok: false, reason }` ("the resource changed since this card was made; ask for a new card") and nothing runs.

A command card also carries `read_first` (issue 228): the skills and corpus entries that explain its lines, at most three, each `{ kind: "skill" | "corpus", id, read }`. The app takes them from the link table in `server/src/command/links.ts`, which names them for each kind of change in the read-back table; a line whose kind is not in the table adds none, and a card with none has no `read_first`. `read` is whether the model had read that skill (`read_skill`) or entry (`read_corpus_entry`) in this conversation when the card was made; it is not updated afterwards. The page shows the card's links, and says in plain words which the agent has not read. The model is not blocked. The `run_command` result for a card has the same list as `read_this_first` and a sentence in `note` that starts "Read this first" and says which links are not read yet. `read_first` is inside the signature.

A **delete card** is a command card with `deletes: true` (issue 224). It holds only delete lines of one resource type; a card that mixes types, or mixes deletes with other changes, is refused. When the app makes it, the app (never the model) reads with the read identity what each resource depends on and puts the result in the signed card as `delete_checks`: one entry per resource (`line`, `kind`, `name`, `checked`, `checks`), each check classed `hard_stop`, `warning` or `information`. Checked kinds: VPC subnet (public gateway attached, or any address used by an interface, load balancer, VPN gateway or server, or endpoint gateway: hard stop), VPC block volume (attached or boot: hard stop; snapshots and where they are), VPC floating IP (bound: hard stop), Object Storage bucket (not empty, or Object Lock on: hard stop) and cluster (workloads and claims when oc is signed in to it: warning; no etcd backup known: information). A check the app cannot read is a hard stop. Any other delete has `checked: false` and the check `dependencies not checked`. A hard stop refuses the card, with each reason read from the account. The card also carries `confirm`, the names to type, separated by single spaces; for a delete with no check it is the object the line names, or else the first word after the program. On Approve the request must carry `confirm` equal to the card's (outer spaces ignored), otherwise `{ ok: false, reason }` and nothing runs; then the checks run again in the read session and a hard stop refuses the card again. A delete card signed without `delete_checks` or `confirm` is not valid (400). No setting makes a delete run without its card.

A **deployment card** (a `proposal` event from `propose_deployment`) is signed by the service. The laptop sends it to the service's `POST /api/approve`, which takes `{ "token", "decision" }`. `token` is the string from the `proposal` event. `decision` is `approve` (start or remove the deployment) or `decline` (do not). Any other value, including the old `always`, is `400`. The service signs only the kinds `deploy_package` and `remove_deployment`; a card of any other kind is `400` and nothing is claimed or run.

A token works once. The caller must be the user the proposal was made for.

| Status | Body | When |
| --- | --- | --- |
| 200 | `{ "ok": true, "started": true, "deployment_id", "summary" }` | The deployment was started or its removal began. |
| 200 | `{ "ok": false, "reason", "summary", "calls" }` | The deployment could not be started; `reason` says why. |
| 200 | `{ "ok": true, "declined": true, "summary" }` | The decision was `decline`. Nothing changed. |
| 400 | `{ "error" }` | The body is not in the expected shape, the token is not valid (bad signature, expired, bad risk), or the card is for a retired kind. |
| 403 | `{ "error" }` | The token belongs to a different user, or the card was made for a different account. |
| 409 | `{ "error": ... }` | The token was already used, or another request is using it now. |
| 503 | `{ "error" }` | The record store is down. Nothing was changed, because every change needs a record first. |

After an approval, add a short note to the history that starts with `Approval result from the app:` so the model knows what happened. Keep it at most 1000 characters.

## Records

Every tool call, proposal, decision and change is recorded for the user who made it.

**When the laptop cannot write a record.** A `proposal` or `decision` record is written once. If it cannot be written, nothing runs and the answer is `503`. Every other record the laptop writes (`tool_call`, `command`, `model_event`, `cost`, `apply` and `readback`) carries `detail.record_id`, a random id given when the record is made. If the service does not store it at the first try, the answer is not held up: the laptop app redacts the record (the key rules and the user's own key values), appends it to a file in `<AA_HOME>/record-spool` (folder mode 0700, file mode 0600), and logs `record kept to send later`. The app sends the kept records again after about 1, 5 and 20 seconds, then every minute while any are kept, after each record that is written, and when the app starts. A kept record is sent only while the same user's key is set. Records kept for another user stay in the spool for up to 7 days and use at most a quarter of it (the newest are kept); each replay logs how many are held (`records held for another user: N`) and how many were discarded (`records discarded: held for another user: N`). A file left by another app process is sent once that process has stopped, or once the file has not changed for a day. A symlink in place of the spool folder or a spool file is refused, not followed. A line that cannot be read is dropped and logged as `record lost`. It reaches the service with `detail.queued_at`, the time it was first made; its `time` is still the time the service stored it. The spool holds at most 5 MiB; a record that does not fit is dropped and logged as `record lost: the record spool is full`. A record the service refuses as not valid or too large (`400` or `413`) is not kept, because sending it again would fail the same way; it is logged as `record lost`. A failed `apply` record still makes Approve answer `unrecorded: true`, even though the record is kept and sent later. When the service stored a record but its answer to the laptop was lost, the laptop sends it again. The service keeps both copies but lists only the oldest: every `GET /api/records` view (records, approvals, costs) returns one record per text `detail.record_id`. Records without a `record_id` are never merged.

**When the service cannot write a record.** The service tries a record write again while the record store does not answer: at most 3 attempts in all, within 8 seconds, under the same record name each time (so an attempt that was stored but lost its answer is not stored twice). The limit keeps the whole request under the laptop's 15-second wait. A record that still cannot be written answers `503`, and the laptop keeps it as above.

`GET /api/records` takes these optional query values: `day` (`YYYY-MM-DD`), `limit` (a whole number from 1 to 500, default 200, or 500 with `conversation`) and `conversation` (a conversation id: letters, digits, `.`, `_`, `:` and `-`, up to 200 characters). It returns `{ "records": [{ "time", "iam_id", "type", "model", "model_version", "conversation_id", "detail" }] }` for the caller only. Without `conversation` the list is newest first. With `conversation` it holds only the records of that conversation, **oldest first**: every tool call, command, card (`proposal`), `decision`, `apply` and `readback` in the order they happened (records with the same time are put in the order a card goes through: proposal, decision, apply, read-back). Only the newest `limit` records of the user (or of `day`) are searched, so give `day` for an old conversation. `type` is `tool_call`, `command`, `proposal`, `decision`, `apply`, `readback`, `model_event`, `cost`, `autonomy`, `verify` or `setting` (the last two only on records stored before plan 8). Only the service writes `autonomy` records; `POST /api/records` refuses that type with `400`. The `apply` record of a tidy-up delete also carries `timings`: `{ "recheck_ms", "verify_ms" }`, how long the check before the delete and the read after it took (a record without a re-check has none).

Every record names where it came from. `model` is `claude`, `openrouter` or `bob`. `model_version` is the exact Claude model id, the OpenRouter model slug, or the Bob version (read once from `bob --version`). `conversation_id` is the conversation. A value that is not known is the text `"unknown"`, never left out; a record stored before issue 225 has neither field and is read as it was (the conversation of such a command, card or decision record is in `detail.conversation_id`). Both fields pass the key redactor like the rest of the record.

Detail fields added in issue 225:
- `proposal` (a command card): `card_id`, `lines`, `targets`, `why`, `risk`, `deletes`, and now `place` (the account, region, resource group and cluster the card pins; `null` when none) and `preview` (what the app read of the resource when the card was made).
- `apply` (a command card): `card_id`, `write_identity` (the IAM ID of the write identity the lines ran as), `started_at` and `ended_at` (UTC, ISO 8601; the window starts before the write session signs in and ends after the last line), and `results` (each line, `ok`, `exit_code`).
- `readback`: `card_id` and `results`, each `{ line, status, command? }`, where `status` is `shown`, `not_found`, `unchanged`, `unreadable` or `none`. The read's output is never recorded.
- `model_event`: `kind` and `reason`. `kind` is `foreign_tool` (a tool name that is not one of the app's; the reason is the name), `loop_stop` (the app refused a command that failed three times and marked the answer "Stopped by the app"), `not_verified` (the answer was marked "Not verified"), `step_limit` (the 50-step limit) or `cost_cap` (Bob's cost cap). The reason is short fixed text or a tool name, at most 200 characters; question text and tool input are never recorded.
- `cost`: written once after each question that reported a cost. For Claude and OpenRouter: `cost_usd` (US dollars), `cap_hit` and, when the web app sent its spending limit, `spend_limit_usd` (`cap_hit` is true when the conversation's spend, including this question, reached that limit; a question from `aa ask` has no limit, so it is false). For Bob: `bobcoins`, `cap_hit` (the run stopped at the cap) and `cap_bobcoins` (3), and never `cost_usd`: Bobcoins are not converted to dollars. A Bob run stopped at the cap with no figure from Bob records the cap, 3, as its Bobcoins.

`GET /api/records/costs` takes `day` and `limit` as above (default 500) and reads the `cost` records of the caller. It returns `{ "months": [...], "questions": [...], "bob_cap_bobcoins": 3 }`. `months` has one row per month (UTC, `YYYY-MM`) and model, newest month first, then Claude, OpenRouter, Bob: `{ month, model, questions, cap_hits }` plus `cost_usd` (Claude, OpenRouter) or `bobcoins` (Bob), the total. `questions` has one row per question, newest first: `{ time, conversation_id, model, model_version, cap_hit }` plus `cost_usd` or `bobcoins`. Errors: `400`, `401`, `502` and `503` as for the approvals view.

**Matching an approval to an IBM Cloud Activity Tracker event.** The `ibmcloud` CLI (checked at 2.48.1) has no flag or environment variable that sets the User-Agent or any client string, and Activity Tracker events show the IAM ID of the key, not a tag the app could set. So the card ID cannot be put into the write session's CLI call. Match by identity and time instead: the `apply` record of a card gives `write_identity` and the `started_at` to `ended_at` window; the Activity Tracker events of that IAM ID inside the window are the change (the sign-in is inside it too). The card ID, conversation and model are on the same record.

`GET /api/records/approvals` takes `day` and `limit` as above (default 500). It returns `{ "approvals": [...] }`, newest first, one row per decision on a card:

| Field | Meaning |
| --- | --- |
| `card_id` | The card (a command card) or the proposal (a deployment card) |
| `conversation_id`, `model`, `model_version` | As on every record |
| `who`, `time` | The IAM ID that decided, and when the decision was recorded |
| `decision` | `approve`, `decline` or `refused` |
| `lines` | The lines the card ran or would have run |
| `place`, `preview` | From the card's `proposal` record; `null` when it is not stored |
| `result` | `declined`, `succeeded` (every line worked), `partly`, `failed` (no line worked), or `unknown` (approved, but no `apply` record) |
| `write_identity`, `started_at`, `ended_at` | From the `apply` record; absent when there is none |
| `readback` | `shown` (every line read back as expected), `not_verified` (a line was unchanged, unreadable or has no read-back) or `none` (no read-back record) |

Errors: `400` `{ "error": "The day or limit is not valid." }`; `401` and `502` as above; `503` `{ "error": "Records are unavailable right now." }`.

## Autonomy ladder

Built but dormant (issue 229): levels are recorded and shown, and **nothing acts on them yet. Every change still gets a card.** Making level 2 and level 3 skip the card is issue 259.

An action is one `ibmcloud` plugin and verb, written `plugin verb`, with plugin aliases made the same (`oc` and `ks` are one plugin; `vpc-infrastructure` is `is`): for example `is instance-stop` or `resource tag-attach`. A card counts toward an action only when it has exactly one line and that line is one plain `ibmcloud` command. A card with more than one line counts as no use, but if it was declined or went badly it still blocks every action it names.

Levels: 1, a card with a preview for every change (every action starts here); 2, automatic only in named resource groups, and only with a read-back; 3, automatic anywhere the user's access allows. An action moves one level at a time, and only when the user confirms.

**Which actions can ever leave level 1.** Only actions that have a read-back in the app's read-back table and are not in the never class. Today that is `resource tag-attach`, `resource tag-detach`, `is instance-stop`, `is instance-start` and `is instance-reboot`. The never class stays at level 1 whatever the records say: any verb with a delete word (delete, rm, release, remove, destroy and the rest of the delete list) or a short `is` delete alias; any create, provision, order, add, resize, scale or reserve verb (creates that cost money); any verb about keys or secrets; and everything under `iam`, `account`, `kp` (Key Protect), `hpcs`, `tke` and `sm` (Secrets Manager). The other read-back rows (VPC, subnet and volume create and delete, floating IP reserve and release, worker pool resize) are all in the never class.

**When a move up is offered.** The service works this out from the caller's own records each time; it never takes the client's word. Only cards decided after the action's last move count, so every step needs its own run, and a demoted action starts again. It needs all of these:
- at least 20 approved one-line cards for the action that worked and read back `shown` (the done gate), whose first and last are at least 14 days apart (the two numbers are a starting guess, set in one place in the code);
- no card for the action declined or refused since the last move (any decline blocks, because the records do not say whether the preview showed a problem);
- no approved card for it that failed, partly worked, has no apply record, or was not read back as expected.

The service reads the caller's newest records, up to 1,001. It reads every record it lists or none: if any listed record cannot be read, the ladder answers `503` and nothing moves, rather than working from a list with a gap in it. If the caller has more than 1,000 records, older ones are not read, so no move up is offered ("There are too many records to check them all").

**Moving down.** When any approved card for an action at level 2 or 3, decided after its last move, failed, partly worked or was not read back `shown`, the action moves down one level by itself. The service records that the next time the ladder is read (the level shown is already the lower one). A card read while its change is still running has no read-back yet, so it counts as not read back and the action moves down: the ladder always falls to the safer side. A user who is unhappy with an action moves it down one level with `POST /api/autonomy/demote`.

**What a line must look like.** For the five actions that can leave level 1, a line counts only when it uses the options the app checks, with nothing else. A tag line must be a user tag (no `--tag-type`, or `--tag-type user`) on one resource given by `--resource-id`, with plain tag names; an access or service tag (these feed IAM policy), `--replace`, a query or a name instead of an id gives the line no action, so it counts toward nothing. An instance line names one instance and may carry only `--output json`, `-q` and, for stop and reboot, `--force` and `--no-wait`. A short alias of a verb (such as `is in-stop`) makes a different action, which stays at level 1.

**How strictly a card is read.** A use needs one apply result per line, every one worked, and one read-back result per line, every one `shown`. An empty result list, a count that does not match the lines, or `not_found` (none of these actions removes anything) does not count, and blocks a move up. This is stricter than the approvals view, which is unchanged.

**Where the evidence comes from.** The decision, apply and read-back records are written by the user's own laptop through `POST /api/records`, with the time set by the service. So a user's own token could invent approvals for that user. The ladder guards against the model and against mistakes, not against the user, and every move up still needs the user's own confirmation.

`GET /api/autonomy` returns, for every action the app can promote and every action seen in the caller's cards or moves, sorted by name:

| Field | Meaning |
| --- | --- |
| `action` | `plugin verb` |
| `level` | 1, 2 or 3, after any move down the records call for |
| `can_leave_level_1` | `false` for an action in the never class or with no read-back |
| `eligible_for_next`, `next_level` | Whether the next level is offered, and which |
| `uses`, `days` | Good approved one-line cards since the last move, and the days from the first to the last |
| `missing` | Plain sentences: what a move up still needs; empty when it is offered |
| `evidence` | The card ids counted as uses |
| `proposal` | A plain sentence offering the next level and the command to accept it, or `null` |

`levels` names the three levels in plain words. `note` says that levels are recorded only.

`POST /api/autonomy/promote` takes exactly `{ "action", "to_level", "confirm": true }`. Any other field, or `confirm` missing or not `true`, is `400`. The service then reads the records and refuses with `403` and a plain reason when the action is in the never class, has no read-back, is not one level above its current level, or has not had its run. Otherwise it writes an `autonomy` record and answers `200`.

The `autonomy` record has `model` `app` and its `detail` holds `action`, `kind` (`promote` or `demote`), `from_level`, `to_level`, `reason`, `evidence` (the card ids counted, empty for a demote) and `confirmed_by` (the caller's IAM ID), or `automatic: true` for a move down the app made itself. The current level of an action is the `to_level` of its newest `autonomy` record, or 1 when there is none or the value is not 1, 2 or 3.

Errors: `401` and `502` as above; `503` `{ "error": "Records are unavailable right now." }`, and then nothing is moved.

## Tidy-up finder

The `find_tidy_ups` tool serves the "what can we tidy up?" question. It appears to the client as ordinary `tool_start` and `tool_result` events. The `tool_result` for `find_tidy_ups` has `count` set to the number of findings that can be proposed and match the call's filters (counted before the per-class cap), and `unchecked` for any region or API that could not be read. While a fresh check runs, `progress` events carry status lines.

### `find_tidy_ups` (read-only)

Input, all optional:

| Field | Meaning |
| --- | --- |
| `class` | Only findings of this class, for example `volume-unattached`. |
| `region` | Only findings in this region, or `global`. |
| `verdict` | `yes` or `unverified`. |
| `resource_group` | Only findings in the resource group with this name (any case). `not known` keeps findings with no group. |
| `limit` | Findings per class, 1 to 100. Default 25. |
| `refresh` | `true` runs a new check instead of using the last one. |

Result `data`:

- `checked_at`: when the check ran (ISO time).
- `by_class`: for every class found, `{ "yes", "no", "unverified", "proposable" }` counts for the whole account, whatever the filters. `no` means in use. These are counted but never listed. `proposable` is the number of findings in that class that can get a card.
- `findings`: a list, capped per class by `limit`. Each has `finding_id` (`class:region:id`), `class`, `id`, `crn`, `region`, `name`, `resource_group` (the group's name, or `not known` when IBM Cloud gave none), `verdict` (`yes` or `unverified`), `reason`, `can_propose`, and sometimes `suggested_owner`, `evidence` and `advice`. `can_propose` is `true` only for a `yes` finding whose class has a change kind. For `owner-tag-missing` it also needs a recorded creator (`suggested_owner`).
- `more`: for each class, how many findings the `limit` left out.

Cache: the whole result is kept in memory for 30 minutes, per user and account, and reused by later calls with other filters. A second call during a running check waits for the same check. A failed check, or one with an unusable key, is not kept. A restart of the server clears it. A fresh check takes about six minutes and is stopped after 15.

A fix for a finding is not a tool of its own. `can_propose` says the class has a fix; the model makes it as a command line with `run_command`, and the user approves its card.

## Deployments

The model can build from a catalog entry whose `can_deploy` is true. It uses four tools. The order matters.

### `plan_deployment`

Input: `entry_id`, `flavor`, `name`, `region`, `inputs` (a list of `{ name, value }`), an optional `deployment_id`, and optional `extra_resource_groups` (up to 5 names of extra resource groups, letters, digits, `-` and `_` only). The extra groups are shown on the design and are fixed when the build is first planned: a later plan for the same `deployment_id` must leave them out or repeat them exactly. Naming a group does not approve it. Each extra group needs its own signed card, which names the group: `create_resource_group` if it does not exist (the approval refuses a group that already exists), or `use_resource_group` if it does. Approving the card adds the group to the build's approved list (`resource_groups`); a group this build created is also recorded in `created_groups`. Until every extra group is approved the build stays `planning`, a VPC or input in an unapproved group counts as outside the design, and the rights check (Projects, Schematics, VPC or Transit Gateway, by engine) runs in every approved group, not only the main one. The main group (`aa-<id>`) is always first and holds the build's Projects project; a ROVS cluster build takes no extra groups. While `planning` the answer lists `requested_groups` and one card for each group that still needs one; nothing is created or approved before the user approves the cards. It checks the plan and starts validation in IBM Cloud Projects. With `deployment_id`, it changes that planned deployment instead (for example another region): the deployment must be yours, in state `validated` or `validation_failed`, for the same entry and flavor. The same checks apply; it keeps the same id and configuration, goes back to `validating`, and a new design must be written. Older cards and older designs no longer match, so they are refused. It answers `{ deployment_id, state, resource_group, resource_groups (when there are several), missing_inputs }`, or a refusal with the reason. A value that starts with `ref:` (a Projects reference to another configuration), as a string or inside a list, is refused, naming the input. If the change is saved but validation cannot be started, the deployment becomes `validation_failed` ("Validation could not be started; change it again or discard it"). A deployment still `validating` more than five minutes after validation was asked for, while Projects shows no validation, ends the same way. Validation takes minutes.

For a catalog package, the plan sets every input the catalog lists for the flavor to an explicit value, as a person filling in the IBM Cloud console's input form would, and sends all of them to Projects. For each input the app takes, in this order: its own settings (the build's resource group, the tags, the region), the value the model gave, the app's proposal for an input of that name, then the catalog's default value. The app proposes `skip_vpc_cos_iam_auth_policy` and `skip_cos_kms_iam_auth_policy` as true, `enable_platform_metrics` as false and `logs_routing_tenant_regions` as empty, in any package that has such an input, because each of these otherwise makes a change that covers the whole account. A proposal is an ordinary input: the card lists it under "Set by the app", and a value the model gives replaces it. Inputs the catalog marks hidden are listed and sent too, with their defaults, and the card marks them hidden. A default keeps its type: a list or object written as JSON text is sent as a list or object, a number or true/false written as text is sent as one, and a text stays text. The catalog's `__NULL__` marker means no default. An optional input with no value and no default is not sent, and is listed on the card as "not set". A required input with no value and no default stops the plan: `missing_inputs` names it. `ibmcloud_api_key` is never in the inputs (Projects holds the key as the configuration's own credential), and no other secret input is sent or shown. The defaults pass the same checks as the model's values: the resource group fence, the `ref:` rule and the template and plain-name rules. An input that takes an existing resource (a CRN, security group IDs, reserved IPs) is allowed, with its value or its default; the card shows it and the user approves it. A default written in HCL rather than JSON cannot be read and checked, so it stops the plan, naming the input; the model must then give that input as structured data. The deployment record keeps `input_set`: who set each sent input (`you`, `app` or `default`), the inputs not set, the secret inputs, and the hidden inputs.

### `get_deployment`

Input: `deployment_id`. It answers the current state: `validating`, then `validated` or `validation_failed`, and later the states of the deploy itself, up to `deployed`. Only `deployed` means the deployment exists. A failed deployment also returns `error`: IBM's own reason, taken from the configuration's error, the failed job's error messages or the error lines of its Schematics job log. When IBM gives no reason, it names the Projects configuration and job instead. Anything that looks like a key, token or password is removed first, and the text is then cut to 1500 characters, so a cut never leaves part of a key. Only the first 1700 characters of a longer text are read, ending at a space or quote, so a huge job log costs no more to check than a short one. It also returns `comments`, all of them as stored; open ones must be answered in `write_design`'s `comment_replies`.

### `write_design`

Input: `deployment_id` and `design`. It stores the design as a new version and answers `{ sdd_version }`. `design.comment_replies` is an optional list of `{ comment_id, reply }` (reply 1 to 300 characters): every open comment on the deployment needs one, and the call is refused, naming each unanswered comment, until it has. A reply for an unknown or already answered comment is refused. The replies mark the comments answered by this version and are not kept in the design itself; the design document gains an "Answers to your comments" section, just before "Decisions I made for you", listing them. The conversation then shows an "Open the design (version N)" button. Call it after validation passed and before `propose_deployment`.

### `propose_deployment`

Input: `deployment_id` and `action`, either `deploy` or `remove`. It makes an approval card. `remove` is allowed for a deployed deployment, one that failed to deploy or remove, a planned one (`validated` or `validation_failed`) that was never deployed, a build stuck in `planning` (a resource group still waits for its card) whose stored record has no Projects project and no recorded build step, and a ROVS cluster that is still `deploying` (cancel: the removal steps delete whatever the build made so far); the card then reads "Discard the planned deployment <name>. Nothing was deployed." and the removal skips the undeploy and goes straight to the leftover check. Approving the discard card of a `planning` build ends it as `removed` at once, with no call to IBM Cloud Projects (it never had a project), and keeps `created_groups` and `created_group_ids`, so `delete_groups` can then offer a card for each group it created. A `planning` record that does have a project, config or build progress is refused. While validation is still running it is refused. A `deploy` card is refused if the design was not written for the current validation. If the plan changes after the design, the older card is refused and the model must call `plan_deployment` again or write a new design. A `deploy` card is also refused if the user can no longer create resources in the build's main resource group. Every deploy and remove card carries `params.resource_group` (the main group) and `params.resource_groups` (all approved groups, main first); it is refused as outside the design unless that list is exactly the build's stored list. A `deploy` card for a Transit Gateway build also carries `params.outside_changes`, the signed "outside change" items: for each existing VPC the gateway joins outside the approved groups, its kind, CRN, name and resource group. The app reads the group from IBM Cloud with the user's key when it plans, so a request cannot name another; on approval the deploy is refused unless the card's items are exactly the build's stored ones. A `deploy` card for a catalog package lists every input in `params.inputs` (a list of `{ name, group, value }`, with `hidden: true` for an input the catalog marks hidden) in four groups: "Set by you", "Set by the app", "Package defaults" and "Not set". A secret input is never shown with a value: `ibmcloud_api_key` reads "set by the app (secret, not shown)" and any other secret input is "Not set". `params.inputs_digest` is a SHA-256 fingerprint of the inputs sent to Projects. The card is signed, so a change to any input, including a default, gives a different card. On approval the deploy is refused as out of date when the fingerprint of the inputs the app holds for the build differs from the card's, so Projects deploys exactly the inputs the card listed. A deployment planned before the app listed every input has no `input_set`; its deploy card is refused until it is planned again with the same `deployment_id`. A discard card is marked as planned: if the deployment has been deployed since, or its plan changed, approving it is refused as out of date and nothing is removed.

On approval the app reads the configuration from IBM Cloud Projects first. A deploy goes ahead only if Projects shows it `validated` or `approved`, at the version and validated version on the card. A removal calls undeploy only when Projects shows `deployed`, `deploying_failed` or `undeploying_failed`; in any other state (for example `approved` after a finished undeploy) it goes straight to the leftover check, and it is refused while Projects shows a job running. The app puts the old state back only when Projects clearly refuses (a 4xx other than 408, 409 and 429). After a timeout, a network or server error, or a conflict, it keeps `deploying` or `removing` and answers "IBM Cloud Projects did not confirm; follow it on the Deployments page."; a job that never started returns to `validated` or `deployed` after five minutes.

### Change kinds

Both are high risk, and they are the only kinds the service signs. Each always needs a click on its card:

- `deploy_package`: deploy a validated package.
- `remove_deployment`: remove a deployment and everything it created.

After approval, the user follows progress on the Deployments page.

### Routes

The `GET /api/deployments` routes in the table above show a user's own deployments only. Another user's deployment is `404`. The design and as-built pages are served with a strict content security policy (`default-src 'none'; style-src 'unsafe-inline'; img-src data:`: no script, and images only as inline `data:` URIs). In the deployment JSON stored by the server, `as_built` is a list of read-back records, oldest first (version = position + 1); a record stored before versions existed as one object is read as a one-version list. Each deployment record also carries `model` (the model of the chat that first planned it; absent on older records), and `GET /api/deployments` returns it so parallel acceptance runs can tell their deployments apart. Each design version stores the `plan` it was written for (preview, or the cluster and its preview), so an older design page shows its own plan; a version stored before this keeps none and shows the current plan. Comments are stored on the deployment as `comments` (id `c-` and 8 hex characters, design version, section heading, text, time, status `open`, `answered` or `closed`, for an answered one the answering version and a one-line reply, and for a closed one `closed` `{ time, reason }`). Approving the deployment closes every comment still open, because no later version can answer it; a record without the field has none. They are the caller's own: another user gets `404`. A comment never changes `config_version`, the designs, `approved` or an approval card; the deploy card's summary adds ", N open comment(s) on the design" while any are open. The comment text appears in no log. A deployment holds at most 100 open comments (answered ones do not count) and 1000 in all. Adding a comment and writing a design take the same per-deployment guard. The state refresh (which runs on reads while a deployment is moving) writes a record it read before a slow call to IBM Cloud; it re-reads the stored comments just before the write and keeps them, so a comment is not lost, but the store has no compare-and-set, so a window of one store round trip remains. Every reply in `comment_replies` needs text and a comment may be named once. The `get_deployment` tool returns only the latest as `as_built`, with `as_built_versions` giving the count, and only the open comments, with `answered_comments` giving how many were answered. Comments can be added only while the state is `validating`, `validated` or `validation_failed`; otherwise the add answers `409` ("Comments can be added while the design can still change: before the deployment is approved."), and the comments `GET` includes the deployment `state`. **This release stores `as_built` as a list, so rolling the app back to the previous release is not supported: the older code cannot read those records.** If the store is down they answer `503` with `{ "error": "Deployments are unavailable right now." }`.

### ROVS cluster deployments

An entry with `deploys_with: kubernetes-service` (`rovs:cluster`, a Red Hat OpenShift Virtualization Service cluster) is built by the app itself through the IBM Kubernetes Service API, not through IBM Cloud Projects. The deployment record has `engine: "cluster"`, and three more fields: `cluster` (the chosen zones with subnets, server type, workers per zone, version, storage and the VPC deployment it goes on), `cluster_preview` (what will be created, the price, the check time) and `progress` (what exists so far). `plan_deployment` needs the ID of a deployed VPC deployment in the same region; it makes the read-only checks (region, server type per zone, version, subnets with a public gateway, name free, worker counts) and answers `validated` at once, with no validating wait. The price is read from the IBM Global Catalog: worker part plus ROVS licence part, per worker per hour, in USD; if it cannot be read the design says so and shows no number.

States are the same as for a catalog deployment: `validated`, `deploying`, `deployed`, `deploy_failed`, `removing`, `removed`, `remove_failed`. A build runs with the user's own key, in the build's main resource group. It creates a Cloud Object Storage instance, then the cluster, then turns on the storage add-on; it is `deployed` when the cluster, every worker and the master are healthy and the `openshift-virtualization` add-on is ready. If IBM cannot supply a bare metal server the deployment becomes `deploy_failed` with a message naming the zone and server type. The app never times a build out; after 3 hours it adds a note. Removal deletes the cluster with its resources and registry bucket, waits until it is gone, deletes the storage instance, and checks that nothing tagged with the deployment is left. A cluster that is still building can be removed (cancelled) at any point. A VPC deployment cannot be removed while a cluster deployment on it is building, built or failed with resources left.

**Steps.** IBM runs only the create call, so the app runs each next step itself. The local service has no background stepper: a step runs when the deployment is opened or read, so a cluster build moves forward only while `aa` is running and someone opens it. Each step is saved with the state-checked save and a short lease on the record, and each step is safe to run twice.

**Rights.** In addition to the rights for catalog deployments, the user's own key needs: Kubernetes Service Operator and Manager and Cloud Object Storage Administrator, both on the build's resource group; Container Registry Administrator and IAM Identity Service "Service ID creator" and "User API key creator", both account-wide. When a right is missing, the app is meant to say which one and stop; this was not checked against a real account. The first real build is untested: see `docs/rovs-runbook.md`.

### Build settings

A build has no settings of its own in the environment. Each build's resource groups are stored with the build, the main group (`aa-<id>`) first, and shown in its design and on every card. The app refuses any deploy, removal or change outside those groups, with "This change is outside the resource groups in the approved design. To change something there, the card for this change must name it and its resource group.", and it never falls back to another group. A change outside them is allowed only when its approval card names the resource and its resource group; today the only such change is a Transit Gateway joining an existing VPC (any VPC the user can read, not only VPCs from the user's own builds). If the VPC cannot be read, the plan is refused. Removing a build does not delete a resource group by itself. Once the removal has finished (state `removed`), `propose_deployment` with `action` `delete_groups` makes one signed `delete_resource_group` card for each group in the build's `created_groups` (the main group and any extra group the build created; a group the build only used, or that existed before, is never listed). A group with no stored ID gets no card: it is listed in `no_card` with the reason (recorded before the app kept group IDs; delete it in the IBM Cloud console if it is yours), and if no group has an ID the call is refused with that reason. It is refused with a plain message while the build is not `removed`. The card names the build and one group. The app records the resource-group ID of each group a build creates in `created_group_ids`; a build recorded without an ID never has a group deleted by the app. On approval the app deletes the group by that ID only if: the build belongs to the signed-in account; the group is still in `created_groups`; the ID still has that name; no other build of the user that is not removed lists the group (in `resource_group`, `resource_groups`, `requested_groups` or `created_groups`), the refusal naming that build; every stored record of the user's builds can be read (if one cannot, the group is left in place and the refusal says so); and the resource controller, read with the user's key across every page, shows nothing in it. If it holds something, the refusal names what is in it and says the group is left in place. The listing does not show VPC resources or buckets, so IBM Cloud's own refusal to delete a group that still holds anything is the last check, and its message is relayed. A group whose stored ID no longer exists in IBM Cloud is dropped from `created_groups`, and the approval reply carries a `note` saying it was already gone and nothing was deleted by the card; if a different group now has that name, the card is refused and that group is left alone. A group leaves `created_groups` when it is deleted, so the same card used again, or a card for a group the build did not create, is refused, and each card is used once. IBM Cloud enforces the user's right to delete the group. The IBM Cloud Projects project for a build is made in the main group when the design is first planned, holds the user's key in its configuration while the build exists, and is deleted when the build is removed.

Any package in the catalog can be deployed. The app picks the package that best fits the request; the approval card shows why, and every input with its value, and the user approves it. The app does not review a package's code: IBM catalog packages are trusted like any IBM Cloud API. A package or flavor the catalog does not list is refused. Every resource group an input names must be one of the build's approved groups, or the plan is refused. It may join any VPC you can read. A VPC outside the approved groups is named on the card with its group, read from IBM Cloud.

## Corpus answers and sources

A `read_corpus_entry` result also has `checked_note`: when the fact was checked and against what ("Checked 2026-10-30 against ibmcloud plugin vpc-infrastructure 1.2.3 (VPC)."), or "Checked 2026-10-30; version not recorded." when the entry has no `checked_with`. When the entry has a `retest.by` date that has passed, the result also has `age_note`, saying how many days ago it was checked and that it may be out of date. `checked_with` is `{ cli, plugin?, version, service }`. `retest` is `{ on_version_change, by? }` with `by` as `YYYY-MM-DD`; `on_version_change` needs `checked_with`. Both fields are optional and are filled only where the version is stated in the entry or its source. Today one curated entry has them.

The corpus tools (`search_corpus`, `read_corpus_entry`) put a `cite` list in each result row: the public links the model may cite for that entry. For a catalog entry it is the offering's page in the IBM Cloud catalog, never the catalog API address. It is empty when the entry has no public page. Only https links on a fixed list of hosts are accepted.

When a turn read at least one corpus entry and the model finished its answer, the server adds a closing block to the answer as one more `text_delta` event:

```
Sources:
- `Entry title` (entry:id): <https://link>, <https://link>
```

The block is part of the answer text. It is **not** in `history_append`: the stored assistant message holds only what the model wrote, so do not add it to the history yourself. Docs search links are listed only when the answer used them. No block follows an answer that was cut off or empty. If the model's answer already ended with its own Sources list, the block's `text_delta` carries `trim` (see Events) and the client removes that list.

## Server log

When a request to a model provider fails, the server logs one line with the message `model request failed` and the provider, the HTTP status, the error type and a short error message. Keys, bearer tokens and token-shaped text are removed first. The user never sees this text; they get the generic error in the `error` event.

## History

The local service keeps no conversation. You hold it. It does keep per-user records, deployments, used-card markers and a snapshot of the corpus, as files in `~/.aa/service/` (see Where the data is kept). It does not expire records, deployments or markers. (The record spool in `<AA_HOME>/record-spool` has its own 7-day rule for records held for another user; that is separate.)

- Start with `"history": []`.
- After each turn, add the `messages` from every `history_append` event to your history, in order, **unchanged**. Do not edit, trim or rebuild them. They can hold tool blocks the model needs next time.
- If `messages` is empty, add nothing.
- Send the whole history back with the next `message`.
- To start a new conversation, send `[]` again.

Each history entry is `{ "role", "content" }` (plus `tool_calls` or `tool_call_id` for `openrouter`; see Choosing the model). The server checks the roles and that outer shape only.

## Choosing the model

`model` is `"claude"`, `"openrouter"` or `"bob"`. It defaults to `"claude"`. Any other value is `400` `Malformed request.`

- The model is fixed for a conversation. The history is kept in the model's own format, so a conversation cannot move to the other model. To change model, send `[]` and start again.
- `claude` history: roles `user` and `assistant`, with a string or an array of blocks as `content`.
- `bob` history: roles `user` and `assistant`, with a string as `content`. It is text only: the history holds no tool turns. A message with an array of blocks, a `tool` role, `tool_calls`, `tool_call_id` or `null` content is refused with `400` and the "another model" text. Bob needs a Bob API key of the "Inference" type.
- `openrouter` history: roles `user`, `assistant` and `tool`, in OpenAI chat format (`content` is a string or `null`; an assistant message may carry `tool_calls`; a `tool` message carries `tool_call_id`). `content` is never an array of blocks.
- A history message with the role `system` is refused for both models, with `400` `Malformed request.`. The server sets the model's instructions; a caller cannot add to them.
- A history that has the other model's shape (a `tool` role, `tool_calls`, `tool_call_id` or `null` content under `claude` or `bob`; an array of blocks under `openrouter` or, as content, under `bob`) is refused with `400` and the "another model" text above.
- The Claude model starts from the server's setting (`AA_CLAUDE_MODEL`: `claude-sonnet-5-5` by default if the setting is empty or not on this list, `claude-opus-5-5` or `claude-haiku-5-5`). A request may pick one of those three with `claude_model`, and only an exact match counts. Any other value, of any type, is ignored and the server's setting applies; the request is not refused. The value is never sent on to the model as given: the server uses its own copy of the matching id. `claude_model` has no effect for `openrouter` or `bob`.
- OpenRouter requests deny providers that store prompts or train on them (`data_collection: deny`). If no provider for the model accepts that, the request fails; it is never sent to one that does not. The server can be set (`AA_OPENROUTER_DATA_COLLECTION=allow`, never by a request) to allow providers that store or train on data; it is off by default.

## Server settings

The app reads these environment variables. Secret values are never written in this repo.

| Variable | Meaning | Default |
| --- | --- | --- |
| `AA_CLAUDE_MODEL` | The Claude model a new task starts on, and the one the builds use: `claude-sonnet-5-5`, `claude-opus-5-5` or `claude-haiku-5-5`. Before changing it, run `npm run sandbox:canary -- --check`; if it fails, run the command it prints (see `tests/sandbox/README.md`). | `claude-sonnet-5-5` |
| `AA_OPENROUTER_MODEL` | The OpenRouter model. | `deepseek/deepseek-v4.1-flash` |
| `AA_OPENROUTER_DATA_COLLECTION` | `allow` lets OpenRouter providers that store or train on prompts answer. Any other value means `deny`. | `deny` |
| `AA_HOME` | The app's folder. The local service keeps its data in `service` under it. | `~/.aa` |
| `AA_PYTHON` | The Python program used for the audit. | `python3` |

The approval-signing secret is made at random each time `aa` starts, so a card does not survive a restart of `aa`.

## Where the data is kept

The local service keeps these folders under `~/.aa/service/` (or `service` under `AA_HOME`): `records/`, `deployments/`, `entry-marks/` (the "built for real" marks), `used/` (used-card markers) and `corpus/snapshot.json`. The folder is readable by the user only. The app does not expire records, deployments or markers, and keeps no earlier version of a file, so it cannot restore an overwritten or deleted file. To keep a copy, copy the `service` folder. To remove data, delete its files while `aa` is not running. The folder must be on a file system that supports hard links (see [docs/install.md](install.md#the-local-service-folder)).

## Corpus behaviour

The corpus is refreshed once a day. The live parts are fetched on first start. After that, any part whose copy is more than 24 hours old is refreshed in the background. If a refresh fails, the last good copy stays in use, and `/api/corpus/status` and each search result say so. `aa` starts with the corpus that ships in the package, so search works offline, and refreshes the live parts in the background. A snapshot of the refreshed parts is kept in `corpus/snapshot.json` in the data folder, so a restart is fast. The server fetches only from a fixed list of hosts: the IBM Cloud catalog, the IBM Cloud API docs and the IBM Architecture Center. It never sends your IBM Cloud key to any of them. See [plan 3](superpowers/plans/2026-10-30-plan-3-corpus.md) for detail.

## Limits

- `/api/chat` body: 5 MB. Over that, `413`. A long conversation can reach this; start a new one.
- `/api/report.xlsx`, `/api/report-diagram.docx` and `/api/report-diagram.drawio` body: 25 MB each.
- `message`: 1 to 20000 characters.

## Private and unversioned

The local service listens on `127.0.0.1` only, and the app is reached through the address `aa` prints. There is no VPN. There is no version in the paths and no promise of compatibility: this API can change while the app is being built. If you call it from a script, run `GET /health` and check the `version`.
