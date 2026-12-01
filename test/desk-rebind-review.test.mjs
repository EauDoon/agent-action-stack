import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, "bin", "aas.mjs");
const exec = promisify(execFile);
const id = "corrected-invoice";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const json = async path => JSON.parse(await readFile(path, "utf8"));
async function put(path, doc) {
  await writeFile(path, JSON.stringify(doc));
  return path;
}
async function desk(store, verb, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "desk", verb, id, ...args.map(String), "--root", store], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    return { code: 0, value: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, value: JSON.parse(error.stdout || error.stderr) };
  }
}
async function ok(store, verb, ...args) {
  const result = await desk(store, verb, ...args);
  assert.equal(result.code, 0, JSON.stringify(result.value));
  return result.value;
}
async function refused(store, verb, ...args) {
  const result = await desk(store, verb, ...args);
  assert.notEqual(result.code, 0, JSON.stringify(result.value));
}

async function rawEvents(store) {
  const dir = join(store, "operator-desk", id), events = [];
  for (const file of (await readdir(dir)).sort()) {
    const event = await json(join(dir, file));
    const { hash, ...body } = event;
    assert.equal(hash, digest(body));
    assert.equal(body.previous, events.at(-1)?.hash ?? null);
    events.push(event);
  }
  return events;
}

async function writeRun(store, bundle) {
  const dir = join(store, "runs", bundle.manifest.run_id);
  await mkdir(join(dir, "stages"), { recursive: true });
  await put(join(dir, "manifest.json"), bundle.manifest);
  await put(join(dir, bundle.manifest.report), bundle.report);
  for (const [stage, record] of Object.entries(bundle.manifest.stages)) {
    if (record.artifact) await put(join(dir, record.artifact), bundle.stages[stage]);
  }
}
async function readRun(store, runId) {
  const dir = join(store, "runs", runId);
  const manifest = await json(join(dir, "manifest.json")), stages = {};
  for (const [stage, record] of Object.entries(manifest.stages)) {
    if (record.artifact) stages[stage] = await json(join(dir, record.artifact));
  }
  return { manifest, report: await json(join(dir, manifest.report)), stages };
}

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "aas correction review "));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sender = join(base, "sender"), receiver = join(base, "recipient"), fork = join(base, "fork"), unused = join(base, "unused");
  const source = await json(join(root, "fixtures", "v0.3.0-pins-disputed-review.json"));
  const run = source.manifest.run_id;
  source.report.review_notes = {
    value: { "rate/basis~original": "estimated" }, withdrawn: { comment: "initial draft" },
    additional: {}, order: { paid: 1, due: 2 }, lines: Array(257).fill(100),
  };
  await writeRun(sender, source);
  const before = await readRun(sender, run);
  const intake = await ok(sender, "intake", "--actor", "kim", "--title", "Corrected invoice review", "--run", run);
  assert.equal(intake.source.sha256, digest(before));
  const common = await put(join(base, "common.json"), await ok(sender, "backup"));
  await ok(fork, "restore", "--file", common);
  for (const [store, note] of [[sender, "Reviewed the original receipt"], [fork, "Submitted a separate finding"]]) {
    await ok(store, "finding", "--actor", "kim", "--rev", 1, "--text", note);
  }
  const pin = await put(join(base, "tip.json"), await ok(sender, "checkpoint"));
  const handoff = join(base, "handoff.json");
  await ok(sender, "pack-handoff", "--include-runs", "--checkpoint", pin, "--out", handoff);
  await ok(unused, "restore-handoff", "--require-runs", "--file", handoff, "--checkpoint", pin, "--into", receiver);
  const original = await readRun(receiver, run);
  assert.deepEqual(original, before);
  await rename(sender, join(base, "disconnected sender"));
  const snapshot = join(receiver, "handoff-runs", digest(before) + ".json");
  const amended = structuredClone(original);
  amended.report.review_notes.value["rate/basis~original"] = "confirmed";
  delete amended.report.review_notes.withdrawn.comment;
  amended.report.review_notes.additional.operator = "analyst";
  amended.report.review_notes.order = { due: 2, paid: 1 };
  amended.report.review_notes.lines[4] = 125;
  amended.stages.decide.rule_results[0].reason_code = "CORRECTION_RECORDED";
  return { base, sender, receiver, fork, run, before, amended, snapshot };
}

