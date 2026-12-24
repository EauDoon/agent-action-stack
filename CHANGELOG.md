# Changelog

All notable changes to Agent Action Stack are recorded here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Inspect an ordered shortlist of cases and optionally require every case or export to be ready for verification.
- Rank recurring rule failures by policy and list affected cases by exact failed rule ID.
- Inspect an exported case from a file or pipe and compare two exports without access to the original run store.
- Export the latest saved case in one command with `aas export --latest` and browse run history with `aas runs --limit N --before ID`, including unreadable entries.

## [2.10.0] - 2026-12-23

This is the first tagged release since 0.3.0. Versions 2.0.0 to 2.9.0 are recorded below and were never tagged. See [every change since 0.3.0](https://github.com/EauDoon/agent-action-stack/compare/v0.3.0...v2.10.0).

Start here: `aas demo --policy-file` tests your own policy, `--require-pass` turns a refusal into a failed check, and `npm run gui` opens the redesigned workbench.

To move an existing checkout, run `git pull` and then `npm run bootstrap:update`.

### Added

- Evaluate a run against your own policy with `demo --policy-file`, and exit 1 on a refusal with `demo --require-pass`. The case records the policy file's name, digest and size.

- Paste your own response and policy into the workbench and see the result of each rule, with failures first.

- Get help for one command with `aas help COMMAND` or `aas COMMAND --help`. `aas help --all` prints the full reference.

- Check all supported fields when comparing restored cases and require consistent outcomes across recorded action IDs.

- Limit changes in rates between UTC periods and require enough eligible cases for each rate decision.

- Summarize a named handoff and apply rate ceilings to an exact policy ID.

- Compare saved cases over two UTC periods and check rate ceilings for one recorded component revision.

- Count outcomes by distinct recorded action ID and trace rate limits to the counted and excluded runs.

- List the cases in an ordered handoff and filter by the exact recorded policy ID.

- Compare pages of restored cases across both stores and flag differences outside an explicit set of allowed changes.

- Review saved cases over a UTC date range or by the attention reasons reported in insights.

- Compare UTC-day trends within each recorded domain and check several rate limits over the same window.

- Match multiple restored cases to their own originals with repeated `compare --pair` options.

- Check a rate threshold for one domain without losing overall history coverage.

- Compare cases across two saved stores and independently require recorded fields on both sides.

- Verify an ordered selection of saved cases and optionally require verified proof for every case in a nonempty batch.

- Compare eligible rates across two UTC days and check an exact percentage limit for a window or the later day.

- Find a saved case's exact action history and review differing or incomplete outcomes across repeated action IDs.

- Compare several saved cases against one reference with repeated `--against` options and fail on named metadata differences with `--require-same`.

- Compare rates by saved component commit with `insights --by-revision` and recover matching cases or incomplete revision records with `cases --revision`.

- Find the cases behind each UTC day or the undated count in insights with `aas cases --day YYYY-MM-DD` or `--day undated`.

- Trace insights rates to the saved cases counted, eligible or excluded with `aas cases --measure` and `--sample`.

- Compare refund and inventory rates for policy stops, nonzero exits and compensation with `aas insights --by-domain`.

- Search up to ten pages of case history with `aas cases --pages N`. The cursor advances past all scanned directories even if few rows match.

- Verify up to ten pages of saved runs with `aas verify --all --pages N`. One report combines counts, failures and the cursor for the next batch.

- Keep the left case selected when paging to a different history group to compare two distant runs.

- Continue through older GUI history in groups of up to 250 summaries, including after a partial page with unavailable entries.

- The GUI case history names unreadable stages and can filter loaded cases by the files that need recovery.

- Use `aas cases --unreadable-stage any` to find cases with unreadable files or name a specific stage to narrow the list.

- The terminal case list names unreadable stage files on each affected row, including filtered pages.
- Case insights identify the unreadable stages for each affected run in both text and JSON, including runs from older pages.
- Case summaries, comparisons and the insights readability gate now identify missing or unreadable decision and action files alongside proof files.
- Case insights exclude missing or invalid exit codes from exit rates and identify those runs for review.
- Case insights can aggregate up to ten pages in one scan, including action IDs repeated across page boundaries.

### Changed

- The workbench opens on the result of a run: what happened, each stage and each rule. Saved cases and imported files have their own tabs, each saved case has Inspect and Compare buttons, and the page follows the system's dark mode.

- `aas help` prints a short overview, and an unknown command suggests the nearest one.

### Fixed

- Show a component's error code and message in full. Long JSON errors lost their beginning, which held the reason.

- `--help` works after every `aas` command. Several commands reported an unknown option.

- Check both sides of a saved comparison against refreshed history. Keep a matching review downloadable and clear stale results even if a case returned to its earlier state.

- Keep a newly inspected case and its downloads open when refreshed history catches up to the same summary.

- Clear a direct inspection and its downloads if the first history page containing that case shows a different summary, even when the inspection arrives late.

- Follow local case bookmarks when using Back and Forward. Clear downloads for a different case without starting a lookup.

- Clear the previous inspection when the saved run ID changes and keep a delayed lookup from overwriting the new ID.

- Keep the run bundle download tied to the displayed result and its bindings even if the saved case changes before download.

- Keep the saved case JSON and Markdown review consistent with the displayed inspection when the files change before download.

- Download the comparison shown in the GUI even when a saved case changes before you click the download link.

- Clear a comparison and its download link when an older history page reveals that a kept left case has changed or become unavailable.

- Clear a direct inspection if its first history page reports an unavailable case or unreadable stage.

- Clear stale saved inspections and pending results when the inspected case changes on refresh. Keep an unchanged direct lookup open without a left selection.

- Clear stale comparison results and the Markdown download link when a history refresh shows changes to a selected case.

- Show unreadable stages in the available case even when the other case cannot be loaded for comparison.

- `desk changes` now includes narrative returns and distinguishes pending responses, resubmissions and recorded case decisions across reopened reviews.

- Pin Consequence Rail 0.4.0 and MandateBound 2.1.0. The MandateBound release moves `fast-uri` past a published advisory. Run `npm run bootstrap:update` to move an existing checkout. Saved cases still replay.

## [2.9.0] - 2026-12-01

### Added

- Plan an offline review shift across pending recommendations using a capacity-limited roster. The planner finds the largest feasible set, gives priority to higher-priority cases when capacity is insufficient, and reports why each uncovered case is waiting. Recheck a complete plan against the current store before sign-off.

## [2.8.0] - 2026-12-01

### Added

- Case owners can require reviewers who have never owned the case. The rule applies to decisions, narrative returns and itemized returns, including after reassignment or restore. Inspect an operator label’s ownership intervals, contribution revisions and sign-off readiness before selecting a reviewer.
- Protected histories and choice packets containing them use v4. Existing cases keep their current review rule and portable formats.

## [2.7.0] - 2026-12-01

### Added

- Reviewers can return a pending recommendation with numbered changes. The case retains the original recommendation, reviewer, required items and attributed answers through owner transfers and recovery. Resubmission requires a fresh finding and an answer to every item.
- Cases and choice packets acquire the v3 format when they contain itemized review events. The operator guide describes how to retain a pre-return copy for 2.6 readers.

## [2.6.0] - 2026-12-01

### Added

- Review the exact JSON changes between a case's bound run and proposed replacement, including saved stage evidence and order-only changes. The owner can apply the reviewed correction while the case head and both run versions still match. Existing journal and handoff formats remain readable by 2.5.

## [2.5.0] - 2026-12-01

### Added

- Opt in to a handoff that includes the saved runs bound by the journal and its fork evidence. Validate each content digest, retain superseded versions and dissenting sources, and restore the active source in the conventional run store so review can continue.
- Recipients can require run coverage when checking or restoring. The default journal-and-choice archive stays compatible with 2.4.

## [2.4.0] - 2026-11-30

### Added

- Transfer a working case together with its reconciliation evidence using an independently retained final checkpoint. Build, verify and restore the archive offline, including earlier choices referenced only by an alternate branch.
- A successful restore publishes a fresh case store and a receipt-indexed directory containing both the original packets and the checkpoints needed to inspect them.

## [2.3.0] - 2026-11-30

### Added

- Trace a working case's raw event chain against both journals in a pinned choice packet. A current owner can attest the chosen lineage at a specific working head and retain the alternate disposition, chooser and rationale in the audit.
- Backups and choice packets containing the new attestation record use v2 envelopes. Histories without an attestation retain their v1 formats. Save a pre-attestation backup for readers running 2.2.

## [2.2.0] - 2026-11-30

### Added

- Compare two valid case backups with a shared checkpoint, inspect their common tip and both branches, and record an explicit branch selection with the operator's reason.
- A portable choice packet retains both complete journals. Inspect it or recover the selected history with the independently retained checkpoint and decision receipt. Existing decisions and case formats remain compatible.

## [2.1.0] - 2026-11-30

### Added

- Operators can retain a detached case checkpoint, compare a backup or local journal against it, require that checkpoint during restore, and recover a verified prefix from a damaged journal into a separate store.
- Journal diagnostics locate the first missing or invalid event and distinguish a structurally consistent shorter history from a match against a retained checkpoint.

## [2.0.0] - 2026-11-30

### Security

- Case handoffs keep unrecognized saved options and nested response-file payloads out of JSON case handoffs, not only Markdown. File handoffs report a basename, SHA-256 digest and byte count, not input contents or paths.

- Pruning now verifies saved-run metadata before selecting cases for retention and leaves unrecognized entries untouched.
- Saved-case Markdown reviews now render terminal control and bidirectional override characters as visible Unicode code points, preventing imported labels from hiding or rewriting review output.

### Added

- The local operator desk supports manual intake, saved-run binding and drift checks, paginated work queues, owner handoff, findings, information requests, second-operator review, revision-checked decisions, reopening, and portable journal recovery. See [the operator guide](docs/operator-desk.md) for the workflow and migration.
- A diagram key, higher-contrast dashed handoffs outside the selected trace, and compact phone controls improve evidence atlas readability. The camera keeps markers in frame and places overlapping labels on separate rows during orbit.
- A read-only evidence atlas in the existing workbench and offline checkout
  traces four paths through the orchestrator, links the pinned component
  entrypoints, and exports a route as documentation JSON. The CLI command
  index now includes saved-case inspection.
- Saved-case summaries and comparisons include the five declared run settings;
  legacy omissions remain unknown and arbitrary option data stays out.
- Saved case history and comparison use the same allowed settings as inspection.
  Comparisons detect different recorded response-file bytes without disclosing
  filenames or contents.
- `aas demo --fault` accepts every synthetic fault the pinned rail demo
  offers: 13 for `refund` and 10 for `inventory`, validated against the
  selected `--domain` (before, only `none` and `duplicate`). Disputed
  outcomes (`stale-evidence`, `remedy-failure`, and three post-remedy
  faults) now reach same-case review, export, and replay, and an action
  that ends without a receipt (`lost-response-before-commit`,
  `action-mutation`) reaches the canned simulation with `act_outcome=null`.
  `--prove rail` with a fault that has no receipt is refused with exit 2
  before anything runs or is written. The report gains optional
  `stages.act.rejection_code` and `stages.act.tamper_code` (the rail's
  `PERMIT_USED`, `DIGEST_MISMATCH`, and `BUNDLE_TAMPERED`, null otherwise),
  and the human output prints them as `act_rejection:` and `act_tamper:`
  after `flow:` only when present, so `permit-replay` and `tampered-bundle`
  no longer look identical to `none`. `aas cases --outcome disputed` filters
  disputed cases. The GUI's Fault selector follows the selected domain,
  `/api/run` validates the fault per domain, the history Outcome filter
  gains `disputed` and `none`, and a fifth preset, **Disputed outcome
  review**, runs `stale-evidence` with same-case review. Cases saved by
  0.3.0 load unchanged.
- `npm run bootstrap:update` (`node scripts/bootstrap.mjs --update`) moves
  a clean, detached checkout of the locked repository to a new lock pin in
  place: `git fetch --depth 1 origin <commit>`, a detached checkout, then
  MandateBound's install and build. Checkouts with local changes, another
  origin, or a branch are still refused, and a failed fetch leaves the old
  commit. The refusal of a stale checkout, which `npm run bootstrap`,
  `aas demo`, and the GUI all report, now names both short commits and the
  remedy instead of only the component, and every other refusal names its
  remedy too. Use the npm script on Windows, where bootstrap needs npm to
  locate its own CLI.
- `aas verify --all [--root dir] [--before run-id] [--limit 1..50] [--json]`
  re-verifies a newest-first page of a saved-case store, paged like
  `aas cases`, and classifies each case `verified`, `unavailable`,
  `conflicting`, `unsupported`, `unreadable`, or `error`. It exits 1 on any
  conflicting, unsupported, unreadable, or error case; unavailable
  (simulate-only or refused) cases are reported but, unlike single-case
  `aas verify`, do not fail the page. The output names the commit each
  verifier checkout is actually at, read from `deps/<name>/.git/HEAD` without
  spawning git, beside the lock's commit (`differs from lock` when they
  disagree, unknown without Git metadata), and each case's recorded rail and
  MandateBound commits with `pins_differ`. A missing verifier aborts once
  with the bootstrap hint. `aas verify <run-id>`, `aas replay`, and the GUI
  are unchanged.
