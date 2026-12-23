# Local operator case review

Previously, an operator could inspect and replay a saved synthetic run. The desk adds a separate journal for a team's questions, findings and disposition. The desk takes operator input and reads saved files. Its commands run offline without component checkouts. A disposition records human judgment and has no effect on a payment, account or connector.

## Work a case

To inspect a handoff, reuse its ordered selection without running verification.

```sh
node bin/aas.mjs cases --select run-a --select run-c --json
node bin/aas.mjs cases --pages 3 --policy-id review-v1 --json
```

Repeat `--select` for 1 to 50 distinct IDs. Only the named cases are
scanned, in the given order, with no cursor or pagination options.
Missing or unreadable summaries appear in `unavailable`. Other filters
still apply to readable cases. Listing does not replay or verify evidence.

Use `--policy-id` on a page or selection to match the exact case-sensitive
recorded policy ID. Unlike `--search`, it excludes similar policy names
and matches in unrelated fields. A missing ID never matches.

Compare two UTC days in one history window and optionally check the later day's rate.

```sh
node bin/aas.mjs insights --pages 4 --compare-days 2024-02-29 2024-03-01 --json
node bin/aas.mjs insights --pages 4 --max-rate nonzero_exit 5 --require-readable
```

Each day uses its own eligible cases for each measure. Read `day_comparison.change_points` as later minus earlier in percentage points. If either denominator is zero the difference is null. Both dates must be valid and increasing. The window may contain only part of a day. Undated runs stay in the overall counts.

`--max-rate` checks a named measure over the entire window, or just the later day when combined with `--compare-days`. Use 0 to 100 percent with up to two decimal places. Equality passes. One in three exceeds 33.33% even if the report rounds to that number. An exceeded cap and a missing denominator both exit 1 with the report intact. The readability check applies independently to the whole window.

Each limit names the runs in its numerator and the runs excluded for missing
inputs, restricted to the same domain and day as the limit. For this fixed
denominator, `maximum_count` is the largest allowed integer and `excess_count`
is the number above it. Both are null without eligible cases.

Repeat `--max-rate` for distinct measures to check them on the same scan.
For example, `aas insights --max-rate nonzero_exit 5 --max-rate policy_stop 10 --json`
returns both decisions in `max_rates` in argument order. All limits must pass.
A single limit keeps its original `max_rate` output. Repeating the same measure
exits 2. The same domain and date filters apply to every limit.

Combine `--compare-days 2026-02-01 2026-02-02 --by-domain` to see trends
that cancel out in the overall figures. Look in `day_comparisons_by_domain`
for the counts and percentage-point changes alongside the overall comparison.
A missing denominator on either day yields a null change for that measure.

Use `--compare-periods 2026-02-01 2026-02-07 2026-02-08 2026-02-14` to
compare two inclusive, disjoint UTC windows within the scanned pages. Each
period pools eligible counts before division. A rate limit applies to the
second period. Undated cases stay outside the comparison.

Use `--rate-revision mandatebound FULL_COMMIT` with `--max-rate` to check
only cases with that unambiguous recorded revision. The filter intersects
the selected rate domain and later period. It leaves page coverage, overall
rates and the cursor intact. Missing eligible cases give exit 1.

For a limit on one domain, run `aas insights --by-domain --max-rate nonzero_exit 10 --rate-domain refund`. One failed refund out of one exceeds 10% even alongside nine successful inventory cases. The other choices are `inventory` and `unknown`. Only the limit uses this filter, including on the later day of a comparison. The overall rates, cursor and readability coverage still describe the original window. A domain without eligible cases returns `no-data` and exits 1.

To compare rates by recorded component commit, use the same history window for both commands.

```sh
node bin/aas.mjs insights --pages 3 --by-revision mandatebound --json
node bin/aas.mjs cases --pages 3 --revision mandatebound conflicting
```

Choose `constitutional-agent-testbench`, `consequence-rail` or `mandatebound`. Under `measures_by_revision`, each readable case contributes to one group for that component. Copy the full commit into the second command or use `missing` for no matching entry, `invalid` for any malformed commit, or `conflicting` for multiple distinct valid commits. Repeated identical commits count once. Hex letters ignore case. Unreadable directories remain in coverage and outside these groups. The comparison describes saved metadata and cannot establish what caused a rate difference.

To investigate a spike in `insights`, match the same root, cursor, page size and page count with `cases --day`.

```sh
node bin/aas.mjs insights --limit 25 --pages 4 --json
node bin/aas.mjs cases --limit 25 --pages 4 --day 2024-02-29 --measure nonzero_exit
node bin/aas.mjs cases --limit 25 --pages 4 --day undated
```

A date selects the matching `days_utc` group. Use `undated` to find readable cases counted in `missing_canonical_timestamp`. These include missing times, impossible dates and timestamps outside the exact UTC format `YYYY-MM-DDTHH:mm:ss.sssZ`. Unreadable runs stay in `unavailable`. The cursor advances past the whole scanned window even if no dates match.

For a multi-day review, use `cases --between-days 2024-02-28 2024-03-01`.
Both UTC dates count. Undated cases stay out of the range. Use `--day`
separately. To review every readable case flagged by insights, use
`cases --attention any` or select a single reason with `--attention disputed`,
`nonzero-exit`, `unknown-exit-code` or `unreadable-stage-artifact`.
These filters work together within the same scanned window. Each matching
case appears once. Inspect `unavailable` separately for unreadable cases.

To see which saved cases contributed to a rate, use the same root, cursor, page size and page count as the insights report.

```sh
node bin/aas.mjs insights --limit 25 --pages 4 --by-domain --json
node bin/aas.mjs cases --limit 25 --pages 4 --domain inventory --measure nonzero_exit
node bin/aas.mjs cases --limit 25 --pages 4 --domain inventory --measure nonzero_exit --sample excluded
```

