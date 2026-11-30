import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digest, makeEvent, replay } from "../bin/desk-journal.mjs";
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
