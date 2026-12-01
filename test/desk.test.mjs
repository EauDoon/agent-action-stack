import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digest, makeEvent, replay } from "../bin/desk-journal.mjs";
import { planReviewShift } from "../bin/desk-review-shift.mjs";
import { referencedRuns, runDocuments } from "../bin/desk-run-handoff.mjs";
import { runDesk } from "../bin/operator-desk.mjs";
import { runDemo } from "../bin/aas.mjs";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "aas-desk-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = (...args) => runDesk(args, root);
  return { root, cli };
}
const intake = ["intake", "alpha", "--actor", "anne", "--title", "Review refund"];
const change = (verb, rev, ...args) => [verb, "alpha", "--actor", "anne", "--rev", String(rev), ...args];
const refused = (root, id) => runDemo([], { paths: { outputRoot: root }, runId: id,
  componentResolver: () => [], runDecideFn: async () => ({ ok: false, raw: { passed: false }, status: 0 }) });

test("return for corrections and rebind both require fresh findings before another recommendation", async t => {
  const { root, cli } = setup(t);
  await refused(root, "first");
  await refused(root, "second");
  cli(...intake, "--run", "first");
  cli(...change("finding", 1, "--text", "Investigate line item"));
  cli(...change("recommend", 2, "--outcome", "decline", "--reason", "Refused"));
  assert.throws(() => cli(...change("return", 3, "--reason", "Recheck")), /second named/);
  cli("return", "alpha", "--actor", "mira", "--rev", "3", "--reason", "Recheck the record");
  assert.throws(() => cli(...change("recommend", 4, "--outcome", "accept", "--reason", "Rechecked")), /finding/);
  cli(...change("finding", 4, "--text", "New file identified"));
  assert.throws(() => cli(...change("rebind", 5, "--run", "first", "--reason", "No change")), /unchanged/);
  cli(...change("rebind", 5, "--run", "second", "--reason", "Corrected case reference"));
  assert.throws(() => cli(...change("recommend", 6, "--outcome", "accept", "--reason", "Rechecked")), /finding/);
  assert.equal(cli("show", "alpha").source.run, "second");
  assert.equal(cli("audit", "alpha").events[0].data.source.run, "first");
});

test("queue includes corrupt cases as unavailable and pages past a filtered result", t => {
  const { root, cli } = setup(t);
  assert.deepEqual(cli("queue").cases, []);
  assert.deepEqual(readdirSync(root), []);
  cli(...intake);
  cli("intake", "gamma", "--actor", "mira", "--title", "Triage", "--priority", "high");
  mkdirSync(join(root, "operator-desk", "beta"));
  const first = cli("queue", "--owner", "mira", "--limit", "2");
  assert.equal(first.scanned, 2);
  assert.deepEqual(first.cases, []);
  assert.deepEqual(first.unavailable, ["beta"]);
  assert.equal(first.next_cursor, "beta");
  const next = cli("queue", "--owner", "mira", "--after", first.next_cursor);
  assert.deepEqual(next.cases.map(item => item.id), ["gamma"]);
  assert.equal(next.next_cursor, null);
});

test("restore rejects rehashed illegal transitions, unrecognized verbs and extra payloads", t => {
  const { root, cli } = setup(t);
  cli(...intake);
  const original = cli("backup", "alpha");
  const elsewhere = join(root, "restore-root"), path = join(root, "history.json");
  for (const [verb, data] of [["decide", {reason: "no recommendation"}], [["finding"], {text: "nested verb"}],
    ["finding", {text: "observation", shell: "do something"}]]) {
    const event = makeEvent("alpha", original.events, verb, "anne", data);
    writeFileSync(path, JSON.stringify({ ...original, rev: 2, head: event.hash, events: [...original.events, event] }));
    assert.throws(() => runDesk(["restore", "alpha", "--file", path], elsewhere));
  }
  assert.deepEqual(runDesk(["queue"], elsewhere).cases, []);
});

