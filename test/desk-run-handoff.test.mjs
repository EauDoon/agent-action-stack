import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(repo, "bin", "aas.mjs");
const exec = promisify(execFile);
const id = "invoice-round-six";
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");

async function call(root, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, ...args.map(String), "--root", root], { timeout: 15_000 });
    return { code: 0, value: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, value: JSON.parse(error.stdout || error.stderr) };
  }
}
async function ok(root, verb, ...args) {
  const result = await call(root, "desk", verb, id, ...args);
  assert.equal(result.code, 0, JSON.stringify(result.value));
  return result.value;
}
async function refused(root, verb, ...args) {
  const result = await call(root, "desk", verb, id, ...args);
  assert.notEqual(result.code, 0, JSON.stringify(result.value));
}
const json = async path => JSON.parse(await readFile(path, "utf8"));
async function put(path, doc) {
  await writeFile(path, JSON.stringify(doc));
  return path;
}

// Use the released fixture layout and a separate raw-file reader as the digest oracle.
async function install(root, bundle) {
  const dir = join(root, "runs", bundle.manifest.run_id);
  await mkdir(join(dir, "stages"), { recursive: true });
  await put(join(dir, "manifest.json"), bundle.manifest);
  await put(join(dir, bundle.manifest.report), bundle.report);
  for (const [stage, record] of Object.entries(bundle.manifest.stages)) {
    if (record.artifact) await put(join(dir, record.artifact), bundle.stages[stage]);
  }
}
async function rawExport(root, runId) {
  const dir = join(root, "runs", runId);
  const manifest = await json(join(dir, "manifest.json"));
  const report = await json(join(dir, manifest.report)), stages = {};
  for (const [stage, record] of Object.entries(manifest.stages)) {
    if (record.artifact) stages[stage] = await json(join(dir, record.artifact));
  }
  return { manifest, report, stages };
}
async function treeHash(path) {
  const rows = [];
  for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = join(path, entry.name);
    rows.push([entry.name, entry.isDirectory() ? await treeHash(name) : createHash("sha256").update(await readFile(name)).digest("hex")]);
  }
  return hash(rows);
}
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "aas run handoff "));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sender = join(base, "sender"), rival = join(base, "opposing operator"), receiver = join(base, "receiver");
  const snapshots = join(sender, "retained versions"), evidence = join(sender, "handoff-evidence");
  for (const path of [receiver, snapshots, evidence]) await mkdir(path, { recursive: true });
  const current = await json(join(repo, "fixtures/v0.3.0-pins-disputed-review.json"));
  const previous = structuredClone(current);
  previous.report.operator_note = "First archived copy";
  const losing = await json(join(repo, "fixtures/legacy-rail-review.json"));
  const unrelated = await json(join(repo, "fixtures/previous-pins-inventory-review.json"));
  const runId = current.manifest.run_id;
  await install(sender, previous);
  const old = await rawExport(sender, runId);
  const intake = await ok(sender, "intake", "--actor", "kim", "--title", "Review evidence", "--run", runId);
  assert.equal(intake.source.sha256, hash(old));
  const anchor = await put(join(sender, "common.json"), await ok(sender, "checkpoint"));
  const backup = await put(join(sender, "common backup.json"), await ok(sender, "backup"));
  await ok(rival, "restore", "--file", backup);
  await put(join(snapshots, hash(old) + ".json"), old);
  await install(sender, current);
  await install(sender, unrelated);
  await install(rival, losing);
  const live = await rawExport(sender, runId), other = await rawExport(rival, losing.manifest.run_id);
  await put(join(snapshots, hash(other) + ".json"), other);
  // Deliberately retain a correct copy even for the live version. Its presence
  // must never conceal a missing or changed native binding.
  await put(join(snapshots, hash(live) + ".json"), live);
  for (const [root, bundle] of [[sender, live], [rival, other]]) {
    const state = await ok(root, "rebind", "--actor", "kim", "--rev", 1, "--run", bundle.manifest.run_id, "--reason", "Reviewed the corrected source");
    assert.equal(state.source.sha256, hash(bundle));
    await ok(root, "finding", "--actor", "kim", "--rev", 2, "--text", "Compared the disputed line");
  }
  const left = await put(join(sender, "selected history.json"), await ok(sender, "backup"));
  const right = await put(join(sender, "opposing history.json"), await ok(rival, "backup"));
  const flags = ["--left", left, "--right", right, "--anchor", anchor];
  const { plan } = await ok(sender, "reconcile", ...flags);
  const packet = join(base, "choice.json"), selected = await ok(sender, "checkpoint");
  const { receipt } = await ok(sender, "choose", ...flags, "--expect", plan, "--keep", selected.head,
    "--actor", "tess", "--reason", "Use the latest disputed receipt", "--out", packet);
  await cp(packet, join(evidence, receipt + ".json"));
  const final = await ok(sender, "attest-choice", "--file", packet, "--anchor", anchor, "--receipt", receipt,
    "--actor", "kim", "--expect-head", selected.head);
  const pin = await put(join(receiver, "retained final.json"), await ok(sender, "checkpoint"));
  assert.equal((await json(pin)).head, final.head);
  const versions = [old, live, other].map(bundle => ({ run: bundle.manifest.run_id, sha256: hash(bundle) })).sort((a, b) => a.sha256.localeCompare(b.sha256));
  assert.equal(new Set(versions.map(v => v.sha256)).size, 3);
  assert.equal(new Set(versions.map(v => v.run)).size, 2);
  return { base, sender, receiver, snapshots, live, other, old, unrelated, pin, runId, versions, final };
}

