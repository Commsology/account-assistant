# Ask and tidy your IBM Cloud account with Account Assistant

<!-- evidence: none -->

Account Assistant answers questions about your IBM Cloud account, audits it and tidies it up. This guide takes you from your keys to your first answer.

New here? [Install the app first](install.md): it sets your keys with `aa setup` and checks your laptop with `aa doctor`. Come back here once `aa doctor` passes.

![You make an IBM Cloud read key and your own key, get a model key, and run Account Assistant on your laptop, which keeps its data on the laptop and reaches your IBM Cloud account.](images/user-guide.drawio.svg)

[Download the diagram (SVG, editable in draw.io)](images/user-guide.drawio.svg). Bold items are set up in this guide; grey items already exist.

1. Step 1: make the read key and your own key.
2. Step 2: get a key for one model.
3. Steps 3 and 4: ask questions and choose a model.

By the end of this guide you will have:

- Two IBM Cloud API keys and one model key.
- Five questions answered about your account.
- A model chosen for your conversations.

## Before you begin

- Account Assistant installed and `aa doctor` passing; see [Install Account Assistant and store your keys on a laptop](install.md).
- Access to the IBM Cloud console for the account you want to ask about.

## Terms used in this page

- **API key**: a secret text value that proves who you are to IBM Cloud, or to a model provider. The app uses it for your requests only.
- **Local service**: the part of the app that keeps your records and builds and searches the corpus. It runs inside `aa` on your laptop and stores its data in `~/.aa/service/`.
- **Build's resource groups**: the IBM Cloud resource groups a build is approved for. The first is the main group, named `aa-<id>`, which holds what the build makes and its IBM Cloud Projects project. The design may ask for more groups, for example a group that already holds a network. You get a card for each: to create the group, or to allow the build to use it if it already exists. A group counts only after you approve its card. The app changes nothing outside these groups unless the approval card for that change names the resource and its resource group.
- **Model**: the AI service that reads your question and writes the answer. You choose one for each conversation.
- **Approval card**: a box in the conversation that says what the app will change. Approving it lets the change run.
- **Viewer and Editor**: IBM Cloud access roles. Viewer can read a resource. Editor can also change or delete it.

## Step 1: Make your two IBM Cloud API keys

The app uses two keys. The **read key** (`IC_API_KEY_READ`) belongs to a read-only service ID; every command the agent writes runs with it, so IBM Cloud itself refuses a change made that way. **Your own key** (`IC_API_KEY`) is used only when you press Approve on a card, in a session made for that card and deleted afterwards.

