import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../bin/aas.mjs", import.meta.url));
const exec = promisify(execFile);
const id = "credit-240";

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
  const r = await command(root, verb, ...args);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  return r.json;
}
async function refused(root, verb, ...args) {
  const r = await command(root, verb, ...args);
  assert.notEqual(r.code, 0, JSON.stringify(r.json));
}
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function save(file, data) {
  await writeFile(file, JSON.stringify(data));
  return file;
}
async function raw(root) {
  const dir = join(root, "operator-desk", id), events = [];
  for (const name of (await readdir(dir)).sort()) {
    const event = JSON.parse(await readFile(join(dir, name), "utf8"));
    const { hash: claimed, ...body } = event;
    assert.equal(body.id, id);
    assert.equal(body.rev, events.length + 1);
    assert.equal(body.previous, events.at(-1)?.hash ?? null);
    assert.equal(hash(body), claimed);
    events.push(event);
  }
  return events;
}
async function choose(master, other, anchor, tag, base) {
  const file = name => join(base, tag + "-" + name + ".json");
  const winning = await raw(master), losing = await raw(other);
  const left = await save(file("winner"), await ok(master, "backup"));
  const right = await save(file("loser"), await ok(other, "backup"));
  const inputs = ["--left", left, "--right", right, "--anchor", anchor];
  const plan = (await ok(master, "reconcile", ...inputs)).plan;
  const packet = file("choice"), reason = "Compared both sets of evidence for " + tag;
  const { receipt } = await ok(master, "choose", ...inputs, "--expect", plan, "--keep", winning.at(-1).hash,
    "--actor", "manager", "--reason", reason, "--out", packet);
  const doc = JSON.parse(await readFile(packet, "utf8"));
  const { receipt: recorded, ...body } = doc;
  assert.equal(receipt, recorded);
  assert.equal(hash(body), receipt);
  assert.deepEqual(body.journals.find(events => events.at(-1).hash === winning.at(-1).hash), winning);
  assert.deepEqual(body.journals.find(events => events.at(-1).hash === losing.at(-1).hash), losing);
  await ok(master, "attest-choice", "--file", packet, "--anchor", anchor, "--receipt", receipt,
    "--expect-head", winning.at(-1).hash, "--actor", "kim");
  return { packet, anchor, receipt, winning, losing, reason, doc, pin: JSON.parse(await readFile(anchor, "utf8")) };
}

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "aas evidence handoff "));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sender = join(base, "sender"), receiver = join(base, "receiver");
  await mkdir(sender);
  await mkdir(receiver);
  const file = name => join(sender, name + ".json");
  const master = join(sender, "current");
  await ok(master, "intake", "--actor", "kim", "--title", "Invoice credit assessment");
  const proofs = [];
  for (const round of [1, 2]) {
    if (round === 2) await ok(master, "reopen", "--actor", "kim", "--rev", 5, "--reason", "A supplemental credit note arrived");
    const start = await raw(master);
    const anchor = await save(file("pin-" + round), await ok(master, "checkpoint"));
    await ok(master, "finding", "--actor", "kim", "--rev", start.length, "--text", "Reviewed line items for cycle " + round);
    const common = await save(file("shared-" + round), await ok(master, "backup"));
    const other = join(sender, "countercase-" + round);
    await ok(other, "restore", "--file", common);
    if (round === 2) {
      // Only the second losing branch records this choice.
      const nestedOther = join(sender, "nested countercase");
      await ok(nestedOther, "restore", "--file", common);
      const nestedPin = await save(file("nested pin"), await ok(other, "checkpoint"));
      for (const [root, text] of [[other, "A prior credit was found"], [nestedOther, "No prior credit was found"]]) {
        await ok(root, "finding", "--actor", "kim", "--rev", start.length + 1, "--text", text);
      }
      proofs.push(await choose(other, nestedOther, nestedPin, "nested credit", sender));
    }
    for (const [root, outcome] of [[master, round === 1 ? "accept" : "decline"], [other, round === 1 ? "decline" : "accept"]]) {
      const current = await raw(root);
      await ok(root, "recommend", "--actor", "kim", "--rev", current.length, "--outcome", outcome, "--reason", "Invoice recommendation " + outcome);
      await ok(root, "decide", "--actor", "auditor", "--rev", current.length + 1, "--reason", "Reviewed cycle " + round);
    }
    proofs.push(await choose(master, other, anchor, "invoice cycle " + round, sender));
  }
  const events = await raw(master), [first, nested, last] = proofs;
  assert.equal(events.length, 10);
  assert.deepEqual(events.filter(e => e.verb === "attest-choice").map(e => e.data.receipt), [first.receipt, last.receipt]);
  assert.ok(last.losing.some(e => e.verb === "attest-choice" && e.data.receipt === nested.receipt));
  assert.ok(!last.winning.some(e => e.verb === "attest-choice" && e.data.receipt === nested.receipt));
  const final = await ok(master, "checkpoint");
  assert.equal(final.head, events.at(-1).hash);
  const pin = await save(join(receiver, "independently held final.json"), final);
  const evidence = join(sender, "evidence");
  await mkdir(evidence);
  for (const p of proofs) await writeFile(join(evidence, p.receipt + ".json"), await readFile(p.packet));
  return { base, sender, receiver, master, evidence, pin, proofs, events, final };
}

async function directoryDigest(path) {
  const entries = [];
  for (const item of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = join(path, item.name);
    entries.push([item.name, item.isDirectory() ? await directoryDigest(file) : createHash("sha256").update(await readFile(file)).digest("hex")]);
  }
  return hash(entries);
}