The default sample, `counted`, lists the numerator. Use `eligible` for the whole denominator or `excluded` for readable cases missing the required data. Unreadable runs stay in `unavailable`. The other measure names are `policy_stop` and `compensation_among_recorded_outcomes`. The counts match a window only while its saved history stays unchanged.

Run `aas insights --pages 4 --by-domain --json` to compare policy stops, nonzero exits and compensation within each domain. Read `measures_by_domain` alongside the overall measures. A missing domain on a readable case goes under `unknown`. Unreadable cases stay in overall coverage and cannot be attributed to a domain. The readability gate and cursor cover the entire window.

To look for repeated action IDs across recent saved cases, run `node bin/aas.mjs insights --limit 25 --pages 4 --json`. The report counts up to 100 candidate directories from one listing and includes unreadable entries in coverage. Reuse its `next_cursor` with `--before` to continue with older cases. Repeats and rates cover only the selected window. With `--require-readable`, every stage file named in a run manifest must contain readable JSON. The review line names each affected stage. To locate the files again, use `node bin/aas.mjs cases --search RUN_ID` on the same page. The terminal appends `unreadable_stages=decide,act` when those two files need recovery. The suffix disappears after repair. In JSON, read `attention[].unreadable_stages` on entries flagged `unreadable-stage-artifact`, including cases from older pages. The nonzero-exit denominator counts runs with a recorded integer exit code. The policy-stop denominator also requires known decide and act statuses. A rate with no eligible runs has a null percentage. Runs with a missing or invalid exit code appear in the attention list.

To find cases that need file recovery across the same 100 candidates, run `node bin/aas.mjs cases --unreadable-stage any --limit 25 --pages 4 --json`. Choose one to ten pages. The default is one page. Replace `any` with `decide`, `act` or `prove` for a specific stage. Only declared files count. Other filters still apply. The limit counts scanned directories, so follow `next_cursor` with `--before` even when no rows match. Cases without readable summaries remain in `unavailable`.

In the **Saved cases** tab of the local GUI, load recent cases and choose **Unreadable stage**. The list names every unreadable stage on each matching row. Use **Load older cases** to extend the search, even when the current page has no matches. The stage filter works alongside the outcome and text filters. Comparison selectors keep all loaded cases. Reload the affected pages after restoring files.

History holds up to 250 readable summaries at a time. If more remain, **Load next group of older cases** starts immediately after the last loaded page. A successful load replaces the current list and clears comparison selections by default. To compare across groups, select the left case and check **Keep the left case across history groups** before loading the next group. Choose the right case there and select **Compare selected cases**. Only the left ID travels with you. It does not count toward the new list or its filters. Uncheck the box to release an outside selection and clear its comparison. Filters stay active. A failed request preserves the group so you can retry. Use **Load newest** to return to the newest cases. On refresh, the GUI checks each selected case against the summary used in the comparison. When history catches up to the same result, the download stays available. If either summary disagrees, the GUI clears the comparison and its download. This also applies when an older page reaches a kept left case. A change in the case summary or its availability clears the result even if the comparison was still loading. Select **Compare selected cases** again to review the updated evidence.

**Download run bundle** saves the bundle used for the displayed bindings. Starting another run clears this download. If the saved report or manifest changes before the bindings load, the GUI withholds the download. Inspect the case from history to see its current files.

**Download comparison review** saves the Markdown for the result on screen, even if the saved files change before you download it. Select **Compare selected cases** again to compare the current files.

**Download selected saved case** and **Download case review** use the inspected bundle. Both files reflect what you opened, even if the saved case changes later. Inspect the case again to refresh both downloads. **Verify saved case** still reads the current files.

A saved inspection follows the case you opened, including a direct lookup by ID. Editing **Saved run ID** to a different value clears the previous inspection and its downloads. A pending lookup cannot replace your new text. Back and Forward between local case bookmarks fill in the saved ID and clear details for a different case. Navigation alone never opens or runs a case. Choose **Inspect by ID** to open the new case. If the history list catches up to a newer inspection, its downloads stay open. If the refreshed summary disagrees with the inspection or a listed case disappears, the GUI clears the old details and links. If you looked up an older case before loading its page, the first page containing it checks the summary against the inspected bundle. A different summary, an unavailable case or an unreadable stage clears the inspection, even if the lookup finishes late. Inspect the case again to load the current files. Refreshing an unchanged case keeps its inspection open even with no left case selected.

If one case is missing, the comparison also lists any unreadable stages in the other case. Restore all listed files and compare again. The same details appear in `aas compare` text, Markdown and JSON output.

Use `aas insights --action-outcomes --limit 25 --pages 3` to group repeated
action IDs across the selected window. Two or more known outcomes mark a group
divergent. Missing or unfamiliar outcomes are listed separately. With no
known divergence, any unknown makes a group incomplete. Only fully observed
agreement is marked consistent. These labels describe recorded metadata.

Use `action_summary` to count each distinct recorded ID once, including
singletons. Only complete agreement counts toward an outcome. Divergent
and incomplete groups list one reference run each. Runs without a usable
ID appear under `missing_id`. The raw run counts stay separate.

Take the group's reference run ID into `aas cases --same-action-as RUN --pages 3`.
This uses exact, case-sensitive action identity and accepts the usual outcome
and date filters. Keep the same window to inspect the group or use
`--before` to continue. The reference can live outside the window. A missing
reference or missing action ID stops the command. Repeated IDs alone cannot
establish that records represent the same transaction.

To check a restored case against its original without moving files, run

```sh
aas compare run-a run-a --root original --against-root restored \
  --require-present outcome --require-same outcome --json
```

