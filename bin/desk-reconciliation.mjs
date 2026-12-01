import { assignedOwner, digest, historyVersion, openChangeCount, identifier, prose, replay } from "./desk-journal.mjs";

function packetSchema(journals) {
  return "agent-action-stack.operator-choice/v" + Math.max(...journals.map(historyVersion));
}
const hashPattern = /^[0-9a-f]{64}$/;

function requireDigest(value, label) {
  if (typeof value !== "string" || !hashPattern.test(value)) throw new Error("Invalid " + label + " digest.");
}

function hasAnchor(events, anchor) {
  return events[anchor.rev - 1]?.hash === anchor.head;
}

function branchView(backup, sharedRev) {
  const { rev, head, state, owner, source, recommendation, decision, requests } = backup.state;
  return { rev, head, state, owner, source, recommendation, decision,
    ...(backup.state.independent_review ? { independent_review: backup.state.independent_review,
      excluded_owners: [...new Set(backup.events.map(assignedOwner).filter(owner => owner !== null))].sort() } : {}),
    ...(backup.state.change_rounds ? { open_change_items: openChangeCount(backup.state) } : {}),
    findings_count: backup.state.findings.length, requests_count: requests.length,
    open_requests: requests.filter(item => !item.answer),
    suffix: backup.events.slice(sharedRev) };
}

export function compareHistories(anchor, left, right) {
  if (!hasAnchor(left.events, anchor) || !hasAnchor(right.events, anchor)) {
    throw new Error("Both histories must include the independently pinned revision and hash.");
  }
  let sharedRev = anchor.rev;
  const shorterLength = Math.min(left.events.length, right.events.length);
  while (sharedRev < shorterLength && left.events[sharedRev].hash === right.events[sharedRev].hash) sharedRev++;
  let relation = "forked";
  if (sharedRev === shorterLength) {
    if (left.events.length === right.events.length) relation = "identical";
    else relation = left.events.length > right.events.length ? "left-extends" : "right-extends";
  }
  const heads = [left.state.head, right.state.head].sort();
  const plan = digest(["agent-action-stack.fork-plan/v1", anchor.id, anchor.rev, anchor.head, ...heads]);
  const shared = { id: anchor.id, rev: sharedRev, head: left.events[sharedRev - 1].hash };
  const leftView = branchView(left, sharedRev), rightView = branchView(right, sharedRev);
  // Compare the entire projected record, including questions already closed.
  // Suffixes also reveal events that ended in matching projected states.
  const differences = ["state", "owner", "source", "findings", "requests", "recommendation", "decision", "review_start", "choice_provenance", "change_rounds", "independent_review"]
    .filter(field => JSON.stringify(left.state[field]) !== JSON.stringify(right.state[field]));
  if (JSON.stringify(leftView.excluded_owners) !== JSON.stringify(rightView.excluded_owners)) differences.push("excluded_owners");
  return { id: anchor.id, relation, plan, shared, differences, left: leftView, right: rightView };
}

function choiceSummary(packet) {
  return { id: packet.id, plan: packet.plan, receipt: packet.receipt, keep: packet.keep,
    actor: packet.actor, reason: packet.reason, recorded_at: packet.recorded_at };
}

export function makeChoice(anchor, left, right, opts) {
  const compared = compareHistories(anchor, left, right);
  if (compared.relation !== "forked") throw new Error("Only histories with competing suffixes require a choice.");
  requireDigest(opts.expect, "plan");
  if (opts.expect !== compared.plan) throw new Error("The compared histories or checkpoint have changed.");
  if (![left.state.head, right.state.head].includes(opts.keep)) throw new Error("Choose one of the two reviewed branch heads.");
  identifier(opts.actor);
  prose(opts.reason);
  // Retain complete original journals. The selected branch is named by its
  // content hash; input order never identifies an operator's choice.
  const journals = [left.events, right.events].sort((a, b) => a.at(-1).hash < b.at(-1).hash ? -1 : 1);
  const body = { schema: packetSchema(journals), id: anchor.id, anchor: { rev: anchor.rev, head: anchor.head },
    plan: compared.plan, keep: opts.keep, actor: opts.actor, reason: opts.reason, recorded_at: new Date().toISOString(),
    journals };
  const packet = { ...body, receipt: digest(body) };
  return { packet, summary: choiceSummary(packet) };
}

