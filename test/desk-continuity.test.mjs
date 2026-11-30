import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

const cli = fileURLToPath(new URL("../bin/aas.mjs", import.meta.url));
const exec = promisify(execFile);
const id = "invoice";

async function command(root, verb, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "desk", verb, id, ...args.map(String), "--root", root], { timeout: 15_000 });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, json: JSON.parse(error.stdout || error.stderr) };
  }
}
async function ok(root, verb, ...args) {
  const result = await command(root, verb, ...args);
  assert.equal(result.code, 0, JSON.stringify(result.json));
  return result.json;
}
async function rejected(root, verb, ...args) {
  const result = await command(root, verb, ...args);
  assert.notEqual(result.code, 0, JSON.stringify(result.json));
}

async function save(file, json) {
  await writeFile(file, JSON.stringify(json));
  return file;
}

function hash(object) {
  return createHash("sha256").update(JSON.stringify(object)).digest("hex");
}

// The expected ancestry comes from the individual on-disk event records.
async function rawChain(root) {
  const directory = join(root, "operator-desk", id);
  const files = (await readdir(directory)).sort();
  const chain = [];
  for (const name of files) {
    const { hash: eventHash, ...body } = JSON.parse(await readFile(join(directory, name), "utf8"));
    assert.equal(body.id, id);
    assert.equal(body.rev, chain.length + 1);
    assert.equal(body.previous, chain.at(-1) ?? null);
    assert.equal(eventHash, hash(body));
    chain.push(eventHash);
  }
  return chain;
}

const finding = (root, rev, text) => ok(root, "finding", "--actor", "kim", "--rev", rev, "--text", text);

async function branches(t) {
  const base = await mkdtemp(join(tmpdir(), "aas continuity "));
  t.after(() => rm(base, { recursive: true, force: true }));
  const origin = join(base, "origin"), other = join(base, "other"), shared = join(base, "shared");
  const file = name => join(base, name + ".json");
  await ok(origin, "intake", "--actor", "kim", "--title", "Invoice review");
  const anchor = await save(file("retained checkpoint"), await ok(origin, "checkpoint"));
  await finding(origin, 1, "Confirmed invoice identity");
  const common = await save(file("common history"), await ok(origin, "backup"));
  for (const root of [other, shared]) await ok(root, "restore", "--file", common);
  await finding(origin, 2, "The documented amount agrees");
  await finding(other, 2, "The documented amount differs");
  const selectedPrefix = await save(file("selected partial"), await ok(origin, "backup"));
  const alternatePrefix = await save(file("alternate partial"), await ok(other, "backup"));
  for (const [root, outcome] of [[origin, "accept"], [other, "decline"]]) {
    await ok(root, "recommend", "--actor", "kim", "--rev", 3, "--outcome", outcome, "--reason", "Reviewed invoice arithmetic");
    await ok(root, "decide", "--actor", "auditor", "--rev", 4, "--reason", "Reviewed original invoice");
  }
  const chosen = await rawChain(origin), alternate = await rawChain(other);
  assert.deepEqual(chosen.slice(0, 2), alternate.slice(0, 2));
  assert.notEqual(chosen[2], alternate[2]);
  const left = await save(file("selected backup"), await ok(origin, "backup"));
  const right = await save(file("alternate backup"), await ok(other, "backup"));
  const inputs = ["--left", left, "--right", right, "--anchor", anchor];
  const { plan } = await ok(base, "reconcile", ...inputs);
  const packet = file("choice packet");
  const choice = await ok(base, "choose", ...inputs, "--expect", plan, "--keep", chosen.at(-1),
    "--actor", "lee", "--reason", "Reviewed original arithmetic", "--out", packet);
  const { receipt, ...document } = JSON.parse(await readFile(packet, "utf8"));
  assert.equal(receipt, hash(document));
  assert.equal(receipt, choice.receipt);
  assert.equal(document.keep, chosen.at(-1));
  const sourceBytes = () => Promise.all([anchor, packet, left, right].map(path => readFile(path, "base64")));
  return { base, origin, other, shared, file, anchor, packet, chosen, alternate, sourceBytes, receipt, common, selectedPrefix, alternatePrefix, plan,
    verify: ["--file", packet, "--anchor", anchor, "--receipt", receipt] };
}