Only the reference comes from `original`. The right side, including every
`--against` target in a batch, comes from `restored`. A missing target stays
unavailable even if the original store also contains that ID.

For several restored cases, match each ID to its own original in a single run.

```sh
aas compare --root original --against-root restored --pair run-a --pair run-b --require-same outcome --json
```

Use up to 25 distinct IDs. The report keeps each pair in request order and
continues past either missing side, returning exit 1 for an incomplete batch.
Only the requested fields gate differences. Omit positional IDs and `--against`
when pairing stores.

Use `--pair-page 25` in place of explicit pairs to compare the union of run
IDs in both stores, in descending ID order. Use `--before ID` with the
returned `next_cursor` to continue. Missing originals, missing copies,
unreadable cases and empty pages all exit 1. A page covers up to 25 IDs
and assumes the stores remain unchanged while paging.

For a controlled comparison, use
`aas compare base trial --allow-change domain --json`. A domain change
is permitted. Any additional difference fails and appears under
`unexpected_differences`. Repeat the option for additional permitted
fields. It works for pairs and batches and cannot be mixed with
`--require-same`. Use `--require-present` as well for mandatory values.

Two absent fields can be equal. Add `--require-present FIELD` for each scalar
that must be recorded on both sides. Missing, null and blank values fail,
while exit code zero counts as present. JSON groups omissions by side under
`missing_fields`. A changed value passes presence alone. Combine it with
`--require-same` to require a match as well. Presence supports the comparison
fields below except the structured `components`, `requested_settings` and `stages`.

For one reference and several candidates, run
`aas compare base --against trial-a --against trial-b --require-same exit_code --json`.
Each of up to 25 distinct targets is compared in order against one snapshot of the reference.
Missing cases stay in the results and cause exit 1. Inspect `comparisons` for each target's
`run_id`, classification, differences and errors.

For an ordinary pair, `aas compare base trial-a --require-same outcome --require-same components`
exits 1 for either named difference. This also works with multiple targets. Other differences
remain visible. JSON lists changed required fields in `required_differences`. An unavailable
comparison always fails. Supported fields are `requested_settings`,
`response_file_digest`, `policy_file_digest`, `domain`, `flow`, `stages`, `policy_id`, `action_id`, `outcome`,
`state`, `fault`, `prove_mode`, `review_verdict`, `review_id`, `evidence_digest`,
`exit_code` and `components`.
A metadata match does not verify the underlying evidence.

Run each command from the checkout. Examples use the default output root, `.out`. Append `--root PATH` to choose another store. Each successful command prints one JSON document. Supply the current `rev` from `show` or the previous successful update.

```sh
node bin/aas.mjs desk intake invoice-17 --actor anne --title "Review disputed invoice" --priority high
node bin/aas.mjs desk assign invoice-17 --actor anne --rev 1 --to mira
node bin/aas.mjs desk finding invoice-17 --actor mira --rev 2 --text "Reviewed the local receipt"
node bin/aas.mjs desk request invoice-17 --actor mira --rev 3 --text "Which receipt covers the second line?"
node bin/aas.mjs desk answer invoice-17 --actor mira --rev 4 --request 4 --text "Receipt 17B covers that line"
node bin/aas.mjs desk recommend invoice-17 --actor mira --rev 5 --outcome accept --reason "Both lines reconciled"
node bin/aas.mjs desk decide invoice-17 --actor tess --rev 6 --reason "Compared finding and answer with both receipts"
node bin/aas.mjs desk audit invoice-17
```

The request number is its event revision. The decision adopts the pending recommendation. A reviewer who disagrees uses `return` with a reason. The owner can later `reopen` a closed case with a reason. Returning or reopening requires a fresh finding before the next recommendation. Prior recommendations and decisions remain in `audit`. Run `node bin/aas.mjs desk help` for the complete command list.

## Workflow and acceptance evidence

| Capability | Operator action and acceptance condition |
| --- | --- |
| Intake | Create a named case with a title, priority and initial owner. Repeating its ID cannot replace history. |
| Evidence binding | Supply `--run RUN_ID` at intake. The binding covers the SHA-256 of the serialized exported bundle. The desk reads the existing manifest, report and stage artifacts without altering them. |
| Drift and correction | Run `drift` to see matching, changed, missing, unreadable or unbound evidence. Unavailable or changed bound evidence prevents recommendation and sign-off. Use `rebind --run RUN_ID --reason TEXT` in review to accept a fresh binding explicitly. |
| Work queue | Page by ascending case ID using `queue --after ID --limit N`; owner, priority and state filters apply to that scanned page. A damaged case appears under `unavailable`. Continue until `next_cursor` is null. |
| Handoff | The current owner transfers review with `assign`. A previous owner's attempt to update the case fails. |
| Findings | Record attributed observations required for the current review cycle. Findings from a previous cycle remain available. |
| Information requests | A numbered question stays open until its owner records an answer. Outstanding questions block recommendation and a second answer to the same question fails. |
| Recommendation and sign-off | The owner proposes accept or decline with a reason. A different operator label can adopt or return it. An attempt to sign one's own recommendation fails. |
| Reopening | Reopen with a reason, revisit evidence and enter a fresh finding. The audit retains the earlier disposition. |
| Revision conflict handling | Concurrent processes publishing at the same revision have one winner. After a stale or interrupted response, read the current state and audit before deciding whether to retry. |
| Audit | Inspect ordered events, operator labels, UTC timestamps, revision numbers, reasons, SHA-256 links and the current head. Reading validates each transition and hash link. |
| Recovery | Restore a backup into an unused case ID of the same name in a different store. All events, transitions, ID, revision count and head must validate before publication. |

The two desk suites in `npm test` cover a five-file legacy disputed run, drift, missing and unreadable evidence, concurrent CLI processes, filtered queue traversal, a completed decision across restarts, malformed or conflicting restores, review gates, corrective review and historical decisions.