test("unreadable and missing bindings prevent disposition and preserve the review", async t => {
  const { root, cli } = setup(t);
  await refused(root, "saved");
  cli(...intake, "--run", "saved");
  cli(...change("finding", 1, "--text", "Reviewed saved bundle"));
  const report = join(root, "runs", "saved", "report.json");
  writeFileSync(report, "bad-json");
  assert.equal(cli("drift", "alpha").status, "unreadable");
  assert.throws(() => cli(...change("recommend", 2, "--outcome", "decline", "--reason", "Invalid evidence")), /unreadable/);
  rmSync(report);
  assert.equal(cli("drift", "alpha").status, "missing");
  assert.equal(cli("show", "alpha").rev, 2);
});

test("blank findings, path aliases, prohibited controls, flags and stale revisions have no effect", t => {
  const { cli } = setup(t);
  cli(...intake);
  for (const args of [change("finding", 1, "--text", "   "), change("finding", 1, "--text", "a\u202Eb"),
    change("finding", 2, "--text", "stale"), [...intake, "--unknown", "x"], ["show", "../alpha"], ["audit", "con"]]) {
    assert.throws(() => cli(...args));
  }
  assert.equal(cli("show", "alpha").rev, 1);
});

test("replay verifies identity and every event after a JSON round trip", t => {
  const { cli } = setup(t);
  cli(...intake);
  const { events } = cli("audit", "alpha");
  assert.equal(replay("alpha", JSON.parse(JSON.stringify(events))).rev, 1);
  assert.throws(() => replay("beta", events));
  const event = { ...events[0], previous: digest("bogus") };
  assert.throws(() => replay("alpha", [event]));
});

test("information requests block sign-off until answered once; reopened cases preserve prior dispositions", t => {
  const { cli } = setup(t);
  cli(...intake);
  cli(...change("request", 1, "--text", "Which receipt was reviewed?"));
  cli(...change("finding", 2, "--text", "Operator inspected attachments"));
  assert.throws(() => cli(...change("recommend", 3, "--outcome", "accept", "--reason", "Reviewed")), /requests/);
  assert.throws(() => cli(...change("answer", 3, "--request", "3", "--text", "Incorrect reference")), /Open information/);
  cli(...change("answer", 3, "--request", "2", "--text", "Receipt 17"));
  assert.throws(() => cli(...change("answer", 4, "--request", "2", "--text", "Duplicate answer")), /Open information/);
  cli(...change("recommend", 4, "--outcome", "accept", "--reason", "Consistent receipt"));
  const closed = cli("decide", "alpha", "--actor", "mira", "--rev", "5", "--reason", "Reviewed recommendation");
  assert.equal(closed.decision.outcome, "accept");
  const reopened = cli(...change("reopen", 6, "--reason", "New evidence arrived"));
  assert.equal(reopened.state, "review");
  assert.equal(reopened.decision, null);
  assert.equal(reopened.requests[0].answer.text, "Receipt 17");
  assert.throws(() => cli(...change("recommend", 7, "--outcome", "decline", "--reason", "Reopened")), /finding/);
  const history = cli("audit", "alpha");
  assert.deepEqual(history.events.slice(-2).map(event => event.verb), ["decide", "reopen"]);
});

