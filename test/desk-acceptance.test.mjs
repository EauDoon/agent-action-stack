import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checkout = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(checkout, "bin", "aas.mjs");
const legacyFixture = join(checkout, "fixtures", "v0.3.0-pins-disputed-review.json");

async function temporaryStore(t) {
  const store = await mkdtemp(join(tmpdir(), "aas desk acceptance "));
  t.after(() => rm(store, { recursive: true, force: true }));
  return store;
}

// Each operation starts a fresh CLI process so persisted state is the only
// way a later operator, writer or recovery attempt can observe a prior one.
function desk(store, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "desk", ...args.map(String), "--root", store], {
      shell: false, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === null) reject(new Error("Case desk process did not exit normally"));
      else resolve({ code, stdout, stderr });
    });
  });
}

async function ok(store, ...args) {
  const result = await desk(store, ...args);
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

async function rejected(store, ...args) {
  const result = await desk(store, ...args);
  assert.notEqual(result.code, 0, result.stdout);
}

async function copyLegacyRun(store) {
  const bundle = JSON.parse(await readFile(legacyFixture, "utf8"));
  const id = bundle.manifest.run_id;
  const dir = join(store, "runs", id);
  await mkdir(join(dir, "stages"), { recursive: true });
  const files = [
    ["manifest.json", bundle.manifest], ["report.json", bundle.report],
    ...Object.entries(bundle.stages).map(([name, stage]) => [`stages/${name}.json`, stage]),
  ];
  for (const [name, record] of files) await writeFile(join(dir, name), JSON.stringify(record));
  return { id, dir, paths: files.map(([name]) => join(dir, name)) };
}

async function digests(paths) {
  return Promise.all(paths.map(async (file) => createHash("sha256").update(await readFile(file)).digest("hex")));
}

test("desk binds a legacy disputed case, detects later source changes and leaves the source intact", async (t) => {
  const store = await temporaryStore(t);
  const run = await copyLegacyRun(store);
  const original = await digests(run.paths);
  const id = "invoice-17";
  await ok(store, "intake", id, "--actor", "anne", "--title", "Prior disputed invoice", "--run", run.id);
  assert.equal((await ok(store, "drift", id)).status, "matching");
  await ok(store, "finding", id, "--actor", "anne", "--rev", 1, "--text", "Compared the disputed receipt");
  assert.deepEqual(await digests(run.paths), original);
  const reportPath = join(run.dir, "report.json");
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  report.stages.act.outcome = "settled";
  await writeFile(reportPath, JSON.stringify(report));
  const changed = await digests(run.paths);
  assert.notDeepEqual(changed, original);
  assert.equal((await ok(store, "drift", id)).status, "changed");
  assert.deepEqual(await digests(run.paths), changed);
  await rm(run.dir, { recursive: true });
  assert.equal((await ok(store, "drift", id)).status, "missing");
  assert.equal((await ok(store, "audit", id)).rev, 2);
});

test("same-revision processes elect one writer and a stale retry leaves the journal unchanged", async (t) => {
  const store = await temporaryStore(t);
  const id = "queue-41";
  await ok(store, "intake", id, "--actor", "anne", "--title", "Parallel review", "--priority", "high");
  await ok(store, "assign", id, "--actor", "anne", "--to", "mira", "--rev", 1);
  await rejected(store, "assign", id, "--actor", "anne", "--to", "tess", "--rev", 2);
  const attempts = await Promise.all(["First local observation", "Second local observation"].map((text) =>
    desk(store, "finding", id, "--actor", "mira", "--rev", 2, "--text", text)));
  assert.equal(attempts.filter(({ code }) => code === 0).length, 1, JSON.stringify(attempts));
  const audit = await ok(store, "audit", id);
  assert.equal(audit.rev, 3);
  assert.equal(audit.events.length, 3);
  await rejected(store, "finding", id, "--actor", "mira", "--rev", 2, "--text", "Delayed retry");
  assert.deepEqual(await ok(store, "audit", id), audit);
  const queue = await ok(store, "queue", "--owner", "mira", "--priority", "high");
  assert.deepEqual(queue.cases.map((item) => item.id), [id]);
});

test("closed decisions survive transfer and invalid recovery leaves the destination reusable", async (t) => {
  const origin = await temporaryStore(t);
  const destination = await temporaryStore(t);
  const id = "decision-24";
  const reason = "The reviewer checked the receipt";
  await ok(origin, "intake", id, "--actor", "anne", "--title", "Decision transfer");
  await rejected(origin, "recommend", id, "--actor", "anne", "--rev", 1, "--outcome", "accept", "--reason", reason);
  await ok(origin, "finding", id, "--actor", "anne", "--rev", 1, "--text", "Observed an intact receipt");
  await ok(origin, "recommend", id, "--actor", "anne", "--rev", 2, "--outcome", "accept", "--reason", reason);
  await rejected(origin, "decide", id, "--actor", "anne", "--rev", 3, "--reason", "Self review");
  await ok(origin, "decide", id, "--actor", "tess", "--rev", 3, "--reason", "Independent review recorded");
  const audit = await ok(origin, "audit", id);
  const state = await ok(origin, "show", id);
  const backup = await desk(origin, "backup", id);
  assert.equal(backup.code, 0, backup.stderr);
  const file = join(origin, "transfer.json");
  await writeFile(file, backup.stdout.slice(0, -12));
  await rejected(destination, "restore", id, "--file", file);
  await writeFile(file, backup.stdout.replace(reason, "Changed outside the desk"));
  await rejected(destination, "restore", id, "--file", file);
  await rejected(destination, "show", id);
  await writeFile(file, backup.stdout);
  await rejected(destination, "restore", "different-case", "--file", file);
  await ok(destination, "restore", id, "--file", file);
  assert.deepEqual(await ok(destination, "show", id), state);
  assert.deepEqual(await ok(destination, "audit", id), audit);
  await rejected(destination, "restore", id, "--file", file);
  assert.deepEqual(await ok(destination, "audit", id), audit);
});

test("queue cursors skip non-case files and still reach valid cases after a damaged journal", async (t) => {
  const store = await temporaryStore(t);
  const make = (id) => ok(store, "intake", id, "--actor", "anne", "--title", id);
  await make("case-first");
  await make("case-last");
  const journal = join(store, "operator-desk");
  await writeFile(join(journal, "_stray"), "unrelated local file");
  await mkdir(join(journal, "case-incomplete"));
  const page1 = await ok(store, "queue", "--limit", 1);
  assert.deepEqual(page1.cases.map(item => item.id), ["case-first"]);
  assert.equal(page1.next_cursor, "case-first");
  const page2 = await ok(store, "queue", "--limit", 1, "--after", page1.next_cursor);
  assert.deepEqual(page2.cases, []);
  assert.deepEqual(page2.unavailable, ["case-incomplete"]);
  const page3 = await ok(store, "queue", "--limit", 1, "--after", page2.next_cursor);
  assert.deepEqual(page3.cases.map(item => item.id), ["case-last"]);
  assert.equal(page3.next_cursor, null);
});
