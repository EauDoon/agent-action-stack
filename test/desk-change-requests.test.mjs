import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(repo, "bin", "aas.mjs");
const exec = promisify(execFile);
const id = "invoice-25";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function invoke(root, command, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "desk", command, id, ...args.map(String), "--root", root], { timeout: 15_000 });
    return { code: 0, value: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, value: JSON.parse(error.stdout || error.stderr) };
  }
}
async function ok(root, ...args) {
  const r = await invoke(root, ...args);
  assert.equal(r.code, 0, JSON.stringify(r.value));
  return r.value;
}
async function rejected(root, ...args) {
  const r = await invoke(root, ...args);
  assert.notEqual(r.code, 0, JSON.stringify(r.value));
}
async function save(path, value) {
  await writeFile(path, JSON.stringify(value));
  return path;
}
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "aas change delivery "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Recompute the journal chain from each published file, independently of show/audit.
async function history(root) {
  const path = join(root, "operator-desk", id), events = [];
  for (const file of (await readdir(path)).sort()) {
    const record = JSON.parse(await readFile(join(path, file), "utf8"));
    const { hash: actual, ...payload } = record;
    assert.equal(payload.id, id);
    assert.equal(payload.rev, events.length + 1);
    assert.equal(payload.previous, events.at(-1)?.hash ?? null);
    assert.equal(actual, hash(payload));
    events.push(record);
  }
  return events;
}

const edit = (actor, rev) => ["--actor", actor, "--rev", rev];
const address = (actor, rev, round, ordinal, answer) =>
  [...edit(actor, rev), "--return", round, "--item", ordinal, "--text", answer];
const recommend = (actor, rev) => [...edit(actor, rev), "--outcome", "accept", "--reason", "Reviewed disputed amounts"];
async function pending(root) {
  await ok(root, "intake", "--actor", "ian", "--title", "Review invoice credit");
  await ok(root, "finding", ...edit("ian", 1), "--text", "Original invoice line verified");
  return ok(root, "recommend", ...recommend("ian", 2));
}
async function savedRun(root) {
  const data = JSON.parse(await readFile(join(repo, "fixtures/v0.3.0-pins-disputed-review.json"), "utf8"));
  const run = data.manifest.run_id, dir = join(root, "runs", run);
  await mkdir(join(dir, "stages"), { recursive: true });
  await save(join(dir, "manifest.json"), data.manifest);
  await save(join(dir, data.manifest.report), data.report);
  for (const [key, stage] of Object.entries(data.manifest.stages)) {
    if (stage.artifact) await save(join(dir, stage.artifact), data.stages[key]);
  }
  return run;
}

