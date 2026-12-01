import { digest } from "./desk-journal.mjs";

const MAX_CHANGES = 256;
const MAX_REPORT_BYTES = 256 * 1024;
const pointer = (parent, key) => parent + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");

// Walk JSON objects and arrays in their serialized order. A row for a newly
// added or removed subtree carries its complete value. Arrays use positional
// indices; no matching by guessed item identity.
function changedValues(original, proposed) {
  const changes = [];
  let rowBytes = 0;
  function record(row) {
    if (changes.length === MAX_CHANGES) throw new Error("Review exceeds 256 changes.");
    rowBytes += Buffer.byteLength(JSON.stringify(row));
    if (rowBytes > MAX_REPORT_BYTES) throw new Error("Complete review report exceeds 256 KiB.");
    changes.push(row);
  }
  function visit(path, before, after, depth) {
    if (before === after) return;
    if (before === null || after === null || typeof before !== "object" ||
      typeof after !== "object" || Array.isArray(before) !== Array.isArray(after)) {
      record({ path, kind: "replace", before, after });
      return;
    }
    if (depth >= 64) {
      if (JSON.stringify(before) === JSON.stringify(after)) return;
      throw new Error("Changed evidence exceeds the review depth limit.");
    }
    const oldKeys = Object.keys(before), newKeys = Object.keys(after);
    if (!Array.isArray(before)) {
      // Surviving keys retain their positions on ordinary JSON object edits.
      // Flag reordering or insertion between surviving keys even when all of
      // their values are identical.
      const editOrder = oldKeys.filter(key => Object.hasOwn(after, key))
        .concat(newKeys.filter(key => !Object.hasOwn(before, key)));
      if (newKeys.some((key, index) => key !== editOrder[index])) {
        record({ path, kind: "key-order", before: oldKeys, after: newKeys });
      }
    }
    for (const key of oldKeys) {
      const child = pointer(path, key);
      if (Object.hasOwn(after, key)) visit(child, before[key], after[key], depth + 1);
      else record({ path: child, kind: "remove", before: before[key] });
    }
    for (const key of newKeys) {
      if (!Object.hasOwn(before, key)) record({ path: pointer(path, key), kind: "add", after: after[key] });
    }
  }
  visit("", original, proposed, 0);
  return changes;
}

export function reviewRebind(state, original, proposed, candidate) {
  const current = state.source;
  if (current.sha256 === candidate.sha256) throw new Error("Evidence binding is unchanged.");
  const plan = digest(["agent-action-stack.rebind-review/v1", state.id, state.rev, state.head,
    current.run, current.sha256, candidate.run, candidate.sha256]);
  const report = { id: state.id, rev: state.rev, head: state.head, current, candidate, plan,
    changes: changedValues(original, proposed) };
  if (Buffer.byteLength(JSON.stringify(report)) + 1 > MAX_REPORT_BYTES) {
    throw new Error("Complete review report exceeds 256 KiB.");
  }
  return report;
}
