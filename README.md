# Account Assistant

Account Assistant is a laptop app that answers plain-English questions about one IBM Cloud account, audits the account and finds resources that look unused. You start it with the command `aa`, and it opens a web page on your laptop. A model (Claude, OpenRouter or IBM Bob, your choice) answers by running the IBM Cloud command line tools with a read-only key. The app changes your account only after you approve a card that shows the exact change. Every figure in an answer has to come from a command or tool result.

Account Assistant is not an IBM product. It is not supported by IBM.

## Status

Working software that is still changing. The question answering, the account audit with its Excel report and diagram, the tidy-up finder, approval cards, records on your laptop and design documents for builds from the IBM Cloud catalog are built and tested. Building a Red Hat OpenShift Virtualization Service (ROVS) cluster through the app has not yet been run against a real account. The test suite in this repository uses recorded and made-up IBM Cloud responses. The live acceptance tests that ran against a real account are not part of this repository. Each release carries one file, `account-assistant-<version>.tgz`, which you install without `git` or a build (see Install from a release). `aa update` downloads the newest release with the GitHub command line, `gh`, signed in. In a copy built from this source with no release made yet, it has nothing to download.

## Requirements

- Node.js 22 or later and `npm`. To build from source you also need `git`.
- Python 3, which the audit and tidy-up finder use.
- The IBM Cloud command line, `ibmcloud`. `aa doctor` lists the other tools it needs.
- Two IBM Cloud API keys (your own, and a read-only service ID key) and a key for one model. The install page on the site explains why there are two and how to make them.

## Install from a release

Download `account-assistant-<version>.tgz` from the [releases page](https://github.com/commsology/account-assistant/releases), then run:

```
npm install -g ./account-assistant-<version>.tgz
aa setup
aa doctor
aa
```

This needs Node.js 22 or later and no `git`, clone or build.

## Build from source

```
git clone https://github.com/commsology/account-assistant.git
cd account-assistant
npm ci
npm run build
npm test
```

`npm run build` builds the web page and the server. One test checks the built files, so run the build before the tests.

## Install from your build

```
npm install -g .
aa setup
aa doctor
aa
```

`aa setup` stores your keys in the system keychain. `aa doctor` checks your laptop and keys. `aa` starts the app and opens it in your browser. The install page and the user guide on the site describe each step.

## Documents

The pages for this project are on the site: [https://www.commsology.com/tools/account-assistant/](https://www.commsology.com/tools/account-assistant/). They are an overview, the install page, the user guide, and a page on what published guidance says about agent harness design.

## Licence

Apache License 2.0; see `LICENSE`. The IBM Cloud architecture icons in `server/src/docs/icons/ibm2.json` are IBM artwork published for building IBM Cloud diagrams. They carry no licence of their own, and the Apache licence does not cover them.

## Contributions

This repository is published from a private source, and each publish replaces its files. Pull requests are therefore not accepted, and issues are turned off. For contact, use the site: [https://www.commsology.com](https://www.commsology.com).
