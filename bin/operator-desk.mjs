import { constants, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CHILD_JSON_LIMIT, exportRunBundle, isValidRunId, readBoundedCaseJson, UsageError } from "./aas.mjs";
import { advanceVerified, digest, historyVersion, openChangeCount, identifier, makeEvent, MAX_EVENTS, portableId, PRIORITIES, replay, reviewerRole, STATES } from "./desk-journal.mjs";

import { planReviewShift, readReviewerRoster } from "./desk-review-shift.mjs";
import { reviewRebind } from "./desk-rebind-review.mjs";
import { referencedRuns, runDocuments, RUN_HANDOFF_SCHEMA } from "./desk-run-handoff.mjs";
import { collectEvidence, HANDOFF_BYTES, HANDOFF_SCHEMA, makeArchive, PACKET_BYTES, requireExactTip } from "./desk-handoff.mjs";
import { choiceProvenance, compareHistories, makeChoice, traceChoice, verifyChoice } from "./desk-reconciliation.mjs";

function backupSchema(events) {
  return "agent-action-stack.operator-history/v" + historyVersion(events);
}
const checkpointSchema = "agent-action-stack.operator-checkpoint/v1";
const pendingFile = /^\.pending-[a-f0-9-]{36}$/;
const forkInputs = ["left", "right", "anchor"];
const choiceInputs = ["file", "anchor", "receipt"];
const fields = {
  "plan-reviews": ["roster", "expect?"],
  "pack-handoff": ["checkpoint", "evidence?", "include-runs?", "run-bundles?", "out"],
  "check-handoff": ["file", "checkpoint", "require-runs?"], "restore-handoff": ["file", "checkpoint", "require-runs?", "into"],
  reconcile: forkInputs, choose: [...forkInputs, "expect", "keep", "actor", "reason", "out"],
  "inspect-choice": choiceInputs, "recover-choice": choiceInputs, "trace-choice": choiceInputs,
  "attest-choice": [...choiceInputs, "expect-head", "actor"],
  intake: ["actor", "title", "priority?", "run?"], queue: ["owner?", "state?", "priority?", "after?", "limit?"],
  show: [], audit: [], backup: [], drift: [], restore: ["file", "anchor?", "allow-extension?"],
  checkpoint: [], diagnose: ["anchor?"], "check-backup": ["file", "anchor", "allow-extension?"], salvage: ["anchor", "into"],
  assign: ["actor", "rev", "to"], finding: ["actor", "rev", "text"], request: ["actor", "rev", "text"],
  answer: ["actor", "rev", "request", "text"], recommend: ["actor", "rev", "outcome", "reason"],
  decide: ["actor", "rev", "reason"], return: ["actor", "rev", "reason"], reopen: ["actor", "rev", "reason"],
  "reviewer-check": ["actor"], "require-independent-review": ["actor", "rev", "reason"],
  changes: [], "request-changes": ["actor", "rev", "reason", "item"],
  "address-change": ["actor", "rev", "return", "item", "text"],
  rebind: ["actor", "rev", "run", "reason"],
  "review-rebind": ["run", "baseline?"], "apply-rebind": ["run", "baseline?", "expect", "actor", "reason"],
};