## Backup and migration

```sh
node bin/aas.mjs desk backup invoice-17 > invoice-17.history.json
node bin/aas.mjs desk restore invoice-17 --file invoice-17.history.json --root recovered
node bin/aas.mjs desk audit invoice-17 --root recovered
```

Use a UTF-8 backup file. The example uses a shell that writes UTF-8 redirection. Compare the recovered revision and head with your independently retained values. Recovery validates journal structure and consistency. A person who controls the store can truncate history or rewrite it and recompute the hashes. Actor names are locally supplied labels. The OS account and access to the directory form the trust boundary. A second label alone cannot authenticate a second person.

Existing `.out/runs` directories and portable replay bundles keep their formats. Open a new case for an existing run using its ID. The first desk write creates `operator-desk/` under the chosen root. Back up the source run separately to preserve its original artifacts. Restoring only the journal preserves the decision history; `drift` reports missing until the bound run is present. A matching digest describes the exported JSON content, including its field order, and does not perform receipt verification. Use the existing `aas verify` workflow for receipts.

Use a local filesystem that supports hard links and atomic directory renames. Each case supports 256 events; a full case can still be read and backed up. Keep that limit in mind on long reviews. An interrupted process can leave hidden staging entries. Fresh processes ignore these entries and read published revisions only. The desk rejects symbolic links in the chosen store path. A trusted operator should control that directory and its parents during use.

### Checkpoint-based recovery in 2.1

After reviewing a case, create a small checkpoint and retain it in a separately controlled location. It records the case ID, revision and SHA-256 head. Restrict access to that copy. Anyone able to replace both the journal and the checkpoint can supply a new matching history.

```sh
node bin/aas.mjs desk checkpoint invoice-17 > trusted-invoice-17.json
node bin/aas.mjs desk backup invoice-17 > invoice-17.backup.json
node bin/aas.mjs desk check-backup invoice-17 --file invoice-17.backup.json --anchor trusted-invoice-17.json
node bin/aas.mjs desk restore invoice-17 --file invoice-17.backup.json --anchor trusted-invoice-17.json --root recovered
```

Both backup operations validate the complete candidate history. The comparison prints JSON and exits zero when eligible. An ineligible comparison exits one. A malformed input fails before a relationship can be reported. Anchored restore repeats the checks on the bytes it will install and requires an unused destination case ID.

| Reported relationship | Meaning | Restore decision |
| --- | --- | --- |
| `exact` | The validated case ends at the retained revision and hash. | Accepted. |
| `extension` | The retained hash occurs at its recorded revision, followed by further valid events. | Requires explicit `--allow-extension` for both comparison and restore. The later events have only internal consistency checks. |
| `shorter` | The candidate ends before the retained revision. The shorter history's ancestry is unknown. | Refused. |
| `divergent` | The candidate reaches the retained revision with a different hash. | Refused. |

A 2.0 backup remains readable. Using `restore` without an anchor continues to check its internal consistency. If a known checkpoint is unavailable, provenance and completeness remain a matter for operator review.

### Recover the confirmed portion of a damaged journal

```sh
node bin/aas.mjs desk diagnose invoice-17 --root damaged --anchor trusted-invoice-17.json
node bin/aas.mjs desk salvage invoice-17 --root damaged --anchor trusted-invoice-17.json --into recovered
node bin/aas.mjs desk audit invoice-17 --root recovered
```

Diagnosis reads and validates consecutive events up to the first gap, invalid event or journal limit. It prints the last verified prefix, the issue and its revision when applicable. A diagnostic completes successfully even when it reports damage; inspect `healthy` and `checkpoint_relation`. Deleting a complete suffix can leave a structurally healthy shorter journal, so a separately retained checkpoint matters. A checkpoint generated from the damaged store during diagnosis only describes what is currently readable.

Salvage copies exactly the prefix identified by the operator's checkpoint into an unused destination case under a disjoint output root. Neither output root may contain the other. Damage before the checkpoint prevents recovery at that revision. A later broken or unconfirmed suffix stays at the source. If a trustworthy earlier checkpoint exists, choose it explicitly to recover that earlier state. Copy the bound evidence separately and inspect `drift` in the recovered store. Concurrent operators should use `show` there to confirm the recovered state and revision before recording further decisions.

### Reconcile two histories in 2.2

Two teams can restore the same case and reach different conclusions. Both histories can pass a 2.1 extension check against the same retained checkpoint. Compare the backups together to locate their last shared event and inspect the subsequent findings, answers, recommendations and decisions.

```sh
node bin/aas.mjs desk reconcile invoice-17 --left office-a.json --right office-b.json --anchor trusted-invoice-17.json
```

The command validates both full journals and their relationship to the checkpoint before reporting a plan. The result identifies an identical history, a left or right continuation, or a fork. The `shared` revision can be later than the checkpoint. Each side includes its head hash, projected review state and complete events after the shared revision. `differences` names the projected fields that differ, including answered requests and findings. Different event histories can end in the same projected state, so read the suffixes even when that list is empty.

Only a fork needs a branch selection. The operator may defer by retaining the two backups for later review. To record a choice, replace `PLAN` with the comparison's plan digest and `HEAD` with the exact head of the branch to preserve for continued work. Swapping the input file order yields the same plan. Replacing either branch or changing the checkpoint requires a fresh comparison.

```sh
node bin/aas.mjs desk choose invoice-17 --left office-a.json --right office-b.json --anchor trusted-invoice-17.json --expect PLAN --keep HEAD --actor mira --reason "Original receipt matches the finding on this branch" --out invoice-17.choice.json
```

