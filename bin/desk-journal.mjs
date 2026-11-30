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
  reopen: ["reason"],
  rebind: ["source", "reason"],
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

function reduce(state, event) {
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
  const requireIndependent = () => requireThat(actor !== state.owner, "A second named operator is required.");
  const restartReview = () => {
    state.state = "review";
    state.review_start = rev;
    state.recommendation = null;
    state.decision = null;
  };
  if (verb === "reopen") {
    requireOwner();
    requireThat(state.state === "closed", "Only a closed case can reopen.");
    restartReview();
  } else if (verb === "decide" || verb === "return") {
    requireThat(state.state === "recommended", "A pending recommendation is required.");
    requireIndependent();
    if (verb === "return") restartReview();
    else {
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
export function advanceVerified(id, state, event) {
  const revision = (state?.rev ?? 0) + 1;
  requireThat(revision <= MAX_EVENTS, "Journal exceeds its event budget.");
  exactFields(event, ["id", "rev", "previous", "time", "verb", "actor", "data", "hash"]);
  const { hash, ...body } = event;
  requireThat(event.id === id && event.rev === revision && event.previous === (state?.head ?? null) &&
    typeof event.time === "string" && new Date(event.time).toISOString() === event.time &&
    digest(body) === hash, "Invalid journal identity, revision, date or hash chain.");
  return Object.assign(reduce(state, event), { rev: revision, head: hash });
}

export function replay(id, events) {
  identifier(id);
  requireThat(Array.isArray(events) && events.length >= 1 && events.length <= MAX_EVENTS,
    "Journal must contain 1–256 events.");
  let state = null;
  for (const event of events) state = advanceVerified(id, state, event);
  return state;
}