function parse(args) {
  const [verb, ...tokens] = args;
  if (!Object.hasOwn(fields, verb)) throw new UsageError("Unknown desk command. See aas desk help.");
  const id = ["queue", "plan-reviews"].includes(verb) ? null : identifier(tokens.shift());
  const opts = {};
  let json = false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "--json" && !json) { json = true; continue; }
    const key = tokens[i].slice(2);
    const repeatItem = verb === "request-changes" && key === "item";
    if (!tokens[i].startsWith("--") || !fields[verb].some(field => field.replace("?", "") === key) ||
      (Object.hasOwn(opts, key) && !repeatItem)) {
      throw new UsageError("Invalid, repeated or missing desk option.");
    }
    if (["allow-extension", "include-runs", "require-runs"].includes(key)) opts[key] = true;
    else {
      if (!tokens[i + 1] || tokens[i + 1].startsWith("--")) throw new UsageError("Missing value for --" + key);
      const value = tokens[++i];
      if (repeatItem) (opts.item ??= []).push(value);
      else opts[key] = value;
    }
  }
  for (const field of fields[verb]) {
    if (!field.endsWith("?") && !Object.hasOwn(opts, field)) throw new UsageError("Required option --" + field);
  }
  if (opts["allow-extension"] && !opts.anchor) throw new UsageError("--allow-extension requires --anchor.");
  if (opts["run-bundles"] && !opts["include-runs"]) throw new UsageError("--run-bundles requires --include-runs.");
  const numbers = ["rev", "limit", "request", "return"];
  if (verb === "address-change") numbers.push("item");
  for (const key of numbers) {
    if (Object.hasOwn(opts, key)) {
      if (!/^[1-9][0-9]{0,2}$/.test(opts[key])) throw new UsageError("Expected a positive integer for --" + key);
      opts[key] = Number(opts[key]);
    }
  }
  return { verb, id, opts };
}

function directory(path, create = false) {
  // The operator chooses the root. Reject links anywhere from that root's volume
  // to the journal; resolving paths through realpath would silently follow them.
  const parent = dirname(path);
  if (parent !== path) directory(parent, create);
  let entry;
  try { entry = lstatSync(path); }
  catch (error) {
    if (error.code !== "ENOENT" || !create) throw error;
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (race) { if (race.code !== "EEXIST") throw race; }
    entry = lstatSync(path);
  }
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Desk requires real directories.");
}

const eventFile = rev => String(rev).padStart(3, "0") + ".json";
function readHistory(store, id) {
  const dir = join(store, id);
  directory(dir);
  const files = readdirSync(dir).filter(name => !pendingFile.test(name)).sort();
  if (!files.length || files.length > MAX_EVENTS || files.some((name, index) => name !== eventFile(index + 1))) {
    throw new Error("Case history is incomplete or exceeds its event budget.");
  }
  return files.map(name => readBoundedCaseJson(join(dir, name), 8192));
}