test("portable run evidence distinguishes same-ID versions, losing-branch bindings and the live recipient source", async t => {
  const f = await fixture(t);
  const archive = join(f.receiver, "complete.json"), legacy = join(f.receiver, "journal only.json");
  const noStore = join(f.receiver, "unused"), before = await treeHash(f.sender);
  const options = ["--checkpoint", f.pin, "--include-runs", "--run-bundles", f.snapshots];
  await ok(f.sender, "pack-handoff", "--checkpoint", f.pin, "--out", legacy);
  await refused(noStore, "check-handoff", "--file", legacy, "--checkpoint", f.pin, "--require-runs");
  const strictLegacyDest = join(f.receiver, "strict legacy restore");
  await refused(noStore, "restore-handoff", "--file", legacy, "--checkpoint", f.pin, "--require-runs", "--into", strictLegacyDest);
  await assert.rejects(readdir(strictLegacyDest), { code: "ENOENT" });
  const packed = await ok(f.sender, "pack-handoff", ...options, "--out", archive);
  assert.deepEqual(packed.run_evidence.current, { run: f.runId, sha256: hash(f.live) });
  assert.deepEqual(packed.run_evidence.versions, f.versions);
  const doc = await json(archive);
  assert.deepEqual(Object.keys(doc.runs).sort(), f.versions.map(v => v.sha256));
  for (const bundle of [f.old, f.live, f.other]) assert.deepEqual(doc.runs[hash(bundle)], bundle);
  assert.ok(!Object.hasOwn(doc.runs, hash(f.unrelated)));

  await t.test("sender detects live drift even with a correct historical snapshot on hand", async () => {
    const liveDir = join(f.sender, "runs", f.runId), offline = join(f.base, "saved native run");
    await rename(liveDir, offline);
    try {
      for (const condition of ["missing", "changed"]) {
        if (condition === "changed") await install(f.sender, f.old);
        const out = join(f.receiver, condition + ".json");
        await refused(f.sender, "pack-handoff", ...options, "--out", out);
        await assert.rejects(readFile(out), { code: "ENOENT" });
      }
    } finally {
      await rm(liveDir, { recursive: true, force: true });
      await rename(offline, liveDir);
    }
    assert.equal(await treeHash(f.sender), before);
  });

  await t.test("recipient rejects omitted, replaced and unreferenced snapshots before creating a destination", async () => {
    const missing = structuredClone(doc);
    delete missing.runs[hash(f.other)];
    const wrong = structuredClone(doc);
    wrong.runs[hash(f.live)] = f.old;
    const extra = structuredClone(doc);
    extra.runs[hash(f.unrelated)] = f.unrelated;
    for (const [label, invalid] of [["missing opposing run", missing], ["wrong same-ID version", wrong], ["unrelated extra", extra]]) {
      const file = await put(join(f.receiver, label + ".json"), invalid);
      const dest = join(f.receiver, label + " restored");
      const args = ["--checkpoint", f.pin, "--file", file, "--require-runs"];
      await refused(noStore, "check-handoff", ...args);
      await refused(noStore, "restore-handoff", ...args, "--into", dest);
      await assert.rejects(readdir(dest), { code: "ENOENT" });
    }
  });

  await t.test("source-offline receiver reads original and opposing versions, restores native live artifacts and resumes review", async () => {
    const offline = join(f.base, "disconnected source");
    await rename(f.sender, offline);
    try {
      const check = ["--checkpoint", f.pin, "--file", archive, "--require-runs"];
      const report = await ok(noStore, "check-handoff", ...check);
      assert.deepEqual(report.run_evidence.versions, f.versions);
      const dest = join(f.receiver, "received");
      await ok(noStore, "restore-handoff", ...check, "--into", dest);
      assert.deepEqual(await readdir(join(dest, "runs")), [f.runId]);
      for (const bundle of [f.old, f.live, f.other]) assert.deepEqual(await json(join(dest, "handoff-runs", hash(bundle) + ".json")), bundle);
      assert.deepEqual(await rawExport(dest, f.runId), f.live);
      assert.equal((await ok(dest, "drift")).status, "matching");
      const exported = await call(dest, "export", f.runId, "--json");
      assert.equal(exported.code, 0);
      assert.deepEqual(exported.value, f.live);
      const repacked = await ok(dest, "pack-handoff", "--include-runs", "--checkpoint", f.pin, "--out", join(f.receiver, "onward.json"));
      assert.deepEqual(repacked.run_evidence.versions, f.versions);
      const next = await ok(dest, "recommend", "--actor", "kim", "--rev", f.final.rev, "--outcome", "accept", "--reason", "Reviewed the recovered evidence");
      assert.equal(next.recommendation.outcome, "accept");
    } finally { await rename(offline, f.sender); }
    assert.equal(await treeHash(f.sender), before);
  });
});