test("trace distinguishes opposing equal-length continuations and each partial history against independently hashed raw events", async (t) => {
  const f = await branches(t);
  const before = await f.sourceBytes();
  async function trace(root, expected, eligible) {
    const prior = await rawChain(root);
    const { json, code } = await command(root, "trace-choice", ...f.verify);
    assert.equal(code, eligible ? 0 : 1, JSON.stringify(json));
    assert.equal(json.relation, expected);
    assert.equal(json.eligible, eligible);
    assert.equal(json.current.rev, prior.length);
    assert.equal(json.current.head, prior.at(-1));
    assert.equal(json.selected.head, f.chosen.at(-1));
    assert.equal(json.alternate.head, f.alternate.at(-1));
    assert.deepEqual(await rawChain(root), prior);
  }
  await trace(f.origin, "selected", true);
  await trace(f.other, "alternate", false);
  await trace(f.shared, "shared-prefix", false);
  for (const [copy, relation] of [[f.selectedPrefix, "selected-prefix"], [f.alternatePrefix, "alternate-prefix"]]) {
    const path = join(f.base, relation);
    await ok(path, "restore", "--file", copy);
    await trace(path, relation, false);
  }
  const third = join(f.base, "third branch");
  await ok(third, "restore", "--file", f.common);
  await finding(third, 2, "Supplier will reissue the invoice");
  await trace(third, "divergent", false);
  for (const root of [f.origin, f.other]) await ok(root, "reopen", "--actor", "kim", "--rev", 5, "--reason", "New local review");
  const first = await rawChain(f.origin), opposite = await rawChain(f.other);
  assert.equal(first.length, opposite.length);
  assert.deepEqual(first.slice(0, f.chosen.length), f.chosen);
  assert.deepEqual(opposite.slice(0, f.alternate.length), f.alternate);
  assert.notEqual(first.at(-1), opposite.at(-1));
  await trace(f.origin, "selected-extension", true);
  await trace(f.other, "alternate-extension", false);
  const denied = await command(f.other, "attest-choice", ...f.verify, "--expect-head", opposite.at(-1), "--actor", "kim");
  assert.notEqual(denied.code, 0);
  assert.deepEqual(await rawChain(f.other), opposite);
  const missing = join(f.base, "uncreated store");
  await rejected(missing, "trace-choice", ...f.verify);
  await assert.rejects(readdir(missing), { code: "ENOENT" });
  const damaged = join(f.base, "damaged");
  await ok(damaged, "restore", "--file", f.selectedPrefix);
  const brokenFile = join(damaged, "operator-desk", id, "002.json");
  await writeFile(brokenFile, '{"incomplete"');
  await rejected(damaged, "trace-choice", ...f.verify);
  assert.equal(await readFile(brokenFile, "utf8"), '{"incomplete"');
  assert.deepEqual(await f.sourceBytes(), before);
});