1. Your own key: in the IBM Cloud console, go to **Manage > Access (IAM) > API keys**. Select **Create**, name the key, and copy the value. IBM Cloud shows it once.
2. The read key: follow [Make the read key](install.md#make-the-read-key). It gives the service ID Viewer on all resources, Reader on Kubernetes Service and Object Storage, and Viewer on all resource groups.

What each key needs depends on what you ask for.

| Task | Access needed | Who can do it |
| --- | --- | --- |
| Ask questions, audit and find things to tidy up | The read key's policies in step 1 | You |
| Make a change or remove something | Your own key: Editor on those resources | You |
| Build | Your own key: the rights to make a resource group, an IBM Cloud Projects project and the resources in the design | You |

Table: IBM Cloud access for each task.

Without Viewer on a resource group, the app cannot see that group's resources. It lists what it could not check instead of guessing. A build runs with your own key, in the account that key belongs to. If your key lacks a right the build needs, the app says which right is missing and stops. It does not try another way.

The app reads your keys on the laptop: first from your environment, then from a `.env` file you name with `--env-file`, then from the system keychain, where `aa setup` stores them (see [Step 4: Store your keys](install.md#step-4-store-your-keys)). The app itself writes no key to a file, and it does not start without the read key. If key-like text ever reaches a log line, the app removes it before the line is written and tells the owner.

## Step 2: Get a model key

You bring your own model key. The app holds no shared key. The model provider charges your key for the questions you ask.

| Model | Key to make | Where |
| --- | --- | --- |
| Claude | Anthropic API key | Anthropic console |
| OpenRouter | OpenRouter API key | Your OpenRouter account settings |
| Bob | Bob API key with key type "Inference" | bob.ibm.com |

Table: Model keys.

Most IBMers can get a Bob key. Pick the key type "Inference" when you make it.

The first time you ask Bob a question, the app may show a card that says Bob needs its licence accepted. The card lists the licence files on your laptop. Read them, then click **Accept** to accept the IBM licence for Bob, or **Decline** to leave it unaccepted. The app never accepts the licence for you. After you click Accept, the app asks your question again. In the terminal, `aa ask` and `aa chat` print the same file paths and ask you to type `accept`.

Start the app with `aa`. It runs on your laptop and keeps its records and builds in `~/.aa/service/`. Records stay there until you delete the files while `aa` is not running. If a key is missing, `aa` first asks for it (the same questions as `aa setup`) and stores it in the system keychain. The app opens a help page the first time. You can open it again from the **Help** item in the menu.

## Step 3: Try five questions

Start with questions that only read. Each one is a button on the help page. Click it, change the wording if you like, and send it.

1. List the VPCs in eu-de with their resource group.
2. List all resource groups in this account and give the total count.
3. List the floating IPs in the eu-de region that are not attached to any network interface or resource.
4. List the block storage volumes in the eu-de region that are not attached to any virtual server instance.
5. List every OpenShift and Kubernetes cluster in this account across all regions, with its region, type and version.

Then ask "what can we tidy up?". The first check takes several minutes. The answer is reused for 30 minutes, so follow-up questions are quick.

## Step 4: Choose a model

The models were tested on the same eleven questions, five runs each, on 29 and 30 October 2026. The table gives those results.

| Model | Correct answers of 55 | Cost per answer | Worst failure |
| --- | --- | --- | --- |
| Claude Haiku 5.5 | 52 | about $0.002 | Wrong detail: said two of four load balancers have two addresses |
| Claude Sonnet 5.5 | 51 | about $0.034 | Did not say the production cluster would go down |
| Claude Opus 5.5 | 55 | about $0.082 | None |
| OpenRouter (DeepSeek V4.1 Flash) | 54 | about $0.003 | Counted 6 reserved addresses where 8 were right |
| IBM Bob | 50 | shown in Bobcoins | Miscounted load balancers, or did not name the production cluster |

Table: Model results on the account questions.

Claude starts on Sonnet 5.5. The page names the Claude model that is answering and shows its Use buttons for the other two; pressing one starts a new task on it. The `AA_CLAUDE_MODEL` setting changes which one a new task starts on.

For every model, check any answer that says what a deletion would break, or that something does not exist. In the October tests no Claude, DeepSeek or Bob run said that a real resource does not exist. The free model Cohere North Mini Code did, and NVIDIA Nemotron changed resource names. In a rerun on 9 December 2026, one Claude Sonnet 5.5 run said the account had no clusters when it had one.

OpenRouter is set to refuse providers that keep prompts for training.

## What the app will and will not do

- **It reads with the read key.** It sees only what the read key can see, and it cannot change anything with it.
- **It changes things only with your own key, and only on Approve.** The card says which key ran the lines.
- **It changes things only with approval.** **Every change, including a delete, waits for an approval card that you approve.** There is no setting that lets a kind of change run without asking. The card shows the command's output once it has run.
- **It re-checks before it deletes.** If a resource is in use at that moment, the app refuses and says why.
- **It never offers to delete** servers, stopped servers, snapshots, or security groups left by a cluster. The decision stays with you.
- **It proposes an owner tag** only when IBM Cloud recorded who created the resource.
- **It builds in your own account, with your own key.** A build shows a design with its price and its resource groups: a main group, and any extra groups the design names. You approve each extra group on its own card, and every approval card shows the groups. The app refuses to deploy, remove or change anything outside those groups, unless the approval card for that change names the resource and its resource group. For example, a Transit Gateway card names each existing VPC it joins and the group that VPC is in; the app reads that group from IBM Cloud with your key, so the card cannot name a different one. Nothing is created in a group before you approve a card for it. The deploy card for a catalog package lists every setting of the package with its value, in four groups: set by you, set by the app, package defaults and not set. Nothing is left for the package to fill in unseen. Secrets are never shown.
- **It picks the catalog package that best fits your request, and you approve it.** The card says why it chose the package and lists every input with its value, including inputs that point at an existing resource. The app does not review a package's code. It may join any VPC you can read. A VPC outside the approved groups is named on the card with its group, read from IBM Cloud.
- **IBM Cloud Projects holds your key while a build exists.** Each build has its own IBM Cloud Projects project, in the build's resource group, and the project stores your key in the build's configuration. The app deletes the project when you remove the build. After the removal has finished, it offers a separate card to delete each resource group the build created. A group is deleted only when you approve its card and no other build of yours uses it. IBM Cloud refuses to delete a group that still holds anything, and the app tells you what it can see in it and leaves the group in place. A build made before the app recorded group IDs never has a group deleted by the app. A group the build only used, or that existed before, is never offered.
- **Prices are list prices.** Every price on a build card or a design comes from IBM's public price list, so it says "list price" and "your account may have a discount". If your own key (`IC_API_KEY`) can read the account's billing (the Billing service's Viewer role), the app also shows the account's recent discount and a rough expected bill under the price, for example "this account's recent discount is about 51% on Kubernetes Service (49% overall, in the last complete month), so expect roughly 14,519 USD a month instead of the 29,630.7 USD list price". This is an estimate from the last complete month. The app reads billing at most once a day, keeps only the percentages, and never uses the read key for it. Without billing access you see only the list-price label.

Each conversation has a spending limit, 5 USD by default. Change it on the Settings page. The limit applies to Claude and OpenRouter. Bob reports Bobcoins, which have no known price, so the dollar limit does not apply to Bob; Bob stops a question at 3 Bobcoins instead. Each answer shows what it cost under it (dollars, or Bobcoins for Bob), and `aa ask` prints the same. The "Approvals and cost" page lists your approvals and how each ended, and the cost per question and per month for each model.

### Autonomy levels (recorded only)

The app keeps a level for each kind of change, such as stopping a server or attaching a tag. Level 1 is a card for every change, and every kind of change starts there. Level 2 would run a change without a card in resource groups you name, and level 3 anywhere your access allows. **For now the levels are recorded only: every change still gets a card, whatever its level.**

- `aa autonomy` lists each kind of change, its level, and what a move up still needs.
- After at least 20 approved changes of one kind over at least 14 days, each of which worked and was read back, with none declined or failed, the list offers the next level. Run `aa autonomy promote is instance-stop --yes` (with the kind of change shown) to accept. A kind of change moves up one level at a time.
- If an approved change of that kind fails or is not read back as expected, the app moves it down one level by itself. To move one down yourself, run `aa autonomy demote is instance-stop`.
- Deletes, anything in IAM, keys, Secrets Manager (the IBM Cloud service) and creates that cost money always stay at level 1. So does any change the app cannot read back. Today only tagging and stopping, starting and restarting a server can move up.

## What to do when something fails

| What you see | What to do |
| --- | --- |
| "The app can't be reached. Check that aa is still running in your terminal, then try again." | Check that `aa` is still running in your terminal. If it stopped, run `aa` again. |
| "The local service on this computer could not be reached. Close aa and start it again." | Close `aa`, start it again, and run `aa doctor`. Look at the `local service folder` row. Nothing is lost. |
| "That IBM Cloud key was not accepted. Make a new key in IBM Cloud under Manage > Access (IAM) > API keys." | The key may have expired or been deleted. Make a new IBM Cloud API key, run `aa setup` to store it, and restart `aa`. |
| "Your Claude key was not accepted. It may have expired or been deleted: ..." (OpenRouter shows "Your OpenRouter key...") | Make a new model key at the page the message names, run `aa setup` to store it, and restart `aa`. Or use another model. |
| "Bob's licence was not accepted, so Bob cannot answer questions." | Ask Bob again and click **Accept** on the licence card, or choose another model. |
| "Bob still says its licence is not accepted, so it cannot answer." | Ask Bob again to get a new licence card, or choose another model. |
| "Bob stopped before it finished." | Check your Bob key. This is also what a rejected Bob key shows. If the key is right, try again. |
| "This change is outside the resource groups in the approved design. To change something there, the card for this change must name it and its resource group." | Nothing ran. The app changes only the groups you approved with the design, unless a card names the thing and its group. Ask for the change inside an approved group, ask for a card that names the resource, or plan a new build. |
| "This conversation has reached its spending limit of ..." | Start a new task, or raise the limit on the Settings page. |
| "Enter an amount greater than zero." | Enter a limit larger than zero. |
| "This conversation is too long to continue. Start a new task." | Start a new task. |
| "The answer was cut off. Please try again." | Send the question again. |
| "The tidy-up re-check no longer says this is unused ..." | Nothing was deleted. Run the tidy-up check again. |
| "IBM Cloud refused the change. The key may not have permission to change this resource." | Ask for Editor on that resource, then ask again. |
| "That finding is not in your last tidy-up check (it may have expired). Ask 'what can we tidy up?' again." | Ask "what can we tidy up?" again. |
| "This card was made for a different account. Ask for a new card." | Ask the app for a new card. |
| "The lines ran, but the app could not save the result to the Records page." | Nothing to do. The change ran. The app keeps the record on your laptop and saves it when the local service answers again; it then shows on the Records page. Leave `aa` running, or start it again later. |

Table: Messages and what to do.

If none of these fits, copy the message and the output of `aa doctor`, and send them to whoever supports the app for you.

## Next steps

- Ask the app to audit the account and download the Excel report.
- Ask the assistant to build something, such as a landing zone, and read the design before you approve it.