The output file must be new and its parent directory must exist. Keep it outside journal and evidence directories. Concurrent writers to the same file have one winner. The packet contains both original event arrays, the checkpoint identity, the selected head, actor label, time and reason. Retain the printed receipt digest independently from the packet, along with the original checkpoint. Separate filenames can contain separate operator choices; explicitly select the intended receipt during handoff.

```sh
node bin/aas.mjs desk inspect-choice invoice-17 --file invoice-17.choice.json --anchor trusted-invoice-17.json --receipt RECEIPT
node bin/aas.mjs desk recover-choice invoice-17 --file invoice-17.choice.json --anchor trusted-invoice-17.json --receipt RECEIPT --root recovered
node bin/aas.mjs desk audit invoice-17 --root recovered
```

Replace `RECEIPT` with the independently held digest from the decision. Inspection and recovery replay both journals, check the common checkpoint, bind the plan to both heads and verify the retained receipt. Recovery requires an unused destination case ID. It reproduces the selected journal exactly, including its original decisions. The alternate journal and operator rationale stay in the portable packet. Retain that packet for later review. Source run artifacts still require separate backup. Operator labels and unsigned receipts rely on the same local trust boundary as the 2.1 desk.

### Trace and attest continued work in 2.3

A choice receipt identifies a historical selection. The team receiving a working directory still needs to establish which branch continued there. Two operators can reopen opposing closed cases and arrive at the same revision count with different histories.

```sh
node bin/aas.mjs desk trace-choice invoice-17 --root working --file invoice-17.choice.json --anchor trusted-invoice-17.json --receipt RECEIPT
```

Use the independently retained receipt in place of `RECEIPT`. Trace validates the packet, replays the working journal, and compares event hashes in revision order with **both** archived histories. The report gives the working head, its owner and disposition, both archived heads, the number of matching revisions on each side, and any matching handoff record. The `eligible` field and exit code describe lineage. An eligible trace exits zero, including when the case has already been attested or is full. Other classifiable histories exit one. Missing, corrupt and unverifiable inputs fail without creating a case.

| Relationship | Meaning |
| --- | --- |
| `selected`, `selected-extension` | All selected events agree. The working journal ends at that tip or includes later events. |
| `alternate`, `alternate-extension` | All alternate events agree, with or without later events. |
| `shared-prefix` | All working events belong to the prefix shared by both archives. |
| `selected-prefix`, `alternate-prefix` | The working journal follows only that side beyond the split and stops before its recorded tip. |
| `divergent` | The journal leaves both paths before reaching either archived tip. |

For a handoff, read the reported decision and observed head. If a 2.2 reader will need this state, save a backup **before attesting**. Replace `HEAD` with the working head from this trace. The current owner supplies their local actor label.

```sh
node bin/aas.mjs desk backup invoice-17 --root working > invoice-17.pre-attestation.json
node bin/aas.mjs desk attest-choice invoice-17 --root working --file invoice-17.choice.json --anchor trusted-invoice-17.json --receipt RECEIPT --expect-head HEAD --actor mira
node bin/aas.mjs desk audit invoice-17 --root working
```

The attestation names the observed head, both branch heads, the checkpoint and fork point, the choice receipt, the original chooser and reason, and any alternate final disposition with its actor and reason. The case's original review state and disposition stay intact. The journal only accepts an owner attestation for the selected lineage and records each receipt once. If the tip changes after inspection, trace again. Concurrent writers compete for one revision. After a lost response, inspect `attested_rev` before retrying. The 256-event case limit and portable backup byte limit still apply.

A standalone restored journal carries the operator's recorded assertions. Supplying the independently retained packet, checkpoint and receipt to `trace-choice` checks those assertions against the packet. This workflow validates the working directory named by `--root`; it cannot discover later changes in other copies. Operator labels rely on local filesystem access. A person who can replace both trusted pins and the journals controls the evidence.

#### Compatibility and reproduction

2.3 reads the 2.0–2.2 journal and packet formats. Trace is read-only. A case first acquires the new event format when its owner successfully attests. Backups of attested cases use `operator-history/v2`, and choices containing any such journal use `operator-choice/v2`. Histories and choices without attestations continue to use v1. Keep attested stores on 2.3 or later. A 2.2 CLI rejects an attested case on replay and cannot restore the v2 envelope. To supply a 2.2 reader, restore the saved **v1 pre-attestation backup** under an unused case ID of the same name in a separate output root. That copy ends before the new provenance record. A retained 2.2 choice packet can also recover its archived selected tip; that tip may predate later local work.

Run `node --test test/desk-continuity.test.mjs test/desk.test.mjs` from this checkout to reproduce the continuity and limit checks. The independent test computes SHA-256 hashes from numbered event files and the choice packet, stops both branch continuations at the same revision and checks that only the selected lineage can be attested. It also exercises a changed working head, simultaneous writers, and recovery in a fresh process. The desk suite covers a full 256-event case, an inconsistent imported provenance claim, and a later choice packet containing a previous attestation.

### Transfer a verifiable case in 2.4

A journal backup carries the case's recorded attestations. A colleague who needs to verify those assertions also needs the original choice packets, including any earlier choices recorded in a dissenting branch. The handoff archive carries those packets and the working journal as one file. Keep the final working checkpoint separately under the recipient's control.

1. Review the working case. Retain its final checkpoint and deliver that checkpoint through a separately trusted process. A checkpoint arriving solely from inside the archive cannot establish which revision the recipient expected.
2. Collect the original choice packets in a directory, naming each file by the receipt printed by `desk choose` followed by `.json`. Keep the complete packet with both journals. The directory may contain evidence for other cases; packing reads only the referenced receipts.
3. Pack the exact checked revision, then transfer the archive. A different root, later edit or earlier history fails if its case ID, revision or head differs from the retained checkpoint.