test("journal and backup symlinks cannot redirect reads or writes", async t => {
  const { root, cli } = setup(t);
  const { symlinkSync } = await import("node:fs");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  try { symlinkSync(elsewhere, join(root, "operator-desk"), "dir"); }
  catch (error) {
    if (process.platform === "win32" && error.code === "EPERM") return t.skip("Symlink creation requires a Windows privilege");
    throw error;
  }
  assert.throws(() => cli(...intake), /real directories/);
  assert.deepEqual(readdirSync(elsewhere), []);
  rmSync(join(root, "operator-desk"));
  cli(...intake);
  const file = join(root, "backup.json"), alias = join(root, "alias.json");
  writeFileSync(file, JSON.stringify(cli("backup", "alpha")));
  symlinkSync(file, alias, "file");
  assert.throws(() => runDesk(["restore", "alpha", "--file", alias], elsewhere), /symbolic links/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("diagnose distinguishes structural integrity, unexpected entries and an independently retained later tip", t => {
  const { root, cli } = setup(t);
  cli(...intake);
  cli(...change("finding", 1, "--text", "Observed both receipts"));
  const anchor = join(root, "detached.json");
  writeFileSync(anchor, JSON.stringify(cli("checkpoint", "alpha")));
  const dir = join(root, "operator-desk", "alpha");
  writeFileSync(join(dir, "unrelated.txt"), "unrelated");
  const unexpected = cli("diagnose", "alpha", "--anchor", anchor);
  assert.equal(unexpected.healthy, false);
  assert.deepEqual(unexpected.issue, { code: "unexpected-entry", revision: null });
  assert.equal(unexpected.prefix.rev, 2);
  assert.equal(unexpected.checkpoint_relation, "exact");
  rmSync(join(dir, "unrelated.txt"));
  rmSync(join(dir, "002.json"));
  const shorter = cli("diagnose", "alpha", "--anchor", anchor);
  assert.equal(shorter.healthy, true);
  assert.equal(shorter.prefix.rev, 1);
  assert.equal(shorter.checkpoint_relation, "shorter");
});

test("a fork of open reviews surfaces conflicting findings and answers to already closed questions", t => {
  const { root, cli } = setup(t);
  cli(...intake);
  cli(...change("request", 1, "--text", "Which receipt?"));
  const save = (name, document) => {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(document));
    return path;
  };
  const anchor = save("checkpoint.json", cli("checkpoint", "alpha"));
  const common = save("common.json", cli("backup", "alpha"));
  const other = (...args) => runDesk(args, join(root, "copy"));
  other("restore", "alpha", "--file", common, "--anchor", anchor);
  for (const [operate, text] of [[cli, "Receipt matches"], [other, "Receipt conflicts"]]) {
    operate(...change("finding", 2, "--text", text));
    operate(...change("answer", 3, "--request", "2", "--text", text));
  }
  const left = save("left.json", cli("backup", "alpha")), right = save("right.json", other("backup", "alpha"));
  const inputs = ["--anchor", anchor, "--left", left, "--right", right];
  const comparison = cli("reconcile", "alpha", ...inputs);
  assert.equal(comparison.relation, "forked");
  assert.deepEqual(comparison.differences, ["findings", "requests"]);
  assert.deepEqual(comparison.left.open_requests, []);
  assert.equal(comparison.right.open_requests.length, 0);
  assert.equal(comparison.left.findings_count, 1);
  for (const directory of ["operator-desk", "runs"]) {
    assert.throws(() => cli("choose", "alpha", ...inputs, "--expect", comparison.plan, "--keep", comparison.left.head,
      "--actor", "mira", "--reason", "Read both branches", "--out", join(root, directory, "alpha", "005.json")),
    /outside the desk journal/);
  }
  assert.equal(cli("show", "alpha").rev, 4);
});

test("attestation at the journal limit refuses cleanly, and replay binds provenance to actual prior events", t => {
  const { root, cli } = setup(t);
  const save = (name, doc) => {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(doc));
    return path;
  };
  cli(...intake);
  const anchor = save("pin.json", cli("checkpoint", "alpha"));
  const start = save("start.json", cli("backup", "alpha"));
  const other = (...args) => runDesk(args, join(root, "alternative"));
  other("restore", "alpha", "--file", start);
  cli(...change("finding", 1, "--text", "Original receipt matches"));
  other(...change("finding", 1, "--text", "Original receipt differs"));
  const leftBackup = cli("backup", "alpha");
  const left = save("left.json", leftBackup);
  const right = save("right.json", other("backup", "alpha"));
  const pair = ["--left", left, "--right", right, "--anchor", anchor];
  const plan = cli("reconcile", "alpha", ...pair);
  const path = join(root, "packet.json");
  const { receipt } = cli("choose", "alpha", ...pair, "--expect", plan.plan, "--keep", leftBackup.head,
    "--actor", "mira", "--reason", "Original receipt inspected", "--out", path);
  const pins = ["--file", path, "--receipt", receipt, "--anchor", anchor];
  const historical = leftBackup.events.slice();
  while (historical.length < 256) historical.push(makeEvent("alpha", historical, "finding", "anne", { text: "Further observation" }));
  const fullHead = historical.at(-1).hash;
  const fullFile = save("full.json", { ...leftBackup, events: historical, rev: historical.length, head: fullHead });
  const capped = (...args) => runDesk(args, join(root, "full"));
  capped("restore", "alpha", "--file", fullFile);
  assert.equal(capped("trace-choice", "alpha", ...pins).relation, "selected-extension");
  assert.throws(() => capped("attest-choice", "alpha", ...pins, "--expect-head", fullHead, "--actor", "anne"), /256 events/);
  assert.deepEqual(capped("audit", "alpha").events, historical);
  cli("attest-choice", "alpha", ...pins, "--expect-head", leftBackup.head, "--actor", "anne");
  const attested = cli("backup", "alpha");
  assert.equal(attested.schema, "agent-action-stack.operator-history/v2");
  assert.equal(leftBackup.schema, "agent-action-stack.operator-history/v1");
  const marker = attested.events.at(-1);
  const claimedOther = makeEvent("alpha", leftBackup.events, marker.verb, marker.actor,
    { ...marker.data, selected: marker.data.alternate });
  assert.throws(() => replay("alpha", [...leftBackup.events, claimedOther]), /prior journal/);
  const changedReason = makeEvent("alpha", leftBackup.events, marker.verb, marker.actor,
    { ...marker.data, choice_reason: "Different importer assertion" });
  const conflictFile = save("consistent-but-unverified.json", { ...attested, head: changedReason.hash, events: [...leftBackup.events, changedReason] });
  const conflict = (...args) => runDesk(args, join(root, "conflict"));
  conflict("restore", "alpha", "--file", conflictFile);
  assert.throws(() => conflict("trace-choice", "alpha", ...pins), /conflicts with the independently pinned choice/);

  // A later fork can itself include prior attestations, and each level remains replayable.
  const newer = save("newer.json", attested);
  const laterPair = ["--left", newer, "--right", right, "--anchor", anchor];
  const laterPlan = cli("reconcile", "alpha", ...laterPair);
  const newerPacket = join(root, "new-choice.json");
  const laterChoice = cli("choose", "alpha", ...laterPair, "--expect", laterPlan.plan, "--keep", attested.head,
    "--actor", "mira", "--reason", "Rechecked the continued review", "--out", newerPacket);
  const laterPins = ["--file", newerPacket, "--anchor", anchor, "--receipt", laterChoice.receipt];
  assert.equal(cli("inspect-choice", "alpha", ...laterPins).keep, attested.head);
  const recover = (...args) => runDesk(args, join(root, "recovered"));
  assert.equal(recover("recover-choice", "alpha", ...laterPins).head, attested.head);
  assert.equal(recover("trace-choice", "alpha", ...pins).attested_rev, 3);
});

test("an unattested case transfers without packets, and only the exact independently pinned revision is accepted", t => {
  const { cli, root } = setup(t);
  const save = (path, doc) => writeFileSync(path, JSON.stringify(doc));
  const final = join(root, "final.json"), old = join(root, "earlier.json"), path = join(root, "case.handoff.json");
  cli(...intake);
  save(old, cli("checkpoint", "alpha"));
  const finding = cli(...change("finding", 1, "--text", "Receipt observed"));
  save(final, cli("checkpoint", "alpha"));
  assert.throws(() => cli("pack-handoff", "alpha", "--checkpoint", old, "--out", path), /final checkpoint/);
  const match = cli("pack-handoff", "alpha", "--checkpoint", final, "--out", path);
  assert.deepEqual(match, { id: "alpha", rev: 2, head: finding.head, receipts: [] });
  assert.throws(() => cli("pack-handoff", "alpha", "--checkpoint", final, "--out", path), /already exists/);
  const pins = ["--checkpoint", final, "--file", path];
  assert.deepEqual(cli("check-handoff", "alpha", ...pins), match);
  assert.throws(() => cli("check-handoff", "alpha", "--checkpoint", old, "--file", path), /final checkpoint/);
  const dest = join(root, "recovered");
  assert.throws(() => cli("restore-handoff", "alpha", ...pins, "--into", join(root, "operator-desk", "alpha", "extra")), /outside/);
  const recovered = cli("restore-handoff", "alpha", ...pins, "--into", dest);
  assert.deepEqual(recovered, match);
  assert.deepEqual(runDesk(["audit", "alpha"], dest), cli("audit", "alpha"));
  assert.deepEqual(readdirSync(join(dest, "handoff-evidence")), []);
  assert.throws(() => cli("restore-handoff", "alpha", ...pins, "--into", dest), /new output root/);
});

test("bound snapshots require portable distinct paths and unambiguous run identities", () => {
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/v0.3.0-pins-disputed-review.json", import.meta.url)));
  const binding = bundle => ({ run: bundle.manifest.run_id, sha256: digest(bundle) });
  const renamed = structuredClone(fixture);
  renamed.manifest.report = "review/summary.json";
  renamed.manifest.stages.act.artifact = "rail/action.json";
  assert.deepEqual([...runDocuments(renamed, binding(renamed)).keys()],
    ["manifest.json", "review/summary.json", "stages/decide.json", "rail/action.json", "stages/prove.json"]);
  for (const name of ["review/SUMMARY.json", "prn/report.json"]) {
    const alias = structuredClone(renamed);
    alias.manifest.stages.act.artifact = name;
    assert.throws(() => runDocuments(alias, binding(alias)), /ambiguous or reserved/);
  }
  const first = binding(fixture);
  const event = source => ({ verb: "intake", data: { source } });
  assert.throws(() => referencedRuns({ events: [event(first)] },
    { other: { journals: [[event({ ...first, run: "other-run" })]] } }), /conflicting run IDs/);
});

test("reviewing a different run uses the bound native original and preserves the review-cycle gates", async t => {
  const { root, cli } = setup(t);
  await refused(root, "first");
  await refused(root, "second");
  cli(...intake, "--run", "first");
  const preview = () => cli("review-rebind", "alpha", "--run", "second");
  const apply = plan => cli("apply-rebind", "alpha", "--run", "second", "--expect", plan,
    "--actor", "anne", "--reason", "Reviewed the corrected run identity");
  assert.throws(() => cli("review-rebind", "alpha", "--run", "first"), /unchanged/);
  const initial = preview();
  assert.ok(initial.changes.some(row => row.path === "/manifest/run_id" && row.before === "first" && row.after === "second"));
  cli(...change("finding", 1, "--text", "Original evidence reviewed"));
  assert.throws(() => apply(initial.plan), /reviewed plan/);
  cli(...change("recommend", 2, "--outcome", "decline", "--reason", "Original evidence"));
  assert.throws(preview, /case in review/);
  cli("decide", "alpha", "--rev", "3", "--actor", "mira", "--reason", "Checked first review");
  assert.throws(preview, /case in review/);
  cli(...change("reopen", 4, "--reason", "Correct the source reference"));
  const correction = preview();
  const next = apply(correction.plan);
  assert.equal(next.rev, 6);
  assert.deepEqual(next.source, correction.candidate);
  assert.throws(() => cli(...change("recommend", 6, "--outcome", "decline", "--reason", "Old finding")), /finding/);
  cli(...change("finding", 6, "--text", "Reviewed evidence for second run"));
  assert.equal(cli(...change("recommend", 7, "--outcome", "decline", "--reason", "Reviewed corrected source")).state, "recommended");
  cli("intake", "unbound", "--title", "No source", "--actor", "anne");
  assert.throws(() => cli("review-rebind", "unbound", "--run", "first"), /bound source/);
});

test("a choice keeps itemized work on its unselected branch and preserves legacy working history", t => {
  const { root, cli } = setup(t);
  function save(name, value) {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  }
  cli(...intake);
  cli(...change("finding", 1, "--text", "Two receipt lines"));
  cli(...change("recommend", 2, "--outcome", "decline", "--reason", "Repeated line"));
  const anchor = save("anchor.json", cli("checkpoint", "alpha"));
  const common = save("common.json", cli("backup", "alpha"));
  const alternate = (...args) => runDesk(args, join(root, "alternate"));
  alternate("restore", "alpha", "--file", common);
  const kept = cli("return", "alpha", "--rev", "3", "--actor", "tess", "--reason", "Review together");
  alternate("request-changes", "alpha", "--rev", "3", "--actor", "mira",
    "--reason", "Need line detail", "--item", "Identify the duplicate");
  const left = save("left.json", cli("backup", "alpha"));
  const right = save("right.json", alternate("backup", "alpha"));
  const inputs = ["--anchor", anchor, "--left", left, "--right", right];
  const comparison = cli("reconcile", "alpha", ...inputs);
  assert.ok(comparison.differences.includes("change_rounds"));
  assert.equal(comparison.right.open_change_items, 1);
  const out = join(root, "choice.json");
  const { receipt } = cli("choose", "alpha", ...inputs, "--expect", comparison.plan, "--keep", kept.head,
    "--actor", "kim", "--reason", "Continue the joint review", "--out", out);
  assert.equal(JSON.parse(readFileSync(out)).schema, "agent-action-stack.operator-choice/v3");
  const pins = ["--file", out, "--anchor", anchor, "--receipt", receipt];
  cli("inspect-choice", "alpha", ...pins);
  const recovered = (...args) => runDesk(args, join(root, "recovered"));
  recovered("recover-choice", "alpha", ...pins);
  assert.equal(recovered("backup", "alpha").schema, "agent-action-stack.operator-history/v1");
  assert.deepEqual(recovered("changes", "alpha").rounds, []);
  assert.equal(alternate("changes", "alpha").open_items, 1);
});

test("an itemized return must fit its minimum remaining work and its serialized journal record", () => {
  const events = [];
  const add = (verb, data, actor = "anne") => events.push(makeEvent("alpha", events, verb, actor, data));
  add("intake", { title: "Limits", priority: "normal", source: null });
  while (events.length < 246) add("finding", { text: "Independent line" });
  add("recommend", { outcome: "decline", reason: "Duplicate" });
  const requested = items => makeEvent("alpha", events, "request-changes", "mira", { items, reason: "Clarify" });
  const items = Array.from({ length: 6 }, (_, i) => "Check line " + (i + 1));
  assert.throws(() => replay("alpha", [...events, requested(items)]), /Insufficient revisions/);
  assert.equal(replay("alpha", [...events, requested(items.slice(0, 5))]).rev, 248);
  const early = events.slice(0, 2);
  early.push(makeEvent("alpha", early, "recommend", "anne", { outcome: "decline", reason: "Duplicate" }));
  // JSON escapes an unpaired UTF-16 code unit into six bytes.
  const escaped = "\ud800".repeat(159);
  const tooLarge = makeEvent("alpha", early, "request-changes", "mira", {
    items: Array.from({ length: 8 }, (_, i) => escaped + i), reason: "\ud800".repeat(500),
  });
  assert.throws(() => replay("alpha", [...early, tooLarge]), /file limit/);
});

test("protected fork comparisons report different prior owners even when the current owner and policy agree", t => {
  const { root, cli } = setup(t);
  function save(name, doc) {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(doc));
    return path;
  }
  cli(...intake);
  cli(...change("require-independent-review", 1, "--reason", "Separate roles through transfer"));
  const base = save("base.json", cli("backup", "alpha")), anchor = save("pin.json", cli("checkpoint", "alpha"));
  const other = (...args) => runDesk(args, join(root, "other"));
  other("restore", "alpha", "--file", base);
  for (const [command, owner] of [[cli, "mira"], [other, "li"]]) {
    command(...change("assign", 2, "--to", owner));
    command("assign", "alpha", "--actor", owner, "--rev", "3", "--to", "anne");
  }
  const flags = ["--anchor", anchor, "--left", save("left.json", cli("backup", "alpha")),
    "--right", save("right.json", other("backup", "alpha"))];
  const diff = cli("reconcile", "alpha", ...flags);
  assert.deepEqual(diff.differences, ["excluded_owners"]);
  assert.deepEqual(diff.left.excluded_owners, ["anne", "mira"]);
  assert.deepEqual(diff.right.excluded_owners, ["anne", "li"]);
  const out = join(root, "choice.json");
  const chosen = cli("choose", "alpha", ...flags, "--expect", diff.plan, "--keep", diff.left.head,
    "--actor", "tess", "--reason", "Use the local branch", "--out", out);
  assert.match(JSON.parse(readFileSync(out)).schema, /operator-choice\/v4$/);
  const receive = (...args) => runDesk(args, join(root, "received"));
  receive("recover-choice", "alpha", "--file", out, "--anchor", anchor, "--receipt", chosen.receipt);
  assert.equal(receive("reviewer-check", "alpha", "--actor", "mira").role_eligible, false);
  assert.equal(receive("reviewer-check", "alpha", "--actor", "li").role_eligible, true);
});