test("a restored operator sees each known correction and can apply only the chosen evidence at the reviewed case head", async t => {
  const f = await fixture(t), options = ["--run", f.run];
  const existing = await rawEvents(f.receiver);
  assert.equal(existing.length, 2);
  await refused(f.receiver, "review-rebind", ...options);
  await writeRun(f.receiver, f.amended);
  const corrected = await readRun(f.receiver, f.run);
  const originalBytes = await readFile(f.snapshot);
  const report = await ok(f.receiver, "review-rebind", ...options);
  assert.equal(report.head, existing.at(-1).hash);
  assert.equal(report.rev, existing.length);
  assert.deepEqual(report.current, { run: f.run, sha256: digest(f.before) });
  assert.deepEqual(report.candidate, { run: f.run, sha256: digest(corrected) });
  const byPath = changes => [...changes].sort((a,b) => a.path.localeCompare(b.path));
  const expected = [
    { kind: "replace", path: "/report/review_notes/value/rate~1basis~0original", before: "estimated", after: "confirmed" },
    { kind: "remove", path: "/report/review_notes/withdrawn/comment", before: "initial draft" },
    { kind: "add", path: "/report/review_notes/additional/operator", after: "analyst" },
    { kind: "key-order", path: "/report/review_notes/order", before: ["paid", "due"], after: ["due", "paid"] },
    { kind: "replace", path: "/report/review_notes/lines/4", before: 100, after: 125 },
    { kind: "replace", path: "/stages/decide/rule_results/0/reason_code", before: "RULE_SATISFIED", after: "CORRECTION_RECORDED" },
  ];
  assert.deepEqual(byPath(report.changes), byPath(expected));
  assert.deepEqual(await rawEvents(f.receiver), existing);
  const apply = ["--expect", report.plan, "--actor", "kim", "--reason", "Reviewed the six corrections"];
  await refused(f.receiver, "apply-rebind", ...options, "--expect", report.plan, "--actor", "other", "--reason", "Review");
  const third = structuredClone(corrected);
  third.report.review_notes.lines[4] = 145;
  await writeRun(f.receiver, third);
  await refused(f.receiver, "apply-rebind", ...options, ...apply);
  await writeRun(f.receiver, corrected);
  const pending = join(f.base, "old version temporarily offline.json");
  await rename(f.snapshot, pending);
  try {
    await refused(f.receiver, "review-rebind", ...options);
    await refused(f.receiver, "apply-rebind", ...options, ...apply);
    const wrong = await put(join(f.base, "wrong same-id baseline.json"), third);
    await refused(f.receiver, "review-rebind", ...options, "--baseline", wrong);
    assert.equal((await ok(f.receiver, "review-rebind", ...options, "--baseline", pending)).plan, report.plan);
  } finally { await rename(pending, f.snapshot); }
  assert.deepEqual(await rawEvents(f.receiver), existing);
  await writeRun(f.fork, corrected);
  const separate = await rawEvents(f.fork);
  assert.equal(separate.length, existing.length);
  assert.notEqual(separate.at(-1).hash, report.head);
  const forkReport = await ok(f.fork, "review-rebind", ...options, "--baseline", f.snapshot);
  assert.notEqual(forkReport.plan, report.plan);
  await refused(f.fork, "apply-rebind", ...options, "--baseline", f.snapshot, ...apply);
  assert.deepEqual(await rawEvents(f.fork), separate);
  const results = await Promise.all([desk(f.receiver, "apply-rebind", ...options, ...apply), desk(f.receiver, "apply-rebind", ...options, ...apply)]);
  assert.equal(results.filter(r => r.code === 0).length, 1, JSON.stringify(results));
  const after = await rawEvents(f.receiver);
  assert.deepEqual(after.slice(0, -1), existing);
  assert.equal(after.at(-1).verb, "rebind");
  assert.equal(after.at(-1).actor, "kim");
  assert.equal(after.at(-1).data.reason, "Reviewed the six corrections");
  assert.equal(after.at(-1).data.source.sha256, digest(corrected));
  assert.deepEqual(await readFile(f.snapshot), originalBytes);
  assert.deepEqual(await readRun(f.receiver, f.run), corrected);
  const state = await ok(f.receiver, "show");
  assert.equal(state.review_start, after.length);
  assert.equal((await ok(f.receiver, "drift")).status, "matching");
});

test("a review reports all 256 changed values at the limit and fails closed for an oversized change set", async t => {
  const f = await fixture(t);
  const initial = await rawEvents(f.receiver);
  const modified = structuredClone(f.before);
  modified.report.review_notes.lines.fill(50, 0, 256);
  await writeRun(f.receiver, modified);
  const args = ["--run", f.run];
  const accepted = await ok(f.receiver, "review-rebind", ...args);
  assert.equal(accepted.changes.length, 256);
  for (let i = 0; i < 256; i++) {
    assert.ok(accepted.changes.some(c => c.path === "/report/review_notes/lines/" + i && c.before === 100 && c.after === 50));
  }
  modified.report.review_notes.lines[256] = 50;
  await writeRun(f.receiver, modified);
  await refused(f.receiver, "review-rebind", ...args);
  await refused(f.receiver, "apply-rebind", ...args, "--expect", accepted.plan, "--actor", "kim", "--reason", "Stale capped review");
  const long = structuredClone(f.before);
  long.report.review_notes.value["rate/basis~original"] = "z".repeat(256 * 1024);
  await writeRun(f.receiver, long);
  await refused(f.receiver, "review-rebind", ...args);
  assert.deepEqual(await rawEvents(f.receiver), initial);
});
