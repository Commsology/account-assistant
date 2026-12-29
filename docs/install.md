# Install Account Assistant and store your keys on a laptop

<!-- evidence: partial. 2026-12-08: the release file was packed, installed with npm install -g into a throwaway folder and aa --help and aa doctor ran (scripts/check-pack.sh). Nobody has followed this page on a clean laptop with a fresh account, and the key steps are not checked with a fresh account. -->

Install Account Assistant on macOS or Linux from one downloaded file, store its IBM Cloud and model keys in your keychain, and start it in your browser.

## Quick start

You need Node 22 or later, Python 3, the IBM Cloud command line (`ibmcloud`) and your keys. To install the app you need nothing else: no `git`, no clone, no build.

1. Open https://github.com/commsology/account-assistant/releases and download `account-assistant-<version>.tgz` from the newest release.
2. In the folder where you saved it, run `npm install -g ./account-assistant-<version>.tgz`.
3. Run `aa setup`. It tells you how to get each key and asks you to paste it.
4. Run `aa doctor`. It says what is missing and how to fix it, and tests your model keys.
5. Run `aa`. The app opens in your browser.

If a step fails, the detail is below: [tools you need](#before-you-begin), [how to get each key](#step-3-get-your-keys), [what to do when a key is refused](#step-3-get-your-keys). `aa update` needs the GitHub command line, `gh`, signed in (`gh auth login`); see [Update](#commands-you-will-use).

![Your laptop runs Account Assistant, which keeps your keys in the system keychain and uses a read-only IBM Cloud key for every command and your own key only when you approve a card.](images/install.drawio.svg)

[Download the diagram (SVG, editable in draw.io)](images/install.drawio.svg). Bold items are set up on this page; the grey item is your IBM Cloud account, which already exists.

1. The app, installed from one downloaded file.
2. Your keys, stored by `aa setup`.
3. Every command the agent writes runs with the read-only key.
4. Your own key is used only when you approve a card.

By the end of this tutorial you will have:

- Account Assistant installed on your laptop with the `aa` command.
- A passing `aa doctor` check of your tools and keys.
- A read-only IBM Cloud key, your own IBM Cloud key and one model key stored in your system keychain.
- The app open in your browser.

## Before you begin

- **Node 22 or later.** Check with `node --version`. Ubuntu's own `nodejs` package is Node 18, which is too old. Install
  Node 22 with [nvm](https://github.com/nvm-sh/nvm), the same way on macOS and Ubuntu:
  `curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash`, then open a new terminal and run
  `nvm install 22`. With nvm, Node lives in your home folder, so Step 1's global `npm install -g` needs no `sudo`. A Node
  installed for the whole system (for example in `/usr/lib`) needs `sudo` for a global install; use nvm to avoid that.
- **Python 3.** The audit and the tidy-up finder run on it. `aa doctor` says if it is missing.
- **`ibmcloud` (the IBM Cloud command line).** `aa doctor` cannot pass without it. Install it with IBM's one-line
  installer, from the [IBM Cloud CLI install page](https://cloud.ibm.com/docs/cli?topic=cli-install-ibmcloud-cli):
  `curl -fsSL https://clis.cloud.ibm.com/install/osx | sh` on macOS, or
  `curl -fsSL https://clis.cloud.ibm.com/install/linux | sh` on Ubuntu. The command downloads a script and runs it, so
  read the vendor page first. `aa doctor` never runs it for you.
- Two IBM Cloud API keys: your own key, and a read-only key (see [Why there are two IBM Cloud keys](#why-there-are-two-ibm-cloud-keys)).
- A key for at least one model (Anthropic, OpenRouter or Bob).

You need no VPN, no shared server and no one's permission to use the app. It runs on your laptop and keeps its data in a folder there, `~/.aa/service/`.

## Terms used in this tutorial

- **`aa`**: the Account Assistant command. It installs, checks, configures and starts the app.
- **Keychain**: the system store for secrets. It is the login keychain on macOS and the system keyring on Linux.
- **Read key (`IC_API_KEY_READ`)**: an IBM Cloud API key for a service ID that can only view. Every command the agent writes runs with it.
- **Write key (`IC_API_KEY`)**: your own IBM Cloud API key. The app uses it only when you press Approve on a card.
- **Service ID**: an IBM Cloud identity for a program rather than a person.
- **Card**: the screen in the app that shows exactly what a change will run, with an Approve button.
- **Local service**: the part of the app that stores records and builds and searches the corpus. It runs inside `aa` on your laptop, listens only on `127.0.0.1`, and keeps its data in `~/.aa/service/`. It answers only the owner of your own IBM Cloud key.

## Why there are two IBM Cloud keys

The app uses two IBM Cloud identities, so that a mistake in the app or the model cannot change your account:

- **`IC_API_KEY_READ`, the read key.** Every command the agent writes runs with this key: `ibmcloud`, the `oc` sign-in,
  `curl` with an IAM token, and the audit, tidy-up and bucket tools. It belongs to a service ID that can only view, so
  IBM Cloud itself refuses any change made with it.
- **`IC_API_KEY`, your own key (the write key).** The app uses it only when you press Approve on a card. It then signs
  in a separate session for that card only, points it at the account, region, resource group and cluster shown on the
  card, runs the card's lines, and deletes the session. The app also uses it to ask IBM Cloud who you are, and its local
  service answers only that person. Builds use this key too: IBM Cloud Projects stores it inside each build's
  configuration while the build exists, and the app deletes the build's project when you remove the build. Use your own
  user key. `aa doctor` warns when `IC_API_KEY` belongs to a service ID.

The app does not start without the read key. At start it also asks IBM Cloud who each key is (no change is made) and
refuses to start when both keys are the same identity, when the read key is not a service ID, or when the two keys are
in different accounts.

**An approved card can run code from the conversation's work folder** (a Terraform file, a script, a playbook). Read
those files before you approve: an approved `terraform` line gets `IC_API_KEY` by design, and any approved program runs
as you. The card pins the work folder: if any file in it changes after the card was made, Approve is refused and asks
for a new card, and the agent cannot run commands in that conversation while a card runs.

## Step 1: Install the app

Download the release file and install it. The file is already built and holds everything `aa` needs, so you need no `git`, no clone, no `npm ci` and no build.

1. Open the [releases page](https://github.com/commsology/account-assistant/releases) and download `account-assistant-<version>.tgz` from the newest release.
2. In the folder where you saved it, run the install. Replace `<version>` with the number in the file name.

```sh
npm install -g ./account-assistant-<version>.tgz
```

3. Check that the command is on your path:

```sh
command -v aa
```

To update, run `aa update` (it needs `gh`, see below), or download the newer file and run the same install command again.

`aa update` reads the releases of the public repository with the GitHub command line. It needs `gh` installed and signed in (`gh auth login`). Without `gh`, download the newer release file by hand. `aa doctor` does not need `gh` to pass.

## Step 2: Check your laptop

Run `aa doctor`. It lists each missing tool with the install command or page for your operating system. For a tool whose vendor documents a one-command install (for example `brew install jq`, or `ibmcloud plugin install schematics`), it offers to run it; it runs nothing unless you type `yes`.

```sh
aa doctor
```

`aa doctor` exits 0 when Node, `ibmcloud` and both IBM Cloud keys are present and the read key is read-only. The row
`local service folder` checks `~/.aa/service/` on your laptop. `missing` is normal before the first run of `aa`, which
makes the folder. Before you store keys `aa doctor` reports the missing keys; that is expected at this point.

## Step 3: Get your keys

You need three keys: your own IBM Cloud API key, a read-only IBM Cloud key, and a key for one model (Claude, OpenRouter or Bob). The steps for each follow. Create the keys in the vendor's page and keep them until Step 4.

### Make the read key

You need the right to manage service IDs and their access in the account (an account administrator has it).

```sh
ibmcloud iam service-id-create aa-reader -d "Account Assistant read-only"
ibmcloud iam service-policy-create aa-reader --roles Viewer
ibmcloud iam service-policy-create aa-reader --roles Reader --service-name containers-kubernetes
ibmcloud iam service-policy-create aa-reader --roles Reader --service-name cloud-object-storage
ibmcloud iam service-policy-create aa-reader --roles Viewer --resource-type resource-group
ibmcloud iam service-api-key-create aa-reader-key aa-reader --file aa-reader-key.json
```

- `--roles Viewer` with no service gives Viewer on all resources in the account.
- Reader on `containers-kubernetes` lets `oc` read the cluster; Reader on `cloud-object-storage` lets the app list
  buckets.
- `--resource-type resource-group` with no group named gives Viewer on all resource groups. Without it the read key
  sees no resource group, so a card cannot name one and `ibmcloud target -g` fails. With only the first three policies, `ibmcloud resource groups` showed no groups. With this policy added, the service ID saw all 19 groups, the same as the account owner's own key.
- The last command writes the key to a file instead of the screen. Copy the `apikey` value into your `.env` as
  `IC_API_KEY_READ`, then delete the file.

`aa doctor` shows which identity each key belongs to (names only) and whether the read key is read-only. It reads the
read key's own access policies, and those of its access groups, with the read key. It never tries a change. A role other
than Viewer or Reader makes it fail and name the role.

`aa help keys` and `aa doctor` print the same steps. If a vendor page differs from a step here, follow the vendor page. Each key below has its own "Checked on" line. Nobody has yet followed any of these steps with a fresh account.

`aa doctor` tests the Claude and OpenRouter keys that are set, with one call that costs nothing and asks nothing of the model. If a key was refused (it may have expired or been deleted), doctor prints that key's steps and fails. If the network is down it says "could not reach" and does not blame the key. Bob has no free check: a refused Bob key shows when you ask Bob a question, and the app then names the page for a new key.

### IBM Cloud API key, your own (`IC_API_KEY`)

Page: https://cloud.ibm.com, then **Manage** > **Access (IAM)** > **API keys**.

1. Sign in to the IBM Cloud console in the account the app will work in.
2. Go to **Manage** > **Access (IAM)** > **API keys** and click **Create an IBM Cloud API key**.
3. Enter a name and description, then click **Create**.
4. Click **Copy** (or **Download**). The key is shown only once; if you lose it, create another.
5. Set it as `IC_API_KEY`.

The same key can be made with `ibmcloud iam api-key-create <name> --file <file>`. Source: IBM Cloud docs, "Managing user API keys". The read key is a different key: see [Make the read key](#make-the-read-key).

Checked on 2026-12-04 against the IBM Cloud docs page "Managing user API keys". Not yet checked with a fresh account.

### IBM Cloud read-only key (`IC_API_KEY_READ`)

Made with the IBM Cloud CLI (`ibmcloud iam service-id-create`), by someone who can manage service IDs. The steps and
the reason for each policy are in [Make the read key](#make-the-read-key). Set the result as `IC_API_KEY_READ`.

Checked on 2026-12-02 against a real account (the policies). Not yet checked with a fresh account.

### Claude (`ANTHROPIC_API_KEY`)

Page: https://platform.claude.com/keys/api-keys (Claude Console).

1. Sign in to the Claude Console at https://platform.claude.com, or create an account.
2. Open https://platform.claude.com/keys/api-keys and click **Create key**. If the dialog first offers other ways to
   connect, choose **Continue with an API key**.
3. Name the key, and choose when it expires (this cannot be changed later) and its workspace.
4. Copy the key. The Console shows it only once.
5. Set it as `ANTHROPIC_API_KEY`.

Source: Claude docs, "Get your Claude API key". Use it with `aa --model claude`.

Checked on 2026-12-04 against the Claude docs page "Get your Claude API key". Not yet checked with a fresh account.

### OpenRouter (`OPENROUTER_API_KEY`)

Page: https://openrouter.ai/keys

1. Sign in to OpenRouter, or create an account.
2. Open https://openrouter.ai/keys and create a new key.
3. Give it a name, and choose a credit limit or no limit.
4. Copy the key.
5. Set it as `OPENROUTER_API_KEY`.

Source: OpenRouter docs, "Authentication". Use it with `aa --model openrouter`.

Checked on 2026-12-04 against the OpenRouter docs page "Authentication" (the sign-in steps and whether the key is shown only once were not confirmed). The check call `doctor` makes was tried on 2026-12-08 with a made-up key and answered 401. Not yet checked with a fresh account.

### Bob (`BOB_API_KEY`)

Page: https://bob.ibm.com (needs an IBM Bob subscription).

1. Go to https://bob.ibm.com and log in.
2. Open your subscription instance and its API key management section.
3. Create a key and choose its type. **Inference** is the simplest and needs no team ID. Copy the value; it is shown
   once.
4. Set it as `BOB_API_KEY`.
5. First run only: accept the licence with `bob --accept-license -p "say hello"`.

A key of type **General** also needs your team ID. Bob 2.1.0 takes it as `bob run --team-id <team-id>` (confirmed by `bob run --help` on 2026-12-08; the Bob docs page was not read). This app does not pass a team ID to Bob, so a key of type General does not work here: make a key of type **Inference**. Bob
refuses to start if `BOBSHELL_API_KEY` is also set to a different value. Use it with `aa --model bob`.

Checked on 2026-12-08 against `bob run --help` of Bob 2.1.0 only. The Bob docs could not be opened on 2026-12-04 or 2026-12-08, so steps 1 to 3 are from the Bob docs read on 2026-12-02 and are not confirmed. Not yet checked with a fresh account.

## Step 4: Store your keys

Run `aa setup`, in a terminal. For each key it prints the steps to get it, then asks you to paste it.
What you type is hidden. Press Enter on its own to keep a key you already have. It stores the keys in the system
keychain:

- **macOS:** the login keychain, under the name `account-assistant`. The app passes each key to the `security`
  program through its input, never as a command-line argument, so the key does not show in the list of running
  programs. It then reads the key back to check that it was stored.
- **Linux:** the system keyring, through `secret-tool` (package `libsecret-tools` on Debian and Ubuntu). Without
  `secret-tool`, `aa setup` refuses, exits with code 2 and asks you to use a `.env` file readable only by you
  (`chmod 600`).
- **Linux on a server with no desktop:** the package `libsecret-tools` (`sudo apt install libsecret-tools`) is not
  enough. `secret-tool` also needs a keyring service that is running and unlocked, and a server with no desktop does not
  start one. This page gives no commands to start one, because none were tested; if you cannot get a keyring working,
  use a `.env` file instead (see [Set the keys yourself instead](#set-the-keys-yourself-instead)).
- **Windows:** `aa setup` is not supported. Use a `.env` file.

```sh
aa setup
```

`aa setup` stores each key and reads it back to check. Run `aa doctor` again: it shows "from the keychain" for each stored key.

### Keep the keychain out of the model's reach

**The model's commands cannot use the keychain.** A command line that runs `security`, `secret-tool` or another
secret store, or an interpreter (such as `python3 -c`) whose program names one, is refused, even with your approval.
This check reads the command's words only, so it cannot catch everything: a script file, or text built while the
command runs, is not read. Such a command becomes a card, and the card shows exactly what will run.

A command you approve also runs inside a boundary that has no way to the keychain, so even a hidden read fails:

- **macOS:** each approved command runs under Apple's built-in sandbox (`sandbox-exec`). It cannot reach the keychain
  service or the keychain files, send Apple Events, open other apps, connect to servers on your Mac (through
  localhost, 0.0.0.0 or any of your Mac's own addresses), or write outside its work folder. It uses IPv4 only. It can
  still reach a server on your Mac if something outside the Mac sends the connection back, such as a router port
  forward to your Mac or a proxy on another computer. A file the card writes with `> file` still goes where the card says. Approved `ssh` lines cannot
  use your ssh agent; a key file still works.
- **Linux:** each approved command runs in its own namespace (`unshare`, from util-linux), in which the keyring's
  message bus and keyring folders are hidden and everything except its work folder is read-only. Some systems block
  this; Ubuntu 24.04 does by default. There, approved commands do not run, and the card says why. Read-only commands
  still work. To allow approved commands on Ubuntu 24.04, turn off that restriction:
  `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, and to keep it after a restart, put
  `kernel.apparmor_restrict_unprivileged_userns=0` in a file under `/etc/sysctl.d/`. This lets every program you run
  make its own namespace, which Ubuntu restricts to reduce kernel attack surface; decide whether that is acceptable on
  your computer.

If the boundary cannot be set up, the approved command does not run; it never runs without the boundary. The app's own
sign-in steps for an approved card run inside the same boundary. **Refuse any card that mentions the keychain, a
password store, a login item or a file you do not recognise.**

`aa` reads each key from the first place that has it: your environment, then the `.env` file you name with
`--env-file`, then the keychain. Keys are never accepted as command-line arguments. A script, a pipe or `--json` never
prompts: if a key is missing, `aa` stops with a message that names it.

### Set the keys yourself instead

You can set the keys yourself instead:

```sh
export IC_API_KEY=...            # IBM Cloud: your own key, used only for a change you approve
export IC_API_KEY_READ=...       # IBM Cloud: the read-only key, used for every command the agent writes
export ANTHROPIC_API_KEY=...     # for Claude
export OPENROUTER_API_KEY=...    # for OpenRouter
export BOB_API_KEY=...           # for Bob
```

Or put the same lines in a file and name it:

```sh
aa --env-file ~/aa.env
```

If a key is in both, the environment wins. Keep the file readable by you only (`chmod 600 ~/aa.env`). The `.env.example` file
in the source repository is a ready-made example, that lists every variable with a one-line comment and no values: copy it,
fill it in, and name the copy with `--env-file`.

## Step 5: Start the app

Run `aa doctor` again, then `aa`. If you run `aa`, `aa chat` or `aa ask` at a terminal before Step 4, `aa setup` runs first by itself.

```sh
aa
```

The app opens in your browser at an address that works once, for 10 minutes.

### Reach the app on a remote server

If you install on a server, the app listens on that server's own address (127.0.0.1) and its browser cannot open
there. From your laptop, forward a local port to the server over SSH, using the port in the address that `aa` prints:

```sh
ssh -L <port>:127.0.0.1:<port> <user>@<server>
```

Leave that session open, then paste the address `aa` printed into your laptop's browser. The address works once, so
use it before it expires.

## Commands you will use

- `aa doctor` checks Node, `gh`, `ibmcloud` and its plugins, the other tools, which keys are set (names only, never
  values), which identity each IBM Cloud key belongs to, whether the read key is read-only, and whether the local
  service folder is there, private to you and writable. For anything missing it prints the install command or page for your operating system, taken from
  the vendor's own documentation. When you run
  it in a terminal, it offers to run an install only where the vendor documents exactly one command and that command's
  program is present (`brew`, `python3 -m pip`, `ibmcloud plugin install`); it runs it only after you type `yes`. It
  never offers the IBM Cloud CLI installer, because that pipes a download into a shell: install that one yourself from
  the page it names. It also says to run `aa setup` when a key is missing, and shows "from the keychain" for a key
  stored there. It exits 0 when
  Node, `ibmcloud`, both IBM Cloud keys are present and the read key is read-only. It also lists, under "Corpus facts to
  re-test", each corpus fact that asks for a re-test on a version change and names an `ibmcloud` plugin whose installed
  version (from `ibmcloud plugin list`) differs from the version the fact was checked against. This list does not change
  the exit code.
- `aa help keys` prints the steps in Step 3 for every key. `aa doctor` prints them for a key that is missing or that IBM Cloud
  did not accept.
- `aa health` asks the running app for its status and prints one line: the app's version number (for example `0.3.0`).
  It prints nothing else.
- `aa whoami` shows your account, your own identity, and the identity of the read key. It shows a "Key name" line only
  when IBM Cloud returns a name for the key; for a service ID's key it does not, so the line is left out.
- `aa update` needs `gh` signed in. It installs the latest release only if it is newer than the one you have. If you have it or a newer one, it says so and changes nothing. It does not read `--env-file`.

## The local service folder

The app keeps records, builds, the "built for real" marks, used-card markers and a copy of the corpus in `~/.aa/service/` (or in `service` under the folder named by `AA_HOME`). Only you can read it: `aa` makes the folder, and sets it readable by you only, each time it starts. The app does not delete records, deployments or markers on a timer; they stay until you delete the files while `aa` is not running.

The folder needs a file system that supports hard links. The app creates each used-card marker and each "built for real" mark with a hard link, so that a card can be approved only once and a mark is never written twice. Ordinary local disks support hard links. FAT, exFAT and some network shares do not. On such a file system, approving a card fails. If that happens, move the data: set `AA_HOME` to a folder on an ordinary local disk, for example `export AA_HOME=$HOME/.aa-local`, and start `aa` again. The app does not move your old records. To keep them, copy the `service` folder from the old place into the new `AA_HOME` folder before you start `aa` again; if you do not, `aa` starts with no records.

`aa doctor` shows the folder's state in the `local service folder` row:

- `missing`: run `aa` once and it makes the folder.
- `not a folder`: a file has the folder's name. Move the file away, then run `aa` once.
- `not writable`: your user cannot write to the folder. If another user owns the folder, the advice gives that user's ID. Ask them or an administrator, or use your own administrator rights, to change the owner to you (`sudo chown -R "$USER" '<folder>'`). If you own the folder, run `chmod 700 <folder>`.
- `not private`: other users can read the folder. Run `chmod 700 <folder>`.

If `aa` cannot reach its own local service, it shows "The local service on this computer could not be reached. Close aa and start it again." Nothing is lost: records the app could not save are kept in `~/.aa/record-spool` and saved when the service answers again.

## Next steps

- Read the [user guide](user-guide.md) to start your first conversation.
- To install a newer version, run `aa update`, or download the newer file and install it as in Step 1.

## Where these come from

- IBM Cloud docs, "Managing user API keys".
- Claude docs, "Get your Claude API key": https://platform.claude.com/keys/api-keys
- OpenRouter docs, "Authentication": https://openrouter.ai/keys
- IBM Bob docs, API keys and install and setup: https://bob.ibm.com
