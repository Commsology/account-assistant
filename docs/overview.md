# Account Assistant: ask about and tidy an IBM Cloud account

<!-- evidence: none -->

Account Assistant answers plain-English questions about one IBM Cloud account, audits it and tidies it up. It changes the account only after you approve.

Account Assistant is open source under the Apache-2.0 licence. It is not an IBM product. The source is at [github.com/commsology/account-assistant](https://github.com/commsology/account-assistant).

## Terms used in this page

- **Harness**: the software around a model that gives it tools, rules and approvals. The model decides what to ask for. The harness decides what may run.
- **Approval card**: a box in the conversation that shows the exact command a change will run. The command runs once, after you press Approve.
- **Classifier**: code in Account Assistant that sorts each command line into read, card or refused.
- **Skill**: a short document of rules for one subject, such as VPC networking. The model reads it when the subject comes up.
- **Corpus**: a searchable set of IBM Cloud architectures, patterns and documents. Each entry has a verification level and a last-checked date.
- **Local service**: the part of Account Assistant that holds the corpus, the records of approvals and the builds. It runs inside `aa` on your laptop, keeps its data in the folder `~/.aa/service/`, and answers only the owner of your own IBM Cloud key. It never runs your commands.

![Account Assistant's model writes a command, the classifier sorts it, a read runs with the read-only key, and any other command waits for an approval card before it runs with your own key.](images/overview.drawio.svg)

[Download the diagram (SVG, editable in draw.io)](images/overview.drawio.svg). Bold items are the approval path; the grey item is your IBM Cloud account.

1. The model decides what to ask for.
2. The classifier sorts every command line; a refused command stops here.
3. A read runs at once with the read-only key.
4. Any other command waits on a card.
5. Your own key is used only after you press Approve.

## What Account Assistant is

Account Assistant is a harness for one IBM Cloud account. You start it with the command `aa` on your own laptop, and it opens a web page on that laptop. You ask a question such as "list the VPCs in eu-de". The model answers by running the IBM Cloud command line tools, such as `ibmcloud`, `oc` and `kubectl`, with a read-only IBM Cloud key. The command line is its main tool, so it can answer questions that no fixed list of tools covers.

When you ask for a change, Account Assistant shows an approval card with the exact command. The command runs only after you press Approve.

## What it can do

- **Answer questions.** The web page and the `aa ask` command answer through three models: Claude, OpenRouter and IBM Bob. You choose the model for each conversation. The model has a tool for running commands, ten IBM Cloud skills and seven skills for the app's own tasks.
- **Keep answers tied to commands.** The system prompt requires every fact to come from a command or tool result. Counts come from a counting tool, because models added up large counts by eye and failed.
- **Audit and tidy.** It reads every resource in the account, who created it and what it links to, and lists what it could not check. It produces an Excel workbook and an account diagram, and finds resources that can be tidied up.
- **Write documents.** It writes a design document with cost, parts, a decision for each part and security and operations items, shown as three views: components, decisions and cost. It also writes an as-built document after a deployment and an as-is document for a VPC, a resource group or a cluster. Word and draw.io downloads are available.
- **Keep records.** The local service stores a record of each tool call, command, proposal, decision and apply as files in `~/.aa/service/` on your laptop. Only you can read that folder. Nothing is sent to another computer.

## How approvals work

- **The classifier sorts every command.** A command is a read only if every word matches a table of known read commands. A read runs at once. Anything the table does not know becomes a card. A mistake in the table gives an extra card, not a change without approval.
- **A card shows what it will touch.** Where the app knows how, the card shows the current state of each resource, and Approve is refused if that state changed. A delete card for a subnet, volume, floating IP, bucket or cluster also shows what depends on it, and a failed hard check stops the delete. Other delete cards say "dependencies not checked". After a change, the app reads the result back where it can.
- **Some commands are refused.** The classifier refuses a command that reads a secret, a command that sends your token outside IBM Cloud, and shell features it cannot sort.
- **Cards are signed and used once.** A card holds the exact lines, a plain statement of the risk, the model's reason and the place the change applies to: account, region, resource group and cluster. The app signs it. It is valid for 30 minutes, for one user and one account, and works once. There is no "always allow". Deletes always get a card.
- **Two keys keep reads apart from changes.** The model's commands run with the key of a read-only service ID. Your own key is used only in a session made for one approved card, which is deleted afterwards.
- **A build stays inside its approved resource groups.** Each build has a main resource group, named `aa-<id>`, and the design may name more. Every approval card shows them. The app refuses any deploy, removal or change outside them, unless the card for that change names the resource and its resource group.
- **Approval is checked before it runs.** When you press Approve, the app checks that the conversation is still at the place the card names, records the decision in the local service, sorts each line again and runs it. Decline runs nothing.

## Limits

- No ROVS cluster has been built through the app for real yet.
- The [autonomy levels](user-guide.md#autonomy-levels-recorded-only) are recorded only: every change still gets a card.
- Not every kind of change can be previewed or read back. A card says when it has no preview, and the answer says "not verified" when the app could not read a change back.
- The app sends no alerts when it fails.

## Next steps

- [Install Account Assistant and store your keys on a laptop](install.md)
- [Ask and tidy your IBM Cloud account with Account Assistant](user-guide.md)
- [Design a cloud account agent harness: what the guidance says](harness-design-guidance.md)
