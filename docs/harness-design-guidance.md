# Design a cloud account agent harness: what the guidance says

<!-- evidence: cited -->

What published guidance says about building an agent harness for a cloud account: tools, context, safety, testing, weaker models and logging.

This page reports what vendors and researchers say in pages that were read for it. Most numbers are a vendor's own report from one case. No independent source replicated them in the pages read.

![A harness sits between a model and a cloud account: tools, context, approvals and sandbox, and logging.](images/harness-design-guidance.drawio.svg)

[Download the diagram (SVG, editable in draw.io)](images/harness-design-guidance.drawio.svg). The harness is the blue frame; the model and the cloud account are outside it.

1. Tool design: which actions the model may ask for.
2. Context: what the model can read.
3. Safety and approvals: what may run, and who decides.
4. Logging and audit: a record of what ran.

## Terms used in this page

- **Harness**: the program around a model that gives it tools, rules and approvals. The model decides what to ask for next. The harness decides what runs.
- **Agent**: a model that runs in a loop, asking the harness to run tools and reading the results.
- **Tool**: an action the harness offers the model, such as running a command or reading a document.
- **MCP**: Model Context Protocol, an open protocol that lets a program offer tools to a model.
- **Context**: everything the model can read when it decides the next step: instructions, tool results and earlier messages.
- **Approval**: a person's decision, made before an action that changes something.
- **Sandbox**: an isolated place where a command runs with limited access to files and the network.
- **Pass@k and pass^k**: pass@k counts a task as passed if any of k runs succeeds. Pass^k counts it as passed only if all k runs succeed.
- **Account Assistant**: an agent harness for one IBM Cloud account. The last section describes its design.

## What a harness is