```sh
node bin/aas.mjs desk checkpoint invoice-17 --root working > trusted-final.json
node bin/aas.mjs desk pack-handoff invoice-17 --root working --checkpoint trusted-final.json --evidence saved-packets --out invoice-17.handoff.json
node bin/aas.mjs desk check-handoff invoice-17 --file invoice-17.handoff.json --checkpoint trusted-final.json
node bin/aas.mjs desk restore-handoff invoice-17 --file invoice-17.handoff.json --checkpoint trusted-final.json --into received-store
node bin/aas.mjs desk audit invoice-17 --root received-store
```

Inspection is read-only. Its JSON report lists the case ID, revision, head and sorted receipts. Every referenced packet is replayed, including both original branch journals. The verifier follows attestations in either branch, checks the referenced packet and compares the recorded attribution, rationale and alternate decision against it. A missing, substituted, unreferenced or inconsistent packet fails verification. The limits are 64 distinct packets and 16 MiB for the archive. The existing working-history and individual choice-packet limits still apply. A case with no attestations has an empty receipt list.

Restore repeats verification and stages the journal, packets and derived checkpoints before publishing one fresh directory. The destination must be absent and its parent must already exist. Concurrent restores to that destination have one winner. Place both archive and destination outside existing journals and evidence directories on a trusted local filesystem. After recovery, replace `RECEIPT` below with the original receipt of an attestation in the working journal.

```sh
node bin/aas.mjs desk trace-choice invoice-17 --root received-store --file received-store/handoff-evidence/RECEIPT.json --anchor received-store/handoff-evidence/RECEIPT.checkpoint.json --receipt RECEIPT
```

The archive's checkpoint chain authenticates the recovered packet references relative to the separately trusted final tip. Derived checkpoint files enable the ordinary packet inspection commands. A nested choice occurring only on an alternate branch can be inspected using `desk inspect-choice`; the working case need not descend from that nested choice. Packing a restored case defaults to its `handoff-evidence/` directory. Capture a fresh final checkpoint after further work.

The default v1 handoff covers decision journals and their choice evidence. For a separate saved run, use the run-inclusive mode below or transfer that run separately and inspect `drift`. The handoff does not authenticate human identities, substantiate the underlying claim, or establish whether another copy advanced after the checkpoint. Restored journals retain the same 2.3 formats. The archive commands require 2.4.

Run `node --test test/desk-handoff.test.mjs test/desk.test.mjs` for the handoff journeys and boundary checks.

### Resume a run-bound review after transfer in 2.5

A journal-and-choice handoff can pass every 2.4 check while the clean recipient lacks the original saved run. In that situation `desk drift` reports `missing`, and the normal recommendation gate refuses the case. To transfer bound run contents, opt in at the sender. The ordinary 2.4 packing command continues to produce the same v1 archive.

```sh
node bin/aas.mjs desk checkpoint invoice-17 --root working > trusted-final.json
node bin/aas.mjs desk pack-handoff invoice-17 --root working --checkpoint trusted-final.json --include-runs --out invoice-17.with-runs.json
node bin/aas.mjs desk check-handoff invoice-17 --file invoice-17.with-runs.json --checkpoint trusted-final.json --require-runs
node bin/aas.mjs desk restore-handoff invoice-17 --file invoice-17.with-runs.json --checkpoint trusted-final.json --require-runs --into received-store
node bin/aas.mjs desk drift invoice-17 --root received-store
```

Retain the final checkpoint independently. The run-inclusive v2 archive binds each source to the run ID and SHA-256 recorded at intake or rebind. It follows every verified choice journal, including dissenting branches and superseded bindings. The sender's **active** saved run must be available in its native store and export to the recorded digest. A saved historical copy cannot conceal a missing or changed active source. For a superseded version that the native store can no longer export, supply the exact earlier export as `<sha256>.json` in `--run-bundles DIRECTORY`. The default snapshot directory is `handoff-runs/` under the working root. Capture such exports before replacing an earlier run.

The receiver checks each manifest, report and referenced stage record against the digest. Extra or missing sources fail the handoff. Active files must have distinct, portable names. Recovery stages a fresh store, writes the active version under `runs/<run-id>/`, and re-exports it before publishing. All versions, including superseded content sharing the same run ID, are available as portable JSON at `handoff-runs/<sha256>.json`. These stored snapshots allow onward packing with the same independent checkpoint. A historical version is never installed over the active one.

The report's `run_evidence.current` identifies the installed active binding, if one exists. `versions` lists each covered run ID and digest. For an unbound case, complete coverage can have an empty list. `--require-runs` refuses a v1 archive for recipients who need the run-inclusive guarantee. Without it, 2.5 accepts both archive versions and still fully validates any v2 package. The existing 16 MiB archive limit applies to the whole transfer; it supports up to 64 distinct bound run versions in addition to the existing choice-packet limit. Each run must fit the ordinary saved-run export limit of 1 MiB.

The digest covers the serialized exported JSON, including field order. File whitespace may change on reconstruction. Packing reads only referenced saved JSON documents and leaves sibling files, unrelated runs and third-party instructions untouched. It does not verify receipts, rerun a stage, or establish source truth. Recipients should retain the checkpoint and independently inspect the evidence when judging a case.

Run `node --test test/desk-run-handoff.test.mjs test/desk.test.mjs` to reproduce the differing-version, dissenting-source, clean-restoration and refusal checks.

### Review an evidence correction in 2.6

A changed report or stage artifact can keep the same run ID. After `drift` reports a change, the owner can inspect the proposed correction and record a reason for accepting it. This requires a bound case in review and space for another journal event. A returned or reopened case can use the same workflow.

