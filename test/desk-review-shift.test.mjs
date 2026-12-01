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
const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex");
async function desk(root, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "desk", ...args.map(String), "--root", root], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, json: JSON.parse(error.stdout || error.stderr) };
  }
}
async function ok(root, ...args) {
  const result = await desk(root, ...args);
  assert.equal(result.code, 0, JSON.stringify(result.json));
  return result.json;
}
async function refuse(root, ...args) {
  const result = await desk(root, ...args);
  assert.notEqual(result.code, 0, JSON.stringify(result.json));
  return result.json;
}
async function temp(t) {
  const base = await mkdtemp(join(tmpdir(), "aas intake review "));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}
async function save(path, doc) {
  await writeFile(path, JSON.stringify(doc));
  return path;
}
async function raw(root, id) {
  const records = [], dir = join(root, "operator-desk", id);
  for (const name of (await readdir(dir)).sort()) {
    const event = JSON.parse(await readFile(join(dir, name), "utf8"));
    const { hash: recorded, ...body } = event;
    assert.equal(body.id, id);
    assert.equal(body.rev, records.length + 1);
    assert.equal(body.previous, records.at(-1)?.hash ?? null);
    assert.equal(hash(body), recorded);
    records.push(event);
  }
  return records;
}

const priorities = ["high", "normal", "low"];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const edit = (actor, rev) => ["--actor", actor, "--rev", rev];

async function installRun(store, exportDoc) {
  const path = join(store, "runs", exportDoc.manifest.run_id);
  await mkdir(join(path, "stages"), { recursive: true });
  await save(join(path, "manifest.json"), exportDoc.manifest);
  await save(join(path, exportDoc.manifest.report), exportDoc.report);
  for (const [name, stage] of Object.entries(exportDoc.manifest.stages)) {
    if (stage.artifact) await save(join(path, stage.artifact), exportDoc.stages[name]);
  }
}

async function caseFixture(root, id, priority, priorOwners, { status = "recommended", run, protect = true } = {}) {
  const owners = [...priorOwners, "kim"];
  let state = await ok(root, "intake", id, "--actor", owners[0], "--title", "Invoice " + id,
    "--priority", priority, ...(run ? ["--run", run] : []));
  for (let i = 1; i < owners.length; i++) {
    state = await ok(root, "assign", id, ...edit(owners[i - 1], state.rev), "--to", owners[i]);
  }
  if (protect) state = await ok(root, "require-independent-review", id, ...edit("kim", state.rev), "--reason", "Keep owners out of signoff");
  if (status === "review") return;
  state = await ok(root, "finding", id, ...edit("kim", state.rev), "--text", "Inspected the receipt");
  state = await ok(root, "recommend", id, ...edit("kim", state.rev), "--outcome", "accept", "--reason", "Amount agreed");
  if (status === "closed") await ok(root, "decide", id, ...edit("other", state.rev), "--reason", "Accepted independently");
}

async function oracle(root, ids, roster, available) {
  const cases = [];
  for (const id of ids) {
    const events = await raw(root, id);
    let pending = false;
    for (const event of events) {
      if (event.verb === "recommend") pending = true;
      if (["decide", "return", "request-changes", "reopen", "rebind"].includes(event.verb)) pending = false;
    }
    if (!pending) continue;
    const owners = events.filter(e => e.verb === "intake" || e.verb === "assign").map(e => e.verb === "intake" ? e.actor : e.data.to);
    const excluded = events.some(e => e.verb === "require-independent-review") ? owners : owners.slice(-1);
    const source = events[0].data.source;
    const evidence = !source ? "unbound" : available.get(source.run) === source.sha256 ? "matching" : "missing";
    const eligible = roster.filter(({actor}) => evidence !== "missing" && !excluded.includes(actor)).map(item => item.actor).sort(compare);
    cases.push({ id, priority: events[0].data.priority, head: events.at(-1).hash, rev: events.length, eligible, evidence });
  }
  return cases.sort((a,b) => priorities.indexOf(a.priority) - priorities.indexOf(b.priority) || compare(a.id, b.id));
}