A harness is the program around a model that gives it tools, rules and approvals. The Claude Code documentation states where rules in a harness stop being advice: the instruction file CLAUDE.md is "context, not enforced configuration", and enforcement comes from permissions and managed settings ([Claude Code memory](https://code.claude.com/docs/en/memory)).

## Tool design

Anthropic reports that fewer, consolidated and distinct tools work better than thin wrappers around each API call. It also gives these points: put a shared prefix on tool names; tool descriptions and parameter names are a main lever; let a tool return a short or a detailed answer; cap the size of a response; write error messages that say how to fix the problem ([Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)).

Anthropic also advises making mistakes hard by changing the arguments, for example by requiring absolute paths. It advises adding complexity only when it demonstrably helps. The page notes that parts of it have been superseded ([Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)).

Anthropic reports, as its own measurements in beta features, that loading tools on demand cut tool text from 77K to 8.7K tokens. On its MCP evaluation, accuracy rose from 49% to 74% for Opus 4 and from 79.5% to 88.1% for Opus 4.5. It reports 37% fewer tokens from programmatic tool calling and a rise from 72% to 90% on complex parameters when tool use examples were added ([Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)).

A second approach exposes APIs as code. In Anthropic's account, the agent browses a directory of tools and writes code, and a sandbox and monitoring are needed. One illustrative case fell from 150K to 2K tokens, and sensitive fields can be tokenised so the model never sees them ([Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp)). Cloudflare argues independently that models write code better than they emit tool calls, and that the sandbox holds credentials through bindings ([Cloudflare Code Mode](https://blog.cloudflare.com/code-mode/)).

The Manus team reports masking tools with logit constraints instead of adding or removing tools mid-task, to keep the key-value cache. This is one production team's account ([Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)).

## Context

Anthropic describes context as a finite attention budget and reports context rot as the context grows. Its guidance is to keep the smallest high-signal set, retrieve just in time, compact, keep notes in files and use sub-agents that return summaries ([Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)). Manus agrees on files as memory, on reciting the to-do list and on keeping errors in context ([Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)).

Anthropic's skills design preloads each skill's name and description, loads the body when relevant and loads linked files on demand. Scripts do deterministic work, and third-party skills carry supply-chain risk ([Agent Skills](https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills)).

The Claude Code documentation reports that the root CLAUDE.md is re-injected after compaction, that instructions given only in conversation are lost, and that it advises keeping the file under 200 lines ([Claude Code memory](https://code.claude.com/docs/en/memory)). Sub-agents give context isolation, a tool allowlist per agent and cheaper model routing, and the documentation says they do not suit tightly coupled phases ([Claude Code sub-agents](https://code.claude.com/docs/en/sub-agents)).

For long tasks, Anthropic describes an initializer agent and a coding agent, a JSON feature list with pass flags, a progress file, a git commit per feature and end-to-end browser tests, because agents marked work done after only unit tests. It leaves open whether specialist agents beat one general agent ([Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)). Anthropic's multi-agent research system used about 15 times the tokens of a chat, and token spend explained about 80% of the variance in one benchmark ([Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)).

## Safety and approvals

The Claude Code permission rules evaluate deny, then ask, then allow. Rules for shell commands match the command text and split compound commands. The documentation says patterns that constrain arguments, such as allowing curl to one host, are fragile, and that deny and ask rules are "not a security boundary" ([Claude Code permissions](https://code.claude.com/docs/en/permissions)).

Anthropic reports that users accepted 93% of manual permission prompts and that sandboxing cut prompts by 84% ([Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)). The same post describes a sandbox that isolates both files and network, with git credentials kept outside it behind a proxy that adds the token. The Code Mode and code-execution posts above also keep credentials away from the model.

Anthropic's classifier for automatic approval ("auto mode") has an allowlist as its first tier, then a transcript classifier that never sees tool results. Anthropic admits a 0.4% false positive rate and a 17% false negative rate on real overeager actions, and says the classifier is not a replacement for human review on high-stakes infrastructure. This is vendor data only ([Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)).

Simon Willison names the "lethal trifecta": private data, untrusted content and a way to communicate externally. He reports that guardrail products do not reliably stop it and that removing one of the three does ([The lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)). CaMeL, from Google DeepMind and ETH, takes control flow only from the trusted query and tracks capabilities on data flow. It completed 77% of AgentDojo tasks with provable security, against 84% for an undefended agent ([CaMeL paper](https://arxiv.org/abs/2503.18813)).

The OWASP Top 10 for LLM Applications 2025 lists Prompt Injection (LLM01), Excessive Agency (LLM06) and Unbounded Consumption (LLM10) ([OWASP](https://genai.owasp.org/llm-top-10/)). The Model Context Protocol security best practices name no token passthrough, audience validation, SSRF protections, consent that shows the exact command for local servers, least-privilege progressive scopes, and logging of scope elevation with correlation IDs ([MCP security best practices](https://modelcontextprotocol.io/specification/draft/basic/security_best_practices)).

## Evaluation and testing

Anthropic's guidance on evaluating agents is to start with 20 to 50 tasks drawn from real failures and to grade the outcome (the end state), not the path. It uses code graders, calibrated model graders and human spot checks, and it reads transcripts. It keeps capability suites apart from regression suites. It separates pass@k from pass^k: a task with a 75% chance of success per trial has about a 42% chance of passing three trials in a row. It tests both cases where behaviour should occur and where it should not ([Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). The writing-tools post adds that accuracy, runtime, tool calls, tokens and errors are tracked and that a test set is held out ([Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)). In the multi-agent system, a language-model judge with a single rubric worked on a small sample, and humans caught a bias toward search-engine-optimised pages that the judge missed ([Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)).

## Weaker models

Anthropic reports that the effect of a tool description varies by model, for example with prefix or suffix naming ([Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)). In its tool search measurements, the accuracy gain was 25 points for Opus 4 and 8.6 points for Opus 4.5 ([Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)). IBM Research claims that its BeeAI RequirementAgent enforces tool-use rules consistently across model sizes. This is IBM's own claim, with no independent check ([IBM Research](https://research.ibm.com/blog/ai-agent-reliability-beeai)).

IBM Research and UC Berkeley analysed 310 site reliability traces. Mean recall was 75.5% for Gemini-3-Flash, 28.6% for Kimi-K2 and 12.4% for GPT-OSS-120B. The strongest predictor of failure was "incorrect verification", which means declaring success without checking. More than 90% of weaker-model failures showed a mismatch between the model's reasoning and its action. Changing the architecture, with a state machine and a summariser, gave a gain of up to 53%, against about 15.6% from prompt changes ([ITBench and MAST](https://huggingface.co/blog/ibm-research/itbenchandmast)). No independent benchmark of how a harness behaves with weaker models was found in the pages read.

## Logging and audit

Anthropic reports using full production tracing to diagnose agent failures, and monitoring patterns of decisions without reading conversation contents ([Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)). The MCP security page says token passthrough breaks audit trails and that scope elevations are to be logged ([MCP security best practices](https://modelcontextprotocol.io/specification/draft/basic/security_best_practices)).

## How cloud and Kubernetes agents limit and test what a model can do

All of the following are vendors or maintainers describing their own products, except where marked.

| Agent | How it limits the model | Source |
| --- | --- | --- |
| AWS DevOps Agent | Read-only on customer resources, a blocklist of changing operations at the tool layer, human approval for any remediation, a fixed tool list per sub-agent | [AWS service card](https://docs.aws.amazon.com/ai/responsible-ai/aws-aidevops-agent/overview.html) |
| Azure SRE Agent | Run mode (Review or Autonomous) is separate from permissions (a managed identity, or the approving user's rights) | [Azure run modes](https://learn.microsoft.com/azure/sre-agent/run-modes) |
| kubectl-ai (Google) | Tools are `kubectl` and `bash`; confirms before changing commands unless `skipPermissions` is set; at most 20 iterations | [kubectl-ai](https://github.com/GoogleCloudPlatform/kubectl-ai) |
| Kubernetes MCP server (Red Hat-backed) | Opt-in toolsets, `read_only` and `denied_resources` as best-effort guardrails, with the identity's RBAC as the real control | [kubernetes-mcp-server](https://github.com/containers/kubernetes-mcp-server) |

Table: How four cloud and Kubernetes agents limit what a model can do.

The AWS service card says the agent has a knowledge graph per "Agent Space", and that its findings carry evidence citations and a label of root cause, contributing factor or hypothesis. It gives no confidence score and says the customer must validate. Its evaluation uses real AWS infrastructure with injected faults and human-written ground truth. An LLM judge is checked by human sampling. Results are reported as Pass@1, Pass@3 and Pass^3 with 95% confidence intervals, with a daily canary and a release target of Pass@1 of 95% or more on root cause. AWS published no results. This is AWS's own account ([AWS service card](https://docs.aws.amazon.com/ai/responsible-ai/aws-aidevops-agent/overview.html)).

Azure makes Review the default run mode and says to spend two to four weeks in Review before moving trusted patterns to Autonomous. Only administrators approve, and the approval buttons cover only Azure infrastructure operations. Other tools, such as email and Teams, rely on hooks and tool-access policies ([Azure run modes](https://learn.microsoft.com/azure/sre-agent/run-modes)).

The kubectl-ai documentation says its HTTP MCP endpoint is unauthenticated by default, and it names no benchmark ([kubectl-ai](https://github.com/GoogleCloudPlatform/kubectl-ai)). The Kubernetes MCP server connects to the API directly instead of wrapping kubectl, enables the config and core toolsets by default, and supports OpenShift and OIDC ([kubernetes-mcp-server](https://github.com/containers/kubernetes-mcp-server)).

IBM's BeeAI is an Apache-2.0 agent framework in Python and TypeScript, hosted by the Linux Foundation AI and Data. Both libraries are 0.1.x. Its documentation lists a permission requirement, `AskPermissionRequirement`, that pauses before named tools, in Python only; the TypeScript documentation lists it as "Coming soon". The documentation claims "complete feature parity" between the languages. IBM Research claims five times less code than LangGraph for the same rules, which is IBM's own claim ([BeeAI framework](https://github.com/i-am-bee/beeai-framework), [RequirementAgent](https://framework.beeai.dev/experimental/requirement-agent), [IBM Research](https://research.ibm.com/blog/ai-agent-reliability-beeai)).

## Evaluation benchmarks

The GKE Labs k8s-ai-bench has 24 predefined Kubernetes tasks, scores Pass@1, Pass@5 and Pass^5, and uses 120 runs per model. Its about page gives no scores ([k8s-ai-bench](https://gke-labs.github.io/k8s-ai-bench/about.html)). The IBM Research and UC Berkeley trace analysis above is the other benchmark read for this page ([ITBench and MAST](https://huggingface.co/blog/ibm-research/itbenchandmast)).

## Reported failures

In July 2026, two guardrails inside AWS MCP tools failed and IAM held. A deny list was silently skipped when an index failed to load (CVE-2026-16584, versions 0.2.13 to 1.3.47). A proxy `--read-only` flag hid write tools, but a client that named the tool could still call it, fixed in 1.6.4. The author, in an AWS-hosted community blog that is secondary to the AWS bulletin, advises an own IAM role, an organisation policy that blocks writes through MCP and CloudTrail switched on before the first run ([AWS builder post](https://builder.aws.com/content/3KD10sCcPIL5yqCidGQUAGuu7Ri/read-only-ai-agents-on-aws-two-guardrails-failed-in-2026-and-iam-held)).

AWS's own ranked list of errors puts "factually incorrect answers about the customer's environment" first ([AWS service card](https://docs.aws.amazon.com/ai/responsible-ai/aws-aidevops-agent/overview.html)). The trace analysis reports declaring success without verification as the strongest failure predictor ([ITBench and MAST](https://huggingface.co/blog/ibm-research/itbenchandmast)).

## Where sources disagree

- **Many typed tools or code.** Anthropic's tool-writing post consolidates typed tools ([Writing tools](https://www.anthropic.com/engineering/writing-tools-for-agents)). Anthropic's code-execution post and Cloudflare expose APIs as code, and Anthropic names the cost of a sandbox ([Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp), [Cloudflare](https://blog.cloudflare.com/code-mode/)).
- **Where rules are enforced.** Tool descriptions and CLAUDE.md are advisory ([Claude Code memory](https://code.claude.com/docs/en/memory)). Permission rules and BeeAI requirements are enforced in code ([Claude Code permissions](https://code.claude.com/docs/en/permissions), [RequirementAgent](https://framework.beeai.dev/experimental/requirement-agent)).
- **Approval, classifier or sandbox.** Anthropic reports approval fatigue and offers a classifier that missed 17% of overeager actions and is not for high-stakes infrastructure ([auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)). Simon Willison reports that detection is unreliable and that removing a capability is the structural fix ([lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)).
- **Allowlists.** The Claude Code documentation calls command-pattern rules fragile and not a boundary, yet an allowlist is the first tier of its classifier ([permissions](https://code.claude.com/docs/en/permissions), [auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)).
- **One agent or several.** Anthropic's multi-agent system used about 15 times the tokens of a chat ([multi-agent](https://www.anthropic.com/engineering/multi-agent-research-system)), while its guide to building effective agents advises adding complexity only when it helps ([building effective agents](https://www.anthropic.com/engineering/building-effective-agents)). The long-running agents post leaves open whether specialist agents beat one general agent ([long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)).
- **BeeAI parity.** Its documentation claims feature parity between Python and TypeScript, and lists the permission requirement as Python only ([BeeAI framework](https://github.com/i-am-bee/beeai-framework), [RequirementAgent](https://framework.beeai.dev/experimental/requirement-agent)).

## How Account Assistant applies this

Account Assistant is an agent harness for one IBM Cloud account. This section states its design, and says where a part is built or not. It is not a claim of tested results.

- **Rules inside a tool are not a boundary.** The sources above report that rules matching command text are not a security boundary ([Claude Code permissions](https://code.claude.com/docs/en/permissions)) and that two read-only guards failed in AWS tools ([AWS builder post](https://builder.aws.com/content/3KD10sCcPIL5yqCidGQUAGuu7Ri/read-only-ai-agents-on-aws-two-guardrails-failed-in-2026-and-iam-held)). Account Assistant's command classifier is a rule of that kind. The design adds a read-only IBM Cloud identity for the model, so IAM refuses a change made with the read key. This part is built, and automated tests cover it. No approved change has yet been recorded running against a real account.
- **Separate read and write identities.** AWS DevOps Agent is read-only with human approval, and Azure separates run mode from permissions ([AWS service card](https://docs.aws.amazon.com/ai/responsible-ai/aws-aidevops-agent/overview.html), [Azure run modes](https://learn.microsoft.com/azure/sre-agent/run-modes)). In the design, the model's commands run with the read-only key, and the user's own key is used only in a session made for one approved card.
- **Approval fatigue.** Anthropic reports that users accepted 93% of manual prompts ([sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)). Account Assistant shows a card for every change, and previews and a graded autonomy ladder are planned, not built.
- **Verify before "done".** The trace analysis names declaring success without checking as the strongest failure predictor ([ITBench and MAST](https://huggingface.co/blog/ibm-research/itbenchandmast)). The design plans a check in code that the account shows a change before the harness says it is done. This is not built: today a prompt rule asks the model to call a change done only after the app reports it ran.
- **Wrong target.** No benchmark in the pages read covers an agent acting on the wrong account or region. Account Assistant's cards name the account, region, resource group and cluster, and refuse approval if the conversation has moved. Automated tests cover this, and no recorded run against a real account does.
- **Tools.** Anthropic reports gains from loading tools on demand ([Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)), and sources disagree on typed tools against a command line. Account Assistant uses the command line as its main tool and adds a typed tool only when a test fails without it. Fifteen tools are built.
- **Evaluation.** Anthropic's guidance is to grade the end state and to report pass^k ([evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). Account Assistant's read tests use a rule that a test passes only when five runs in fresh conversations are all correct. A suite that makes real changes and plants faults is planned, not built.
- **BeeAI.** The documentation shows no approval gate in TypeScript ([RequirementAgent](https://framework.beeai.dev/experimental/requirement-agent)), and Account Assistant does not use BeeAI.

## Where these come from

- [Anthropic: Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)
- [Anthropic: Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)
- [Anthropic: Advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)
- [Anthropic: Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp)
- [Cloudflare: Code Mode](https://blog.cloudflare.com/code-mode/)
- [Manus: Context engineering lessons](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)
- [Anthropic: Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
- [Anthropic: Agent Skills](https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills)
- [Claude Code: Memory](https://code.claude.com/docs/en/memory)
- [Claude Code: Sub-agents](https://code.claude.com/docs/en/sub-agents)
- [Claude Code: Permissions](https://code.claude.com/docs/en/permissions)
- [Anthropic: Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
- [Anthropic: Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Anthropic: Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)
- [Anthropic: Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)
- [Simon Willison: The lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)
- [CaMeL paper (arXiv)](https://arxiv.org/abs/2503.18813)
- [OWASP Top 10 for LLM Applications](https://genai.owasp.org/llm-top-10/)
- [MCP security best practices](https://modelcontextprotocol.io/specification/draft/basic/security_best_practices)
- [Anthropic: Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)
- [IBM Research: AI agent reliability with BeeAI](https://research.ibm.com/blog/ai-agent-reliability-beeai)
- [IBM Research and UC Berkeley: ITBench and MAST](https://huggingface.co/blog/ibm-research/itbenchandmast)
- [BeeAI framework repository](https://github.com/i-am-bee/beeai-framework)
- [BeeAI RequirementAgent documentation](https://framework.beeai.dev/experimental/requirement-agent)
- [AWS DevOps Agent service card](https://docs.aws.amazon.com/ai/responsible-ai/aws-aidevops-agent/overview.html)
- [AWS builder post on read-only agents](https://builder.aws.com/content/3KD10sCcPIL5yqCidGQUAGuu7Ri/read-only-ai-agents-on-aws-two-guardrails-failed-in-2026-and-iam-held)
- [Azure SRE Agent run modes](https://learn.microsoft.com/azure/sre-agent/run-modes)
- [kubectl-ai](https://github.com/GoogleCloudPlatform/kubectl-ai)
- [Kubernetes MCP server](https://github.com/containers/kubernetes-mcp-server)
- [k8s-ai-bench](https://gke-labs.github.io/k8s-ai-bench/about.html)