test("enabling strict review preserves enough space for the journal's outstanding work", () => {
  const events = [];
  const add = (verb, data, actor = "anne") => events.push(makeEvent("alpha", events, verb, actor, data));
  add("intake", { title: "Capacity", priority: "normal", source: null });
  while (events.length < 250) add("finding", { text: "Reviewed the statement" });
  add("recommend", { outcome: "accept", reason: "Statement reviewed" });
  add("request-changes", { items: ["Clarify statement"], reason: "Resolve question" }, "mira");
  const activate = () => makeEvent("alpha", events, "require-independent-review", "anne", { reason: "Independent signoff" });
  // One remaining item, a finding, a recommendation and a decision already fill all four slots.
  assert.throws(() => replay("alpha", [...events, activate()]), /Insufficient revisions/);
  add("address-change", { return: 252, item: 1, text: "Explained item" });
  add("finding", { text: "Checked the corrected statement" });
  assert.throws(() => replay("alpha", [...events, activate()]), /Insufficient revisions/);
  events.pop();
  events.pop();
  events.pop();
  add("return", { reason: "Review the amounts" }, "mira");
  add("finding", { text: "Found the missing amount" });
  assert.equal(replay("alpha", [...events, activate()]).independent_review.rev, 254);
});

test("a future assignment cannot invalidate an earlier independent decision on replay", t => {
  const { root, cli } = setup(t);
  cli(...intake);
  cli(...change("require-independent-review", 1, "--reason", "Separate owner and evaluator"));
  cli(...change("finding", 2, "--text", "Matched invoice"));
  cli(...change("recommend", 3, "--outcome", "accept", "--reason", "Confirmed invoice"));
  cli("decide", "alpha", "--actor", "tess", "--rev", "4", "--reason", "Checked invoice");
  cli(...change("reopen", 5, "--reason", "Additional information"));
  cli(...change("assign", 6, "--to", "tess"));
  const backup = cli("backup", "alpha"), file = join(root, "restored.json");
  writeFileSync(file, JSON.stringify(backup));
  const receive = (...args) => runDesk(args, join(root, "recovered"));
  receive("restore", "alpha", "--file", file);
  assert.equal(receive("reviewer-check", "alpha", "--actor", "tess").role_eligible, false);
  assert.equal(receive("audit", "alpha").events[4].actor, "tess");
});