// Enumerate every allocation, including leaving a case unassigned. Ordering of
// the chosen-case bit string is the independently specified secondary objective.
function optimum(cases, roster) {
  const remaining = new Map(roster.map(({actor,capacity}) => [actor,capacity]));
  let best = { count: -1, bits: "" };
  function visit(index, count, bits) {
    if (index === cases.length) {
      if (count > best.count || (count === best.count && bits > best.bits)) best = { count, bits };
      return;
    }
    visit(index + 1, count, bits + "0");
    for (const actor of cases[index].eligible) {
      const slots = remaining.get(actor);
      if (!slots) continue;
      remaining.set(actor, slots - 1);
      visit(index + 1, count + 1, bits + "1");
      remaining.set(actor, slots);
    }
  }
  visit(0, 0, "");
  return best;
}

async function checkPlan(root, ids, actors, rosterFile, available) {
  const cases = await oracle(root, ids, actors, available), expected = optimum(cases, actors);
  const report = await ok(root, "plan-reviews", "--roster", rosterFile);
  assert.equal(report.complete, true);
  assert.equal(report.scanned, ids.length);
  assert.deepEqual(report.unavailable, []);
  assert.equal(report.assigned_count, expected.count);
  assert.deepEqual(report.cases.map(c => c.id).sort(compare), cases.map(c => c.id).sort(compare));
  const output = new Map(report.cases.map(c => [c.id, c]));
  assert.equal(cases.map(c => output.get(c.id).assigned === null ? "0" : "1").join(""), expected.bits);
  const counts = new Map();
  for (const c of cases) {
    const row = output.get(c.id);
    assert.equal(row.rev, c.rev);
    assert.equal(row.head, c.head);
    assert.equal(row.evidence_status, c.evidence);
    assert.deepEqual([...row.eligible_reviewers].sort(compare), c.eligible);
    if (row.assigned !== null) {
      assert.ok(c.eligible.includes(row.assigned));
      assert.equal(row.reason, null);
      counts.set(row.assigned, (counts.get(row.assigned) ?? 0) + 1);
    } else {
      const reason = c.evidence === "missing" ? "evidence-missing" : c.eligible.length ? "capacity" : "no-eligible-reviewer";
      assert.equal(row.reason, reason);
    }
  }
  for (const { actor, capacity } of actors) assert.ok((counts.get(actor) ?? 0) <= capacity);
  return report;
}

test("one constrained reviewer can clear both pending cases only when the flexible case is reassigned", async t => {
  const base = await temp(t), root = join(base, "desk");
  const actors = [{ actor: "ana", capacity: 1 }, { actor: "bea", capacity: 1 }];
  const roster = await save(join(base, "shift.json"), { reviewers: actors });
  await caseFixture(root, "a-flex", "high", []);
  await caseFixture(root, "b-only", "high", ["bea"]);
  const before = await Promise.all(["a-flex", "b-only"].map(id => raw(root, id)));
  const verified = await checkPlan(root, ["a-flex", "b-only"], actors, roster, new Map());
  assert.deepEqual(Object.fromEntries(verified.cases.map(c => [c.id,c.assigned])), { "a-flex": "bea", "b-only": "ana" });
  const reordered = await save(join(base, "reverse.json"), { reviewers: [...actors].reverse() });
  assert.deepEqual(await ok(root, "plan-reviews", "--roster", reordered, "--expect", verified.plan), verified);
  assert.deepEqual(await Promise.all(["a-flex", "b-only"].map(id => raw(root, id))), before);
  for (const c of verified.cases) {
    const closed = await ok(root, "decide", c.id, ...edit(c.assigned, c.rev), "--reason", "Completed assigned synthetic review");
    assert.equal(closed.decision.actor, c.assigned);
  }
  await refuse(root, "plan-reviews", "--roster", roster, "--expect", verified.plan);
});

