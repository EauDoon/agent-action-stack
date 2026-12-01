import { createHash } from "node:crypto";

export const MAX_EVENTS = 256;
export const PRIORITIES = ["high", "normal", "low"];
export const STATES = ["review", "recommended", "closed"];
const verbs = {
  intake: ["title", "priority", "source"],
  assign: ["to"],
  finding: ["text"],
  request: ["text"],
  answer: ["request", "text"],
  recommend: ["outcome", "reason"],
  decide: ["reason"],
  return: ["reason"],
  "require-independent-review": ["reason"],
  "request-changes": ["reason", "items"],
  "address-change": ["return", "item", "text"],
  reopen: ["reason"],
  rebind: ["source", "reason"],
  "attest-choice": ["receipt", "plan", "anchor", "anchor_rev", "shared", "shared_rev", "selected", "selected_rev",
    "alternate", "alternate_rev", "alternate_state", "alternate_outcome", "alternate_actor", "alternate_reason",
    "chooser", "choice_reason"],
};

function requireThat(value, message) {
  if (!value) throw new Error(message);
}

function exactFields(record, expected) {
  requireThat(record && Object.getPrototypeOf(record) === Object.prototype &&
    Object.keys(record).length === expected.length &&
    expected.every(key => Object.hasOwn(record, key)), "Invalid record fields.");
}

export function portableId(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) &&
    !/^(con|nul|prn|aux|com[0-9]|lpt[0-9])$/.test(value);
}

export function identifier(value) {
  requireThat(portableId(value), "Use a portable lowercase identifier of 1–64 characters.");
  return value;
}

export function prose(value, limit = 500) {
  requireThat(typeof value === "string" && value.trim() === value &&
    value.length > 0 && value.length <= limit && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
  "Text must be bounded plain text on one line.");
  return value;
}