test("attestation preserves the original disposition and recorded choice across a fresh restore", async (t) => {
  const f = await branches(t), target = join(f.base, "landing"), restored = join(f.base, "restarted restore");
  const before = await f.sourceBytes();
  await ok(target, "recover-choice", ...f.verify);
  const decision = (await ok(target, "show")).decision;
  assert.equal(decision.outcome, "accept");
  assert.deepEqual(await rawChain(target), f.chosen);
  const prior = f.chosen.at(-1);
  const packet = JSON.parse(await readFile(f.packet, "utf8"));
  const changedPacket = await save(f.file("changed operator choice"), { ...packet, reason: "Substituted explanation" });
  const wrongReceipt = f.receipt.slice(0, -1) + (f.receipt.endsWith("0") ? "1" : "0");
  const laterPin = await save(f.file("different retained pin"), await ok(target, "checkpoint"));
  for (const invalid of [
    ["--file", changedPacket, "--anchor", f.anchor, "--receipt", f.receipt],
    ["--file", f.packet, "--anchor", f.anchor, "--receipt", wrongReceipt],
    ["--file", f.packet, "--anchor", laterPin, "--receipt", f.receipt],
  ]) {
    await rejected(target, "trace-choice", ...invalid);
    await rejected(target, "attest-choice", ...invalid, "--expect-head", prior, "--actor", "kim");
  }
  await rejected(target, "attest-choice", ...f.verify, "--expect-head", prior, "--actor", "someone-else");
  assert.deepEqual(await rawChain(target), f.chosen);
  const attested = await ok(target, "attest-choice", ...f.verify, "--expect-head", prior, "--actor", "kim");
  assert.equal(attested.rev, f.chosen.length + 1);
  assert.equal(attested.state, "closed");
  assert.deepEqual(attested.decision, decision);
  assert.equal(attested.choice_provenance.length, 1);
  const provenance = attested.choice_provenance[0];
  assert.equal(provenance.receipt, f.receipt);
  assert.equal(provenance.plan, f.plan);
  assert.equal(provenance.selected, prior);
  assert.equal(provenance.selected_rev, f.chosen.length);
  assert.equal(provenance.alternate, f.alternate.at(-1));
  assert.equal(provenance.alternate_rev, f.alternate.length);
  assert.equal(provenance.alternate_outcome, "decline");
  assert.equal(provenance.alternate_actor, "auditor");
  assert.equal(provenance.alternate_reason, "Reviewed original invoice");
  assert.equal(provenance.actor, "kim");
  assert.equal(provenance.observed_head, prior);
  assert.equal(provenance.chooser, "lee");
  assert.equal(provenance.choice_reason, "Reviewed original arithmetic");
  const after = await rawChain(target);
  assert.deepEqual(after.slice(0, -1), f.chosen);
  assert.equal(after.at(-1), attested.head);
  await rejected(target, "attest-choice", ...f.verify, "--expect-head", attested.head, "--actor", "kim");
  assert.deepEqual(await rawChain(target), after);
  const attestedBackup = await ok(target, "backup");
  assert.match(attestedBackup.schema, /\/v2$/);
  assert.match(JSON.parse(await readFile(f.selectedPrefix, "utf8")).schema, /\/v1$/);
  const backup = await save(f.file("attested backup"), attestedBackup);
  await ok(restored, "restore", "--file", backup, "--anchor", f.anchor, "--allow-extension");
  assert.deepEqual(await rawChain(restored), after);
  assert.deepEqual((await ok(restored, "show")).choice_provenance, attested.choice_provenance);
  const verified = await ok(restored, "trace-choice", ...f.verify);
  assert.equal(verified.relation, "selected-extension");
  assert.equal(verified.attested_rev, attested.rev);
  // Standalone restore can validate local journal structure only. Exercise the
  // independently retained receipt against a self-consistent but inaccurate copy.
  const inaccurate = structuredClone(attestedBackup);
  const event = inaccurate.events.at(-1);
  event.data.choice_reason = "Copied from another decision";
  const { hash: ignoredHash, ...eventBody } = event;
  event.hash = hash(eventBody);
  inaccurate.head = event.hash;
  const inaccurateFile = await save(f.file("inaccurate local backup"), inaccurate);
  const inaccurateRoot = join(f.base, "inaccurate local copy");
  await ok(inaccurateRoot, "restore", "--file", inaccurateFile);
  const unchanged = await rawChain(inaccurateRoot);
  await rejected(inaccurateRoot, "trace-choice", ...f.verify);
  await rejected(inaccurateRoot, "attest-choice", ...f.verify, "--expect-head", inaccurate.head, "--actor", "kim");
  assert.deepEqual(await rawChain(inaccurateRoot), unchanged);
  assert.deepEqual(await f.sourceBytes(), before);
});

test("a stale preview and concurrent attestations cannot publish a second marker over a newer head", async (t) => {
  const f = await branches(t), target = join(f.base, "live desk");
  const before = await f.sourceBytes();
  await ok(target, "recover-choice", ...f.verify);
  const preview = await ok(target, "trace-choice", ...f.verify);
  await ok(target, "reopen", "--actor", "kim", "--rev", preview.current.rev, "--reason", "Changed after the preview");
  const changed = await rawChain(target);
  assert.deepEqual(changed.slice(0, -1), f.chosen);
  await rejected(target, "attest-choice", ...f.verify, "--expect-head", preview.current.head, "--actor", "kim");
  assert.deepEqual(await rawChain(target), changed);
  const flags = [...f.verify, "--expect-head", changed.at(-1), "--actor", "kim"];
  const attempts = await Promise.all([command(target, "attest-choice", ...flags), command(target, "attest-choice", ...flags)]);
  assert.equal(attempts.filter(item => item.code === 0).length, 1, JSON.stringify(attempts));
  const current = await ok(target, "show");
  assert.equal(current.choice_provenance.length, 1);
  assert.equal(current.choice_provenance[0].receipt, f.receipt);
  const after = await rawChain(target);
  assert.deepEqual(after.slice(0, -1), changed);
  assert.deepEqual(await f.sourceBytes(), before);
});
