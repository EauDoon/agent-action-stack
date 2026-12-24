<p align="center"><img src=".github/assets/banner.svg" alt="Agent Action Stack. One reference path across three public libraries: decide with Constitutional Agent Testbench, act with Consequence Rail, prove a dispute with MandateBound. On policy failure the stack stops. Shown as one action dropping through three stacked frames that light blue, amber and green as it passes." width="100%"></p>

# Agent Action Stack

[![build](https://img.shields.io/github/actions/workflow/status/EauDoon/agent-action-stack/ci.yml?branch=main)](https://github.com/EauDoon/agent-action-stack/actions)
[![release](https://img.shields.io/github/v/release/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack/releases)
[![license](https://img.shields.io/github/license/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack/blob/main/LICENSE)
[![last commit](https://img.shields.io/github/last-commit/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack)

**See whether a policy would stop your agent, and what happens after it says yes.** Give it a JSON response and a policy. It checks the response, runs a synthetic action that has a remedy reserved in advance, and records the evidence for a review. Everything runs on your computer with synthetic accounts.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/workbench-dark.png">
  <img src=".github/assets/workbench-light.png" alt="The browser workbench after a refused run. A banner reads Stopped by policy, 4 of 6 rules failed, nothing was executed. Below it, the decide stage lists each failed rule with its reason, and the act and prove stages are skipped.">
</picture>

## Quick start

You need Node.js 22.12 or newer, Python 3.11 or newer, and Git. Bootstrap downloads and builds the three pinned public tools. After that, runs need no network.

```sh
git clone https://github.com/EauDoon/agent-action-stack.git
cd agent-action-stack
npm run bootstrap
npm run gui
```

Open the printed local address, choose an example and press **Run stack**.

Prefer the terminal? Run `npm link` once to install the `aas` command, then:

```sh
aas doctor
aas demo --fault duplicate --prove rail
```

This refunds twice on purpose. Look for `act_outcome: compensated` and `flow: decide -> act -> prove`. Without `npm link`, type `node ./bin/aas.mjs` in place of `aas`.

## Try it on your own agent

```sh
aas demo --response-file response.json --policy-file policy.json --require-pass
```

The command exits 1 when the policy refuses the response, and names the rules that failed. That makes it usable as a check in a script or in CI. [Gate your own agent's response](docs/policy-gate.md) has a working example and the five kinds of rule.

Your files gate the run. The action after them is always synthetic, so nothing in your response is ever performed.

## See what passes and what stops

| Try | What happens |
| --- | --- |
| `aas demo` | The policy passes, the refund settles and no review is needed. |
| `aas demo --response fail` | The policy refuses, so nothing runs after it. |
| `aas demo --fault duplicate --prove rail` | A duplicate refund is compensated, and the same case is reviewed. |
| `aas demo --fault stale-evidence --prove rail` | The outcome cannot be confirmed, so the case is disputed and reviewed. |
| `aas demo --domain inventory` | The same path with a stock allocation in place of a refund. |

A refusal exits 0 unless you add `--require-pass`, because stopping is the correct result. `--prove rail` reviews the same action and evidence. The default, `--prove simulate`, shows a separate canned dispute. `aas help demo` lists every fault.

<details>
<summary>Clean-settlement output</summary>

Expected human output (pass path, no fault):

```text
stack: agent-action-stack
response: pass
decide: passed
decide_passed: true
act: passed
act_outcome: settled
act_state: CLOSED
act_fault: none
prove: skipped
prove_scenario: none
prove_triggered_by: none
prove_mode: none
flow: decide -> act
bundle: .out/runs/<run-id>
```

</details>

## Hand off the evidence

```sh
aas export --latest --out case.json
aas replay case.json
```

Use `aas export RUN_ID` for a specific case. `--latest` follows the saved pointer and stops if the case is missing. Browse older runs with `aas runs --limit 10`. `replay` checks the saved evidence again and never repeats the action. To replay on another computer, bootstrap there while online and confirm with `aas doctor --for replay`. The **Check a file** tab of the workbench does the same check.

- [Check, compare and measure saved cases](docs/saved-cases.md) covers batches, rate limits and restored stores.
- The [operator desk](docs/operator-desk.md) covers assigning a reviewer, tracing corrections and transferring a case.

## What's being checked

![Decide, act and prove in order. Policy failure stops the run before the action.](.github/assets/project-overview.svg)

| Stage | Library | Role |
| --- | --- | --- |
| Decide | [Constitutional Agent Testbench](https://github.com/EauDoon/constitutional-agent-testbench) | Tests a response fixture against a policy. This is not signed authorization of the rail's separate proposal. |
| Act | [Consequence Rail](https://github.com/EauDoon/consequence-rail) | Reserves a remedy, runs the synthetic action and verifies its outcome. |
| Prove | [MandateBound](https://github.com/EauDoon/mandatebound) | Records review of the rail evidence, or runs a separate simulation when requested. |

A recorded review proves that the evidence was handed over. It does not prove that a source is true, that anything has legal effect, or that a system is safe in production. This is an experimental local demo.

## Use it with an AI assistant

```text
Help me try Agent Action Stack: https://github.com/EauDoon/agent-action-stack

Check my tools and permissions first, and ask before you download
dependencies. If you can't run local commands, list them for me.

Then help me write a policy for my agent's JSON response and run both
through `aas demo --response-file --policy-file --require-pass`.
Explain each rule that fails. Don't connect accounts, approve payments
or act outside the demo.
```

[Architecture](docs/architecture.md) · [Dependency pins](docs/stack-lock.md) · [Apache License 2.0](LICENSE)