test("portable recovery enforces the historical role rule before publishing a case", t => {
  const { root, cli } = setup(t);
  cli(...intake);
  cli(...change("finding", 1, "--text", "Read the receipt"));
  cli(...change("assign", 2, "--to", "mira"));
  cli("recommend", "alpha", "--actor", "mira", "--rev", "3", "--outcome", "decline", "--reason", "Verified line");
  cli("require-independent-review", "alpha", "--actor", "mira", "--rev", "4", "--reason", "Separate review labels");
  const before = cli("backup", "alpha");
  const event = makeEvent("alpha", before.events, "decide", "anne", { reason: "Confirmed" });
  const invalid = { ...before, events: [...before.events, event], rev: event.rev, head: event.hash };
  const file = join(root, "history.json"), dest = join(root, "restored");
  writeFileSync(file, JSON.stringify(invalid));
  assert.throws(() => runDesk(["restore", "alpha", "--file", file], dest), /former owner/);
  writeFileSync(file, JSON.stringify(before));
  assert.equal(runDesk(["restore", "alpha", "--file", file], dest).rev, before.rev);
});

test("simultaneous policy activation and a former owner's signoff cannot both consume a pending revision", async t => {
  const { root, cli } = setup(t);
  cli(...intake);
  cli(...change("finding", 1, "--text", "Receipt matches"));
  cli(...change("assign", 2, "--to", "mira"));
  cli("recommend", "alpha", "--actor", "mira", "--rev", "3", "--outcome", "accept", "--reason", "Receipt reviewed");
  const entry = fileURLToPath(new URL("../bin/aas.mjs", import.meta.url));
  const execute = promisify(execFile);
  const compete = (verb, actor) => execute(process.execPath, [entry, "desk", verb, "alpha", "--root", root,
    "--actor", actor, "--rev", "4", "--reason", "Reviewed the pending recommendation"]);
  const results = await Promise.allSettled([compete("require-independent-review", "mira"), compete("decide", "anne")]);
  const winners = results.filter(result => result.status === "fulfilled");
  assert.equal(winners.length, 1);
  const audit = cli("audit", "alpha");
  assert.equal(audit.rev, 5);
  assert.equal(JSON.parse(winners[0].value.stdout).head, audit.head);
  if (audit.events.at(-1).verb === "require-independent-review") {
    assert.throws(() => cli(...change("decide", 5, "--reason", "Retry old role")), /former owner/);
  } else {
    assert.throws(() => cli("require-independent-review", "alpha", "--actor", "mira", "--rev", "5", "--reason", "Retry"), /Reopen/);
  }
});

