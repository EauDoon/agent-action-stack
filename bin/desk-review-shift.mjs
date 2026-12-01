import { digest, identifier, PRIORITIES } from "./desk-journal.mjs";

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function readReviewerRoster(document) {
  if (!document || Object.keys(document).join() !== "reviewers" || !Array.isArray(document.reviewers) ||
      document.reviewers.length < 1 || document.reviewers.length > 16) {
    throw new Error("Supply a roster with 1–16 reviewers.");
  }
  const seen = new Set();
  const reviewers = document.reviewers.map(entry => {
    if (!entry || Object.keys(entry).sort().join() !== "actor,capacity") throw new Error("Invalid reviewer fields.");
    const actor = identifier(entry.actor);
    if (seen.has(actor)) throw new Error("Each reviewer must appear once.");
    if (!Number.isInteger(entry.capacity) || entry.capacity < 1 || entry.capacity > 16) {
      throw new Error("Reviewer capacity must be an integer from 1 to 16.");
    }
    seen.add(actor);
    return { actor, capacity: entry.capacity };
  });
  return reviewers.sort((a, b) => compareText(a.actor, b.actor));
}

export function planReviewShift(roster, cases, observed, unavailable, expected) {
  cases.sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || compareText(a.id, b.id));

  // Each slot can serve one pending case. An augmenting path rearranges
  // earlier assignments only if every earlier case keeps a slot.
  const slots = roster.flatMap(({ actor, capacity }) => Array(capacity).fill(actor));
  const occupant = Array(slots.length).fill(null);
  function place(row, visited) {
    const candidates = [];
    for (const [index, actor] of slots.entries()) {
      if (!visited.has(index) && row.eligible_reviewers.includes(actor)) candidates.push(index);
    }
    const free = candidates.find(index => occupant[index] === null);
    if (free !== undefined) {
      occupant[free] = row;
      return true;
    }
    for (const index of candidates) {
      if (visited.has(index)) continue;
      visited.add(index);
      if (place(occupant[index], visited)) {
        occupant[index] = row;
        return true;
      }
    }
    return false;
  }
  for (const row of cases) {
    if (row.eligible_reviewers.length) place(row, new Set());
  }
  let assignedCount = 0;
  for (const [slot, row] of occupant.entries()) {
    if (row === null) continue;
    row.assigned = slots[slot];
    row.reason = null;
    assignedCount++;
  }
  const report = { roster, scanned: observed.length + unavailable.length, complete: unavailable.length === 0,
    unavailable, assigned_count: assignedCount, cases };
  const plan = report.complete ? digest(["agent-action-stack.review-shift/v1", observed, report]) : null;
  if (expected !== undefined && (plan === null || expected !== plan)) throw new Error("Shift plan changed or coverage is incomplete. Plan again.");
  return { ...report, plan };
}
