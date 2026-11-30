import { constants, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { exportRunBundle, isValidRunId, readBoundedCaseJson, UsageError } from "./aas.mjs";
import { digest, identifier, makeEvent, MAX_EVENTS, portableId, PRIORITIES, replay, STATES } from "./desk-journal.mjs";

const backupSchema = "agent-action-stack.operator-history/v1";
const fields = {
  intake: ["actor", "title", "priority?", "run?"], queue: ["owner?", "state?", "priority?", "after?", "limit?"],
  show: [], audit: [], backup: [], drift: [], restore: ["file"],
  assign: ["actor", "rev", "to"], finding: ["actor", "rev", "text"], request: ["actor", "rev", "text"],
  answer: ["actor", "rev", "request", "text"], recommend: ["actor", "rev", "outcome", "reason"],
  decide: ["actor", "rev", "reason"], return: ["actor", "rev", "reason"], reopen: ["actor", "rev", "reason"],
  rebind: ["actor", "rev", "run", "reason"],
};

function parse(args) {
  const [verb, ...tokens] = args;
  if (!Object.hasOwn(fields, verb)) throw new UsageError("Unknown desk command. See aas desk help.");
  const id = verb === "queue" ? null : identifier(tokens.shift());
  const opts = {};
  let json = false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "--json" && !json) { json = true; continue; }
    const key = tokens[i].slice(2);
    if (!tokens[i].startsWith("--") || !fields[verb].some(field => field.replace("?", "") === key) ||
      Object.hasOwn(opts, key) || !tokens[i + 1] || tokens[i + 1].startsWith("--")) {
      throw new UsageError("Invalid, repeated or missing desk option.");
    }
    opts[key] = tokens[++i];
  }
  for (const field of fields[verb]) {
    if (!field.endsWith("?") && !Object.hasOwn(opts, field)) throw new UsageError("Required option --" + field);
  }
  for (const key of ["rev", "limit", "request"]) {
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
  const files = readdirSync(dir).filter(name => !/^\.pending-[a-f0-9-]{36}$/.test(name)).sort();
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

function append(store, id, event) {
  const dir = join(store, id);
  const temp = join(dir, ".pending-" + randomUUID());
  writeEvent(temp, event);
  try {
    // Publish a fully flushed file only if the revision is still vacant.
    try { linkSync(temp, join(dir, eventFile(event.rev))); }
    catch (error) {
      if (error.code === "EEXIST") throw new Error("Stale revision. Read the case and retry.");
      throw error;
    }
    syncDirectory(dir);
  } finally { unlinkSync(temp); }
}

function binding(root, run) {
  if (!isValidRunId(run) || run.length > 200 || /[. ]$/.test(run) ||
    /^(con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(run)) throw new UsageError("Invalid saved run identifier.");
  directory(root);
  return { run, sha256: digest(exportRunBundle(run, { outputRoot: root })) };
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

function queue(store, opts) {
  if (opts.owner) identifier(opts.owner);
  if (opts.after) identifier(opts.after);
  if (opts.state && !STATES.includes(opts.state)) throw new UsageError("Invalid queue state.");
  if (opts.priority && !PRIORITIES.includes(opts.priority)) throw new UsageError("Invalid queue priority.");
  const limit = opts.limit ?? 25;
  if (limit > 50) throw new UsageError("Queue limit must be 1–50.");
  let ids;
  try {
    directory(store);
    ids = readdirSync(store).filter(name => portableId(name) && (!opts.after || name > opts.after)).sort();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    ids = [];
  }
  const page = ids.slice(0, limit), cases = [], unavailable = [];
  for (const id of page) {
    try {
      identifier(id);
      const { owner, state, title, priority, rev, requests } = replay(id, readHistory(store, id));
      if ((!opts.owner || owner === opts.owner) && (!opts.priority || priority === opts.priority) &&
        (!opts.state || opts.state === state)) cases.push({ id, owner, state, title, priority, rev,
        open_requests: requests.filter(request => !request.answer).length });
    } catch { unavailable.push(id); }
  }
  return { cases, unavailable, scanned: page.length, next_cursor: ids.length > limit ? page.at(-1) : null };
}

function restore(store, id, file) {
  const path = resolve(file);
  directory(dirname(path));
  const doc = readBoundedCaseJson(path);
  if (!doc || Object.keys(doc).sort().join(",") !== "events,head,id,rev,schema" ||
    doc.schema !== backupSchema || doc.id !== id) throw new Error("Invalid backup envelope or identity.");
  const state = replay(id, doc.events);
  if (doc.rev !== state.rev || doc.head !== state.head) throw new Error("Backup head differs from its history.");
  publishNew(store, id, doc.events);
  return state;
}

export function runDesk(args, outputRoot) {
  const root = resolve(outputRoot), store = join(root, "operator-desk");
  const { verb, id, opts } = parse(args);
  if (verb === "queue") return queue(store, opts);
  if (verb === "restore") return restore(store, id, opts.file);
  if (verb === "intake") {
    const event = makeEvent(id, [], verb, opts.actor, { title: opts.title, priority: opts.priority ?? "normal",
      source: opts.run ? binding(root, opts.run) : null });
    const state = replay(id, [event]);
    publishNew(store, id, [event]);
    return state;
  }
  const events = readHistory(store, id);
  const state = replay(id, events);
  if (verb === "show") return state;
  if (verb === "drift") return assess(root, state);
  if (verb === "audit" || verb === "backup") return {
    ...(verb === "backup" ? { schema: backupSchema } : {}), id, rev: state.rev, head: state.head, events };
  const { actor, rev, ...data } = opts;
  if (rev !== state.rev) throw new Error("Stale revision. Read the case and retry.");
  if (verb === "recommend" || verb === "decide") {
    const drift = assess(root, state);
    if (!["matching", "unbound"].includes(drift.status)) throw new Error("Bound evidence is " + drift.status + ".");
  }
  if (verb === "rebind") {
    data.source = binding(root, data.run);
    delete data.run;
  }
  const event = makeEvent(id, events, verb, actor, data);
  const next = replay(id, [...events, event]);
  append(store, id, event);
  return next;
}

export function deskHelp() {
  return [
    "aas desk <command> [case-id] [--root output-dir] [--json]",
    "intake ID --actor NAME --title TEXT [--priority high|normal|low] [--run RUN]",
    "queue [--owner NAME] [--state review|recommended|closed] [--priority P] [--after ID] [--limit 1..50]",
    "show | audit | drift | backup ID       restore ID --file BACKUP",
    "All changes below require ID, --actor NAME and --rev CURRENT.",
    "assign --to NAME                        finding | request --text TEXT",
    "answer --request REQUEST_REV --text TEXT",
    "recommend --outcome accept|decline --reason TEXT",
    "decide | return | reopen --reason TEXT   rebind --run RUN --reason TEXT",
  ].join("\n");
}