test("a partially answered independent return survives transfer, ownership and evidence changes, and a second review round", async t => {
  const base = await temp(t), sender = join(base, "sender"), received = join(base, "receiver"), final = join(base, "onward");
  const first = await pending(sender);
  const requirements = ["Reconcile the supplier total", "Supply the tax adjustment"];
  const input = ["--reason", "The invoice arithmetic is incomplete", "--item", requirements[0], "--item", requirements[1]];
  const original = await history(sender);
  await rejected(sender, "request-changes", ...edit("ian", 3), ...input);
  assert.deepEqual(await history(sender), original);
  await ok(sender, "request-changes", ...edit("bea", 3), ...input);
  await ok(sender, "finding", ...edit("ian", 4), "--text", "Revisited the invoice");
  const unanswered = await history(sender);
  await rejected(sender, "recommend", ...recommend("ian", 5));
  assert.deepEqual(await history(sender), unanswered);
  const firstReply = "Supplier total agrees to 273";
  const concurrent = await Promise.all([1, 2].map(() =>
    invoke(sender, "address-change", ...address("ian", 5, 4, 1, firstReply))));
  assert.equal(concurrent.filter(r => r.code === 0).length, 1, JSON.stringify(concurrent));
  const partial = await history(sender);
  const projection = await ok(sender, "changes");
  assert.equal(projection.open_items, 1);
  assert.equal(projection.rounds[0].rev, 4);
  assert.equal(projection.rounds[0].actor, "bea");
  assert.deepEqual(projection.rounds[0].recommendation, first.recommendation);
  assert.deepEqual(projection.rounds[0].items, [
    { number: 1, text: requirements[0], answer: { rev: 6, actor: "ian", text: firstReply } },
    { number: 2, text: requirements[1], answer: null },
  ]);
  const partialBackup = await ok(sender, "backup");
  assert.match(partialBackup.schema, /\/v3$/);
  const portable = await save(join(base, "partial history.json"), partialBackup);
  await ok(received, "restore", "--file", portable);
  await rename(sender, join(base, "disconnected sender"));
  assert.deepEqual(await history(received), partial);
  assert.deepEqual(await ok(received, "changes"), projection);
  await ok(received, "assign", ...edit("ian", 6), "--to", "pat");
  const run = await savedRun(received);
  await ok(received, "rebind", ...edit("pat", 7), "--run", run, "--reason", "Attached corrected receipt");
  await ok(received, "finding", ...edit("pat", 8), "--text", "Inspected the corrected receipt");
  const before = await history(received);
  await rejected(received, "recommend", ...recommend("pat", 9));
  for (const args of [
    address("ian", 9, 4, 2, "No longer the owner"), address("pat", 8, 4, 2, "Stale read"),
    address("pat", 9, 4, 1, "A second answer"), address("pat", 9, 3, 2, "Wrong round"), address("pat", 9, 4, 3, "Wrong ordinal"),
  ]) await rejected(received, "address-change", ...args);
  assert.deepEqual(await history(received), before);
  const secondReply = "See the linked tax note";
  await ok(received, "address-change", ...address("pat", 9, 4, 2, secondReply));
  const resubmission = await ok(received, "recommend", ...recommend("pat", 10));
  await rejected(received, "decide", ...edit("pat", 11), "--reason", "Self sign-off");
  const newItem = "Supply the missing credit note number";
  await ok(received, "request-changes", ...edit("bea", 11), "--reason", "The note needs an identifier", "--item", newItem);
  const second = await ok(received, "changes");
  assert.equal(second.open_items, 1);
  assert.equal(second.rounds.length, 2);
  assert.deepEqual(second.rounds[1].recommendation, resubmission.recommendation);
  assert.deepEqual(second.rounds[1].items, [{ number: 1, text: newItem, answer: null }]);
  await rejected(received, "address-change", ...address("pat", 12, 4, 1, "Wrong historical round"));
  await ok(received, "address-change", ...address("pat", 12, 12, 1, "Credit note CN-418"));
  await rejected(received, "recommend", ...recommend("pat", 13));
  await ok(received, "finding", ...edit("pat", 13), "--text", "Compared CN-418 with the ledger");
  await ok(received, "recommend", ...recommend("pat", 14));
  const closed = await ok(received, "decide", ...edit("bea", 15), "--reason", "Verified both rounds");
  assert.equal(closed.decision.outcome, "accept");
  const events = await history(received);
  const activity = events.filter(e => ["request-changes", "address-change"].includes(e.verb));
  assert.deepEqual(activity.map(e => [e.rev, e.verb, e.actor]), [
    [4, "request-changes", "bea"], [6, "address-change", "ian"], [10, "address-change", "pat"],
    [12, "request-changes", "bea"], [13, "address-change", "pat"],
  ]);
  assert.deepEqual(activity.filter(e => e.verb === "request-changes").map(e => e.data.items), [requirements, [newItem]]);
  assert.deepEqual(activity.filter(e => e.verb === "address-change").map(e => e.data), [
    { return: 4, item: 1, text: firstReply }, { return: 4, item: 2, text: secondReply },
    { return: 12, item: 1, text: "Credit note CN-418" },
  ]);
  const finalProjection = await ok(received, "changes");
  assert.equal(finalProjection.open_items, 0);
  assert.equal(finalProjection.rev, events.length);
  assert.equal(finalProjection.head, events.at(-1).hash);
  assert.deepEqual(finalProjection.rounds[0].items[1].answer, { rev: 10, actor: "pat", text: secondReply });
  assert.deepEqual(finalProjection.rounds[1].items[0].answer, { rev: 13, actor: "pat", text: "Credit note CN-418" });
  const pin = await save(join(base, "final tip.json"), await ok(received, "checkpoint")), archive = join(base, "handoff.json");
  await ok(received, "pack-handoff", "--checkpoint", pin, "--include-runs", "--out", archive);
  await ok(join(base, "no cases"), "restore-handoff", "--require-runs", "--checkpoint", pin, "--file", archive, "--into", final);
  assert.deepEqual(await history(final), events);
  assert.deepEqual(await ok(final, "changes"), finalProjection);
  assert.equal((await ok(final, "drift")).status, "matching");
});

