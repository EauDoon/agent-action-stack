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
const id = "credit-separation";
const sha = item => createHash("sha256").update(JSON.stringify(item)).digest("hex");
const edit = (actor, rev) => ["--actor", actor, "--rev", rev];

async function desk(root, command, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "desk", command, id, ...args.map(String), "--root", root], { timeout: 15_000 });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, json: JSON.parse(error.stdout || error.stderr) };
  }
}
async function ok(root, ...args) {
  const r = await desk(root, ...args);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  return r.json;
}
async function refused(root, ...args) {
  const r = await desk(root, ...args);
  assert.notEqual(r.code, 0, JSON.stringify(r.json));
}
async function save(path, doc) {
  await writeFile(path, JSON.stringify(doc));
  return path;
}
async function temporary(t) {
  const base = await mkdtemp(join(tmpdir(), "aas reviewer "));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}
async function records(root) {
  const directory = join(root, "operator-desk", id), events = [];
  for (const file of (await readdir(directory)).sort()) {
    const event = JSON.parse(await readFile(join(directory, file), "utf8"));
    const { hash, ...body } = event;
    assert.equal(body.rev, events.length + 1);
    assert.equal(body.previous, events.at(-1)?.hash ?? null);
    assert.equal(hash, sha(body));
    events.push(event);
  }
  return events;
}
async function installEvidence(root) {
  const b = JSON.parse(await readFile(join(repo, "fixtures/v0.3.0-pins-disputed-review.json"), "utf8"));
  const run = b.manifest.run_id, dir = join(root, "runs", run);
  await mkdir(join(dir, "stages"), { recursive: true });
  await save(join(dir, "manifest.json"), b.manifest);
  await save(join(dir, b.manifest.report), b.report);
  for (const [stage, record] of Object.entries(b.manifest.stages)) {
    if (record.artifact) await save(join(dir, record.artifact), b.stages[stage]);
  }
  return run;
}
const recommend = (who, rev) => [...edit(who, rev), "--outcome", "accept", "--reason", "Amounts reconciled"];
async function previouslyOwned(root) {
  const run = await installEvidence(root);
  await ok(root, "intake", "--actor", "alice", "--title", "Supplier credit case", "--run", run);
  await ok(root, "assign", ...edit("alice", 1), "--to", "anne");
  await ok(root, "finding", ...edit("anne", 2), "--text", "Checked invoice currency");
  await ok(root, "assign", ...edit("anne", 3), "--to", "ian");
  await ok(root, "request", ...edit("ian", 4), "--text", "Identify original credit");
  await ok(root, "answer", ...edit("ian", 5), "--request", 5, "--text", "Credit note 481");
  await ok(root, "assign", ...edit("ian", 6), "--to", "anne");
  await ok(root, "finding", ...edit("anne", 7), "--text", "Compared the line-item total");
  await ok(root, "assign", ...edit("anne", 8), "--to", "mira");
  await ok(root, "recommend", ...recommend("mira", 9));
  return run;
}

function ownerOracle(events, actor) {
  const relevant = new Set(["finding", "request", "answer", "rebind", "recommend", "address-change"]);
  const tenures = [], contributions = [];
  let owner;
  for (const e of events) {
    if (e.verb === "intake" || e.verb === "assign") {
      if (owner === actor) tenures.at(-1).through_rev = e.rev - 1;
      owner = e.verb === "intake" ? e.actor : e.data.to;
      if (owner === actor) tenures.push({ from_rev: e.rev, through_rev: events.length });
    }
    if (owner === actor && actor === e.actor && relevant.has(e.verb)) contributions.push({ rev: e.rev, verb: e.verb });
  }
  return { tenures, contributions, owner };
}

