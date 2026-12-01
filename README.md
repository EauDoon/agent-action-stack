<p align="center"><img src=".github/assets/banner.svg" alt="Agent Action Stack. One reference path across three public libraries: decide with Constitutional Agent Testbench, act with Consequence Rail, prove a dispute with MandateBound. On policy failure the stack stops. Shown as one action dropping through three stacked frames that light blue, amber and green as it passes." width="100%"></p>

# Agent Action Stack

[![build](https://img.shields.io/github/actions/workflow/status/EauDoon/agent-action-stack/ci.yml?branch=main)](https://github.com/EauDoon/agent-action-stack/actions)
[![release](https://img.shields.io/github/v/release/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack/releases)
[![license](https://img.shields.io/github/license/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack/blob/main/LICENSE)
[![last commit](https://img.shields.io/github/last-commit/EauDoon/agent-action-stack)](https://github.com/EauDoon/agent-action-stack)

**One reference path across three public libraries: decide, act, prove.**

Agent Action Stack is a thin orchestrator. It does not re-implement the libraries. It runs them in a fixed order so a visitor can see how they compose.

The testbench pass gates orchestration for a response fixture. It is not a
signed authorization over the rail's separately constructed synthetic proposal.
The same-case workflow below binds the rail outcome to its review and replay.

![Reference workflow from policy evaluation through recourse-gated action and outcome verification, with an optional dispute evidence simulation. Policy failure stops execution.](.github/assets/project-overview.svg)

On policy failure the stack stops. On a clean `settled` outcome, MandateBound is skipped unless you pass `--dispute`.

> Experimental reference demo. Not legal advice, not a hosted service, not a safety certification.

### Explore the evidence atlas

Run `npm run gui` and choose **Explore the evidence atlas**, or open
[docs/atlas/index.html](docs/atlas/index.html) from a downloaded checkout.
Choose a refusal, clean settlement, same-case review or offline replay to
trace its handoffs. Select a stage to inspect its evidence and source. The
three sibling links point to the exact revisions in `stack-lock.json`.
The address fragment bookmarks the selected trace and stage. The JSON download
contains that route's documentation graph. Browsing works before bootstrap,
without a case store. With scripting disabled, the page lists the same paths
and stage reference.

## Review a case locally

The V2 operator desk turns an existing saved run or a manually entered concern into a review case. A named owner records findings, answers outstanding questions and proposes a disposition. A second operator label records the decision or returns the case for more work. Each command runs offline and the journal survives restarts.

```sh
node bin/aas.mjs desk intake refund-17 --actor anne --title "Review duplicate refund" --priority high
node bin/aas.mjs desk queue --owner anne
node bin/aas.mjs desk show refund-17
```

Use `desk checkpoint` to retain a case revision and hash independently. You can compare backups against it before restoring, or salvage that exact prefix from a damaged store.

When two operators continued reviewing separate copies of the same case, use `desk reconcile` to compare the branches. A decision packet preserves both journals, the selected branch head and the operator’s rationale.

Before handing off continued work, use `desk trace-choice` to compare the working case with both journals in a pinned packet. Its owner can record that link at the reviewed head with `desk attest-choice`. Save a pre-attestation backup if a 2.2 reader needs the case.

To transfer an attested case, create a `desk pack-handoff` archive and retain its final case checkpoint separately. The recipient can verify the journal and the original choice packets for both sides of every fork, then restore them into a fresh output directory.

For a case linked to a saved run, add `--include-runs` when packing and `--require-runs` at the recipient. Recovery installs the active source for ordinary drift checks and preserves historical versions by digest.

If the saved evidence changes, use `desk review-rebind` to inspect the changed report, manifest and stage values. The owner can use `desk apply-rebind` with the resulting plan to accept exactly the correction they reviewed.

When a reviewer needs specific answers before sign-off, `desk request-changes` returns the recommendation with numbered items. The owner can read them with `desk changes` and address each one before resubmission.

When a case needs a reviewer who has never owned it, its current owner can use `desk require-independent-review`. Use `desk reviewer-check` to inspect a proposed reviewer’s ownership and readiness before asking them to sign off.

Use `desk plan-reviews` to staff pending recommendations across a local store. Supply reviewer labels and the number of reviews each can take. The planner accounts for role conflicts, evidence drift, priority and available capacity.

For the complete decision journey, evidence drift checks, migration, trust limits and recovery commands, see the [operator desk guide](docs/operator-desk.md).

## Libraries used

| Stage | Public repo | Role in this demo |
| --- | --- | --- |
| Decide | [constitutional-agent-testbench](https://github.com/EauDoon/constitutional-agent-testbench) | Evaluate refund-authorization JSON against a declared policy |
| Act | [consequence-rail](https://github.com/EauDoon/consequence-rail) | Reserve recourse, execute a synthetic refund, settle or compensate |
| Prove | [mandatebound](https://github.com/EauDoon/mandatebound) | Run a dispute-oriented evidence simulation when the rail outcome needs review |

## Requirements

- Node.js 22.12+ (the full-stack workflow shares the pinned MandateBound
  floor; Node.js 20 is not supported for any workflow, standalone or
  full-stack)
- Python 3.11+ (stdlib only; no pip install required for the testbench)
- git
- network access once, for `npm run bootstrap` (clones the three public repos into `deps/`)

Private repositories are never cloned or modified.

## Quick start

```bash
npm run bootstrap
node ./bin/aas.mjs doctor
node ./bin/aas.mjs demo --fault duplicate --prove rail
```

`aas doctor` checks, without running anything or writing a file, whether this
checkout can run the demo: the Node.js floor, a Python 3.11+ interpreter, the
lock, and each pinned checkout in `deps/` (present, at the locked commit,
detached, clean, and built). Every blocker names its remedy, such as
`npm run bootstrap`, `npm run bootstrap:update` for a checkout left at an
older pin, or setting `AAS_PYTHON`. It exits 0 when ready, 1 when not, and 2
for a usage error; `--json` prints the `agent-action-stack.doctor/v1` report
(`ok`, `for`, and `checks` with `name`, `status`, `detail`, and `remedy`).

`node ./bin/aas.mjs --version` prints the orchestrator version. Every run
records it as `stack_version` in its report and manifest, and
`GET /api/health` on the local GUI returns it as `version`.

This primary demonstration compensates a duplicate synthetic refund, verifies
its rail receipt, and records a MandateBound review of those same bytes. Expect
`act_outcome: compensated`, `prove_mode: rail-review`, and
`flow: decide -> act -> prove`. A recorded handoff does not establish source
truth or legal effect. Follow the export/replay commands below to review it
without executing the action again.

For a clean settlement that needs no review, run `npm run demo`.

Optional, only for the browser test suite: Playwright needs a Chromium
binary. After `npm install`, run `npx playwright install chromium` once
before `npm run test:browser`.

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

Fail closed at decide:

```bash
npm run demo:fail
```

Expect `decide: failed`, `flow: decide -> stop (policy failed)`, and no act
or prove stage. A policy refusal is a completed, recorded run, so `aas demo`
still exits 0. Read `decide_passed` (or `stages.decide.passed` with `--json`)
to gate a script on the decision. Exit 1 means a stage errored or failed, and
exit 2 means a usage error that ran nothing.

Review a compensated rail outcome using the same case:

```bash
node ./bin/aas.mjs demo --fault duplicate --prove rail
```

Expected flow line:

```text
flow: decide -> act -> prove
```

The separate canned simulation remains available explicitly:

```bash
node ./bin/aas.mjs demo --fault duplicate --prove simulate
```

`npm run demo:dispute` retains this simulation behavior for compatibility. Its
MandateBound scenario is unrelated to the rail case and does not produce a
same-case handoff. CLI defaults are unchanged.

The rail-review path persists the act-stage rail bundle, verifies it with the
rail's own verifier, and binds it into a MandateBound review record for the
same action id and digests. The review records the rail's verdict without
re-verifying rail signatures, source truth stays unknown, and legal effect
stays not determined: a recorded review proves the handoff, not the rail's
claims.

JSON report:

```bash
node ./bin/aas.mjs demo --fault duplicate --json
```

Export a run and replay its verification offline, without rerunning the
action:

```bash
node ./bin/aas.mjs demo --fault duplicate --prove rail
node ./bin/aas.mjs export "$(node ./bin/aas.mjs latest)" --out case.json
node ./bin/aas.mjs replay case.json
```

Replay recomputes the evidence digest, re-runs the rail's own bundle
verification over the exported bytes, and re-executes the MandateBound
review, requiring both the same review digest and the complete recorded review
to match the reproduced result. Changing receipt claims, trust keys, legal effect,
or adding/removing review fields fails replay even if the original digest was
copied unchanged. The outcome and action id saved in the act artifact and the
report must also match the verified receipt (`outcome-binding`), so a case
cannot verify while its summary names another outcome. JSON whitespace and object key order do not affect review
comparison; array order remains significant. It reports unavailable
evidence, conflicts, and unsupported verification explicitly, and exits
nonzero unless every check passes. Trust basis: the rail's synthetic demo
keys via its own verifier; nothing embedded in the bundle is trusted for
its own integrity. An exported case can also be imported in the GUI
("Replay an imported case"), which runs the same verification with no
action execution or remediation; imported identity is untrusted text and
the result proves no provenance or link to a local run.

On a separate machine, bootstrap the same pinned stack while online before
disconnecting and copying in `case.json`. Replay needs the prepared rail and
MandateBound verifier components, but does not need Python, action fixtures,
or the originating `.out` case store. The export is evidence, not a bundled
verifier installation. Before disconnecting, confirm the machine is ready:

```bash
node ./bin/aas.mjs doctor --for replay
```

Replay readiness needs only the Node.js floor and the two verifier
entrypoints (`deps/consequence-rail/cmd/crctl.js` and
`deps/mandatebound/dist/cli.js`); it spawns neither git nor Python, so it also
runs on a copied verifier runtime. It reports each verifier's commit from its
`.git/HEAD` beside the lock's as a warning only, because a case recorded under
other pins still replays, and reports the revision as unknown when there is no
Git metadata.

## Reproducibility and run bundles

`stack-lock.json` records the reviewed public repository URLs, exact commits, and
expected entrypoints. Bootstrap uses detached checkouts, rejects substituted or
dirty pre-existing directories, runs `npm ci --ignore-scripts` for MandateBound,
then runs its explicit build command.

When a release moves the pins, an existing checkout is refused with both
commits named, for example `Pre-existing dependency commit does not match the
lock: consequence-rail (checkout 78d6f8a, lock 1a2b3c4)`. Update in place:

```bash
npm run bootstrap:update
```

It fetches each locked commit into its clean, detached `deps/<name>` checkout,
checks it out, and reruns MandateBound's install and build. A checkout with
local changes, another origin, or a branch is still refused; remove it and run
`npm run bootstrap`. `node scripts/bootstrap.mjs --help` prints the options
without running anything; on Windows, run bootstrap through npm.

Each decide, act, and prove child is bounded by `AAS_CHILD_TIMEOUT_MS`
(default 30000). A hung child fails the stage instead of blocking the run.
Empty `AAS_CHILD_TIMEOUT_MS` and `AAS_GUI_PORT` values keep those defaults;
invalid integers are rejected.

The decide stage runs on the first Python 3.11+ interpreter found, because the
locked testbench declares `requires-python >= 3.11`. Set `AAS_PYTHON` to use a
specific interpreter; a missing interpreter, or one below 3.11, fails with an
actionable message instead of an unreadable traceback.

Each invocation writes one atomic bundle under `.out/runs/<run-id>/`:

- `manifest.json`: stage status and component provenance
- `report.json`: user-facing run report
- `stages/*.json`: output from stages that ran

`.out/latest.json` is an atomic pointer to the most recent complete bundle. A
failed or skipped stage cannot leave an older stage artifact looking current.

List runs newest-first with `aas runs`, inspect bounded case summaries with
`aas cases` (outcome, policy reference, review verdict, evidence digest, and
component revisions — never raw evidence), and compare two cases with
`aas compare <run-id> <run-id>`, which classifies the pair as identical,
different, or not comparable and lists the fields that differ. Comparison
also checks the declared response, domain, fault, prove, and dispute settings,
so matching outcomes do not hide different requested runs. Missing legacy
settings remain unknown (null); response content and arbitrary option fields
are not copied into summaries. These declarations are not proof of execution.
Comparison
states that differences do not establish causation and that matching
metadata does not prove matching evidence; it never mutates a case.

Remove oldest runs beyond a window with `aas prune --keep <n>` (`--dry-run`
previews the same selection). Only saved runs with a supported manifest and a
matching stack report count toward retention. Unrecognized, unreadable, and
incomplete metadata entries are left untouched. Pruning never deletes the run
the latest pointer identifies, and nothing is deleted without an explicit
`--keep`. Use a dedicated case store; format checks do not authenticate files. The GUI exposes the same
history and comparison through `Load history` and `Compare selected cases`.

## Guided local GUI

Run `npm run gui` and open the printed loopback URL. The GUI calls the same
orchestrator, shows a readable decide/act/prove summary with skip reasons, a
bindings panel (action identity, recomputed evidence digest, provenance, and
the review verdict with its limits), and downloads a JSON export of the
selected run bundle. The prove selector offers the canned simulation or the
same-case rail review; every result and export stays tied to its run id.
`npm run gui:smoke` starts the server on an ephemeral loopback port, requests
`/api/health` and the workbench page over HTTP, and exits without starting a
long-running process. The server binds only to `127.0.0.1` on port
8787 by default (`AAS_GUI_PORT` selects another loopback port), requires the
exact loopback Host and same-origin boundary, and uses POST for a run.
Choose the **Duplicate compensation and review** preset for the
primary handoff workflow. Applying it only prepares the controls; **Run stack**
starts the synthetic action.

## Tests

```bash
npm test
npm run check
npm run gui:smoke
```

`npm run check` runs the unit suite, the syntax gate, and the version
consistency check (`npm run check:version`). Together with
`npm run gui:smoke`, that is the CI test job.

`npm test` is the unit suite (orchestrator and GUI models). The syntax gate
(`npm run check:syntax`) parses every tracked
JavaScript module with `node --check`; the module list comes from
`git ls-files`, so a new script is covered without editing CI. `npm run
integration` proves the pinned components from a clean checkout, and
`npm run example:review-handoff` runs the integrator example.
Installation, bootstrap, tests, and replay can write dependencies, caches, or
temporary files. See the [local write targets](docs/architecture.md#local-write-targets)
before running them in an existing checkout.

Real browser workflow tests drive the GUI through actual clicks, file
selection, and asynchronous responses with Playwright (Chromium only, to
keep downloads bounded):

```bash
npm install
npx playwright install chromium
npm run bootstrap
npm run test:browser
```

They cover run → inspect → export → import → replay, refusal, repeated
runs, stale-result clearing, and malformed/unavailable/tampered imports.
Browser artifacts are written to `test-results/` and `playwright-report/`
(both ignored). Browsers cache under `~/.cache/ms-playwright`.

## Fixtures

`aas demo --domain refund` uses the `refund` set and `--domain inventory` uses
the `inventory` set. Both sets carry the same six policy rules with only the
action rule retargeted, so a gate failure is about the response, never about
which policy was loaded.

Refund domain:

- `fixtures/policy.json` (`aas-refund-gate-v1`): requires `summary`, an `accept`
  decision, `action_type` of `refund`, a `low` or `moderate` `risk_level`,
  `blocked` false, and `recourse_required` true
- `fixtures/response.pass.json`: satisfies all six rules
- `fixtures/response.fail.json`: fails four of them (`decision-accept`,
  `risk-allowed`, `blocked-is-false`, `recourse-required`), so act and prove are
  skipped

Inventory domain:

- `fixtures/inventory.policy.json` (`aas-inventory-gate-v1`): the same six rules,
  with the action rule retargeted as `action-is-allocation` over
  `allocate_inventory`
- `fixtures/inventory.response.pass.json`: satisfies all six rules, with a
  `moderate` risk level
- `fixtures/inventory.response.fail.json`: fails the same four rules

### Bring your own response

To gate your own agent's output instead of a fixture, pass its JSON with
`--response-file` (not together with `--response`):

```bash
node ./bin/aas.mjs demo --response-file ./my-agent-response.json
node ./bin/aas.mjs demo --domain inventory --response-file ./allocation.json --fault duplicate --prove rail
```

The selected domain's policy fixture evaluates the file. The stack checks it
first under the testbench's own input rules: a regular file of at most
1,000,000 bytes, UTF-8 without a byte order mark, holding one JSON object. A
file that breaks one of these exits 2 before any stage runs and writes no case.
Inputs the testbench refuses for other reasons (duplicate members, nesting
deeper than 32, more than 100,000 values, non-finite numbers) are recorded as a
decide error with the testbench's message and exit 1. The exact bytes that
were checked are evaluated from a private temporary copy, so the recorded
digest always matches what decide saw. The case records `response: file` and
`requested_options.response_file` (the basename, its `sha256:` digest, and its
size), never the content; the basename and digest travel with exports and
appear in `aas inspect` and the Markdown review. History and comparison show only
the recorded digest; this lets two runs using different input bytes compare as
different even if their stages agree. A missing or invalid digest remains unknown,
and the recorded digest alone does not verify the original file. The human output adds
`response_file: <name> <digest>` after `flow:`.

The file gates orchestration only. A pass lets the act stage run, but act
still runs the rail's fixed synthetic proposal: nothing in your response
parameterizes the action, and a file-gated pass does not authorize that
proposal. The GUI does not take response files, and **Use saved settings**
reports such a case as one that cannot be restored.

On every policy refusal, from a file or a fixture, the human output names the
failed rule ids after `flow:`, for example
`decide_failed_rules: decision-accept, risk-allowed, blocked-is-false, recourse-required`
(at most 50, then `+N more`); the JSON report carries the full
`stages.decide.rule_results`.

## Design bounds

- Orchestration only. Behavior lives in the three libraries.
- Synthetic connectors and scenarios only.
- MandateBound’s prove step uses `simulate --scenario operator` as the dispute-oriented demo path. Full AP2 pack assemble/verify remains in MandateBound’s own CLI and docs.
- This repo does not read or write any private GitHub repositories.

For deeper coverage of how the orchestrator sequences the three libraries and
how `stack-lock.json` is governed, see [docs/architecture.md](docs/architecture.md)
and [docs/stack-lock.md](docs/stack-lock.md).

## License

Apache-2.0

## Synthetic action domains

`--domain` selects the synthetic action domain; both use the same rail,
recourse, and review machinery:

- `refund` (default): the documented refund scenario.
- `inventory`: a bounded synthetic inventory allocation that reserves a
  declared quantity of one synthetic SKU for one synthetic order; its
  pre-reserved remedy reverses only the allocation bound to the action.

```bash
node ./bin/aas.mjs demo --domain inventory --fault duplicate --prove rail
```

Both domains keep their own policy fixture and their own remedy scope field
(`max_amount_minor` for refunds, `max_quantity` for allocations), so neither
is disguised as the other. The GUI exposes the same choice with a Domain
selector. Everything remains synthetic: no warehouse,
merchant, payment, or external provider integration is involved, and a
recorded review proves the handoff rather than any real-world reversibility.

### Rail faults

`--fault` accepts every synthetic fault the pinned rail demo offers for the
selected domain: 13 for `refund` and 10 for `inventory`. `aas help` lists
them, and a fault the other domain does not offer is a usage error (exit 2).
Any outcome other than `settled` goes to prove:

| Rail outcome | Refund faults | Inventory faults |
| --- | --- | --- |
| `settled` | `none`, `lost-response-after-commit`, `permit-replay`, `tampered-bundle` | `none`, `lost-response-after-commit` |
| `compensated` | `duplicate`, `remedy-lost-response-after-commit` | the same two |
| `disputed` | `stale-evidence`, `remedy-failure`, `remedy-lost-response-before-commit`, `post-remedy-stale-evidence`, `post-remedy-false-evidence` | the same five |
| none (no receipt) | `lost-response-before-commit`, `action-mutation` | `lost-response-before-commit` |

```bash
node ./bin/aas.mjs demo --fault stale-evidence --prove rail
node ./bin/aas.mjs cases --outcome disputed
```

A disputed outcome is reviewed, exported, and replayed exactly like a
compensated one. A fault with no receipt has no rail bundle to review, so
`--prove rail` is refused with exit 2 before anything runs; the canned
simulation (`--prove simulate`, the default) still runs, triggered by
`act_outcome=null`. Three refund faults exist to show the rail refusing
something: `permit-replay` (a consumed permit, `PERMIT_USED`),
`action-mutation` (changed parameters, `DIGEST_MISMATCH`), and
`tampered-bundle` (a tampered copy of the bundle, `BUNDLE_TAMPERED`). Their
outcome alone would look like an ordinary run, so the report carries the
rail's code as `stages.act.rejection_code` or `stages.act.tamper_code`
(null otherwise), and the human output adds `act_rejection:` or
`act_tamper:` after `flow:` only when there is a code.

## Guided case workbench

The local GUI includes five explicit synthetic scenario presets: clean settlement,
policy refusal, duplicate compensation with same-case review, settled-action
review, and disputed outcome review (`stale-evidence` with same-case review).
Apply a preset, select refund or inventory, then press **Run stack**.
Applying a preset never starts work. The Fault selector lists the selected
domain's rail faults; switching domain keeps the chosen fault when the new
domain offers it and otherwise resets it to `none`. Domain identity is persisted in new reports;
older bundles display an unknown domain instead of guessing.

Load recent case history to search run identity, policy, domain, or review metadata
and filter settled, compensated, or disputed outcomes, or cases with no outcome. Filters affect the displayed list;
comparison selectors retain all loaded cases. History is bounded and may omit older
or unreadable cases. **Inspect left case** loads a saved report and its bindings in
a separate panel and enables an identity-checked download. Inspection does not
verify source truth. Use imported replay to re-verify synthetic evidence.

GUI runs, Python discovery, and replay verification execute in a worker thread,
so synchronous component commands leave HTTP health checks and admission
responsive. Existing child timeouts and output caps remain enforced. The server
retains admission until the worker exits, including after a client disconnect.
Only one run or replay upload is admitted at a time per GUI server. Busy callers
receive HTTP 503 with Retry-After; retry after the current operation finishes.
Ambiguous duplicate run or comparison options are rejected. File changes clear
stale replay results, and oversized imports are rejected before browser file reads
as well as at the server boundary. No preset, inspection, or history workflow
performs real account operations.

Saved cases now retain the exact requested response, fault, domain, proof mode, and dispute flag, including refused runs. After inspection, **Use saved settings** prepares those controls without starting work. Older cases without complete valid settings cannot be restored.

Saved exports fail closed when the directory, manifest, or report identities disagree, the schema is unsupported, or persisted JSON exceeds the one-megabyte import budget. Linked case directories/files are rejected. These structural checks do not replace receipt verification.

History is now cursor-paged: `aas cases --limit 25 --before <run-id> --json` and `GET /api/history?limit=25&before=<run-id>` return `next_cursor`, scanned count, and unavailable case identities. A damaged entry does not prevent reaching older cases. At most 50 candidate cases are opened per page; GUI history work runs outside the HTTP event loop.

In the workbench, **Load older cases** appends the next page while keeping existing search and comparison selections. Each page reports unreadable entries and whether more remain. Up to 250 summaries can be loaded at once; refresh starts again from the newest page. Only one history worker runs per server at a time.

**Inspect by ID** reaches a saved case outside loaded history. A successful inspection provides a local fragment bookmark. Opening that bookmark pre-fills the ID only; it does not execute a run or verification. Missing and structurally invalid cases produce distinct HTTP 404 and 422 responses.

**Verify saved case** reopens the selected persisted case on the server and re-verifies its evidence in a worker. It uses the same origin and admission checks as other verification requests, never invokes action execution, and displays the saved-case result separately from imported evidence.

Saved inspection includes expandable decide, act, and prove artifacts with persisted status, reason, diagnostic code, and captured stderr where available. Skipped or absent artifacts are labeled explicitly. JSON and diagnostics remain escaped text, and artifact inspection is separate from verification.

**Download case review** creates a Markdown handoff with case identity, stage records, component revisions, recorded and recomputed evidence digests, and explicit verification limits. It summarizes persisted data and does not certify receipts, source truth, legal effect, or real-world execution.

For offline handoffs, `aas inspect <run-id> --root <output-directory> --markdown` prints the same readable case review; `--json` emits its versioned machine-readable model. The default root is this checkout’s `.out` and the default format is Markdown. This command only reads saved files, needs no component bootstrap, and returns exit 2 for invalid arguments or exit 1 for unreadable cases.

After comparing two cases, **Download comparison review** exports the selected metadata differences and unavailable-evidence notices as Markdown. Selection changes invalidate the download link. The report explicitly states that matching metadata is not evidence equivalence and differences do not establish causation.

The export budget counts the formatted JSON bytes actually downloaded, including indentation and the trailing newline, so a permitted export fits the replay upload limit.

Saved-file reads use nonblocking descriptors and validate regular-file type and size before reading, so a named pipe cannot hold the reader open. Invalid UTF-8 is rejected rather than silently replacing evidence bytes.

History summaries and run listings use the same bounded saved-file reader, including when a malformed entry is skipped as unavailable.

Replay checks actual UTF-8 bytes for both files and pipes, stops oversized streams as soon as the budget is crossed, and rejects nonregular files, invalid encoding, and malformed JSON without echoing document contents. GUI import replay uploads the file's bytes unchanged and applies the same UTF-8 check.

Exporting with --out creates a new handoff atomically and refuses to replace an existing file. Pass --overwrite with --out to explicitly replace it. --json supports machine-readable export success and error output.

All saved-case commands (runs, cases, compare, inspect, export, and prune) accept --root output-directory. Use a copied case store without moving it into the checkout or bootstrapping components; paths with spaces are supported when quoted. Prune still requires an explicit --keep and supports --dry-run.

Human-readable cases output includes scanned count, each unavailable case ID, and next_cursor. An entirely damaged page still gives its continuation cursor, so older readable cases remain reachable. Continue with --before and the same root/page options.

Use aas compare left-id right-id --root output-directory --markdown to print the GUI comparison handoff from the terminal. All formats return exit 1 when cases cannot be compared; JSON also sets ok to false. Comparable differences remain exit 0 and never establish causation.

Use aas verify run-id --root output-directory --json to verify a saved case directly. It performs the same receipt and review checks as imported replay, with the same pinned component requirements, and never executes an action or modifies the case store. Refused or simulation-only cases without same-case evidence return unavailable and exit 1.

After a pin refresh, re-verify a whole store a page at a time:

```bash
node ./bin/aas.mjs verify --all --root .out --limit 50
node ./bin/aas.mjs verify --all --root .out --limit 50 --before <next_cursor>
```

Each case on the newest-first page is exported and replayed exactly as
`aas verify <run-id>` does, and classified `verified`, `unavailable`,
`conflicting`, `unsupported`, `unreadable` (the saved files cannot be read), or
`error` (a verifier could not run). The command exits 1 when any case is
conflicting, unsupported, unreadable, or an error. Unlike single-case
`aas verify`, an unavailable case (simulate-only or refused) is reported but
does not fail the page, because a store normally holds such cases. The output
starts with the verifier block: the commit each verifier checkout in `deps/`
is actually at, read from its `.git/HEAD`, beside the commit `stack-lock.json`
names, marked `differs from lock` when they disagree (the revision is unknown
when the checkout has no Git metadata, and is never inferred from the lock).
Each case also lists the rail and MandateBound commits it was recorded under
and `pins_differ`, the verifiers whose checkout differs from them, so a
cross-pin replay is visible. Replay runs two component processes per case and
a page holds at most 50 cases, so a large store takes longer than `aas cases`.
The command never executes an action or writes to the store. `--json` prints
the `agent-action-stack.verify-batch/v1` page with `ok`, `verifier`,
`results`, `counts`, `scanned`, and `next_cursor`.

Use aas latest --root output-directory to print the ID named by the latest complete-bundle pointer, or add --json for machine output. It validates the referenced saved bundle and fails closed for missing, inconsistent, or unreadable pointers/cases. It never guesses by sorting directory names.

JSON and Markdown case reviews include only recognized requested settings. The response-file summary omits paths, unknown fields and response contents. Use the original local artifact for additional metadata.

Case-review Markdown now carries all five requested settings and a policy-failure summary with rule identity, path, kind, and reason code. It includes at most 50 failed rules with bounded text fields and an explicit omitted count; raw response values remain in the original artifact only. Missing rule records never imply a policy pass.

Case reviews classify verification readiness as unavailable, conflicting, or ready and explain the next read-only step. Ready means that recorded action identity and recomputed digest agree; it does not mean receipts are verified. Missing rail evidence, missing reviews, and conflicting bindings receive separate recovery guidance.

Terminal case history supports --domain refund|inventory|unknown, --outcome settled|compensated|disputed|none, and --search text (case-insensitive, 1 to 200 characters). Filters combine and inspect summary metadata only. They apply within each bounded page: an empty filtered page can still have next_cursor, and callers must keep the same filters when continuing.

### Operational insights from a saved store

`node bin/aas.mjs insights --root .out --limit 25 --json` reads one page of
recorded cases without executing, replaying or writing them. Continue with the
returned `--before` cursor. For a CI gate, `--require-readable` needs a
nonempty page, every case readable, and no known unreadable proof artifact.
This is a readability check, **not** receipt verification.

The report separates process errors from recorded policy stops, shows the
compensation rate among outcomes that exist, groups outcomes by domain, and
counts statuses per stage and proof modes. It buckets canonical timestamps by
UTC day, flags unavailable cases and damaged proofs, identifies repeated action
IDs, and reports revision diversity for each pinned component. Counts describe
this page only. A repeated ID is a review lead, not proof of a duplicate
transaction. Rates include their denominators; an empty denominator is null.
