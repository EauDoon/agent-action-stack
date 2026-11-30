import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../bin/aas.mjs", import.meta.url));
const exec = promisify(execFile);

async function store(t) {
  const path = await mkdtemp(join(tmpdir(), "aas recovery "));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function invoke(root, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "desk", ...args.map(String), "--root", root], { timeout: 15_000 });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { code: error.code, json: JSON.parse(error.stdout || error.stderr) };
  }
}
async function ok(root, ...args) {
  const result = await invoke(root, ...args);
  assert.equal(result.code, 0, JSON.stringify(result.json));
  return result.json;
}
async function refused(root, ...args) {
  const result = await invoke(root, ...args);
  assert.notEqual(result.code, 0, JSON.stringify(result.json));
  return result.json;
}
async function saveJson(dir, name, value) {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(value));
  return path;
}
const find = (root, rev, text) => ok(root, "finding", "invoice", "--actor", "anne", "--rev", rev, "--text", text);
const start = root => ok(root, "intake", "invoice", "--actor", "anne", "--title", "Disputed invoice");
async function sourceSnapshot(dir) {
  const rows = [];
  const walk = async (path, relative) => {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative + entry.name;
      const file = join(path, entry.name);
      if (entry.isDirectory()) {
        rows.push([name + "/"]);
        await walk(file, name + "/");
      } else {
        rows.push([name, (await readFile(file)).toString("base64")]);
      }
    }
  };
  await walk(dir, "");
  return rows;
}

test("checkpoint comparison distinguishes an exact backup, longer continuation, older backup and genuinely divergent histories", async (t) => {
  const source = await store(t), other = await store(t), files = await store(t), restored = await store(t);
  await start(source);
  const first = await saveJson(files, "first.json", await ok(source, "backup", "invoice"));
  await ok(other, "restore", "invoice", "--file", first);
  await find(source, 1, "Reviewed supplier invoice");
  await find(other, 1, "Inspected separate evidence");
  const checkpoint = await ok(source, "checkpoint", "invoice");
  assert.equal(checkpoint.rev, 2);
  const anchor = await saveJson(files, "trusted.json", checkpoint);
  const exact = await saveJson(files, "exact.json", await ok(source, "backup", "invoice"));
  const branch = await saveJson(files, "branch.json", await ok(other, "backup", "invoice"));
  await find(source, 2, "Checked all disputed lines");
  const longer = await saveJson(files, "longer.json", await ok(source, "backup", "invoice"));
  const check = (file, ...flags) => invoke(restored, "check-backup", "invoice", "--file", file, "--anchor", anchor, ...flags);
  for (const [candidate, flags, relation, eligible] of [
    [exact, [], "exact", true], [longer, [], "extension", false], [longer, ["--allow-extension"], "extension", true],
    [first, ["--allow-extension"], "shorter", false], [branch, ["--allow-extension"], "divergent", false],
  ]) {
    const outcome = await check(candidate, ...flags);
    assert.equal(outcome.json.relation, relation);
    assert.equal(outcome.json.eligible, eligible);
    assert.equal(outcome.code, eligible ? 0 : 1);
  }
  assert.deepEqual(await readdir(restored), []);
  await refused(restored, "restore", "invoice", "--file", longer, "--anchor", anchor);
  await refused(restored, "restore", "invoice", "--file", branch, "--anchor", anchor, "--allow-extension");
  const recovered = await ok(restored, "restore", "invoice", "--file", longer, "--anchor", anchor, "--allow-extension");
  assert.equal(recovered.rev, 3);
  assert.equal(recovered.head, (await ok(source, "show", "invoice")).head);
});