test("protected signoff replays all past owners, including an idle owner and two disjoint periods by one contributor", async t => {
  const base = await temporary(t), source = join(base, "source"), receiver = join(base, "fresh receiver");
  const run = await previouslyOwned(source);
  const original = await records(source);
  const legacy = await ok(source, "reviewer-check", "--actor", "anne");
  assert.equal(legacy.policy, "current-owner");
  assert.equal(legacy.eligible, true);
  const clone = join(base, "legacy outcome");
  await installEvidence(clone);
  await ok(clone, "restore", "--file", await save(join(base, "before.json"), await ok(source, "backup")));
  assert.equal((await ok(clone, "decide", ...edit("anne", 10), "--reason", "Previous owner reviewed")).decision.actor, "anne");
  const reason = "Require a reviewer outside every ownership period";
  await refused(source, "require-independent-review", ...edit("anne", 10), "--reason", reason);
  await refused(source, "require-independent-review", ...edit("mira", 9), "--reason", reason);
  assert.deepEqual(await records(source), original);
  await ok(source, "require-independent-review", ...edit("mira", 10), "--reason", reason);
  const after = await records(source);
  assert.deepEqual(after.slice(0, -1), original);
  await refused(source, "require-independent-review", ...edit("mira", 11), "--reason", "Again");
  const pin = await save(join(base, "held checkpoint.json"), await ok(source, "checkpoint")), archive = join(base, "transfer.json");
  await ok(source, "pack-handoff", "--include-runs", "--checkpoint", pin, "--out", archive);
  await ok(join(base, "unused"), "restore-handoff", "--require-runs", "--file", archive, "--checkpoint", pin, "--into", receiver);
  await rename(source, join(base, "offline sender"));
  assert.deepEqual(await records(receiver), after);
  for (const actor of ["alice", "anne", "ian", "mira", "bea"]) {
    const check = await desk(receiver, "reviewer-check", "--actor", actor);
    const status = check.json, expected = ownerOracle(after, actor);
    assert.deepEqual(status.ownership, expected.tenures);
    assert.deepEqual(status.contributions, expected.contributions);
    assert.equal(status.actor, actor);
    assert.equal(status.id, id);
    assert.equal(status.evidence_status, "matching");
    assert.equal(check.code, expected.tenures.length ? 1 : 0);
    assert.equal(status.head, after.at(-1).hash);
    assert.equal(status.rev, 11);
    assert.equal(status.policy, "all-owners");
    assert.deepEqual(status.activation, { rev: 11, actor: "mira", reason });
    assert.equal(status.role_eligible, !expected.tenures.length);
    assert.equal(status.eligible, !expected.tenures.length);
    if (actor === "bea") continue;
    assert.ok(status.blockers.includes(actor === "mira" ? "current-owner" : "former-owner"));
    for (const verb of ["decide", "return", "request-changes"]) {
      await refused(receiver, verb, ...edit(actor, 11), "--reason", "Review attempted", ...(verb === "request-changes" ? ["--item", "Check amount"] : []));
    }
  }
  assert.deepEqual(await records(receiver), after);
  const dir = join(receiver, "runs", run), offline = join(base, "offline evidence");
  await rename(dir, offline);
  try {
    const unavailable = (await desk(receiver, "reviewer-check", "--actor", "bea")).json;
    assert.equal(unavailable.evidence_status, "missing");
    assert.equal(unavailable.role_eligible, true);
    assert.equal(unavailable.eligible, false);
    assert.ok(unavailable.blockers.includes("evidence-missing"));
    await refused(receiver, "decide", ...edit("bea", 11), "--reason", "Evidence unavailable");
  } finally { await rename(offline, dir); }
  assert.deepEqual(await records(receiver), after);
  // The same independent reviewer can return, request itemized changes, then sign.
  await ok(receiver, "return", ...edit("bea", 11), "--reason", "Review updated total");
  const review = (await desk(receiver, "reviewer-check", "--actor", "bea")).json;
  assert.equal(review.role_eligible, true);
  assert.equal(review.eligible, false);
  assert.ok(review.blockers.includes("no-recommendation"));
  await ok(receiver, "finding", ...edit("mira", 12), "--text", "Updated credit checked");
  await ok(receiver, "recommend", ...recommend("mira", 13));
  await ok(receiver, "request-changes", ...edit("bea", 14), "--reason", "Confirm exact amount", "--item", "Show credit note number");
  await ok(receiver, "address-change", ...edit("mira", 15), "--return", 15, "--item", 1, "--text", "CN-481");
  await ok(receiver, "finding", ...edit("mira", 16), "--text", "Checked final evidence");
  await ok(receiver, "recommend", ...recommend("mira", 17));
  const accepted = await ok(receiver, "decide", ...edit("bea", 18), "--reason", "Completed independent review");
  assert.equal(accepted.decision.actor, "bea");

  await ok(receiver, "reopen", ...edit("mira", 19), "--reason", "Received amended credit note");
  await ok(receiver, "assign", ...edit("mira", 20), "--to", "bea");
  await ok(receiver, "finding", ...edit("bea", 21), "--text", "Checked the amended credit");
  await ok(receiver, "assign", ...edit("bea", 22), "--to", "mira");
  await ok(receiver, "recommend", ...recommend("mira", 23));
  const reopened = await records(receiver), former = (await desk(receiver, "reviewer-check", "--actor", "bea")).json;
  assert.deepEqual(former.ownership, ownerOracle(reopened, "bea").tenures);
  assert.equal(former.eligible, false);
  await refused(receiver, "decide", ...edit("bea", 24), "--reason", "Prior signature");
  assert.deepEqual(await records(receiver), reopened);
  const signed = await ok(receiver, "decide", ...edit("cal", 24), "--reason", "Reviewed amended credit independently");
  assert.equal(signed.decision.actor, "cal");
});