- `aas demo --response-file <path>` gates your own response JSON at decide
  against the selected domain's policy, instead of only the two bundled
  fixtures. The file is checked first under the testbench's own input rules
  (a regular file of at most 1,000,000 bytes, UTF-8 without a byte order
  mark, one JSON object), so a file it would refuse exits 2 before any stage
  runs or any case is written; other testbench refusals are recorded as a
  decide error. Decide evaluates a private copy of the checked bytes. The
  report records `response: file` and an optional
  `requested_options.response_file` with the basename, `sha256:` digest, and
  size, shown by `aas inspect` and the Markdown review and printed as
  `response_file:` after `flow:`. The response gates orchestration only; act
  still runs the rail's fixed synthetic proposal.
- `aas doctor [--for demo|replay] [--json]` reports, read-only, whether a
  checkout can run a workflow, with a remedy for every blocker. `demo` (the
  default) checks the Node.js floor, a Python 3.11+ interpreter, the lock,
  and each pinned checkout (missing: `npm run bootstrap`; at an older pin:
  `npm run bootstrap:update`; local changes, another origin, or a branch:
  remove it and bootstrap; unbuilt MandateBound: `npm run bootstrap`).
  `replay` checks only the Node.js floor and the two verifier entrypoints and
  spawns neither git nor Python, so it confirms an offline replay machine or
  a copied verifier runtime; a verifier commit that differs from the lock is
  a warning, because cases recorded under other pins still replay. It never
  clones, installs, builds, runs a stage, or writes a file, and exits 0
  ready, 1 not ready, 2 usage. `--json` prints
  `agent-action-stack.doctor/v1`.