test("handoff with a losing-branch-only receipt reaches a clean recipient and rejects incomplete or substituted evidence", async (t) => {
  const f = await fixture(t), [first, nested, last] = f.proofs;
  const pkg = join(f.receiver, "handoff package.json"), empty = join(f.receiver, "no local cases");
  const receipts = f.proofs.map(p => p.receipt).sort();
  const sourceBefore = await directoryDigest(f.sender);
  const pack = await ok(f.master, "pack-handoff", "--checkpoint", f.pin, "--evidence", f.evidence, "--out", pkg);
  assert.deepEqual(pack.receipts, receipts);
  assert.equal(pack.rev, f.events.length);
  assert.equal(pack.head, f.events.at(-1).hash);
  const document = JSON.parse(await readFile(pkg, "utf8"));
  assert.deepEqual(document.history.events, f.events);
  assert.deepEqual(Object.keys(document.packets).sort(), receipts);
  for (const p of f.proofs) assert.deepEqual(document.packets[p.receipt], p.doc);

  await t.test("sender refuses incomplete evidence and preserves originals", async () => {
    const partial = join(f.receiver, "partial evidence");
    await mkdir(partial);
    for (const p of [first, last]) await writeFile(join(partial, p.receipt + ".json"), await readFile(p.packet));
    const out = join(f.receiver, "unexpected-output.json");
    await refused(f.master, "pack-handoff", "--checkpoint", f.pin, "--evidence", partial, "--out", out);
    await assert.rejects(readFile(out), { code: "ENOENT" });
    assert.equal(await directoryDigest(f.sender), sourceBefore);
  });

  await t.test("recipient refuses incomplete or inconsistent evidence and an equal-revision opposing checkpoint before writing", async () => {
    const nestedMissing = structuredClone(document);
    delete nestedMissing.packets[nested.receipt];
    const replaced = structuredClone(document);
    replaced.packets[nested.receipt] = first.doc;
    const extra = structuredClone(document);
    extra.packets['0'.repeat(64)] = first.doc;
    // An independently retained tip can match a locally consistent journal
    // whose case author copied a rationale from the wrong choice.
    const inaccurate = structuredClone(document);
    const event = inaccurate.history.events.at(-1);
    event.data.choice_reason = "Copied from a different historical choice";
    const body = { ...event };
    delete body.hash;
    event.hash = hash(body);
    inaccurate.history.head = event.hash;
    const inaccuratePin = await save(join(f.receiver, "inaccurate local tip.json"), { ...f.final, head: event.hash });
    const wrongPin = await save(join(f.receiver, "countercase checkpoint.json"), { ...f.final, head: last.losing[f.final.rev - 1].hash });
    assert.notEqual(JSON.parse(await readFile(wrongPin, "utf8")).head, f.final.head);
    for (const [name, data, pin] of [["missing", nestedMissing, f.pin], ["replaced", replaced, f.pin], ["extra", extra, f.pin], ["inaccurate-rationale", inaccurate, inaccuratePin], ["wrong-pin", document, wrongPin]]) {
      const bad = await save(join(f.receiver, name + ".json"), data);
      const dest = join(f.receiver, "refused " + name);
      await refused(empty, "check-handoff", "--file", bad, "--checkpoint", pin);
      await refused(empty, "restore-handoff", "--file", bad, "--checkpoint", pin, "--into", dest);
      await assert.rejects(readdir(dest), { code: "ENOENT" });
    }
    assert.equal(await directoryDigest(f.sender), sourceBefore);
  });

  await t.test("fresh recipient replays both root choices and the archived losing-only choice without sender paths", async () => {
    const offline = join(f.base, "sender offline");
    await rename(f.sender, offline);
    try {
      const before = await directoryDigest(f.receiver);
      const verified = await ok(empty, "check-handoff", "--file", pkg, "--checkpoint", f.pin);
      assert.deepEqual(verified.receipts, receipts);
      assert.equal(await directoryDigest(f.receiver), before);
      const dest = join(f.receiver, "restored");
      const options = ["--file", pkg, "--checkpoint", f.pin, "--into", dest];
      const attempts = await Promise.all([command(empty, "restore-handoff", ...options), command(empty, "restore-handoff", ...options)]);
      assert.equal(attempts.filter(result => result.code === 0).length, 1, JSON.stringify(attempts));
      assert.deepEqual(await raw(dest), f.events);
      const landed = await directoryDigest(dest);
      await refused(empty, "restore-handoff", ...options);
      assert.equal(await directoryDigest(dest), landed);
      const recovered = join(dest, "handoff-evidence");
      for (const p of f.proofs) {
        const packetFile = join(recovered, p.receipt + ".json"), anchorFile = join(recovered, p.receipt + ".checkpoint.json");
        assert.deepEqual(JSON.parse(await readFile(packetFile, "utf8")), p.doc);
        assert.deepEqual(JSON.parse(await readFile(anchorFile, "utf8")), p.pin);
        const flags = ["--file", packetFile, "--anchor", anchorFile, "--receipt", p.receipt];
        const inspected = await ok(dest, "inspect-choice", ...flags);
        assert.equal(inspected.reason, p.reason);
        const trace = await command(dest, "trace-choice", ...flags);
        assert.equal(trace.code, p === nested ? 1 : 0);
        assert.equal(trace.json.relation, p === nested ? "divergent" : "selected-extension");
      }
    } finally { await rename(offline, f.sender); }
    assert.equal(await directoryDigest(f.sender), sourceBefore);
  });
});