function syncDirectory(dir) {
  // Windows does not expose directory fsync through node:fs.
  if (process.platform !== "win32") {
    const fd = openSync(dir, constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
function writeEvent(path, event) {
  writeFileSync(path, JSON.stringify(event) + "\n", { flag: "wx", mode: 0o600, flush: true });
}
function publishNew(store, id, events) {
  directory(store, true);
  const dest = join(store, id);
  if (lstatSync(dest, { throwIfNoEntry: false })) throw new Error("Case already exists.");
  const staging = mkdtempSync(join(store, ".new-"));
  try {
    for (const event of events) writeEvent(join(staging, eventFile(event.rev)), event);
    syncDirectory(staging);
    renameSync(staging, dest); // existing case directories are nonempty
    syncDirectory(store);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

function publishExclusive(target, value, conflictMessage) {
  const dir = dirname(target);
  const pending = join(dir, ".pending-" + randomUUID());
  // Only clean up files we created. A failed write or link leaves the
  // published target untouched, including concurrent writes to that target.
  const fd = openSync(pending, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value) + "\n", "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(pending, target); }
    catch (error) {
      if (error.code === "EEXIST") throw new Error(conflictMessage);
      throw error;
    }
    syncDirectory(dir);
  } finally { unlinkSync(pending); }
}

function append(store, id, event) {
  publishExclusive(join(store, id, eventFile(event.rev)), event, "Stale revision. Read the case and retry.");
}

function nativeRun(root, run) {
  if (!isValidRunId(run) || run.length > 200 || /[. ]$/.test(run) ||
    /^(con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(run)) throw new UsageError("Invalid saved run identifier.");
  directory(root);
  return exportRunBundle(run, { outputRoot: root });
}
function binding(root, run) {
  return { run, sha256: digest(nativeRun(root, run)) };
}
function assess(root, state) {
  const expected = state.source;
  if (!expected) return { status: "unbound", expected, actual: null };
  let actual;
  try { actual = binding(root, expected.run); }
  catch (error) {
    return { status: error.code === "ENOENT" ? "missing" : "unreadable", expected, actual: null };
  }
  return { status: actual.sha256 === expected.sha256 ? "matching" : "changed", expected, actual };
}

function signoffBlockers(state, evidence) {
  const blockers = [];
  if (state.state !== "recommended") blockers.push("no-recommendation");
  if (!["matching", "unbound"].includes(evidence.status)) blockers.push("evidence-" + evidence.status);
  if (state.rev >= MAX_EVENTS) blockers.push("journal-full");
  return blockers;
}

function reviewerCheck(root, state, events, actor) {
  const { conflict, ...role } = reviewerRole(state, events, actor);
  const evidence = assess(root, state);
  const blockers = signoffBlockers(state, evidence);
  if (conflict) blockers.unshift(conflict);
  return { id: state.id, rev: state.rev, head: state.head, actor, ...role, role_eligible: conflict === null,
    evidence_status: evidence.status, eligible: blockers.length === 0, blockers };
}

function rebindReviewCommand(verb, root, store, events, state, opts) {
  if (state.state !== "review" || !state.source) throw new Error("A case in review with a bound source is required.");
  if (state.rev >= MAX_EVENTS) throw new Error("Journal event budget reached.");
  const proposed = nativeRun(root, opts.run);
  const candidate = { run: opts.run, sha256: digest(proposed) };
  runDocuments(proposed, candidate);

  const current = state.source;
  let original;
  if (opts.baseline) {
    original = readDocument(opts.baseline);
  } else {
    try { original = readDocument(join(root, "handoff-runs", current.sha256 + ".json")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (current.run === opts.run && current.sha256 !== candidate.sha256) {
        throw new Error("Original bound export is missing. Supply its verified copy with --baseline.");
      }
      original = current.run === opts.run ? proposed : nativeRun(root, current.run);
    }
  }
  runDocuments(original, current);
  const review = reviewRebind(state, original, proposed, candidate);
  if (verb === "review-rebind") return review;
  if (opts.expect !== review.plan) throw new Error("Evidence or case head differs from the reviewed plan. Review again.");
  // Publish the exact candidate already compared, using the same exclusive
  // journal revision claim as every ordinary operator transition.
  return appendTransition(store, state.id, events, "rebind", opts.actor, { source: review.candidate, reason: opts.reason });
}

function caseIds(store) {
  try {
    directory(store);
    return readdirSync(store).filter(portableId).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function reviewShift(root, store, opts) {
  const roster = readReviewerRoster(readDocument(opts.roster, 8192));
  const ids = caseIds(store);
  if (ids.length > 128) throw new Error("A review shift supports at most 128 case IDs per store.");
  const observed = [], unavailable = [], cases = [];
  for (const id of ids) {
    let events, state;
    try {
      events = readHistory(store, id);
      state = replay(id, events);
    } catch {
      unavailable.push(id);
      continue;
    }
    observed.push([id, state.head]);
    if (state.state !== "recommended") continue;
    const evidence = assess(root, state);
    const blockers = signoffBlockers(state, evidence);
    const eligible = blockers.length ? [] : roster.map(row => row.actor)
      .filter(actor => !reviewerRole(state, events, actor).conflict);
    const reason = blockers[0] ?? (eligible.length ? "capacity" : "no-eligible-reviewer");
    cases.push({ id, rev: state.rev, head: state.head, title: state.title, priority: state.priority,
      evidence_status: evidence.status, recorded_source: evidence.expected, observed_source: evidence.actual,
      eligible_reviewers: eligible, assigned: null, reason });
  }
  return planReviewShift(roster, cases, observed, unavailable, opts.expect);
}

// Use verified events so ordinary narrative returns and older journal formats are included.
function reviewReturns(events) {
  const returns = [];
  let firstUnclosed = 0;
  for (const { rev, verb, actor, data } of events) {
    if (verb === "return" || verb === "request-changes") {
      returns.push({ rev, kind: verb, actor, reason: data.reason, status: "awaiting-resubmission",
        resubmitted_rev: null, decision: null });
    } else if (verb === "recommend") {
      const last = returns.at(-1);
      if (last?.status === "awaiting-resubmission") {
        last.status = "awaiting-case-decision";
        last.resubmitted_rev = rev;
      }
    } else if (verb === "decide") {
      for (; firstUnclosed < returns.length; firstUnclosed++) {
        const row = returns[firstUnclosed];
        row.status = "closed-with-case";
        row.decision = { rev, actor };
      }
    }
  }
  return returns;
}

function queue(store, opts) {
  if (opts.owner) identifier(opts.owner);
  if (opts.after) identifier(opts.after);
  if (opts.state && !STATES.includes(opts.state)) throw new UsageError("Invalid queue state.");
  if (opts.priority && !PRIORITIES.includes(opts.priority)) throw new UsageError("Invalid queue priority.");
  const limit = opts.limit ?? 25;
  if (limit > 50) throw new UsageError("Queue limit must be 1–50.");
  const ids = caseIds(store).filter(id => !opts.after || id > opts.after);
  const page = ids.slice(0, limit), cases = [], unavailable = [];
  for (const id of page) {
    try {
      identifier(id);
      const reviewed = replay(id, readHistory(store, id));
      const { owner, state, title, priority, rev, requests } = reviewed;
      if ((!opts.owner || owner === opts.owner) && (!opts.priority || priority === opts.priority) &&
        (!opts.state || opts.state === state)) cases.push({ id, owner, state, title, priority, rev,
        ...(reviewed.change_rounds ? { open_change_items: openChangeCount(reviewed) } : {}),
        open_requests: requests.filter(request => !request.answer).length });
    } catch { unavailable.push(id); }
  }
  return { cases, unavailable, scanned: page.length, next_cursor: ids.length > limit ? page.at(-1) : null };
}

function readDocument(file, limit) {
  const path = resolve(file);
  directory(dirname(path));
  return readBoundedCaseJson(path, limit);
}

function checkpoint(state) {
  return { schema: checkpointSchema, id: state.id, rev: state.rev, head: state.head };
}

function readCheckpoint(file, id) {
  const doc = readDocument(file, 2048);
  if (!doc || Object.keys(doc).sort().join(",") !== "head,id,rev,schema" ||
    doc.schema !== checkpointSchema || doc.id !== id || !Number.isInteger(doc.rev) ||
    doc.rev < 1 || doc.rev > MAX_EVENTS || typeof doc.head !== "string" || !/^[a-f0-9]{64}$/.test(doc.head)) {
    throw new Error("Invalid checkpoint or case identity.");
  }
  return doc;
}

function validateBackup(id, doc) {
  if (!doc || Object.keys(doc).sort().join(",") !== "events,head,id,rev,schema" ||
    doc.schema !== backupSchema(doc.events) || doc.id !== id) throw new Error("Invalid backup envelope or identity.");
  const state = replay(id, doc.events);
  if (doc.rev !== state.rev || doc.head !== state.head) throw new Error("Backup head differs from its history.");
  return { events: doc.events, state };
}

function loadBackup(id, file) {
  return validateBackup(id, readDocument(file));
}

function historyBackup(state, events) {
  return { schema: backupSchema(events), id: state.id, rev: state.rev, head: state.head, events };
}

function comparePrefix(anchor, events) {
  if (events.length < anchor.rev) return "shorter";
  if (events[anchor.rev - 1].hash !== anchor.head) return "divergent";
  return events.length === anchor.rev ? "exact" : "extension";
}

function checkOrRestore(verb, store, id, opts) {
  const backup = loadBackup(id, opts.file);
  if (opts.anchor) {
    const anchor = readCheckpoint(opts.anchor, id);
    const relation = comparePrefix(anchor, backup.events);
    const eligible = relation === "exact" || (relation === "extension" && Boolean(opts["allow-extension"]));
    const report = { anchor, candidate: checkpoint(backup.state), relation, eligible };
    if (verb === "check-backup") return report;
    if (!report.eligible) throw new Error("Recovery refused: backup is " + report.relation + " relative to checkpoint.");
  }
  publishNew(store, id, backup.events);
  return backup.state;
}

// Inspect a contiguous prefix without taking anything from a damaged suffix.
// For salvage, reaching the requested revision is sufficient. All copied
// events are the same parsed objects that passed replay and the anchor check.
function scanPrefix(store, id, through = null) {
  const dir = join(store, id);
  directory(dir);
  const names = readdirSync(dir).filter(name => !pendingFile.test(name));
  const files = new Set(names.filter(name => /^[0-9]{3}\.json$/.test(name) &&
    Number.parseInt(name, 10) >= 1 && Number.parseInt(name, 10) <= MAX_EVENTS));
  let state = null, issue = null;
  const events = [];
  const stop = through ?? Math.min(files.size, MAX_EVENTS);
  for (let rev = 1; rev <= stop; rev++) {
    const name = eventFile(rev);
    if (!files.has(name)) { issue = { code: "missing-event", revision: rev }; break; }
    try {
      const event = readBoundedCaseJson(join(dir, name), 8192);
      state = advanceVerified(id, state, event, events);
      events.push(event);
    } catch {
      issue = { code: "invalid-event", revision: rev };
      break;
    }
  }
  if (through === null && !issue) {
    if (!events.length) issue = { code: "missing-event", revision: 1 };
    else if (names.length !== files.size) issue = { code: "unexpected-entry", revision: null };
  }
  return { state, events, issue };
}

function containsPath(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

function salvage(store, id, opts) {
  const sourceRoot = dirname(store), destinationRoot = resolve(opts.into);
  if (containsPath(sourceRoot, destinationRoot) || containsPath(destinationRoot, sourceRoot)) {
    throw new Error("Source and destination output roots must be separate.");
  }
  const anchor = readCheckpoint(opts.anchor, id);
  const { state, events, issue } = scanPrefix(store, id, anchor.rev);
  if (issue) throw new Error("Pinned prefix unavailable at revision " + issue.revision + " (" + issue.code + ").");
  if (state.head !== anchor.head) throw new Error("Pinned prefix differs from the checkpoint.");
  publishNew(join(destinationRoot, "operator-desk"), id, events);
  return state;
}

function forkCommand(verb, id, opts, root) {
  const anchor = readCheckpoint(opts.anchor, id);
  const left = loadBackup(id, opts.left), right = loadBackup(id, opts.right);
  if (verb === "reconcile") return compareHistories(anchor, left, right);
  const { packet, summary } = makeChoice(anchor, left, right, opts);
  const target = resolve(opts.out);
  if (containsPath(join(root, "operator-desk"), target) || containsPath(join(root, "runs"), target)) {
    throw new Error("Store the decision packet outside the desk journal and saved evidence directories.");
  }
  directory(dirname(target));
  publishExclusive(target, packet, "Decision packet already exists.");
  return summary;
}

function choiceCommand(verb, store, id, opts) {
  const anchor = readCheckpoint(opts.anchor, id);
  // Each of two input backups is capped at one MiB during creation.
  const packet = readDocument(opts.file, PACKET_BYTES);
  const choice = verifyChoice(packet, anchor, opts.receipt);
  const { selected, summary } = choice;
  if (verb === "trace-choice" || verb === "attest-choice") {
    const events = readHistory(store, id);
    const state = replay(id, events);
    const data = choiceProvenance(choice, anchor);
    const trace = traceChoice(choice, events, state, data);
    if (verb === "trace-choice") return trace;
    if (!trace.eligible) throw new Error("Current case does not continue the selected branch: " + trace.relation + ".");
    if (state.head !== opts["expect-head"]) throw new Error("Working head changed. Trace the current journal again.");
    return appendTransition(store, id, events, verb, opts.actor, data);
  }
  if (verb === "inspect-choice") return summary;
  publishNew(store, id, selected.events);
  return selected.state;
}

function requireOutsideManagedStore(root, target) {
  const directories = ["operator-desk", "runs", "handoff-evidence", "handoff-runs"];
  if (directories.some(name => containsPath(join(root, name), target))) {
    throw new Error("Choose an output outside the managed journal and evidence directories.");
  }
}

function boundSnapshots(root, snapshotDir, versions, current) {
  const runs = Object.create(null);
  let bytes = 0;
  for (const binding of versions) {
    let bundle;
    if (binding.sha256 !== current?.sha256) {
      try { bundle = readDocument(join(snapshotDir, binding.sha256 + ".json")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    // The active version must still match the operator's actual working store.
    if (bundle === undefined) bundle = exportRunBundle(binding.run, { outputRoot: root });
    runDocuments(bundle, binding);
    bytes += Buffer.byteLength(JSON.stringify(bundle));
    if (bytes > HANDOFF_BYTES) throw new Error("Bound runs exceed the handoff byte limit.");
    runs[binding.sha256] = bundle;
  }
  return runs;
}

function restoreRuns(stage, runs, current) {
  const snapshots = join(stage, "handoff-runs");
  mkdirSync(snapshots, { mode: 0o700 });
  for (const [hash, bundle] of Object.entries(runs)) writeEvent(join(snapshots, hash + ".json"), bundle);
  syncDirectory(snapshots);
  if (!current) return;
  const runDir = join(stage, "runs", current.run);
  directory(runDir, true);
  const dirs = new Set();
  for (const [path, value] of runDocuments(runs[current.sha256], current)) {
    const target = join(runDir, path);
    directory(dirname(target), true);
    writeEvent(target, value);
    dirs.add(dirname(target));
  }
  for (const dir of dirs) syncDirectory(dir);
  syncDirectory(runDir);
  syncDirectory(dirname(runDir));
  if (digest(exportRunBundle(current.run, { outputRoot: stage })) !== current.sha256) {
    throw new Error("Recovered run does not reproduce its original export.");
  }
}

function restoreHandoff(target, archive, current) {
  const destination = resolve(target), parent = dirname(destination);
  directory(parent);
  if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error("Handoff destination must be a new output root.");
  const stage = mkdtempSync(join(parent, ".handoff-"));
  try {
    publishNew(join(stage, "operator-desk"), archive.id, archive.history.events);
    const evidence = join(stage, "handoff-evidence");
    mkdirSync(evidence, { mode: 0o700 });
    for (const [receipt, packet] of Object.entries(archive.packets)) {
      writeEvent(join(evidence, receipt + ".json"), packet);
      writeEvent(join(evidence, receipt + ".checkpoint.json"),
        { schema: checkpointSchema, id: archive.id, rev: packet.anchor.rev, head: packet.anchor.head });
    }
    syncDirectory(evidence);
    if (archive.runs) restoreRuns(stage, archive.runs, current);
    syncDirectory(stage);
    renameSync(stage, destination);
    syncDirectory(parent);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

function handoffCommand(verb, root, id, opts) {
  const final = readCheckpoint(opts.checkpoint, id);
  let packets, runEvidence;
  if (verb === "pack-handoff") {
    const events = readHistory(join(root, "operator-desk"), id);
    const state = replay(id, events);
    requireExactTip(state, final);
    const evidence = resolve(opts.evidence ?? join(root, "handoff-evidence"));
    packets = collectEvidence(state, receipt => readDocument(join(evidence, receipt + ".json"), PACKET_BYTES));
    const history = historyBackup(state, events);
    let runs;
    if (opts["include-runs"]) {
      const versions = referencedRuns(history, packets);
      runs = boundSnapshots(root, resolve(opts["run-bundles"] ?? join(root, "handoff-runs")), versions, state.source);
      runEvidence = { current: state.source, versions };
    }
    const archive = makeArchive(history, packets, runs);
    const target = resolve(opts.out);
    requireOutsideManagedStore(root, target);
    directory(dirname(target));
    publishExclusive(target, archive, "Handoff archive already exists.");
  } else {
    const archive = readDocument(opts.file, HANDOFF_BYTES);
    const withRuns = archive?.schema === RUN_HANDOFF_SCHEMA;
    const expectedKeys = withRuns ? "history,id,packets,runs,schema" : "history,id,packets,schema";
    if (!archive || Object.keys(archive).sort().join(",") !== expectedKeys ||
      (!withRuns && archive.schema !== HANDOFF_SCHEMA) || archive.id !== id || !archive.packets ||
      Object.getPrototypeOf(archive.packets) !== Object.prototype) throw new Error("Invalid handoff envelope.");
    const { state } = validateBackup(id, archive.history);
    if (Buffer.byteLength(JSON.stringify(archive.history)) + 1 > CHILD_JSON_LIMIT) throw new Error("Working backup exceeds 1 MiB.");
    requireExactTip(state, final);
    packets = collectEvidence(state, receipt => Object.hasOwn(archive.packets, receipt) ? archive.packets[receipt] : null);
    if (Object.keys(packets).length !== Object.keys(archive.packets).length) throw new Error("Unreferenced choice evidence in handoff.");
    if (!withRuns && opts["require-runs"]) throw new Error("Run-inclusive handoff required.");
    if (withRuns) {
      if (!archive.runs || Object.getPrototypeOf(archive.runs) !== Object.prototype) throw new Error("Invalid saved-run collection.");
      const versions = referencedRuns(archive.history, packets);
      if (Object.keys(archive.runs).length !== versions.length) throw new Error("Missing or unreferenced saved run.");
      for (const binding of versions) {
        if (!Object.hasOwn(archive.runs, binding.sha256)) throw new Error("Missing bound run version.");
        runDocuments(archive.runs[binding.sha256], binding);
      }
      runEvidence = { current: state.source, versions };
    }
    if (verb === "restore-handoff") {
      requireOutsideManagedStore(root, resolve(opts.into));
      restoreHandoff(opts.into, archive, state.source);
    }
  }
  return { id, rev: final.rev, head: final.head, receipts: Object.keys(packets).sort(), ...(runEvidence ? { run_evidence: runEvidence } : {}) };
}

export function runDesk(args, outputRoot) {
  const root = resolve(outputRoot), store = join(root, "operator-desk");
  const { verb, id, opts } = parse(args);
  if (["pack-handoff", "check-handoff", "restore-handoff"].includes(verb)) return handoffCommand(verb, root, id, opts);
  if (verb === "reconcile" || verb === "choose") return forkCommand(verb, id, opts, root);
  if (["inspect-choice", "recover-choice", "trace-choice", "attest-choice"].includes(verb)) return choiceCommand(verb, store, id, opts);
  if (verb === "queue") return queue(store, opts);
  if (verb === "plan-reviews") return reviewShift(root, store, opts);
  if (verb === "restore" || verb === "check-backup") return checkOrRestore(verb, store, id, opts);
  if (verb === "salvage") return salvage(store, id, opts);
  if (verb === "diagnose") {
    const { state, events, issue } = scanPrefix(store, id);
    const report = { id, healthy: issue === null, prefix: state ? checkpoint(state) : null, issue };
    if (opts.anchor) report.checkpoint_relation = comparePrefix(readCheckpoint(opts.anchor, id), events);
    return report;
  }
  if (verb === "intake") {
    const event = makeEvent(id, [], verb, opts.actor, { title: opts.title, priority: opts.priority ?? "normal",
      source: opts.run ? binding(root, opts.run) : null });
    const state = replay(id, [event]);
    publishNew(store, id, [event]);
    return state;
  }
  const events = readHistory(store, id);
  const state = replay(id, events);
  if (verb === "review-rebind" || verb === "apply-rebind") return rebindReviewCommand(verb, root, store, events, state, opts);
  if (verb === "show") return state;
  if (verb === "reviewer-check") return reviewerCheck(root, state, events, opts.actor);
  if (verb === "changes") return { id, rev: state.rev, head: state.head, owner: state.owner,
    open_items: openChangeCount(state), rounds: state.change_rounds ?? [], returns: reviewReturns(events) };
  if (verb === "checkpoint") return checkpoint(state);
  if (verb === "drift") return assess(root, state);
  if (verb === "audit") return { id, rev: state.rev, head: state.head, events };
  if (verb === "backup") return historyBackup(state, events);
  const { actor, rev, ...data } = opts;
  if (rev !== state.rev) throw new Error("Stale revision. Read the case and retry.");
  if (verb === "recommend" || verb === "decide") {
    const drift = assess(root, state);
    if (!["matching", "unbound"].includes(drift.status)) throw new Error("Bound evidence is " + drift.status + ".");
  }
  if (verb === "request-changes") return appendTransition(store, id, events, verb, actor, { reason: data.reason, items: data.item });
  if (verb === "rebind") {
    data.source = binding(root, data.run);
    delete data.run;
  }
  return appendTransition(store, id, events, verb, actor, data);
}

function appendTransition(store, id, events, verb, actor, data) {
  const event = makeEvent(id, events, verb, actor, data);
  const nextEvents = [...events, event];
  const next = replay(id, nextEvents);
  // A readable journal must remain portable through the public backup and restore path.
  if (historyVersion(nextEvents) > 1) {
    const backup = historyBackup(next, nextEvents);
    if (Buffer.byteLength(JSON.stringify(backup) + "\n") > CHILD_JSON_LIMIT) throw new Error("Portable history byte limit reached.");
  }
  append(store, id, event);
  return next;
}

export function deskHelp() {
  return [
    "aas desk <command> [case-id] [--root output-dir] [--json]",
    "intake ID --actor NAME --title TEXT [--priority high|normal|low] [--run RUN]",
    "plan-reviews --roster SHIFT_JSON [--expect PLAN]     Allocate local review slots",
    "queue [--owner NAME] [--state review|recommended|closed] [--priority P] [--after ID] [--limit 1..50]",
    "show | audit | drift | backup | checkpoint ID     diagnose ID [--anchor CHECKPOINT]",
    "check-backup ID --file BACKUP --anchor CHECKPOINT [--allow-extension]",
    "restore ID --file BACKUP [--anchor CHECKPOINT [--allow-extension]]",
    "salvage ID --anchor CHECKPOINT --into NEW_OUTPUT_ROOT",
    "reconcile ID --left BACKUP --right BACKUP --anchor CHECKPOINT",
    "choose ID --left BACKUP --right BACKUP --anchor CHECKPOINT --expect PLAN --keep HEAD --actor NAME --reason TEXT --out NEW_FILE",
    "inspect-choice | recover-choice | trace-choice ID --file PACKET --anchor CHECKPOINT --receipt HASH",
    "attest-choice ID --file PACKET --anchor CHECKPOINT --receipt HASH --expect-head CURRENT_HEAD --actor OWNER",
    "pack-handoff ID --checkpoint FINAL --out NEW_ARCHIVE [--evidence PACKET_DIRECTORY] [--include-runs [--run-bundles SNAPSHOT_DIRECTORY]]",
    "check-handoff ID --file ARCHIVE --checkpoint FINAL [--require-runs]",
    "restore-handoff ID --file ARCHIVE --checkpoint FINAL --into NEW_OUTPUT_ROOT [--require-runs]",
    "review-rebind ID --run RUN [--baseline ORIGINAL_EXPORT]",
    "apply-rebind ID --run RUN [--baseline ORIGINAL_EXPORT] --expect PLAN --actor OWNER --reason TEXT",
    "reviewer-check ID --actor NAME     Show role history and sign-off readiness",
    "changes ID     Show reviewer returns, case decisions, item answers and pending count",
    "All changes below require ID, --actor NAME and --rev CURRENT.",
    "assign --to NAME                        finding | request --text TEXT",
    "answer --request REQUEST_REV --text TEXT",
    "request-changes --reason TEXT --item TEXT [--item TEXT ...]",
    "address-change --return RETURN_REV --item ITEM_NUMBER --text TEXT",
    "require-independent-review --reason TEXT",
    "recommend --outcome accept|decline --reason TEXT",
    "decide | return | reopen --reason TEXT   rebind --run RUN --reason TEXT",
  ].join("\n");
}
