import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../bin/aas.mjs", import.meta.url));
const exec = promisify(execFile);
const id = "invoice";

async function desk(root, verb, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "desk", verb, id, ...args.map(String), "--root", root], { timeout: 15_000 });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, json: JSON.parse(error.stdout || error.stderr) };
  }
}

async function ok(root, verb, ...args) {
  const result = await desk(root, verb, ...args);
  assert.equal(result.code, 0, JSON.stringify(result.json));
  return result.json;
}

async function refused(root, verb, ...args) {
  const result = await desk(root, verb, ...args);
  assert.notEqual(result.code, 0, JSON.stringify(result.json));
}

async function save(file, json) {
  await writeFile(file, JSON.stringify(json));
  return file;
}

async function fork(t) {
  const dir = await mkdtemp(join(tmpdir(), "aas fork review "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = join(dir, "left store"), b = join(dir, "right store"), dst = join(dir, "destination");
  const file = name => join(dir, name + ".json");
  await ok(a, "intake", "--actor", "anne", "--title", "Review invoice");
  const anchor = await save(file("retained pin"), await ok(a, "checkpoint"));
  await ok(a, "finding", "--actor", "anne", "--rev", 1, "--text", "Two copies of the invoice need review");
  const shared = await ok(a, "checkpoint");
  const prefix = await save(file("common backup"), await ok(a, "backup"));
  await ok(b, "restore", "--file", prefix, "--anchor", anchor, "--allow-extension");
  await ok(a, "recommend", "--actor", "anne", "--rev", 2, "--outcome", "decline", "--reason", "Duplicate claim");
  await ok(a, "decide", "--actor", "tess", "--rev", 3, "--reason", "Checked the original receipt");
  await ok(b, "request", "--actor", "anne", "--rev", 2, "--text", "Ask which copy was paid");
  await ok(b, "answer", "--actor", "anne", "--rev", 3, "--request", 3, "--text", "The customer identified the second copy");
  await ok(b, "recommend", "--actor", "anne", "--rev", 4, "--outcome", "accept", "--reason", "Second receipt is distinct");
  await ok(b, "decide", "--actor", "tess", "--rev", 5, "--reason", "Compared separate receipt identifiers");
  const leftBackup = await ok(a, "backup"), rightBackup = await ok(b, "backup");
  const left = await save(file("declined"), leftBackup), right = await save(file("accepted"), rightBackup);
  return { a, b, dst, dir, file, anchor, prefix, shared, left, right, leftBackup, rightBackup,
    args: ["--left", left, "--right", right, "--anchor", anchor] };
}

async function snapshot(paths) {
  return Promise.all(paths.map(async path => (await readFile(path)).toString("base64")));
}

test("competing decisions display both known suffixes and require an explicit hash-pinned operator choice", async (t) => {
  const f = await fork(t);
  const { dst, left, right, anchor, leftBackup, rightBackup } = f;
  const before = await snapshot([left, right, anchor]);
  const report = await ok(dst, "reconcile", ...f.args);
  assert.equal(report.relation, "forked");
  assert.equal(report.shared.rev, 2);
  assert.equal(report.shared.head, f.shared.head);
  assert.equal(report.left.head, leftBackup.head);
  assert.equal(report.right.head, rightBackup.head);
  assert.deepEqual(report.left.suffix, leftBackup.events.slice(2));
  assert.deepEqual(report.right.suffix, rightBackup.events.slice(2));
  const reversed = ["--left", right, "--right", left, "--anchor", anchor];
  assert.equal((await ok(dst, "reconcile", ...reversed)).plan, report.plan);
  const packet = f.file("operator choice");
  const reason = "The shorter branch cites the original paper receipt";
  const choice = ["--expect", report.plan, "--keep", leftBackup.head, "--actor", "mira", "--reason", reason, "--out", packet];
  await refused(dst, "choose", ...f.args, "--expect", report.plan, "--actor", "mira", "--reason", reason, "--out", packet);
  const chosen = await ok(dst, "choose", ...reversed, ...choice);
  assert.equal(chosen.keep, leftBackup.head);
  assert.equal(chosen.plan, report.plan);
  const verify = ["--file", packet, "--anchor", anchor, "--receipt", chosen.receipt];
  const inspected = await ok(dst, "inspect-choice", ...verify);
  assert.equal(inspected.keep, leftBackup.head);
  assert.equal(inspected.actor, "mira");
  assert.equal(inspected.reason, reason);
  await assert.rejects(readdir(dst), { code: "ENOENT" });
  const packetText = await readFile(packet, "utf8");
  assert.ok(packetText.includes(reason));
  const archived = JSON.parse(packetText).journals;
  assert.equal(archived.length, 2);
  for (const branch of [leftBackup, rightBackup]) {
    assert.deepEqual(archived.find(events => events.at(-1).hash === branch.head), branch.events);
  }
  const modified = f.file("rewritten reason");
  await writeFile(modified, packetText.replace(reason, "Rewritten after the choice"));
  await refused(dst, "inspect-choice", "--file", modified, "--anchor", anchor, "--receipt", chosen.receipt);
  const badReceipt = chosen.receipt.slice(0, -1) + (chosen.receipt.endsWith("0") ? "1" : "0");
  await refused(dst, "recover-choice", "--file", packet, "--anchor", anchor, "--receipt", badReceipt);
  await assert.rejects(readdir(dst), { code: "ENOENT" });
  await ok(dst, "recover-choice", ...verify);
  assert.deepEqual((await ok(dst, "audit")).events, leftBackup.events);
  assert.equal((await ok(dst, "show")).decision.outcome, "decline");
  await refused(dst, "recover-choice", ...verify);
  assert.deepEqual(await snapshot([left, right, anchor]), before);
});

test("continuations and stale plans cannot be published as fork decisions", async (t) => {
  const f = await fork(t);
  const { anchor, left, right, dst, prefix } = f;
  const report = await ok(dst, "reconcile", ...f.args);
  const output = f.file("refused choice");
  const build = (plan, keep) => ["--expect", plan, "--keep", keep, "--actor", "mira", "--reason", "Checked both candidates", "--out", output];
  for (const [l, r, relation] of [[left, left, "identical"], [left, prefix, "left-extends"], [prefix, right, "right-extends"]]) {
    const pair = ["--left", l, "--right", r, "--anchor", anchor];
    const comparison = await ok(dst, "reconcile", ...pair);
    assert.equal(comparison.relation, relation);
    await refused(dst, "choose", ...pair, ...build(comparison.plan, comparison.left.head));
  }
  const modified = structuredClone(f.rightBackup);
  modified.events.at(-1).data.reason = "Rewritten review";
  const invalid = await save(f.file("invalid unselected candidate"), modified);
  await refused(dst, "reconcile", "--left", left, "--right", invalid, "--anchor", anchor);
  await refused(dst, "choose", "--left", left, "--right", invalid, "--anchor", anchor, ...build(report.plan, f.leftBackup.head));
  const later = await save(f.file("left tip pin"), await ok(f.a, "checkpoint"));
  await refused(dst, "reconcile", "--left", left, "--right", right, "--anchor", later);
  await ok(f.b, "reopen", "--actor", "anne", "--rev", f.rightBackup.rev, "--reason", "Updated evidence");
  const revised = await save(f.file("updated other candidate"), await ok(f.b, "backup"));
  const revisedPair = ["--left", left, "--right", revised, "--anchor", anchor];
  assert.notEqual((await ok(dst, "reconcile", ...revisedPair)).plan, report.plan);
  await refused(dst, "choose", ...revisedPair, ...build(report.plan, f.leftBackup.head));
  await assert.rejects(readFile(output), { code: "ENOENT" });
});

test("concurrent opposite choices publish one complete receipt and preserve the losing branch for inspection", async (t) => {
  const f = await fork(t);
  const report = await ok(f.dst, "reconcile", ...f.args), packet = f.file("contended choice");
  const before = await snapshot([f.left, f.right, f.anchor]);
  const heads = [f.leftBackup.head, f.rightBackup.head];
  const attempts = await Promise.all(heads.map((head, index) => desk(f.dst, "choose", ...f.args,
    "--expect", report.plan, "--keep", head, "--actor", index === 0 ? "mira" : "hana",
    "--reason", "Checked the original invoice", "--out", packet)));
  const success = attempts.filter(item => item.code === 0);
  assert.equal(success.length, 1, JSON.stringify(attempts));
  const winner = success[0].json;
  await ok(f.dst, "inspect-choice", "--file", packet, "--anchor", f.anchor, "--receipt", winner.receipt);
  await ok(f.dst, "recover-choice", "--file", packet, "--anchor", f.anchor, "--receipt", winner.receipt);
  const selected = winner.keep === heads[0] ? f.leftBackup : f.rightBackup;
  assert.deepEqual((await ok(f.dst, "audit")).events, selected.events);
  assert.deepEqual(await snapshot([f.left, f.right, f.anchor]), before);
});