test("request-change intake admits eight distinct items and rejects an invalid final item without returning the pending recommendation", async t => {
  const store = await temp(t);
  await pending(store);
  const initial = await history(store);
  const valid = Array.from({ length: 8 }, (_, i) => i === 7 ? "x".repeat(160) : "Review line " + (i + 1));
  const args = items => [...edit("bea", 3), "--reason", "Review all lines", ...items.flatMap(text => ["--item", text])];
  for (const items of [[], [...valid, "Ninth item"], [...valid.slice(0, 7), valid[0]], [...valid.slice(0, 7), "x".repeat(161)]]) {
    await rejected(store, "request-changes", ...args(items));
    assert.deepEqual(await history(store), initial);
  }
  await ok(store, "request-changes", ...args(valid));
  const rows = await ok(store, "changes");
  assert.equal(rows.open_items, valid.length);
  assert.deepEqual(rows.rounds[0].items.map(i => [i.number, i.text]), valid.map((v, i) => [i + 1, v]));
});

test("changes distinguishes unresolved returns from earlier decisions across a reopened case", async t => {
  const dir = await temp(t), root = join(dir, "sender");
  await pending(root);
  const reason = "Explain the adjustment";
  await ok(root, "return", ...edit("bea", 3), "--reason", reason);
  const initial = await ok(root, "changes");
  assert.equal(initial.open_items, 0);
  const original = { rev: 4, kind: "return", actor: "bea", reason };
  assert.deepEqual(initial.returns, [
    { ...original, status: "awaiting-resubmission", resubmitted_rev: null, decision: null },
  ]);

  await ok(root, "finding", ...edit("ian", 4), "--text", "Reviewed the supporting note");
  await ok(root, "recommend", ...recommend("ian", 5));
  const resubmitted = await ok(root, "changes");
  assert.deepEqual(resubmitted.returns[0], {
    ...original, status: "awaiting-case-decision", resubmitted_rev: 6, decision: null,
  });
  await ok(root, "request-changes", ...edit("afi", 6), "--reason", reason, "--item", "Name the second source");
  await ok(root, "address-change", ...address("ian", 7, 7, 1, "Synthetic note B"));
  const answered = await ok(root, "changes");
  assert.equal(answered.open_items, 0);
  assert.deepEqual(answered.returns.map(row => row.status), ["awaiting-case-decision", "awaiting-resubmission"]);
  await ok(root, "finding", ...edit("ian", 8), "--text", "Checked both notes");
  await ok(root, "recommend", ...recommend("ian", 9));
  await ok(root, "decide", ...edit("bea", 10), "--reason", "Reviewed both rounds");
  await ok(root, "reopen", ...edit("ian", 11), "--reason", "New material");
  await ok(root, "finding", ...edit("ian", 12), "--text", "Rechecked new material");
  await ok(root, "recommend", ...recommend("ian", 13));
  await ok(root, "return", ...edit("bea", 14), "--reason", reason);

  const prior = await history(root);
  const report = await ok(root, "changes");
  assert.deepEqual(report.returns.map(row => [row.rev, row.kind, row.status, row.resubmitted_rev, row.decision]), [
    [4, "return", "closed-with-case", 6, { rev: 11, actor: "bea" }],
    [7, "request-changes", "closed-with-case", 10, { rev: 11, actor: "bea" }],
    [15, "return", "awaiting-resubmission", null, null],
  ]);
  assert.deepEqual(await history(root), prior);

  const backup = await save(join(dir, "backup.json"), await ok(root, "backup"));
  const restored = join(dir, "restored");
  await ok(restored, "restore", "--file", backup);
  assert.deepEqual(await ok(restored, "changes"), report);
  const archivedEvent = join(restored, "operator-desk", id, (await readdir(join(restored, "operator-desk", id))).sort()[3]);
  const damaged = JSON.parse(await readFile(archivedEvent, "utf8"));
  damaged.data.reason = "Unverified edit";
  const altered = JSON.stringify(damaged);
  await writeFile(archivedEvent, altered);
  await rejected(restored, "changes");
  assert.equal(await readFile(archivedEvent, "utf8"), altered);
});