test("review allocation matches exhaustive coverage and priority preferences on every three-by-three eligibility matrix", () => {
  const actors = ["anne", "bea", "chen"];
  const labels = [["c", "high"], ["b", "normal"], ["a", "low"]];
  // Enumerate complete assignments (including leaving each case unassigned).
  // The score compares total coverage first, then high/normal/low inclusion.
  function score(picked) {
    const preference = (picked[0] ? 4 : 0) + (picked[1] ? 2 : 0) + (picked[2] ? 1 : 0);
    return 8 * picked.filter(Boolean).length + preference;
  }
  for (const capacity of [1, 2]) {
    const roster = actors.map((actor, i) => ({ actor, capacity: i === 0 ? capacity : 1 }));
    for (let mask = 0; mask < 512; mask++) {
      const rows = labels.map(([id, priority], i) => ({ id, priority, assigned: null,
        eligible_reviewers: actors.filter((actor, j) => mask & (1 << (3 * i + j))) }));
      let best = 0;
      for (const first of [null, ...rows[0].eligible_reviewers]) {
        for (const second of [null, ...rows[1].eligible_reviewers]) {
          for (const third of [null, ...rows[2].eligible_reviewers]) {
            const choice = [first, second, third];
            if (roster.every(r => choice.filter(value => value === r.actor).length <= r.capacity)) {
              best = Math.max(best, score(choice.map(Boolean)));
            }
          }
        }
      }
      const report = planReviewShift(roster, [...rows].reverse(), [], []);
      assert.equal(score(report.cases.map(c => c.assigned !== null)), best);
      for (const row of report.cases) assert.ok(row.assigned === null || row.eligible_reviewers.includes(row.assigned));
      for (const r of roster) assert.ok(report.cases.filter(c => c.assigned === r.actor).length <= r.capacity);
    }
  }
});

test("a different observed run digest invalidates a shift pin even when the evidence remains changed", async t => {
  const { root, cli } = setup(t);
  await refused(root, "original");
  cli(...intake, "--run", "original");
  cli(...change("finding", 1, "--text", "Reviewed invoice"));
  cli(...change("recommend", 2, "--outcome", "decline", "--reason", "Evidence reviewed"));
  const path = join(root, "shift.json");
  writeFileSync(path, JSON.stringify({ reviewers: [{ actor: "bea", capacity: 1 }] }));
  const directory = join(root, "runs", "original");
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json")));
  const reportFile = join(directory, manifest.report);
  const record = JSON.parse(readFileSync(reportFile));
  const plan = () => cli("plan-reviews", "--roster", path);
  writeFileSync(reportFile, JSON.stringify({ ...record, note: "New receipt" }));
  const first = plan();
  assert.equal(first.cases[0].reason, "evidence-changed");
  writeFileSync(reportFile, JSON.stringify({ ...record, note: "Different receipt" }));
  const second = plan();
  assert.equal(second.cases[0].reason, "evidence-changed");
  assert.notEqual(first.plan, second.plan);
  assert.throws(() => cli("plan-reviews", "--roster", path, "--expect", first.plan), /plan changed/);
});