- Every policy refusal now names its failed rule ids in the human output, as
  `decide_failed_rules:` after `flow:` (at most 50, then `+N more`). Before,
  a refusal printed no reason, although the report carried the rules.

### Fixed
- `aas replay`, `aas verify`, and GUI replay now fail a case as conflicting when
  the outcome or action id saved in its act artifact or report differs from the
  verified rail receipt. Before, a case listed as `settled` verified against a
  `compensated` receipt. The replay report gains an `outcome-binding` check
  after `rail-verification`. A report that carries stages must state the
  verified act outcome; a removed outcome, which `aas cases` lists as `none`,
  fails the check too. The same holds for a saved or exported case whose report
  lost its whole `stages` object.
- The `aas cases` usage error now names `--root`, as the help text does.
- The README states the `aas demo` exit codes: a policy refusal is a recorded
  run that exits 0, a stage error or failure exits 1, and a usage error exits 2.
- `node scripts/bootstrap.mjs` ignored its arguments, so `--help` ran a full
  bootstrap including MandateBound's `npm ci` and build. It now prints its
  usage for `--help` or `-h` without running anything, and rejects any
  other argument with exit 2.
- Case persistence now checks the exact formatted UTF-8 replay budget before writing files. Oversized combined evidence is rejected without publishing an unreadable case or replacing the previous latest pointer.
- GUI import replay now decodes an uploaded case the way `aas replay` does. The page uploads the file's bytes unchanged and the server refuses invalid UTF-8 with HTTP 400; before, both sides replaced invalid bytes with U+FFFD, so a case file the CLI refuses could show "replay verified" in the GUI. A leading byte order mark is accepted, as the CLI accepts it.
- `aas cases` no longer prints "no readable cases in this page" when `--domain`, `--outcome`, or `--search` excluded every readable case. It now prints "no cases in this page match the filters", and keeps the unreadable message for a page whose every scanned entry is unavailable.