```sh
node bin/aas.mjs desk review-rebind invoice-17 --root received-store --run RUN_ID
node bin/aas.mjs desk apply-rebind invoice-17 --root received-store --run RUN_ID --expect PLAN --actor mira --reason "Corrected the quantity on the second line"
node bin/aas.mjs desk drift invoice-17 --root received-store
```

Replace `RUN_ID` with the proposed saved run, which may have the original ID or a different one. Review reads its native manifest, report and stage files. For the previous version, a run-inclusive restored store already has the digest-named export in `handoff-runs`. If that file is absent, review can use the original native run when it still matches. To supply a separately retained original export, pass `--baseline ORIGINAL_EXPORT` to both commands. Its run ID and digest must match the journal. If the original bytes have been lost, the two hashes alone cannot reconstruct the changes.

Read the complete `changes` list before copying the `plan` into `--expect`. Each path is a JSON Pointer into the exported bundle, starting with `/manifest`, `/report` or `/stages`. Additions and removals show their full subtrees. Replacements show both values. Array indices are positional. A `key-order` row shows the old and new key sequence when property placement changes beyond ordinary removals and appends. Member order affects the existing export digest. Whitespace in the original files does not. A review can report up to 256 rows and 256 KiB of compact JSON. Comparison refuses changes that require descending through containers at 64 levels. An over-limit comparison fails without issuing a partial plan.

Apply repeats the comparison. A different case head, changed source, unavailable original or different proposal requires a fresh review. Only the current owner can apply. Concurrent updates compete for the same journal revision. On success `audit` records the owner, corrected run ID, digest and reason as an ordinary rebind. A new finding is required before the next recommendation. The final drift check compares the working files again, since other processes can edit evidence after it is read.

A 2.5 reader can audit, back up, transfer or continue the corrected case. Keep the original export if a later transfer needs both versions. Existing direct `rebind` remains available for attaching an initial source or accepting current evidence without a comparison. The journal records the resulting binding and does not distinguish which command made it. Operators who need a record of the exact comparison can retain the JSON preview with the case checkpoint. Actor labels and plan hashes rely on local filesystem trust.

Run `node --test test/desk-rebind-review.test.mjs test/desk.test.mjs` to exercise the correction workflow.

### Return a recommendation with required changes in 2.7

Use `request-changes` when the owner needs to answer specific questions before resubmitting a recommendation. An operator other than the current owner supplies a reason and one to eight distinct items of up to 160 UTF-16 code units each. The complete list and the recommendation under review are recorded together in one journal revision. The existing `return` command remains available for a narrative return.

For a case whose owner Anne proposed acceptance at revision 3, Mira can return it with two requirements. Replace the revisions in the example if other operators have updated the case.

```sh
node bin/aas.mjs desk request-changes invoice-17 --actor mira --rev 3 --reason "The amounts are still disputed" --item "Identify the duplicate line" --item "Give both receipt identifiers"
node bin/aas.mjs desk changes invoice-17
node bin/aas.mjs desk address-change invoice-17 --actor anne --rev 4 --return 4 --item 1 --text "Line 3 repeats line 2"
node bin/aas.mjs desk address-change invoice-17 --actor anne --rev 5 --return 4 --item 2 --text "The receipts are 17A and 17B"
node bin/aas.mjs desk finding invoice-17 --actor anne --rev 6 --text "Both receipts describe one delivery"
node bin/aas.mjs desk recommend invoice-17 --actor anne --rev 7 --outcome decline --reason "Line 3 duplicates the charge"
node bin/aas.mjs desk decide invoice-17 --actor mira --rev 8 --reason "Compared the two receipts and the revised finding"
```

`--return` identifies the revision that opened the itemized review. `--item` identifies an item starting at 1 within that return. `changes` shows the original recommendation, reviewer label and reason for each round, each answer and its author, and the outstanding item count. The queue reports `open_change_items` for cases that have used the workflow. For an outdated revision or lost response, read the worklist before retrying. Each item accepts one answer. The reviewer can open another round if an answer is inadequate. The desk records what operators said and leaves assessment of those answers to the reviewer.

Changing owners or rebinding evidence preserves outstanding and answered items. A new recommendation requires all answers, a fresh finding for the current review cycle, resolved ordinary information requests and eligible evidence. A different operator label must still sign off. Labels rely on local access to the store. Before accepting an itemized return, the desk checks that its 256-event budget can fit its answers, a finding, a recommendation and a decision. Additional work can consume that space. The journal also enforces an 8 KiB maximum per new event.

The same read-only command reports both narrative and itemized objections in `returns`, in journal order. Each entry identifies the reviewer's reason and the revision that raised it. Read `status` to see who has acted since then.

| Status | Recorded evidence |
| --- | --- |
| `awaiting-resubmission` | The owner has yet to submit a new recommendation after this return. |
| `awaiting-case-decision` | `resubmitted_rev` identifies the next recommendation. A case decision is still pending for this review cycle. |
| `closed-with-case` | `decision` identifies the revision and actor who closed this case cycle. A later reopen preserves that record. |

`open_items` counts unanswered numbered items. It can be zero while a narrative return still needs a response or a resubmission still needs sign-off. A closing decision records case-level judgment. The journal has no separate reviewer-acceptance event for an individual item.

#### Read an itemized case after transfer or downgrade

A 2.7 reader can use existing journals, backups, choices and handoffs. On the first itemized return, the working journal gains an event that 2.6 cannot replay. Backups of such histories use `operator-history/v3`. Choices use `operator-choice/v3` if either branch carries an itemized event. Handoffs preserve these nested formats. Receiving operators need 2.7 for itemized cases, including partially answered rounds. Restore in a fresh output directory and use `desk changes` there to pick up the unanswered items.