export function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function source(value) {
  exactFields(value, ["run", "sha256"]);
  requireThat(typeof value.run === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(value.run) &&
    !/[. ]$/.test(value.run) && !/^(con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(value.run) &&
    /^[0-9a-f]{64}$/.test(value.sha256) && typeof value.sha256 === "string", "Invalid run binding.");
}

export function hasChoiceAttestation(events) {
  return Array.isArray(events) && events.some(event => event?.verb === "attest-choice");
}

export function historyVersion(events) {
  if (!Array.isArray(events)) return 1;
  if (events.some(event => event?.verb === "require-independent-review")) return 4;
  if (events.some(event => event?.verb === "request-changes" || event?.verb === "address-change")) return 3;
  return hasChoiceAttestation(events) ? 2 : 1;
}

export function assignedOwner(event) {
  if (event.verb === "intake") return event.actor;
  if (event.verb === "assign") return event.data.to;
  return null;
}

const contributionVerbs = new Set(["finding", "request", "answer", "rebind", "recommend", "address-change"]);

// During replay, history may include later events. A reviewer can validly sign
// before becoming an owner; only the prefix at this decision is relevant.
export function reviewerRole(state, history, actor) {
  identifier(actor);
  const ownership = [], contributions = [];
  let start = null;
  for (const event of history.slice(0, state.rev)) {
    const owner = assignedOwner(event);
    if (owner !== null) {
      if (start !== null) ownership.push({ from_rev: start, through_rev: event.rev - 1 });
      start = owner === actor ? event.rev : null;
    }
    if (event.actor === actor && contributionVerbs.has(event.verb)) contributions.push({ rev: event.rev, verb: event.verb });
  }
  if (start !== null) ownership.push({ from_rev: start, through_rev: state.rev });
  const activation = state.independent_review ?? null;
  let conflict = null;
  if (state.owner === actor) conflict = "current-owner";
  else if (activation && ownership.length) conflict = "former-owner";
  return { policy: activation ? "all-owners" : "current-owner", activation, ownership, contributions, conflict };
}

export function openChangeCount(state) {
  return (state.change_rounds ?? []).reduce((total, round) =>
    total + round.items.filter(item => item.answer === null).length, 0);
}

function recordChangeRequest(state, event) {
  const { items, reason } = event.data;
  requireThat(Array.isArray(items) && items.length >= 1 && items.length <= 8 &&
    new Set(items).size === items.length, "Provide 1–8 distinct review items.");
  requireThat(event.rev + items.length + 3 <= MAX_EVENTS, "Insufficient revisions to answer, review and decide.");
  const round = { rev: event.rev, actor: event.actor, reason, recommendation: state.recommendation,
    items: items.map((text, index) => ({ number: index + 1, text: prose(text, 160), answer: null })) };
  (state.change_rounds ??= []).push(round);
}

function recordAttestation(state, event, history) {
  const { data, actor, rev, previous } = event;
  requireThat(actor === state.owner, "Current owner required.");
  for (const field of ["receipt", "plan", "anchor", "shared", "selected", "alternate"]) {
    requireThat(typeof data[field] === "string" && /^[a-f0-9]{64}$/.test(data[field]), "Invalid provenance digest.");
  }
  for (const field of ["anchor", "shared", "selected"]) {
    const revision = data[field + "_rev"];
    requireThat(Number.isInteger(revision) && revision > 0 && revision < rev &&
      history[revision - 1].hash === data[field], "Provenance differs from the prior journal.");
  }
  requireThat(data.anchor_rev <= data.shared_rev && data.shared_rev < data.selected_rev &&
    Number.isInteger(data.alternate_rev) && data.alternate_rev > data.shared_rev && data.alternate_rev <= MAX_EVENTS &&
    data.alternate !== data.selected, "Invalid fork revisions or heads.");
  const heads = [data.selected, data.alternate].sort();
  requireThat(data.plan === digest(["agent-action-stack.fork-plan/v1", state.id, data.anchor_rev, data.anchor, ...heads]),
    "Provenance differs from the fork plan.");
  requireThat(STATES.includes(data.alternate_state), "Invalid alternate review state.");
  if (data.alternate_state === "closed") {
    requireThat(["accept", "decline"].includes(data.alternate_outcome), "Invalid alternate disposition.");
    identifier(data.alternate_actor);
    prose(data.alternate_reason);
  } else {
    requireThat(data.alternate_outcome === null && data.alternate_actor === null && data.alternate_reason === null,
      "An open alternate branch cannot have a final disposition.");
  }
  identifier(data.chooser);
  prose(data.choice_reason);
  const records = state.choice_provenance ?? [];
  requireThat(!records.some(record => record.receipt === data.receipt), "Choice receipt is already recorded.");
  records.push({ rev, actor, observed_head: previous, ...data });
  state.choice_provenance = records;
}

function reduce(state, event, history) {
  const { verb, actor, data, rev } = event;
  identifier(actor);
  requireThat(typeof verb === "string" && Object.hasOwn(verbs, verb), "Unknown review event.");
  exactFields(data, verbs[verb]);
  if (verb === "intake") {
    requireThat(state === null && rev === 1, "Intake must be the first event.");
    prose(data.title, 160);
    requireThat(PRIORITIES.includes(data.priority), "Invalid priority.");
    if (data.source !== null) source(data.source);
    return { id: event.id, title: data.title, priority: data.priority, owner: actor,
      source: data.source, state: "review", findings: [], requests: [],
      recommendation: null, decision: null, review_start: 1 };
  }
  requireThat(state !== null, "Missing case intake.");
  if (Object.hasOwn(data, "reason")) prose(data.reason);
  if (Object.hasOwn(data, "text")) prose(data.text);
  const requireOwner = () => requireThat(actor === state.owner, "Current owner required.");
  const restartReview = () => {
    state.state = "review";
    state.review_start = rev;
    state.recommendation = null;
    state.decision = null;
  };
  if (verb === "attest-choice") {
    recordAttestation(state, event, history);
  } else if (verb === "require-independent-review") {
    requireOwner();
    requireThat(state.state !== "closed", "Reopen the case before setting its review policy.");
    requireThat(!state.independent_review, "Independent review is already required.");
    const freshFinding = state.findings.some(item => item.rev > state.review_start);
    const needed = state.state === "recommended" ? 1 : 2 + Number(!freshFinding) +
      openChangeCount(state) + state.requests.filter(item => !item.answer).length;
    requireThat(rev + needed <= MAX_EVENTS, "Insufficient revisions to finish the current review after activation.");
    state.independent_review = { rev, actor, reason: data.reason };
  } else if (verb === "reopen") {
    requireOwner();
    requireThat(state.state === "closed", "Only a closed case can reopen.");
    restartReview();
  } else if (verb === "decide" || verb === "return" || verb === "request-changes") {
    requireThat(state.state === "recommended", "A pending recommendation is required.");
    const { conflict } = reviewerRole(state, history, actor);
    requireThat(conflict !== "current-owner", "A second named operator is required.");
    requireThat(conflict !== "former-owner", "A former owner cannot review this case under its independent review policy.");
    if (verb !== "decide") {
      if (verb === "request-changes") recordChangeRequest(state, event);
      restartReview();
    } else {
      state.state = "closed";
      state.decision = { outcome: state.recommendation.outcome, actor, reason: data.reason, rev };
    }
  } else {
    requireOwner();
    requireThat(state.state === "review", "Case must be in review.");
    switch (verb) {
      case "assign":
        identifier(data.to);
        requireThat(state.owner !== data.to, "Choose a different owner.");
        state.owner = data.to;
        break;
      case "finding":
        state.findings.push({ rev, actor, text: data.text });
        break;
      case "request":
        state.requests.push({ rev, actor, text: data.text, answer: null });
        break;
      case "answer": {
        const request = state.requests.find(item => item.rev === data.request);
        requireThat(request && !request.answer, "Open information request required.");
        request.answer = { rev, actor, text: data.text };
        break;
      }
      case "address-change": {
        const round = state.change_rounds?.find(row => row.rev === data.return);
        const item = round?.items.find(row => row.number === data.item);
        requireThat(item && item.answer === null, "Choose an unanswered item from its return revision.");
        item.answer = { rev, actor, text: data.text };
        break;
      }
      case "rebind":
        source(data.source);
        requireThat(state.source?.run !== data.source.run || state.source?.sha256 !== data.source.sha256, "Evidence binding is unchanged.");
        state.source = data.source;
        restartReview();
        break;
      case "recommend":
        requireThat(["accept", "decline"].includes(data.outcome), "Invalid disposition.");
        requireThat(state.findings.some(item => item.rev > state.review_start), "A current review finding is required.");
        requireThat(state.requests.every(item => item.answer), "Resolve open information requests first.");
        requireThat(openChangeCount(state) === 0, "Address every outstanding reviewer change first.");
        state.recommendation = { outcome: data.outcome, actor, reason: data.reason, rev };
        state.state = "recommended";
        break;
    }
  }
  return state;
}

export function makeEvent(id, events, verb, actor, data) {
  const body = { id, rev: events.length + 1, previous: events.at(-1)?.hash ?? null,
    time: new Date().toISOString(), verb, actor, data };
  return { ...body, hash: digest(body) };
}

// All entry points use the same arithmetic, hash binding and transition checks.
// The projection belongs to this replay operation and is advanced in place.
export function advanceVerified(id, state, event, history) {
  const revision = (state?.rev ?? 0) + 1;
  requireThat(revision <= MAX_EVENTS, "Journal exceeds its event budget.");
  exactFields(event, ["id", "rev", "previous", "time", "verb", "actor", "data", "hash"]);
  if (event.verb === "request-changes" || event.verb === "address-change") {
    requireThat(Buffer.byteLength(JSON.stringify(event)) + 1 <= 8192, "Review event exceeds the journal file limit.");
  }
  const { hash, ...body } = event;
  requireThat(event.id === id && event.rev === revision && event.previous === (state?.head ?? null) &&
    typeof event.time === "string" && new Date(event.time).toISOString() === event.time &&
    digest(body) === hash, "Invalid journal identity, revision, date or hash chain.");
  return Object.assign(reduce(state, event, history), { rev: revision, head: hash });
}

export function replay(id, events) {
  identifier(id);
  requireThat(Array.isArray(events) && events.length >= 1 && events.length <= MAX_EVENTS,
    "Journal must contain 1–256 events.");
  let state = null;
  for (const event of events) state = advanceVerified(id, state, event, events);
  return state;
}