export function verifyChoice(packet, anchor, receipt) {
  requireDigest(receipt, "receipt");
  const keys = ["schema", "id", "anchor", "plan", "keep", "actor", "reason", "recorded_at", "journals", "receipt"];
  if (!packet || typeof packet !== "object" || Array.isArray(packet) || Object.keys(packet).length !== keys.length ||
    !keys.every(key => Object.hasOwn(packet, key)) || packet.id !== anchor.id ||
    !packet.anchor || Object.keys(packet.anchor).length !== 2 || packet.anchor.rev !== anchor.rev || packet.anchor.head !== anchor.head ||
    !Array.isArray(packet.journals) || packet.journals.length !== 2 || packet.schema !== packetSchema(packet.journals)) throw new Error("Invalid choice packet or checkpoint.");
  const { receipt: recordedReceipt, ...body } = packet;
  if (recordedReceipt !== receipt || digest(body) !== receipt) throw new Error("Choice packet differs from the pinned receipt.");
  identifier(packet.actor);
  prose(packet.reason);
  if (typeof packet.recorded_at !== "string" || new Date(packet.recorded_at).toISOString() !== packet.recorded_at) {
    throw new Error("Invalid choice timestamp.");
  }
  const branches = packet.journals.map(events => ({ state: replay(anchor.id, events), events }));
  const comparison = compareHistories(anchor, branches[0], branches[1]);
  if (comparison.relation !== "forked" || comparison.plan !== packet.plan) throw new Error("Choice does not bind this fork.");
  const selected = branches.find(branch => branch.state.head === packet.keep);
  if (!selected) throw new Error("Choice names an unknown branch.");
  const alternate = branches.find(branch => branch !== selected);
  return { selected, alternate, summary: { ...choiceSummary(packet), shared: comparison.shared,
    branches: branches.map(branch => ({ rev: branch.state.rev, head: branch.state.head,
      state: branch.state.state, decision: branch.state.decision })) } };
}

function matchedRevisions(current, archived) {
  let matched = 0;
  while (matched < current.length && matched < archived.length && current[matched].hash === archived[matched].hash) matched++;
  return matched;
}

export function choiceProvenance(choice, anchor) {
  const { selected, alternate, summary } = choice;
  const decision = alternate.state.decision;
  return { receipt: summary.receipt, plan: summary.plan, anchor: anchor.head, anchor_rev: anchor.rev,
    shared: summary.shared.head, shared_rev: summary.shared.rev, selected: selected.state.head, selected_rev: selected.state.rev,
    alternate: alternate.state.head, alternate_rev: alternate.state.rev, alternate_state: alternate.state.state,
    alternate_outcome: decision?.outcome ?? null, alternate_actor: decision?.actor ?? null, alternate_reason: decision?.reason ?? null,
    chooser: summary.actor, choice_reason: summary.reason };
}

export function traceChoice(choice, events, state, provenance) {
  const matchedSelected = matchedRevisions(events, choice.selected.events);
  const matchedAlternate = matchedRevisions(events, choice.alternate.events);
  let relation = "divergent";
  if (matchedSelected === choice.selected.events.length) relation = events.length === matchedSelected ? "selected" : "selected-extension";
  else if (matchedAlternate === choice.alternate.events.length) relation = events.length === matchedAlternate ? "alternate" : "alternate-extension";
  else if (events.length === matchedSelected && events.length === matchedAlternate) relation = "shared-prefix";
  else if (events.length === matchedSelected) relation = "selected-prefix";
  else if (events.length === matchedAlternate) relation = "alternate-prefix";
  const record = state.choice_provenance?.find(entry => entry.receipt === provenance.receipt);
  if (record && Object.keys(provenance).some(key => record[key] !== provenance[key])) {
    throw new Error("Recorded provenance conflicts with the independently pinned choice packet.");
  }
  return { id: state.id, relation, eligible: relation === "selected" || relation === "selected-extension",
    current: { rev: state.rev, head: state.head, owner: state.owner, state: state.state, decision: state.decision },
    selected: { rev: choice.selected.state.rev, head: provenance.selected, matched_revisions: matchedSelected },
    alternate: { rev: choice.alternate.state.rev, head: provenance.alternate, matched_revisions: matchedAlternate,
      decision: choice.alternate.state.decision },
    attested_rev: record?.rev ?? null, receipt: provenance.receipt };
}