test("restored multi-case shifts match exhaustive assignments, sort tied cases and refuse to pin incomplete coverage", async t => {
  const base = await temp(t), sender = join(base, "sender"), recipient = join(base, "receiver");
  const fixture = JSON.parse(await readFile(join(repo, "fixtures/v0.3.0-pins-disputed-review.json"), "utf8"));
  await installRun(sender, fixture);
  const rows = [
    ["a-flex", "high", ["cy"]], ["b-only", "high", ["bea", "cy"]], ["c-first", "normal", ["ana"]],
    ["d-next", "normal", ["ana", "bea"]], ["e-low", "low", [], { protect: false }],
    ["f-none", "high", ["ana", "bea", "cy"]], ["g-bound", "high", [], { run: fixture.manifest.run_id }],
    ["h-open", "high", [], { status: "review" }], ["i-closed", "high", [], { status: "closed" }],
  ];
  const ids = rows.map(row => row[0]);
  for (const [id, priority, owners, options] of rows) {
    await caseFixture(sender, id, priority, owners, options);
    const file = await save(join(base, id + ".backup.json"), await ok(sender, "backup", id));
    const pin = await save(join(base, id + ".checkpoint.json"), await ok(sender, "checkpoint", id));
    await ok(recipient, "restore", id, "--file", file, "--anchor", pin);
  }
  await rename(sender, join(base, "sender disconnected"));
  const actors = [{ actor: "bea", capacity: 1 }, { actor: "ana", capacity: 1 }, { actor: "cy", capacity: 1 }];
  const roster = await save(join(base, "shift.json"), { reviewers: actors });
  const original = await Promise.all(ids.map(id => raw(recipient, id)));
  const missing = await checkPlan(recipient, ids, actors, roster, new Map());
  assert.deepEqual(missing.cases.filter(row => row.assigned !== null).map(row => row.id).sort(compare), ["a-flex", "b-only", "c-first"]);
  const expanded = actors.map(reviewer => ({ ...reviewer, capacity: reviewer.actor === "bea" ? 2 : 1 }));
  const more = await save(join(base, "extra-slot.json"), { reviewers: expanded });
  const four = await checkPlan(recipient, ids, expanded, more, new Map());
  assert.equal(four.assigned_count, 4);
  await refuse(recipient, "plan-reviews", "--roster", more, "--expect", missing.plan);
  await installRun(recipient, fixture);
  const available = new Map([[fixture.manifest.run_id, hash(fixture)]]);
  const matching = await checkPlan(recipient, ids, actors, roster, available);
  assert.notEqual(matching.plan, missing.plan);
  await refuse(recipient, "plan-reviews", "--roster", roster, "--expect", missing.plan);
  assert.deepEqual(await Promise.all(ids.map(id => raw(recipient, id))), original);
  // Changing the pending journal head invalidates a pin even when the roster
  // never owned the case and the entire case-to-reviewer matrix stays identical.
  const earlier = matching.cases.find(c => c.id === "e-low");
  await ok(recipient, "require-independent-review", "e-low", ...edit("kim", earlier.rev), "--reason", "Formalize reviewer separation");
  const updated = await checkPlan(recipient, ids, actors, roster, available);
  const later = updated.cases.find(c => c.id === "e-low");
  assert.deepEqual(later.eligible_reviewers, earlier.eligible_reviewers);
  assert.notEqual(later.head, earlier.head);
  await refuse(recipient, "plan-reviews", "--roster", roster, "--expect", matching.plan);
  // Change only a non-pending case. Coverage includes this case's observed head.
  const open = await ok(recipient, "show", "h-open");
  await ok(recipient, "finding", "h-open", ...edit("kim", open.rev), "--text", "Still in review");
  await refuse(recipient, "plan-reviews", "--roster", roster, "--expect", updated.plan);
  const healthy = await checkPlan(recipient, ids, actors, roster, available);
  const corrupt = join(recipient, "operator-desk", "m-unavailable");
  await mkdir(corrupt);
  await writeFile(join(corrupt, "001.json"), '{"partial":');
  const partial = await ok(recipient, "plan-reviews", "--roster", roster);
  assert.equal(partial.complete, false);
  assert.equal(partial.plan, null);
  assert.deepEqual(partial.unavailable, ["m-unavailable"]);
  assert.equal(partial.scanned, ids.length + 1);
  assert.equal(partial.assigned_count, healthy.assigned_count);
  await refuse(recipient, "plan-reviews", "--roster", roster, "--expect", healthy.plan);
  assert.equal(await readFile(join(corrupt, "001.json"), "utf8"), '{"partial":');
});
