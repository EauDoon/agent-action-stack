# Check, compare and measure saved cases

Every run is saved under `.out/runs/`. This guide covers work on more than one saved case. For one case at a time, use the **Saved cases** tab of `npm run gui`, or `aas inspect RUN_ID`.

Commands here use `aas`. Run `npm link` once in the checkout to install that name, or type `node ./bin/aas.mjs` in its place. `aas help COMMAND` lists every option.

| Question | Command |
| --- | --- |
| Which cases do I have? | `aas cases` |
| Is the evidence in these cases still valid? | `aas verify --all` |
| Do two cases differ? | `aas compare RUN_A RUN_B` |
| Did a restored store come back the same? | `aas compare --pair-page 25 --against-root restored` |
| How often do runs fail, and is that getting worse? | `aas insights` |

## Find a run to hand off

Use `aas export --latest --out case.json` to export the most recently saved case in one step. A missing or stale pointer stops the export. To choose an older case, start with `aas runs --limit 10 --json` and export its ID with `aas export RUN_ID --out case.json`.

A page reads up to 50 manifests in descending run ID order. Repeat the same command with `--before RUN_ID` using `next_cursor` until it is null. A page may contain only unreadable entries. Their IDs appear under `unavailable` and count toward `scanned`. Without either paging option, `aas runs` keeps listing all readable runs.

## Review files someone sent you

If you received only JSON exports, work directly from those files. No case import or component installation is needed.

```sh
aas inspect --bundle candidate.json
aas export --latest | aas inspect --bundle - --json
aas compare --bundles reference.json candidate.json --require-same outcome --markdown
```

These commands read complete exports made by `aas export`. An inconsistent run ID or missing stage stops the review. The comparison applies the same summary fields and exit rules as a comparison by ID. Use `--require-present outcome` as well when both cases must record an outcome. Use `aas replay candidate.json` separately to check receipts with the pinned components.

## Verify a batch

Verify up to 60 saved cases in one report:

```sh
aas verify --all --limit 20 --pages 3 --json
```

The default is one page of 25 cases. Select 1 to 10 pages of 1 to 50 cases each. The command lists the store once, newest first. If `next_cursor` has a value, repeat the command with `--before RUN_ID` using that value.

Each report includes every scanned case, even when a file is unreadable. Conflicting, unsupported, unreadable or failed verifications anywhere in the batch cause exit 1. Cases without saved proof appear as `unavailable` and do not cause failure on their own.

To verify specific cases in the order you give them:

```sh
aas verify --select RUN_A --select RUN_B --require-verified --json
```

Select 1 to 50 distinct IDs. Missing IDs appear as unreadable. Selection has no cursor and cannot be mixed with `--all` or its paging options.

`--require-verified` works with either mode. It requires at least one case, and verified proof for every case in the batch, so empty batches and unavailable evidence exit 1. The report keeps the original status of each case. A successful page only covers that page, so check `next_cursor` for more work.

## Measure rates

To summarize specific cases:

```sh
aas insights --select RUN_A --select RUN_B --require-readable --json
```

The same limit of 1 to 50 IDs applies. Missing cases stay in the coverage report.

To fail when a rate is too high for one policy:

```sh
aas insights --max-rate nonzero_exit 10 --rate-policy demo --json
```

Only the exact policy ID `demo` counts toward the limit. Other policies still count toward the overall summary. An empty measured group exits 1. Domain and revision filters narrow the same group when combined.

To fail when a rate rises between two UTC days:

```sh
aas insights --compare-days 2026-02-01 2026-02-02 --max-increase nonzero_exit 5 --min-sample 10
```

The limit is in percentage points. Each day needs ten eligible cases for this measure, after rate filters. Missing denominators, insufficient samples and increases above five points exit 1. Equality passes. Combine with `--max-rate` to check the later rate too. That absolute limit needs the sample minimum only in its own window. Read the full counts even when rounded rates look equal.

To find repeated action IDs whose recorded outcomes disagree:

```sh
aas insights --require-consistent-actions --json
```

A nonempty, readable selection must record an ID and a known outcome for every case, and each ID must have a single outcome across that selection. Inspect `action_summary` for conflicting or incomplete groups and for IDs missing from the records. Cases outside the scan are excluded.

## Check a restored store

```sh
aas compare --pair-page 25 --against-root restored --require-identical --json
```

Any difference in the compared fields or recorded components exits 1. Continue with the returned cursor. This compares saved summaries only. Use `verify` separately for the underlying evidence.

The [operator desk guide](operator-desk.md) covers the remaining options, and assigning, reviewing and transferring a case between people.

## Find recurring policy failures

```sh
aas insights --failed-rules --limit 50 --json
aas cases --policy-id demo --failed-rule items --limit 50
```

The first command ranks each policy and rule by the number of affected runs. Repeated failures within one run count once. The second finds matching cases by exact, case-sensitive ID. Both inspect the same bounded page of saved artifacts. Keep the cursor and page options aligned when you switch commands. Missing or incomplete rule results are listed separately. No policy runs again.

## Review a shortlist

```sh
aas inspect --select case-b --select case-a --json
aas inspect --bundle candidate.json --require-ready
```

Repeat `--select` for up to 50 distinct saved IDs. The Markdown reports and the JSON `reviews` array follow your selection order. Unreadable or absent IDs appear separately under `unavailable` and cause exit 1. You still get the other reports.

Use `--require-ready` on one case, a shortlist or an export to stop a handoff if any report shows conflicting or unavailable evidence. The command keeps the reports, exits 1 and sets JSON `ok` to false. Without this option, readable cases can have any readiness state. Readiness only describes the saved records. Use `aas verify` or `aas replay` for receipt verification.