## [0.3.0] - 2026-10-09

The first tagged release since 0.2.0. `package.json` carried 0.2.1 to 0.2.5
during this cycle without tags or changelog sections; those changes are
included here.

### Added
- Since 0.2.0, before this changelog existed: same-case review
  (`--prove rail`), which verifies the act stage's rail bundle with the rail's
  own verifier and records a MandateBound review of the same bytes (#20);
  portable `aas export` and offline `aas replay` (#27); `aas runs` and
  `aas prune` (#32); `aas cases` and `aas compare` (#35); `aas inspect`,
  `aas verify`, and `aas latest` for saved cases, and `--root` for an
  alternate case store (#40, #41); the inventory allocation domain,
  `--domain inventory` (#36); and Python 3.11+ interpreter selection with
  `AAS_PYTHON` (#16).
- Since 0.2.0, the local GUI grew into a case workbench: same-case review,
  imported-case replay, guided scenarios, paged and searchable case history,
  comparison, and saved-case inspection, verification, and Markdown review
  downloads (#26, #34, #35, #39, #40). The integrator examples
  `review-handoff` (#28) and `connector-conformance` (#37) and the Playwright
  real-browser tests (#34) arrived in the same period.
- `aas --version` (also `aas version`, with `--json`) prints the orchestrator
  version from `package.json`. New runs record it as `stack_version` in
  `report.json` and `manifest.json`; `aas cases --json`, `aas inspect`, and
  the Markdown case review show it ("Orchestrator version"); and the GUI's
  `GET /api/health` returns it as `version`. The field is additive within the
  `agent-action-stack.run/v1` schema: cases saved before it was added load
  and verify unchanged and report it as unavailable. It is informational and
  is not one of the fields `aas compare` compares.
- `.github/workflows/release.yml` publishes a GitHub Release when a `vX.Y.Z`
  tag is pushed. It re-runs `npm run check` and the integration proof on the
  tagged commit, requires the tag to match `package.json`, the lock, and this
  changelog, and uses the version's changelog section as the release notes.
  Only that job can write, and only to create the release; `ci.yml` stays
  read-only. `package.json` is now `"private": true`: the package works from a
  checkout, not as an installed dependency (it clones into `deps/` beside
  itself), so `npm publish` now refuses it. `npm link` and the `aas` bin are
  unaffected.
- `npm run check:version` (`scripts/check-version.mjs`), part of
  `npm run check` and CI's test job. It fails when `package-lock.json`, this
  changelog, the `docs/release-readiness.md` pin list, or a `--tag` disagree
  with the `package.json` version, and `--notes` extracts one release's
  section. It found and this change repairs two drifts: the lock still said
  0.2.0 after five patch bumps, and `[Unreleased]` carried three separate
  `### Changed` headings and a `compare/main...HEAD` link that compared
  nothing. `CONTRIBUTING.md` now describes the versioning and changelog
  rules.
- `CONTRIBUTING.md` describing cross-repo coordination and the
  `stack-lock.json` policy.
- `CHANGELOG.md` (this file).
- Playwright setup note in the Quick start section of `README.md`.

### Changed
- BREAKING: requires Node.js 22.12.0 or newer (was 20 in 0.2.0); see #18.
  Bootstrap, `aas demo`, `aas replay`, `aas verify`, and GUI runs refuse an
  older runtime before any side effect. Python stays at 3.11 or newer.
- The three component pins were refreshed to reviewed revisions, with a
  pinned legacy replay fixture (`fixtures/legacy-rail-review.json`) and a
  component compatibility test in the integration proof (1f2bef0, #87). The
  current pins are in `stack-lock.json` and `docs/release-readiness.md`.
- The pins then moved to the component releases of 2026-10-09, each at its
  release merge commit: Constitutional Agent Testbench 0.6.0 (`f2085be`),
  Consequence Rail 0.3.0 (`717f023`), and MandateBound 2.0.0 (`dc6567f`). No
  entrypoint, install, or build hook changed, and the orchestrator needed no
  code change: MandateBound 2.0.0's breaking changes are in commands and APIs
  the stack does not call, and its `simulate` and `review` behave as before.
  Cases saved under the previous pins still replay and verify. The component
  compatibility test now also replays
  `fixtures/previous-pins-inventory-review.json`, an inventory case saved under
  the previous pins, against the new Rail verification checks.
- `npm run check` now runs the unit suite and a syntax gate,
  `npm run check:syntax`, which parses every module `git ls-files` reports
  with `node --check`. CI's test job runs the same gate in place of a
  hand-written list of nine files, which had already drifted once. A new
  `.gitattributes` pins LF line endings, so a Windows checkout no longer
  turns every tracked file into a CRLF modification.
- CI now tests the documented Python 3.11 floor: the integration matrix adds
  a fifth leg on Ubuntu with Node.js 22.12.0 and Python 3.11, next to the four
  Python 3.13 legs. The pinned workflow actions move to their current
  releases (checkout v7.0.1, setup-node v7.0.0, setup-python v7.0.0), still
  pinned by commit SHA, and `.github/dependabot.yml` proposes weekly grouped
  updates for GitHub Actions and npm. A test fails if any workflow step uses
  an action without a full commit SHA and version comment. The browser job's
  install step no longer claims a cache it does not have.
- `aas help` now documents the whole CLI surface. The usage block listed
  neither `aas runs` nor `aas prune` although both are dispatched, the command
  list omitted `help`, and the option reference omitted nine accepted flags:
  `--out`, `--overwrite`, `--before`, `--limit`, `--outcome`, `--search`,
  `--keep`, `--dry-run`, and `--markdown`.
- `aas cases --search` no longer accepts a value that begins with `-`.
  `aas cases --search --json` used to consume `--json` as the search term and
  exit 0 with an unfiltered listing, so a mistyped or reordered flag silently
  changed the result set. It now reports a missing value and exits 2, matching
  every other value-taking option in the CLI. The `aas cases` usage message
  also lists the `--domain`, `--outcome`, and `--search` filters it accepts.
- `loadComponentLock` now rejects an `install` or `build` value other than the
  supported tokens (`npm-ci`, `npm-run-build`). Those fields are dispatched by
  exact string match, so an unrecognised value was skipped silently and
  `npm run bootstrap` still reported success for a component that had never
  been installed or built. The shipped `stack-lock.json` is unchanged.
- `npm run gui:smoke` now requests `/api/health` and the workbench page over
  loopback HTTP and asserts the response status, the `text/html` content type,
  the content security policy header, and the presence of every embedded page
  helper. It previously started the server, closed it, and asserted nothing, so
  it passed even when the page renderer or a route was broken. The rendered
  helper list is now a single `PAGE_HELPERS` constant shared by `renderPage`
  and the smoke check.
- The connector conformance example now runs rules 2 to 6 on both synthetic
  connectors and measures the effect itself: active refunds bound to the
  action, and inventory on hand against the connector's baseline. It used to
  touch the refund connector only for capability advertisement and checked
  only call counts and equal return values, so it could not see a second
  effect or an incomplete reversal. The refund remedy check covers the
  duplicate fault (only the duplicate is voided, the primary stays active)
  and a clean refund (`no_change`).
- Documentation now matches the code. `aas help` and the export and prune
  usage errors list the `--root` option both commands accept, the `--root`
  reference names every command that takes it, and the flow line says
  `consequence-rail demo <domain>` rather than always `refund`.
  `docs/stack-lock.md` now says a lock mismatch stops the run before any
  stage and writes no bundle; it claimed the mismatch was recorded in the
  manifest. The examples README uses the direct `node` invocation CI uses and
  says the conformance example drives rail modules in-process. The pull
  request template drops issue-form front matter that rendered as text, and
  its checklist now follows `CONTRIBUTING.md` instead of forbidding the
  changelog and CI edits this repository requires.

### Fixed
- `aas`, `aas-gui`, and `bootstrap` now run when launched through a link: an
  npm bin symlink, `npm link`, a macOS /tmp checkout, or a Windows junction.
  The entrypoint guard compared the realpathed module URL with the unresolved
  `process.argv[1]`, so a linked launch exited 0 without doing anything, and
  `npm run gui:smoke` through a link reported success without checking. The
  six scripts with a `#!/usr/bin/env node` line are now tracked as
  executable, so `./bin/aas.mjs` runs on a POSIX checkout.
- `aas demo` validates its options before it checks the runtime. With a broken
  `AAS_PYTHON`, a usage error such as `aas demo --bogus` exited 1 with the
  interpreter message, after up to seven interpreter probes, instead of the
  documented exit 2. `parseDemoOptions` now runs first, and `runDemo` uses
  the same parser, so the messages are unchanged.
- `aas export`, `verify`, `inspect`, and `latest` now report a missing saved
  case as `Saved case not found: <run-id>`, and a missing or unreadable file
  inside a case by its case-relative name. They printed the raw `ENOENT`
  error, including the absolute local path. The error code stays `ENOENT`,
  so the GUI's 404 responses are unchanged.
- After an act-stage error, `report.json` now records prove as skipped with
  reason `act_error`, matching `manifest.json`. The report kept its initial
  `not_reached`, so the GUI summary and the saved-case review disagreed about
  the same run. The GUI summary also labels the `act_failed` skip reason
  ("act failed") instead of printing the raw token.
- The workbench now reports run progress and failures in a visible status line
  under **Run stack** (`#run-status`, announced by screen readers): running,
  run not started (including the busy 503 and the `npm run bootstrap` hint
  when `deps/` is missing), request failed, finished with its flow, finished
  with a stage failure, and finished without a bundle. Those messages used
  to go only to the raw report inside a collapsed `<details>`, so a click on
  **Run stack** before bootstrapping appeared to do nothing. The raw report
  now holds only the run JSON.
- `npm run gui` now exits 1 with `Cannot listen on 127.0.0.1:<port>
  (EADDRINUSE). Set AAS_GUI_PORT to a free loopback port.` when the port is
  taken. It crashed with an unhandled `'error'` event and a stack trace.
- `GET /api/history` now answers a refused case store (a `runs` path that is
  not a regular directory) with HTTP 422, as `/api/compare` already did, and
  a worker failure with HTTP 500 `History could not be loaded.` instead of
  the generic `Request failed`. Its busy 503 now sends `Retry-After: 1`, like
  the run and replay routes.
- `npm run bootstrap` now clones each missing component into a hidden staging
  directory and moves it into `deps/<component>` only after checkout. A failed
  or interrupted first fetch used to leave a `.git` with an origin and no
  `HEAD` in the final directory, and every later bootstrap refused it with no
  way forward except deleting it by hand. A failure now removes the staging
  directory and says nothing was left; the refusal for an older
  half-initialized checkout names the directory to remove; a failed command
  now includes the tool's own error text; and bootstrap errors print
  `bootstrap failed: <reason>` instead of a stack trace.
- The review-handoff example now gates refunds on the stack's own policy,
  `fixtures/policy.json` (`aas-refund-gate-v1`, 6 rules), with the stack's
  response fixtures. It used the testbench checkout's 5-rule example policy,
  so step 1 did not demonstrate the gate that `aas demo` in step 6 applies.
  The example now fails if step 1 or the orchestrated run reports a policy
  other than the domain's gate.
- Saved-case review now includes persisted stage stderr. `aas inspect` and
  the Markdown review omitted the diagnostic that the run report already
  stored, so a failed act looked like it had no child output.
- `runAct` now rejects a domain other than `refund` or `inventory` before it
  spawns the rail CLI. Any other value was passed through as the demo
  command.
- An act result that explicitly reports `fault: null` is stored as null. The
  report used to replace that null with the requested fault, so a cleared
  fault was recorded as `duplicate` when `--fault duplicate` was passed.
- The integrator example now removes its scratch directory when decide fails
  or policy refuses the response. `process.exit` skipped the cleanup, so each
  failed run left an `aas-integrator-` directory behind.
- `aas inspect --root` now rejects a blank path, matching the other saved-case
  commands. A whitespace root used to be treated as a directory and failed
  with a filesystem error.
- The act stage now reads the rail bundle file with the same byte cap and
  symlink refusal as a saved case. The previous read followed a link and
  accepted a file larger than the child stdout cap.
- Bootstrap and provenance now refuse a `deps` directory that is a symlink.
  Checkout and later reads followed the link, so a planted `deps` link was
  accepted as the component root.
- Saved-case GUI paths with malformed percent-encoding now return HTTP 400.
  `decodeURIComponent` used to throw, and the request became HTTP 500.
- The workbench comparison panel now says the comparison is unavailable when
  the pair is not comparable. It previously said no compared field differs,
  which disagreed with the Markdown download for the same result.
- Comparison and case summaries now refuse a `runs` directory that is a
  symlink, matching list, export, and prune. The comparison path used to
  follow the link and read the target tree. The GUI compare route returns
  HTTP 422 for that refusal.
- Verify saved case now returns HTTP 422 when the saved case is structurally
  invalid, the same distinction inspect already makes with 404 and 422. The
  route used to report that failure as HTTP 500.
- Bootstrap now refuses a pre-existing dependency directory that is a symlink.
  `existsSync` follows the link, so a symlink whose git metadata matched the
  lock was accepted as the component checkout.
- Listing, export, and prune now refuse a `runs` directory that is a symlink.
  Those paths followed the link, so prune deleted runs in the target tree.
- `runCapture` no longer lets caller options enable a shell or replace the
  stdout cap. Those fields were applied before `...opts`, so `shell: true` or
  a larger `maxBuffer` overrode the limits. Timeout remains caller-set.
- `runDecide` now rejects a domain other than `refund` or `inventory`. Any
  other value used to load the refund policy and could report a pass for the
  wrong gate.
- `GET /api/compare` now sets `ok` to false when the pair is not comparable,
  matching `aas compare --json`. It previously reported `ok: true` for a
  missing or unreadable pair. The HTTP status stays 200 so the workbench can
  still render the classification.
- The GUI import endpoint now requires one JSON document. It used the child
  stdout parser, so a log line followed by an object was accepted and replayed.
- `persistRunBundle` now uses the same run-id rule as readers. The old check
  accepted `.`, `..`, and `...`, and `RegExp.test` stringified non-strings, so
  a run id of `..` resolved outside `runs/`.
- `npm test` now runs every declared test. The default process-isolation
  runner carries test events on stdout, and this suite also writes captured
  CLI output there, so the parent only reported the last few dozen tests and
  turned any earlier failure into a nameless "test failed". In-process
  reporting keeps the full count and the failing test's name.
- A structured act failure now keeps the child stderr on the run report and in
  the manifest. Decide and prove already did; act returned the text and then
  dropped it, so `report.json`, `aas` human output, and later case summaries
  showed a failed act with no diagnostic.
- A prove-stage error no longer wipes the act result from the run report. The
  error path rebuilt `report.stages.act` from the internal stage record, so
  `outcome`, `state`, `fault`, `action_id`, `assurance_mode`, and
  `bundle_verification` disappeared from `report.json`, from the human output,
  and from `aas runs`/`aas cases`/`aas compare` summaries for any run whose
  proof failed. Only the raw child payload is stripped now.

### Security
- Every CI checkout now sets `persist-credentials: false`. The integration and
  browser jobs run `npm ci` and builds inside the pinned components, and the
  job token used to stay in `.git/config` while that code ran.
- The workbench content security policy no longer allows `'unsafe-inline'`
  script or style. The page's one script and one stylesheet are static per
  process, so `script-src` and `style-src` now pin their SHA-256 hashes, and
  the policy adds `object-src 'none'`. Imported and saved case data still
  reaches the page only through `escapeHtml`; an injected inline script would
  now also be refused by the browser. The script is hashed after CRLF is
  normalized to LF, so a Windows checkout serves a matching hash, and
  `npm run gui:smoke` checks the served policy against the page content.

## [0.2.0] - 2026-08-03

Requires Node.js 20+ and Python 3.11+.

### Added
- A loopback-only local GUI (`npm run gui`, `npm run gui:smoke`). It binds
  to `127.0.0.1`, requires the exact loopback Host and same-origin
  boundary, runs the same orchestrator, and downloads the selected run
  bundle.
- `stack-lock.json`, which pins the three public components by commit.
  `npm run bootstrap` checks out those exact commits and refuses a
  pre-existing checkout that is substituted, not detached at the pin, or
  dirty.
- Isolated run bundles: each run is written atomically under
  `.out/runs/<run-id>` with its manifest, report, and stage artifacts, and
  `.out/latest.json` points at the newest complete bundle.
- GitHub Actions CI, the release readiness checklist
  (`docs/release-readiness.md`), unit tests, and `package-lock.json`.

## [0.1.0] - 2026-07-31

Requires Node.js 20+ and Python 3.11+.

### Added
- The initial `aas demo` orchestrator: decide with Constitutional Agent
  Testbench, act with the Consequence Rail synthetic refund demo, and prove
  with a MandateBound simulation, with `--response`, `--fault`,
  `--dispute`, and `--json`.
- A refund policy fixture with passing and failing responses, and a
  bootstrap script that clones the three public components into `deps/`.

[Unreleased]: https://github.com/EauDoon/agent-action-stack/compare/v2.10.0...HEAD
[2.10.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.9.0...v2.10.0
[2.9.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.8.0...v2.9.0
[2.8.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.7.0...v2.8.0
[2.7.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.6.0...v2.7.0
[2.6.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/EauDoon/agent-action-stack/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/EauDoon/agent-action-stack/compare/v0.3.0...v2.0.0
[0.3.0]: https://github.com/EauDoon/agent-action-stack/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/EauDoon/agent-action-stack/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/EauDoon/agent-action-stack/releases/tag/v0.1.0
