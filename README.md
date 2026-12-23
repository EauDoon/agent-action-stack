<p align="center"><img src=".github/assets/banner.svg" alt="Agent Action Stack. One reference path across three public libraries: decide with Constitutional Agent Testbench, act with Consequence Rail, prove a dispute with MandateBound. On policy failure the stack stops. Shown as one action dropping through three stacked frames that light blue, amber and green as it passes." width="100%"></p>

# Agent Action Stack

[![build](https://img.shields.io/github/actions/workflow/status/EauDoon/agent-action-stack/ci.yml?branch=main)](https://github.com/EauDoon/agent-action-stack/actions)
[![release](https://img.shields.io/github/v/release/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack/releases)
[![license](https://img.shields.io/github/license/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack/blob/main/LICENSE)
[![last commit](https://img.shields.io/github/last-commit/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack)

Agent Action Stack shows what happens when an agent's proposed response passes or fails a policy check. It runs three public tools in sequence: check policy, perform a synthetic action with a reserved remedy, then review the evidence if needed.

![Reference workflow from policy evaluation through recourse-gated action and outcome verification, with an optional dispute evidence simulation. Policy failure stops execution.](.github/assets/project-overview.svg)

## Quick start

**Using an AI assistant?** Copy this prompt:

```text
Help me try the fictional examples in Agent Action Stack:
https://github.com/EauDoon/agent-action-stack

Check my tools and permissions. Adapt the setup to my environment before
saving reusable instructions. If you can't run local commands, list them.

Suggest this workflow when I ask to replay a synthetic agent decision or
trace a demo refund, not for general policy questions or real transactions.
If auto-selection isn't available, let me ask for “Agent Action Stack”
by name. Ask before downloading dependencies. Don't connect accounts,
approve payments or act outside the demo.
```

**Run it yourself:** From a checkout, use Node.js 22.12 or newer, Python 3.11 or newer and Git. Bootstrap needs internet access to fetch and build the pinned public dependencies. Afterward, the demo runs locally.

```sh
npm run bootstrap
node ./bin/aas.mjs doctor
node ./bin/aas.mjs demo --fault duplicate --prove rail
```

The example compensates a duplicate synthetic refund. Look for `act_outcome: compensated`, `prove_mode: rail-review` and `flow: decide -> act -> prove`. To use the browser interface instead, run `npm run gui` and open the printed local address.

## See what passes and what stops

- **Clean settlement:** `npm run demo` runs a refund without a fault. No dispute review is needed.
- **Policy refusal:** `npm run demo:fail` stops before the action. It records the refusal and exits 0; check `decide_passed` rather than the process exit code to know whether policy approved the response fixture.
- **Review the same case:** `--prove rail` binds the rail outcome to a review of the same action and evidence. The separate `--prove simulate` mode uses a canned dispute, not the same case.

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

Run `node ./bin/aas.mjs latest` to find the run ID, then export and replay it:

```sh
node ./bin/aas.mjs export "RUN_ID" --out case.json
node ./bin/aas.mjs replay case.json
```

Replace `RUN_ID` with the reported ID. On another computer, prepare the pinned verifiers while online and check `node ./bin/aas.mjs doctor --for replay` before disconnecting. Replay checks saved evidence without executing the action again. The [operator desk guide](docs/operator-desk.md) covers assigning a reviewer, tracing corrections and transferring a case.

For a larger handoff, verify up to 60 saved cases in one report.

```sh
node ./bin/aas.mjs verify --all --limit 20 --pages 3 --json
```

The default is one page of 25 cases. Select 1 to 10 pages of 1 to 50 cases each. The command lists the store once, newest first. If `next_cursor` has a value, repeat the command with `--before RUN_ID` using that value. Each report includes every scanned case, even when a file is unreadable. Conflicting, unsupported, unreadable or failed verifications anywhere in the batch cause exit 1. Cases without saved proof appear as `unavailable` and do not cause failure on their own.

For a handoff with specific IDs, verify just those cases in the order supplied.

```sh
node ./bin/aas.mjs verify --select RUN_A --select RUN_B --require-verified --json
```

Select 1 to 50 distinct IDs. Missing IDs appear as unreadable. Selection has no
cursor and cannot be mixed with `--all` or its paging options.
Use `--require-verified` with either batch mode to require at least one case
and verified proof for every case in the batch. Empty batches and unavailable
evidence then exit 1. The report keeps the original per-case statuses. A
successful page only covers that page, so check `next_cursor` for more work.

To summarize a handoff, run `aas insights --select RUN_A --select RUN_B --require-readable --json`.
The same 1 to 50 ID limit applies. Missing cases stay in the coverage report.

Use `aas insights --max-rate nonzero_exit 10 --rate-policy demo --json` to check
only the exact policy ID `demo`. Other policies still count toward the overall
summary. An empty measured group exits 1. Domain and revision filters narrow
the same group when combined.

For a comparison, try `aas insights --compare-days 2026-02-01 2026-02-02 --max-increase nonzero_exit 5 --min-sample 10`.
The limit is in percentage points. Each day needs ten eligible cases for this
measure, after rate filters. Missing denominators, insufficient samples and
increases above five points exit 1. Equality passes. Combine with `--max-rate`
to check the later rate too. That absolute limit needs the sample minimum only
in its own window. Read the full counts even when rounded rates look equal.

For a restored store, use `aas compare --pair-page 25 --against-root restored
--require-identical --json`. Any difference in the compared fields or recorded
components exits 1. Continue with the returned cursor. This compares saved
summaries only. Use `verify` separately for the underlying evidence.

Run `aas insights --require-consistent-actions --json` to review repeated
action IDs. A nonempty, readable selection must record an ID and a known
outcome for every case. Each ID must have a single outcome across that
selection. Inspect `action_summary` for conflicting or incomplete groups
and IDs missing from the records. Cases outside the scan are excluded.

## What's being checked

| Stage | Library | Role |
| --- | --- | --- |
| Decide | [Constitutional Agent Testbench](https://github.com/EauDoon/constitutional-agent-testbench) | Tests a response fixture against a policy. This is not signed authorization of the rail's separate proposal. |
| Act | [Consequence Rail](https://github.com/EauDoon/consequence-rail) | Reserves a remedy, runs the synthetic action and verifies its outcome. |
| Prove | [MandateBound](https://github.com/EauDoon/mandatebound) | Records review of the rail evidence, or runs a separate simulation when requested. |

A recorded review proves the handoff, not the truth of a source, legal effect or safety in production. This is an experimental local demo, not a hosted service.

[Evidence atlas](docs/atlas/index.html) · [Architecture](docs/architecture.md) · [Dependency pins](docs/stack-lock.md) · [Apache License 2.0](LICENSE)