test("diagnose locates an unreadable tail and salvage copies only the independently pinned prefix without changing the original", async (t) => {
  const source = await store(t), files = await store(t), destination = await store(t), olderDest = await store(t);
  await start(source);
  const older = await saveJson(files, "older.json", await ok(source, "checkpoint", "invoice"));
  await find(source, 1, "First review pass");
  const trusted = await ok(source, "checkpoint", "invoice");
  const anchor = await saveJson(files, "trusted.json", trusted);
  await find(source, 2, "Unconfirmed follow-up");
  const future = await saveJson(files, "future.json", await ok(source, "checkpoint", "invoice"));
  const dir = join(source, "operator-desk", "invoice");
  await writeFile(join(dir, "003.json"), '{"partial":');
  const evidenceDirectory = join(source, "runs", "legacy-record");
  await mkdir(evidenceDirectory, { recursive: true });
  await writeFile(join(evidenceDirectory, "report.json"), JSON.stringify({ local: true }));
  const before = await sourceSnapshot(source);
  const diagnostic = await invoke(source, "diagnose", "invoice");
  assert.equal(diagnostic.json.healthy, false);
  assert.equal(diagnostic.json.issue.revision, 3);
  assert.deepEqual(diagnostic.json.prefix, trusted);
  const salvage = (checkpoint, into) => invoke(source, "salvage", "invoice", "--anchor", checkpoint, "--into", into);
  const wrongCase = await saveJson(files, "wrong-id.json", { ...trusted, id: "another" });
  const wrongHead = await saveJson(files, "wrong-head.json", { ...trusted, head: "0".repeat(64) });
  const malformed = join(files, "malformed.json");
  await writeFile(malformed, '{"rev"');
  for (const invalid of [future, wrongCase, wrongHead, malformed, join(files, "missing.json")]) {
    assert.notEqual((await salvage(invalid, destination)).code, 0);
    assert.deepEqual(await readdir(destination), []);
  }
  assert.notEqual((await salvage(anchor, source)).code, 0);
  assert.notEqual((await salvage(anchor, join(dir, "nested"))).code, 0);
  assert.notEqual((await salvage(anchor, evidenceDirectory)).code, 0);
  assert.deepEqual(await sourceSnapshot(source), before);
  assert.equal((await salvage(anchor, destination)).code, 0);
  assert.deepEqual(await ok(destination, "checkpoint", "invoice"), trusted);
  const destinationBefore = await sourceSnapshot(destination);
  assert.notEqual((await salvage(older, destination)).code, 0);
  assert.deepEqual(await sourceSnapshot(destination), destinationBefore);
  assert.equal((await salvage(older, olderDest)).code, 0);
  assert.equal((await ok(olderDest, "audit", "invoice")).rev, 1);
  assert.deepEqual(await sourceSnapshot(source), before);
});

test("a broken first event yields no salvageable prefix even when later files and a genuine checkpoint survive", async (t) => {
  const source = await store(t), files = await store(t), destination = await store(t);
  await start(source);
  await find(source, 1, "First review pass");
  const anchor = await saveJson(files, "trusted.json", await ok(source, "checkpoint", "invoice"));
  const path = join(source, "operator-desk", "invoice", "001.json");
  const intake = JSON.parse(await readFile(path, "utf8"));
  intake.data.title = "Changed after journaling";
  await writeFile(path, JSON.stringify(intake));
  const before = await sourceSnapshot(source);
  const { json } = await invoke(source, "diagnose", "invoice");
  assert.equal(json.healthy, false);
  assert.equal(json.prefix, null);
  assert.equal(json.issue.revision, 1);
  await refused(source, "salvage", "invoice", "--anchor", anchor, "--into", destination);
  assert.deepEqual(await readdir(destination), []);
  assert.deepEqual(await sourceSnapshot(source), before);
});

test("concurrent salvage publishes one complete anchored case and preserves the original journal", async (t) => {
  const source = await store(t), files = await store(t), destination = await store(t);
  await start(source);
  const first = await ok(source, "checkpoint", "invoice");
  const firstFile = await saveJson(files, "first.json", first);
  await find(source, 1, "Reviewed updated evidence");
  const second = await ok(source, "checkpoint", "invoice");
  const secondFile = await saveJson(files, "second.json", second);
  const before = await sourceSnapshot(source);
  const attempts = await Promise.all([firstFile, secondFile].map(file =>
    invoke(source, "salvage", "invoice", "--anchor", file, "--into", destination)));
  const published = attempts.filter(item => item.code === 0);
  assert.equal(published.length, 1, JSON.stringify(attempts));
  const expected = published[0].json.rev === 1 ? first : second;
  assert.deepEqual(await ok(destination, "checkpoint", "invoice"), expected);
  assert.equal((await ok(destination, "audit", "invoice")).events.length, expected.rev);
  assert.deepEqual(await sourceSnapshot(source), before);
});