If a 2.6 operator will need a copy, save a backup and a checkpoint **before the first itemized return**. Restore that backup with its checkpoint into a separate 2.6 output root. To retain run evidence with it, save a run-inclusive 2.6 handoff at that same checkpoint. The earlier copy ends at the recorded revision. Ordinary narrative returns and cases with no itemized events retain their prior formats.

Run `node --test test/desk-change-requests.test.mjs test/desk.test.mjs` to reproduce the independent journal checks and review-cycle boundaries.

### Choose a reviewer who has never owned the case in 2.8

By default a pending recommendation can be reviewed by an operator label different from its current owner. A former owner might have supplied the finding behind the recommendation. When that role overlap matters, the current owner can opt the case into stricter review, either during review or while its recommendation is pending.

```sh
node bin/aas.mjs desk require-independent-review invoice-17 --actor mira --rev 4 --reason "This case requires a reviewer who has never owned it"
node bin/aas.mjs desk reviewer-check invoice-17 --actor anne
node bin/aas.mjs desk reviewer-check invoice-17 --actor tess
node bin/aas.mjs desk decide invoice-17 --actor tess --rev 5 --reason "Checked the corrected receipt and the recommendation"
```

Read the current revision with `show` before issuing a write. The policy takes effect at its recorded revision. Ownership at intake and every assignment on this working journal counts, including assignments before activation and assignments during which the owner recorded no findings. Every subsequent `decide`, `return` and `request-changes` checks the proposed reviewer. Reopening, transferring ownership and restoring the same history preserve the rule. A reviewer who has only reviewed the case remains eligible by role. An earlier decision stays valid if that reviewer later becomes an owner.

`reviewer-check` is read-only and works on both policies. An ownership interval includes the revisions at which that label held the case after each event. The contribution list identifies its findings, requests, answers, rebindings, recommendations and itemized answers by revision. Use `audit` to read their content. The report includes the policy activation, observed head, current evidence status and two separate results.

- `role_eligible` reports whether the label passes the applicable ownership rule. A former owner can pass on a default-policy case.
- `eligible` reports readiness to sign off at the observed head. It also requires a pending recommendation, available journal capacity and matching or unbound evidence. A classified refusal prints the JSON report and exits one. Returns for corrections can still be appropriate when evidence has drifted. The decision command checks the current revision, actor and evidence again and requires a valid reason.

The policy follows the selected working journal. Fork comparison reports protected branches’ excluded owners, including when two branches end with the same current owner. Separately retained branches can have different ownership histories and policies. Local operator labels depend on filesystem access and cannot establish a person’s identity, aliases or work outside this journal. There is no command to remove the rule from a protected history. Activation requires enough journal slots to reach sign-off from the current review state, including outstanding answers and any required finding. Later evidence changes or extra work can consume more slots.

#### Read a protected case after transfer or downgrade

2.8 reads older cases with their existing policy. The first policy activation adds an event that requires 2.8. Backups of protected histories use `operator-history/v4`, and choices use `operator-choice/v4` if either branch is protected. Handoff restores the selected history and checks the saved packets it carries, so use 2.8 to receive a handoff containing such evidence.

For an operator who still uses 2.7, retain a backup and separately held checkpoint **before activation** and restore that earlier pair into a separate store. Preserve a run-inclusive handoff at the same checkpoint when the recipient also needs bound evidence. The earlier state ends before the policy took effect. Unprotected cases keep their earlier formats.

Run `node --test test/desk-independent-review.test.mjs test/desk.test.mjs` to exercise the role and migration boundaries.

### Staff a review shift in 2.9

Two pending cases can each have an eligible reviewer while competing for the same person's last slot. For example, Anne can review either invoice, and Bea can review only the first because she previously owned the second. With one slot each, assigning the first invoice to Bea preserves Anne's slot for the second.

Save a UTF-8 roster file such as `shift.json`. Each capacity is the number of distinct recommendations that operator can review during this shift.

```json
{"reviewers":[{"actor":"anne","capacity":1},{"actor":"bea","capacity":1}]}
```

```sh
node bin/aas.mjs desk plan-reviews --root cases --roster shift.json
node bin/aas.mjs desk plan-reviews --root cases --roster shift.json --expect PLAN
```

The first command reads the local store and returns the proposed reviewer and observed revision for each pending recommendation. The roster accepts 1–16 distinct portable labels with integer capacities of 1–16. The planner can scan a store containing up to 128 recognized case IDs, including closed and in-review cases. A larger store fails before any partial result is issued.

A case is eligible only if its evidence, journal capacity and reviewer role pass the sign-off checks. The planner first maximizes the number of covered cases. Among sets of that size, it prefers inclusion of cases in high, normal and low priority order, then by ascending case ID. Changing the order of reviewers in the roster file leaves the plan unchanged. The `reason` field distinguishes exhausted eligible capacity, no eligible reviewer, evidence problems and a full journal. `reviewer-check` can explain an individual role conflict.

A readable but blocked case still participates in a complete assessment. If a journal cannot be read, its ID appears in `unavailable`; the assignments for known cases are provisional, `complete` is false and `plan` is null. Repair or recover the journal and plan again for complete coverage. A missing or empty local store yields an empty plan.

Replace `PLAN` with the digest from the complete first result. The second command reruns the scan and fails if the roster, recognized case IDs, observed heads or pending evidence observations have changed. Each read observes local files at that time. Other processes may update a case during or after the scan. The planner writes no cases and reserves no reviewers. Before recording an individual decision, the reviewer should examine the evidence and use the ordinary `decide` command with the observed revision and their own reason. That command enforces the current case gates.

The planner uses the existing journal and evidence formats. A clean store restored using backups or handoffs can be planned locally. A 2.8 reader can continue its existing cases after planning. To reproduce the staffing comparisons, run `node --test test/desk-review-shift.test.mjs test/desk.test.mjs`.
