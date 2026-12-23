#!/usr/bin/env node
/** Lightweight local GUI for the Agent Action Stack orchestrator. */
import { inspectBundle, inspectCase, markdownText, renderCaseMarkdown, renderComparisonMarkdown } from "./case-review.mjs";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGuiTask } from "./aas-gui-worker.mjs";
import {
  CHILD_JSON_LIMIT,
  DEFAULT_GUI_PORT,
  DEFAULT_PATHS,
  NO_RECEIPT_FAULTS,
  RESPONSE_FILE_LIMIT,
  UsageError,
  compareRuns,
  exportRunBundle,
  isValidRunId,
  listRunSummaries,
  readResponseFile,
  replayBundle,
  resolveGuiPort,
  runCapture,
  selectPython,
  stackVersion,
  summarizeRunData,
} from "./aas.mjs";
import { assertFullStackNodeVersion, isEntrypoint } from "../scripts/bootstrap.mjs";

/** Bounded, strict JSON request body. The cap is enforced here regardless of any client-side check. */
async function readJsonRequest(request, { maxBytes = CHILD_JSON_LIMIT, label = "Imported case" } = {}) {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:;\s*charset=utf-?8)?$/i.test(contentType.trim())) {
    throw Object.assign(new Error(`${label} must be application/json.`), { status: 400 });
  }
  const chunks = [];
  let received = 0;
  let tooLarge = false;
  // Drain a rejected upload up to a hard ceiling so the client always
  // receives its error response instead of a dropped connection.
  const ceiling = maxBytes * 2;
  for await (const chunk of request) {
    received += chunk.length;
    if (received > maxBytes) {
      tooLarge = true;
      if (received > ceiling) {
        // Stop reading an abusive upload and let the handler answer before
        // the socket is closed, so the caller still learns why.
        throw Object.assign(new Error(`${label} is too large.`), { status: 413, closeAfterResponse: true });
      }
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) throw Object.assign(new Error(`${label} is too large.`), { status: 413 });
  // Decode exactly as `aas replay` does. Buffer#toString replaced invalid
  // bytes with U+FFFD, so a file the CLI refuses could verify here.
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw Object.assign(new Error(`${label} must be valid UTF-8.`), { status: 400 });
  }
  if (text.trim() === "") throw Object.assign(new Error(`${label} is empty.`), { status: 400 });
  // Child stdout may recover a JSON value from surrounding logs. An upload
  // is one document: a prefix, a second value, or other trailing text is
  // invalid JSON, not a case to replay.
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`${label} contains invalid JSON.`), { status: 400 });
  }
}

/** Two texts of RESPONSE_FILE_LIMIT bytes each, at up to two bytes per escaped character, plus the envelope. */
const RUN_INPUT_LIMIT = 4 * RESPONSE_FILE_LIMIT + 1024;

/**
 * Write the caller's response and optional policy to `dir` and return the
 * matching `aas demo` options, so the page and the command line share one
 * reader, one set of input rules, and one saved record.
 */
function writeRunInput(input, dir) {
  const known = input && typeof input === "object" && !Array.isArray(input)
    && Object.keys(input).every((key) => ["response", "policy"].includes(key));
  if (!known || typeof input.response !== "string" || !["string", "undefined"].includes(typeof input.policy)) {
    throw new UsageError("Run input must carry the response, and optionally the policy, as JSON text.");
  }
  const args = [];
  for (const [key, flag, label] of [["response", "--response-file", "Response"], ["policy", "--policy-file", "Policy"]]) {
    if (input[key] === undefined) continue;
    const path = join(dir, `${key}.json`);
    writeFileSync(path, input[key]);
    readResponseFile(path, label);
    args.push(flag, path);
  }
  return args;
}

/**
 * Map a replay result onto a stable HTTP status so clients can distinguish
 * a conflicting case (409), missing or unsupported evidence (422), and a
 * clean verification (200).
 */
export function replayHttpStatus(result) {
  if (result.ok) return 200;
  const reason = typeof result.reason === "string" ? result.reason : "";
  if (reason.startsWith("conflicting")) return 409;
  if (reason.startsWith("unavailable") || reason.startsWith("unsupported")) return 422;
  return 500;
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** One label and value of a facts list. The colon is for text readers and tests; the layout shows two columns. */
function factRow(label, value) {
  return `<div><dt>${escapeHtml(label)}<span class="vh">:</span></dt> <dd>${escapeHtml(value)}</dd></div>`;
}

/** Outcome colour: the words carry the meaning, the tone only repeats it. */
function outcomeTone(outcome) {
  return { settled: "good", compensated: "warn", disputed: "bad" }[outcome] ?? "";
}

function stageState(stage) {
  const reasons = {
    policy_failed: "policy refused",
    decide_error: "decide errored",
    no_dispute: "settled and no dispute requested",
    not_reached: "not reached",
    act_error: "act errored",
    act_failed: "act failed",
  };
  if (!stage || typeof stage !== "object") return { label: "unknown", tone: "", reason: "" };
  const status = typeof stage.status === "string" ? stage.status : "unknown";
  if (status === "skipped") {
    const reason = typeof stage.reason === "string" && stage.reason !== "" ? (reasons[stage.reason] ?? stage.reason) : "skipped";
    return { label: "skipped", tone: "off", reason: `(${reason})` };
  }
  return { label: status, tone: { passed: "good", failed: "bad", error: "bad" }[status] ?? "", reason: "" };
}

/**
 * The run's result in one line, for someone who does not know the stage names.
 * It restates recorded statuses and never adds a judgment of its own.
 */
export function runVerdict(report) {
  const stages = report?.stages && typeof report.stages === "object" ? report.stages : {};
  const { decide, act, prove } = stages;
  const rules = Array.isArray(decide?.rule_results) ? decide.rule_results : [];
  const failed = rules.filter((rule) => rule?.passed === false).length;
  if (decide?.status === "error") return { tone: "bad", title: "The policy check could not run", detail: "Nothing was executed. The decide stage below has the reason." };
  if (decide?.status === "failed") {
    return { tone: "bad", title: "Stopped by policy", detail: `${failed > 0 ? `${failed} of ${rules.length} rules failed. ` : ""}Nothing was executed.` };
  }
  if (act?.status === "error" || act?.status === "failed") return { tone: "bad", title: "The action stage failed", detail: "The policy passed. The act stage below has the reason." };
  if (prove?.status === "error" || prove?.status === "failed") return { tone: "bad", title: "The review stage failed", detail: `The action's recorded outcome is ${act?.outcome ?? "none"}. The prove stage below has the reason.` };
  if (act?.status !== "passed") return { tone: "", title: "Result unavailable", detail: "This report does not record a completed action." };
  const reviewed = prove?.status !== "passed" ? "" : prove.mode === "rail-review"
    ? " A review of the same case is recorded."
    : " The review shown is a separate canned simulation.";
  if (act.outcome === "settled") return { tone: "good", title: "Settled", detail: `The policy passed and the synthetic action completed.${reviewed}` };
  if (act.outcome === "compensated") return { tone: "warn", title: "Compensated", detail: `The synthetic action went wrong and its reserved remedy was applied.${reviewed}` };
  if (act.outcome === "disputed") return { tone: "bad", title: "Disputed", detail: `The rail did not confirm the action's outcome.${reviewed}` };
  return { tone: "warn", title: "No settlement receipt", detail: `The rail ended this run without an outcome.${reviewed}` };
}

function ruleList(decide) {
  const rules = Array.isArray(decide?.rule_results) ? decide.rule_results.filter((rule) => rule && typeof rule === "object") : [];
  if (rules.length === 0) return "";
  const shown = [...rules.filter((rule) => rule.passed !== true), ...rules.filter((rule) => rule.passed === true)].slice(0, 50);
  return `<ul class="rules" aria-label="Policy rules">${shown.map((rule) => `<li class="${rule.passed === true ? "good" : "bad"}"><span class="badge">${rule.passed === true ? "pass" : "fail"}</span> `
    + `<span>${escapeHtml(rule.rule_id ?? "unnamed rule")}${rule.passed === true ? "" : ` <span class="why">${escapeHtml([rule.path, rule.reason_code].filter((part) => typeof part === "string").join(": "))}</span>`}</span></li>`).join("")}</ul>`
    + (rules.length > shown.length ? `<p class="hint">${rules.length - shown.length} more rules are in the raw report.</p>` : "");
}

function stageRole(name) {
  return {
    decide: "Checks the response against the policy.",
    act: "Reserves a remedy, then runs the synthetic action.",
    prove: "Records a review of the evidence when it is needed.",
  }[name];
}

/**
 * Readable decide/act/prove summary. Pure and browser-safe: every
 * interpolated value is escaped, so the same function renders the page and
 * backs the unit tests.
 */
export function summaryModel(report) {
  const stages = report?.stages && typeof report.stages === "object" ? report.stages : {};
  const cards = ["decide", "act", "prove"].map((name) => {
    const stage = stages[name];
    const facts = [];
    if (name === "decide" && stage?.policy_id) facts.push(["policy", stage.policy_id]);
    if (name === "decide" && stage?.error) facts.push(["error", stage.error]);
    if (name === "act" && stage?.outcome) facts.push(["outcome", stage.outcome]);
    if (name === "act" && stage?.state) facts.push(["state", stage.state]);
    if (name === "act" && stage?.fault) facts.push(["fault", stage.fault]);
    if (name === "act" && stage?.action_id) facts.push(["action", stage.action_id]);
    if (name === "act" && stage?.rejection_code) facts.push(["rail rejection", stage.rejection_code]);
    if (name === "act" && stage?.tamper_code) facts.push(["rail tamper detection", stage.tamper_code]);
    if (name === "prove" && stage?.mode) facts.push(["mode", stage.mode]);
    if (name === "prove" && stage?.scenario) facts.push(["scenario", stage.scenario]);
    if (name === "prove" && stage?.triggered_by) facts.push(["triggered by", stage.triggered_by]);
    if (name === "prove" && stage?.review_verdict) facts.push(["review", stage.review_verdict]);
    if (name === "prove" && stage?.review_id) facts.push(["review id", stage.review_id]);
    if (stage?.code) facts.push(["code", stage.code]);
    if (stage?.reason && stage?.status !== "skipped") facts.push(["reason", stage.reason]);
    const state = stageState(stage);
    return `<li class="stage ${state.tone}"><h3><span>${name}<span class="vh">:</span></span> <span class="badge">${escapeHtml(state.label)}</span></h3> `
      + `<p class="role">${escapeHtml(state.reason || stageRole(name))}</p>`
      + (facts.length > 0 ? `<dl class="facts">${facts.map(([label, value]) => factRow(label, value)).join("")}</dl>` : "")
      + (name === "decide" ? ruleList(stage) : "")
      + `</li>`;
  });
  const verdict = runVerdict(report);
  const flow = typeof report?.flow === "string" ? report.flow : "unknown";
  return `<div class="verdict ${verdict.tone}"><h2>${escapeHtml(verdict.title)}</h2><p>${escapeHtml(verdict.detail)}</p>`
    + `<div class="meta"><p>domain: ${escapeHtml(report?.domain ?? "unknown (older case)")}</p> <p>flow: ${escapeHtml(flow)}</p></div></div>`
    + `<ol class="stages">${cards.join("")}</ol>`;
}

/** The three stages before a result exists. */
export function idleModel(running = false) {
  const [title, detail] = running
    ? ["Running", "Each stage is a separate local process. This usually takes a few seconds."]
    : ["Nothing has run yet", "Choose an example on this page, then press Run stack. The result appears here."];
  return `<div class="${running ? "running" : "idle"}"><div class="verdict"><h2>${title}</h2><p>${detail}</p></div><ol class="stages">`
    + ["decide", "act", "prove"].map((name) => `<li class="stage off"><h3><span>${name}</span> <span class="badge">${running ? "waiting" : "not run"}</span></h3><p class="role">${stageRole(name)}</p></li>`).join("")
    + `</ol></div>`;
}

async function sha256HexText(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Bindings panel: run/action identity, recomputed evidence digest,
 * component provenance, and the review verdict with its limits. Pure apart
 * from the digest computation, and browser-safe.
 */
export async function bindingsModel(bundle) {
  const report = bundle?.report && typeof bundle.report === "object" ? bundle.report : {};
  const stages = bundle?.stages && typeof bundle.stages === "object" ? bundle.stages : {};
  const manifest = bundle?.manifest && typeof bundle.manifest === "object" ? bundle.manifest : {};
  const runId = typeof report.run_id === "string" ? report.run_id : "unknown";
  const act = stages.act && typeof stages.act === "object" ? stages.act : null;
  const actionId = typeof act?.action_id === "string" ? act.action_id : null;
  const railBundle = act && typeof act.rail_bundle === "object" && act.rail_bundle !== null ? act.rail_bundle : null;
  const prove = stages.prove && typeof stages.prove === "object" ? stages.prove : null;
  const review = prove && typeof prove.result === "object" && prove.result !== null ? prove.result : null;
  const provenance = Array.isArray(report.component_provenance) ? report.component_provenance : [];

  const rows = [["action", actionId ?? "none"]];
  let digest = ["rail bundle", "not persisted for this run"];
  if (railBundle && actionId) {
    const recomputed = await sha256HexText(JSON.stringify(railBundle));
    const recorded = typeof review?.evidenceDigest === "string" ? review.evidenceDigest : null;
    if (recomputed && recorded) {
      digest = ["evidence digest", `${recorded} (recomputed ${recorded === `sha256:${recomputed}` ? "match" : "MISMATCH"})`];
    } else if (recomputed) {
      digest = ["evidence digest", `sha256:${recomputed} (recomputed locally, no review record)`];
    }
  }
  rows.push(digest);
  const notes = [];
  if (review && typeof review.verdict === "string") {
    rows.push(["review verdict", review.verdict]);
    if (review.reviewId) rows.push(["review id", review.reviewId]);
    if (review.upstream && typeof review.upstream === "object") {
      rows.push(["rail verification (rail's own verifier)", `${review.upstream.valid} via ${review.upstream.verifier ?? "unknown"}, outcome ${review.upstream.outcome ?? "unknown"}`]);
    }
    notes.push("MandateBound recording: binding only, not signature verification",
      "source truth: unknown; legal effect: not determined",
      "recorded proves the handoff, not the rail's claims or any recovery");
  } else if (report?.stages?.prove?.status === "passed" && report?.stages?.prove?.mode !== "rail-review") {
    notes.push("simulation mode: canned operator scenario, unrelated to this action");
  }
  for (const [key, label] of [["response_file", "response checked"], ["policy_file", "policy used"]]) {
    const file = report.requested_options?.[key];
    if (file && typeof file === "object") rows.push([label, `${file.name ?? "unnamed"} ${file.digest ?? "no digest"}`]);
  }
  for (const entry of provenance) {
    const name = typeof entry?.name === "string" ? entry.name : "unknown";
    const commit = typeof entry?.commit === "string" ? entry.commit : "unknown";
    rows.push([name, `${commit} (${entry?.detached && entry?.clean ? "detached clean" : "check required"})`]);
  }
  return `<h2>Bindings for run ${escapeHtml(runId)}</h2><dl class="facts wide">${rows.map(([label, value]) => factRow(label, value)).join("")}</dl>`
    + (notes.length > 0 ? `<ul class="notes">${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>` : "");
}

/**
 * Render one imported-case replay result. The imported case identity is
 * always labelled separately from any live run, and every value is
 * escaped. Pure and browser-safe.
 */
export function replayResultModel(result, { saved = false } = {}) {
  const body = result && typeof result === "object" ? result : {};
  const runId = typeof body.run_id === "string" ? body.run_id : null;
  const checks = Array.isArray(body.checks) ? body.checks : [];
  const rows = checks.map((check) => `<li class="${check?.passed ? "good" : "bad"}"><span class="badge" aria-hidden="true">${check?.passed ? "pass" : "fail"}</span> `
    + `<span><strong>${escapeHtml(check?.name ?? "check")}<span class="vh">: ${check?.passed ? "pass" : "FAIL"}</span></strong> <span class="muted">${escapeHtml(check?.detail ?? "")}</span></span></li>`);
  const reason = typeof body.reason === "string" && body.reason !== ""
    ? `<p class="error">${escapeHtml(body.reason)}</p>`
    : "";
  const verdictLabel = body.ok === true
    ? "replay verified under synthetic demo keys"
    : "not verified";
  return `<div class="verdict ${body.ok === true ? "good" : "bad"}"><h3>${saved ? "Saved" : "Imported"} case ${escapeHtml(runId ?? "(unknown run id)")}: ${verdictLabel}</h3>${reason}</div>`
    + `<ul class="checks">${rows.join("")}</ul>`
    + `<ul class="notes"><li>verification only: no action execution or remediation runs</li>`
    + `<li>${saved ? "saved identity checked against its persisted case; source truth is still unknown" : "imported identity is untrusted text; this panel proves no provenance and no link to a local run"}</li>`
    + `<li>synthetic keys, source truth unknown, legal effect not determined</li></ul>`;
}

/**
 * Render a two-case comparison. Every value is escaped and the notes restate
 * the limits: no causation, and matching metadata is not proof of matching
 * evidence. Pure and browser-safe.
 */
export function compareModel(result) {
  const body = result && typeof result === "object" ? result : {};
  const left = body.left?.run_id ?? null;
  const right = body.right?.run_id ?? null;
  const errors = Array.isArray(body.errors) && body.errors.length > 0
    ? `<p class="error">${body.errors.map((entry) => escapeHtml(entry)).join("<br>")}</p>`
    : "";
  const differences = Array.isArray(body.differences) ? body.differences : [];
  const rows = differences.length === 0
    ? (body.classification === "not-comparable"
      ? "<p>Comparison unavailable.</p>"
      : "<p>No compared field differs.</p>")
    : `<dl class="facts wide">${differences.map((entry) => factRow(entry.field, `${JSON.stringify(entry.left)} vs ${JSON.stringify(entry.right)}`)).join("")}</dl>`;
  const notes = Array.isArray(body.notes) && body.notes.length > 0
    ? body.notes
    : ["differences do not establish causation", "matching metadata does not prove matching evidence"];
  return `<h3>Comparison: ${escapeHtml(body.classification ?? "unknown")}</h3>`
    + `<p>${escapeHtml(left ?? "(left unavailable)")} vs ${escapeHtml(right ?? "(right unavailable)")}</p>`
    + errors
    + rows
    + `<ul class="notes">${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>`;
}

function renderCaseOptions(cases) {
  return (Array.isArray(cases) ? cases : [])
    .map((entry) => `<option value="${escapeHtml(entry.run_id)}">${escapeHtml(entry.run_id)} (${escapeHtml(entry.outcome ?? "none")})</option>`)
    .join("");
}

/**
 * Render the bounded history list. Summary-only: no raw evidence.
 *
 * The searched fields are the same ones `listCasePage` matches for
 * `aas cases --search`, so one query gives one answer in either place. The list
 * is written out rather than imported because this function is embedded in the
 * page script, where module scope does not exist; a test pins the two together.
 */
export function filterHistory(cases, query = "", outcome = "", unreadableStage = "") {
  const needle = String(query).trim().toLowerCase();
  const searchable = ["run_id", "domain", "policy_id", "action_id", "outcome", "review_verdict", "evidence_digest"];
  // A case without an act outcome (refused, errored, or no receipt) is "none",
  // as `aas cases --outcome none` treats it.
  return (Array.isArray(cases) ? cases : []).filter((entry) => (!outcome || (entry.outcome ?? "none") === outcome)
    && (!unreadableStage || entry.artifacts_unreadable?.some(stage => unreadableStage === "any" || stage === unreadableStage))
    && searchable.some((key) => typeof entry[key] === "string" && entry[key].toLowerCase().includes(needle)));
}

export function historyModel(cases) {
  const list = Array.isArray(cases) ? cases : [];
  if (list.length === 0) return '<p class="empty">No cases yet. Run the stack once and the case is saved here.</p>';
  return `<ul class="cases">${list.map((entry) => {
    const id = escapeHtml(entry.run_id);
    const warning = entry.artifacts_unreadable?.length
      ? ` <strong class="error">Unreadable stages: ${escapeHtml(entry.artifacts_unreadable.join(", "))}</strong>` : "";
    return `<li><div><span class="id">${id}</span> <div class="what"><span class="badge ${outcomeTone(entry.outcome)}">outcome ${escapeHtml(entry.outcome ?? "none")}</span> `
      + `<span>policy ${escapeHtml(entry.policy_id ?? "none")}</span> <span>review ${escapeHtml(entry.review_verdict ?? "none")}</span>${warning}</div></div> `
      + `<div class="actions"><button type="button" class="small" data-inspect="${id}" aria-label="Inspect ${id}">Inspect</button> <button type="button" class="small" data-compare="${id}" aria-label="Compare ${id}">Compare</button></div></li>`;
  }).join("")}</ul>`;
}

export function validateRunBundle(bundle, runId) {
  if (!bundle || bundle.report?.run_id !== runId || bundle.manifest?.run_id !== runId
    || !bundle.stages || typeof bundle.stages !== "object" || Array.isArray(bundle.stages)) {
    throw new Error("Bundle identity does not match the selected run.");
  }
  return bundle;
}

export function isReviewRunId(value) { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value); }

export function stageDetailsModel(bundle) {
  return '<h2>Persisted stage artifacts</h2>' + ["decide", "act", "prove"].map((name) => {
    const stage = bundle?.manifest?.stages?.[name];
    const artifact = bundle?.stages?.[name];
    const diagnostics = [stage?.reason, stage?.code, stage?.stderr].filter((value) => typeof value === "string" && value.length > 0).join(" | ");
    return '<details><summary>' + escapeHtml(name + ': ' + (stage?.status ?? "unknown")) + '</summary>'
      + (diagnostics ? '<p>' + escapeHtml(diagnostics) + '</p>' : '')
      + (artifact === undefined ? '<p>No persisted artifact for this stage.</p>' : '<pre>' + escapeHtml(JSON.stringify(artifact, null, 2)) + '</pre>')
      + '</details>';
  }).join('') + '<p>Persisted content is evidence to inspect, not proof of source truth. Use Verify saved case for receipt checks.</p>';
}

/**
 * The rail demo faults the workbench offers for one domain. The lists are
 * written out rather than imported because this function is embedded in the
 * page script, where module scope does not exist; a test pins them to
 * DEMO_FAULTS_BY_DOMAIN in bin/aas.mjs.
 */
export function demoFaults(domain) {
  const faults = {
    refund: ["none", "duplicate", "lost-response-after-commit", "lost-response-before-commit", "stale-evidence", "remedy-failure", "remedy-lost-response-after-commit", "remedy-lost-response-before-commit", "post-remedy-stale-evidence", "post-remedy-false-evidence", "permit-replay", "action-mutation", "tampered-bundle"],
    inventory: ["none", "duplicate", "remedy-failure", "remedy-lost-response-before-commit", "remedy-lost-response-after-commit", "post-remedy-stale-evidence", "post-remedy-false-evidence", "lost-response-before-commit", "lost-response-after-commit", "stale-evidence"],
  };
  return Object.hasOwn(faults, domain) ? faults[domain] : [];
}

/** Option elements for the Fault selector of one domain. */
export function faultOptions(domain) {
  return demoFaults(domain).map((fault) => `<option value="${escapeHtml(fault)}">${escapeHtml(fault)}</option>`).join("");
}

export function validatedRunSettings(report) {
  const value = report?.requested_options;
  // The text of a caller's own response or policy is not saved, so such a run cannot be set up again.
  if (!value || value.policy_file || !["refund", "inventory"].includes(value.domain)
    || !["pass", "fail"].includes(value.response) || !demoFaults(value.domain).includes(value.fault)
    || !["simulate", "rail"].includes(value.prove) || typeof value.dispute !== "boolean") return null;
  return { domain: value.domain, response: value.response, fault: value.fault, prove: value.prove, dispute: value.dispute };
}

export function scenarioPreset(name) {
  const presets = {
    settled: { title: "Clean settlement", response: "pass", fault: "none", prove: "simulate", dispute: false, note: "The policy passes, the synthetic action settles and no review is needed." },
    refusal: { title: "Policy refusal", response: "fail", fault: "none", prove: "rail", dispute: false, note: "The policy refuses the response, so nothing runs after it." },
    compensated: { title: "Duplicate, then compensation", response: "pass", fault: "duplicate", prove: "rail", dispute: false, note: "The action runs twice. The duplicate is compensated and the same case is reviewed." },
    review: { title: "Settled, with a review", response: "pass", fault: "none", prove: "rail", dispute: true, note: "The action settles, and a review of the same case is requested anyway." },
    disputed: { title: "Disputed outcome", response: "pass", fault: "stale-evidence", prove: "rail", dispute: false, note: "Stale evidence leaves the action disputed, and the same case is reviewed." },
  };
  return Object.hasOwn(presets, name) ? presets[name] : null;
}

/**
 * Helpers the page script runs in the browser. Listed once so the rendered
 * page and the smoke test cannot disagree about what is embedded.
 */
const PAGE_HELPERS = [demoFaults, faultOptions, stageDetailsModel, isReviewRunId, validatedRunSettings, scenarioPreset, filterHistory, validateRunBundle, escapeHtml, factRow, outcomeTone, stageState, stageRole, runVerdict, ruleList, summaryModel, idleModel, bindingsModel, replayResultModel, compareModel, markdownText, renderComparisonMarkdown, historyModel, renderCaseOptions, sha256HexText];

function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, "\n");
}

/** The workbench stylesheet, emitted verbatim as the page's only <style>. LF only, because the browser hashes it after parsing. */
export const PAGE_STYLE = normalizeNewlines(readFileSync(new URL("./workbench.css", import.meta.url), "utf8"));

const PAGE_CONTROLLER = `const TABS=['run','cases','check'];
function showTab(name){
  for(const tab of TABS){
    const button=document.getElementById('tab-'+tab);
    button.ariaSelected=String(tab===name);
    button.tabIndex=tab===name?0:-1;
    document.getElementById('panel-'+tab).hidden=tab!==name;
  }
}
for(const tab of TABS){
  const button=document.getElementById('tab-'+tab);
  button.addEventListener('click',()=>{
    showTab(tab);
    // The first visit fills the list. A bookmark opens this tab without any request.
    if(tab==='cases'&&!historyToken) return refreshHistory(++historyToken);
  });
  button.addEventListener('keydown',event=>{
    const step={ArrowRight:1,ArrowLeft:-1}[event.key];
    if(!step) return;
    event.preventDefault();
    const next=TABS[(TABS.indexOf(tab)+step+TABS.length)%TABS.length];
    document.getElementById('tab-'+next).focus(); document.getElementById('tab-'+next).click();
  });
}
const scenario=document.getElementById('scenario');
const ownInput=document.getElementById('own-input');
const ownResponse=document.getElementById('own-response');
const ownPolicy=document.getElementById('own-policy');
const ownStatus=document.getElementById('own-status');
let ownDomain='';
// The editors start from the selected domain's passing example. Text that the
// person has changed is kept when the domain changes.
let ownStart={response:'',policy:''};
async function loadOwnExample(force){
  const domain=document.getElementById('domain').value;
  if(!force&&ownDomain===domain) return;
  ownDomain=domain;
  try {
    const response=await fetch('/api/fixtures?domain='+encodeURIComponent(domain));
    const example=await response.json();
    if(response.ok===false||typeof example?.response!=='string'||typeof example?.policy!=='string') throw new Error(example?.error??'Invalid example response');
    if(ownDomain!==domain) return;
    if(force||ownResponse.value===ownStart.response) ownResponse.value=example.response;
    if(force||ownPolicy.value===ownStart.policy) ownPolicy.value=example.policy;
    ownStart={response:example.response,policy:example.policy};
    checkOwnInput();
  } catch(error){ ownDomain=''; ownStatus.textContent='The example could not be loaded: '+error.message; }
}
function checkOwnInput(){
  const problems=[];
  for(const [label,field] of [['Response',ownResponse],['Policy',ownPolicy]]){
    try {
      const value=JSON.parse(field.value);
      if(!value||typeof value!=='object'||Array.isArray(value)) problems.push(label+' must be one JSON object.');
    } catch(error){ problems.push(label+' is not valid JSON: '+error.message); }
  }
  ownStatus.textContent=problems.length?problems.join(' '):'Both are valid JSON. The policy itself is checked when you run it.';
  return problems.length===0;
}
ownResponse.addEventListener('input',checkOwnInput);
ownPolicy.addEventListener('input',checkOwnInput);
document.getElementById('own-reset').addEventListener('click',()=>loadOwnExample(true));
function syncOwnInput(){
  const own=document.getElementById('response').value==='file';
  ownInput.hidden=!own;
  if(own) return loadOwnExample(false);
}
function customOptions(){
  for(const radio of scenario.elements??[]) radio.checked=false;
  document.getElementById('scenario-note').textContent='Custom options selected.';
}
scenario.addEventListener('change',event=>{
  const preset=scenarioPreset(event.target.value);
  if(!preset) return;
  for(const name of ['response','fault','prove']) document.getElementById(name).value=preset[name];
  document.getElementById('dispute').checked=preset.dispute;
  document.getElementById('scenario-note').textContent='';
  syncOwnInput();
});
for(const name of ['response','fault','prove','dispute']) document.getElementById(name).addEventListener('change',customOptions);
document.getElementById('response').addEventListener('change',syncOwnInput);
// Each domain has its own rail fault list. Keep the selected fault when the new
// domain offers it; otherwise fall back to none.
function setFaultChoices(domain, preferred){
  const select=document.getElementById('fault');
  select.innerHTML=faultOptions(domain);
  select.value=demoFaults(domain).includes(preferred)?preferred:'none';
}
document.getElementById('domain').addEventListener('change',()=>{
  setFaultChoices(document.getElementById('domain').value,document.getElementById('fault').value);
  return syncOwnInput();
});
const output=document.getElementById('output');
const runStatus=document.getElementById('run-status');
const summary=document.getElementById('summary');
const bindings=document.getElementById('bindings');
const runButton=document.getElementById('run');
const download=document.getElementById('download');
const importStatus=document.getElementById('import-status');
const importResult=document.getElementById('import-result');
const caseFile=document.getElementById('case-file');
const replayButton=document.getElementById('replay');
const historyList=document.getElementById('history-list');
const leftCase=document.getElementById('left-case');
const keepLeftCase=document.getElementById('keep-left-case');
const rightCase=document.getElementById('right-case');
const loadHistoryButton=document.getElementById('load-history');
const compareButton=document.getElementById('compare');
const compareStatus=document.getElementById('compare-status');
const compareResult=document.getElementById('compare-result');
const comparisonDownload=document.getElementById("comparison-download");
let savedToken=0;
let savedBundle=null;
let inspectedId="";
let inspectedSummary;
const savedIdInput=document.getElementById("saved-case-id");
const savedLink=document.getElementById("saved-link");
const savedReport=document.getElementById("saved-report");
function bookmarkedCase(){
  const id=new URLSearchParams(globalThis.location?.hash?.slice(1)??"").get("case");
  return isReviewRunId(id)?id:"";
}
let bookmarkId=bookmarkedCase();
if(bookmarkId) savedIdInput.value=bookmarkId;
const savedReplayButton=document.getElementById("replay-saved");
const savedReviewStatus=document.getElementById("saved-review-status");
const savedReviewResult=document.getElementById("saved-review-result");
savedReplayButton.addEventListener("click",async()=>{
  if(!savedBundle) return;
  const token=savedToken; const runId=savedBundle.report.run_id;
  savedReplayButton.disabled=true; savedReviewResult.innerHTML=""; savedReviewStatus.textContent="Verifying saved evidence only...";
  try {
    const response=await fetch("/api/replay-saved/"+encodeURIComponent(runId),{method:"POST"});
    const result=await response.json();
    if(token!==savedToken) return;
    if(!Array.isArray(result.checks)||result.run_id!==runId) throw new Error(result.error??"Saved verification identity unavailable.");
    savedReviewResult.innerHTML=replayResultModel(result,{saved:true});savedReviewStatus.textContent="";
  } catch(error){if(token!==savedToken) return;savedReviewStatus.textContent="Saved verification failed: "+error.message;}
  if(token===savedToken) savedReplayButton.disabled=false;
});
const restoreButton=document.getElementById("restore-settings");
restoreButton.addEventListener("click",()=>{
  const settings=validatedRunSettings(savedBundle?.report);
  if(!settings) return;
  document.getElementById("domain").value=settings.domain;
  setFaultChoices(settings.domain,settings.fault);
  for(const key of ["response","prove"]) document.getElementById(key).value=settings[key];
  document.getElementById("dispute").checked=settings.dispute;
  customOptions();
  syncOwnInput();
  document.getElementById("scenario-note").textContent="Saved settings loaded. Review them and press Run stack to start a new synthetic run.";
  showTab("run");
});
const inspectButton=document.getElementById('inspect-case');
const savedDownload=document.getElementById('saved-download');
const savedStatus=document.getElementById('saved-status');
function offerBundle(link,bundle){
  link.download='agent-action-stack-'+bundle.report.run_id+'.json';
  link.href=URL.createObjectURL(new Blob([JSON.stringify(bundle,null,2)+'\\n'],{type:'application/json'}));
  link.style.display='inline-block';
}
function clearSaved(){
  savedToken++; inspectedId=""; savedBundle=null; inspectedSummary=undefined;
  restoreButton.disabled=true; savedReplayButton.disabled=true;
  savedReviewStatus.textContent=""; savedReviewResult.innerHTML="";
  savedLink.style.display="none"; savedLink.removeAttribute("href");
  for(const link of [savedReport,savedDownload]){
    if(link.href) URL.revokeObjectURL(link.href);
    link.removeAttribute("href"); link.style.display="none";
  }
  inspectButton.disabled=false;
  document.getElementById('saved-summary').innerHTML='';
  document.getElementById('saved-bindings').innerHTML='';
  document.getElementById('saved-artifacts').innerHTML='';
  savedStatus.textContent='';
}
// A direct lookup can precede the first page containing its case. Either
// response can arrive first, so keep the first summary until both agree.
function checkInspectedSummary(summary){
  if(!summary) return true;
  const snapshot=JSON.stringify(summary);
  inspectedSummary??=snapshot;
  if(inspectedSummary===snapshot) return true;
  clearSaved();
  savedStatus.textContent="This saved case changed. Inspect it again to refresh the details.";
  return false;
}
leftCase.addEventListener('change',clearSaved);
// An earlier lookup may still be loading when the operator starts typing another ID.
savedIdInput.addEventListener('input',()=>{
  if(!inspectedId||savedIdInput.value.trim()!==inspectedId) clearSaved();
});
// Back and Forward prefill a saved ID without fetching or running the case.
globalThis.addEventListener?.("hashchange",()=>{
  const next=bookmarkedCase();
  if(!next&&!bookmarkId) return;
  bookmarkId=next;
  if(!next||next!==inspectedId) clearSaved();
  savedIdInput.value=next;
  if(next) showTab("cases");
});
async function inspectSaved(runId){
  clearSaved();
  const token=savedToken;
  if(!isReviewRunId(runId)){ savedStatus.textContent='Enter or select a valid saved run ID first.'; return; }
  inspectedId=runId;
  // Keep the list at lookup time only as a fallback for responses without a summary.
  const listed=loadedCases.find(entry=>entry.run_id===runId);
  inspectButton.disabled=true;
  savedStatus.textContent='Loading saved case '+runId+'...';
  try {
    const response=await fetch('/api/inspection/'+encodeURIComponent(runId));
    const inspection=await response.json();
    if(response.ok===false) throw new Error(inspection?.error ?? 'Case unavailable');
    const bundle=validateRunBundle(inspection?.bundle,runId);
    if(typeof inspection.markdown!=="string") throw new Error("Case review unavailable.");
    const html=await bindingsModel(bundle);
    if(token!==savedToken||!checkInspectedSummary(inspection.summary??listed)) return;
    savedBundle=bundle; savedReplayButton.disabled=false; restoreButton.disabled=validatedRunSettings(bundle.report)===null;
    savedIdInput.value=runId; savedLink.href='#case='+encodeURIComponent(runId); savedLink.style.display='inline-block';
    savedReport.download='case-review-'+runId+'.md';
    savedReport.href=URL.createObjectURL(new Blob([inspection.markdown],{type:'text/markdown;charset=utf-8'}));
    savedReport.style.display='inline-block';
    document.getElementById('saved-summary').innerHTML=summaryModel(bundle.report);
    document.getElementById('saved-bindings').innerHTML=html;
    document.getElementById('saved-artifacts').innerHTML=stageDetailsModel(bundle);
    offerBundle(savedDownload,bundle);
    savedStatus.textContent='Saved case '+runId+'. Inspection only: press Verify saved case to check its receipts.';
  } catch(error){ if(token!==savedToken) return; savedStatus.textContent='Saved case unavailable: '+error.message; }
  if(token===savedToken) inspectButton.disabled=false;
}
inspectButton.addEventListener('click',()=>inspectSaved(leftCase.value));
document.getElementById('lookup-case').addEventListener('click',()=>inspectSaved(savedIdInput.value.trim()));
let latestToken=0;
let importToken=0;
let compareToken=0;
let comparisonCases=[];
let historyToken=0;
let nextHistoryCursor=null;
const olderHistoryButton=document.getElementById("older-history");
const nextHistoryGroupButton=document.getElementById("next-history-group");
const historyGroupLimit=250;
// Row buttons drive the same selectors and requests as the controls above them.
historyList.addEventListener('click',event=>{
  const data=event.target.dataset??{};
  if(data.inspect){
    savedIdInput.value=data.inspect;
    // The details sit below the list on a narrow screen.
    return inspectSaved(data.inspect).then(()=>document.getElementById('panel-inspect').scrollIntoView?.({block:'nearest'}));
  }
  if(!data.compare) return;
  if(!leftCase.value||rightCase.value||leftCase.value===data.compare){
    leftCase.value=data.compare; rightCase.value='';
    clearComparison(); renderLeftOptions();
    compareStatus.textContent='Now choose Compare on a second case.';
    return;
  }
  rightCase.value=data.compare;
  return runComparison().then(()=>document.getElementById('panel-compare').scrollIntoView?.({block:'nearest'}));
});
const historyPageStatus=document.getElementById("history-page-status");
let loadedCases=[];
function drawHistory(){
  const cases=filterHistory(loadedCases,document.getElementById("history-search").value,
    document.getElementById("history-outcome").value,document.getElementById("history-unreadable-stage").value);
  historyList.innerHTML=loadedCases.length && !cases.length ? '<p class="empty">No matching cases in loaded history.</p>' : historyModel(cases);
  document.getElementById("history-count").textContent=cases.length+" of "+loadedCases.length+" loaded cases shown.";
}
document.getElementById("history-search").addEventListener("input",drawHistory);
document.getElementById("history-outcome").addEventListener("change",drawHistory);
document.getElementById("history-unreadable-stage").addEventListener("change",drawHistory);
function clearComparison(){
  compareToken++;
  comparisonCases=[];
  if(comparisonDownload.href) URL.revokeObjectURL(comparisonDownload.href);
  comparisonDownload.removeAttribute("href");
  comparisonDownload.style.display="none";
  compareResult.innerHTML="";
  compareStatus.textContent="";
  compareButton.disabled=false;
}
// History and comparison can arrive in either order. Match each side to
// its own response, even when the previous history page was out of date.
function checkComparisonSummary(entry,summary){
  if(summary===undefined) return true;
  const snapshot=JSON.stringify(summary);
  entry.snapshot??=snapshot;
  if(entry.snapshot===snapshot) return true;
  clearComparison();
  compareStatus.textContent="A saved case changed. Compare the selected cases again.";
  return false;
}
leftCase.addEventListener("change",clearComparison);
rightCase.addEventListener("change",clearComparison);
function clearImported(){ importToken++; importResult.innerHTML=''; importStatus.textContent=''; replayButton.disabled=false; }
caseFile.addEventListener('change',clearImported);
runButton.addEventListener('click',async()=>{
  const token=++latestToken;
  runButton.disabled=true;
  download.style.display='none';
  if(download.href) URL.revokeObjectURL(download.href);
  download.removeAttribute('href');
  summary.innerHTML=idleModel(true);
  bindings.innerHTML='';
  clearImported();
  // Progress and failures go to the visible status line, which screen
  // readers announce; #output under the collapsed details holds raw JSON only.
  runStatus.textContent='Running the synthetic stack...';
  output.textContent='';
  const query=new URLSearchParams({response:document.getElementById('response').value,fault:document.getElementById('fault').value,prove:document.getElementById('prove').value,domain:document.getElementById('domain').value});
  if(document.getElementById('dispute').checked) query.set('dispute','1');
  const own=document.getElementById('response').value==='file'
    ? {headers:{'content-type':'application/json'},body:JSON.stringify({response:ownResponse.value,policy:ownPolicy.value})}:{};
  let runBody;
  try {
    const response=await fetch('/api/run?'+query,{method:'POST',...own});
    runBody=await response.json();
  } catch(error) { if(token!==latestToken) return; summary.innerHTML=idleModel(); runStatus.textContent='Run request failed: '+error.message; runButton.disabled=false; return; }
  if(token!==latestToken) return;
  if(!runBody || typeof runBody.run_id!=='string') { summary.innerHTML=idleModel(); runStatus.textContent='Run not started: '+(runBody?.error ?? 'No run identity returned.'); runButton.disabled=false; return; }
  const runId=runBody.run_id;
  const finished=runBody.exit_code!==0
    ? 'Run '+runId+' finished with a stage failure; see the summary.'
    : 'Run '+runId+' finished: '+(typeof runBody.report?.flow==='string'?runBody.report.flow:'flow unavailable');
  output.textContent=JSON.stringify(runBody.report ?? runBody,null,2);
  try { summary.innerHTML=summaryModel(runBody.report ?? {}); } catch(error) { summary.innerHTML='<p class="error">Summary unavailable.</p>'; }
  // Run stack sits below a long form, so bring the result into view when its heading is not.
  const place=summary.getBoundingClientRect?.().top;
  if(place<0||place>globalThis.innerHeight*0.7) summary.scrollIntoView({block:'start'});
  let bundle;
  try {
    const bundleResponse=await fetch('/api/bundle/'+encodeURIComponent(runId));
    bundle=await bundleResponse.json();
    if(bundleResponse.ok===false) throw new Error(bundle?.error ?? 'Bundle request failed.');
    validateRunBundle(bundle,runId);
    if(JSON.stringify(bundle.report)!==JSON.stringify(runBody.report)
      || JSON.stringify(bundle.manifest)!==JSON.stringify(runBody.manifest)){
      throw new Error('Saved case changed after the run. Inspect it from history to see the current files.');
    }
  } catch(error) { if(token!==latestToken) return; bindings.textContent='Bundle unavailable: '+error.message; runStatus.textContent='Run '+runId+' finished, but its bundle is unavailable.'; runButton.disabled=false; return; }
  if(token!==latestToken) return;
  let bindingHtml;
  try { bindingHtml=await bindingsModel(bundle); } catch(error) { bindingHtml='<p class="error">Bindings unavailable.</p>'; }
  if(token!==latestToken) return;
  bindings.innerHTML=bindingHtml;
  if(token!==latestToken) return;
  offerBundle(download,bundle);
  runStatus.textContent=finished;
  runButton.disabled=false;
});
replayButton.addEventListener('click',async()=>{
  const token=++importToken;
  replayButton.disabled=true;
  importResult.innerHTML='';
  const file=caseFile.files&&caseFile.files[0];
  if(!file){ importStatus.textContent='Choose an exported case file first.'; replayButton.disabled=false; return; }
  if(file.size>${CHILD_JSON_LIMIT}) { importStatus.textContent='Imported case is too large (maximum ${CHILD_JSON_LIMIT} bytes).'; replayButton.disabled=false; return; }
  // Upload the file's own bytes. file.text() replaced invalid UTF-8 before the
  // server could refuse it the way aas replay does.
  let bytes;
  try { bytes=await file.arrayBuffer(); }
  catch(error){ if(token!==importToken) return; importStatus.textContent='Cannot read that file.'; replayButton.disabled=false; return; }
  if(token!==importToken) return;
  importStatus.textContent='Replaying (verification only, no execution)...';
  let body;
  try {
    const response=await fetch('/api/replay',{method:'POST',headers:{'content-type':'application/json'},body:bytes});
    body=await response.json();
  } catch(error){ if(token!==importToken) return; importStatus.textContent='Replay request failed.'; replayButton.disabled=false; return; }
  if(token!==importToken) return;
  if(body && Array.isArray(body.checks)) { importResult.innerHTML=replayResultModel(body); importStatus.textContent=''; }
  else { importStatus.textContent='Replay rejected: '+(body&&body.error?body.error:'unknown error'); }
  replayButton.disabled=false;
});
function renderLeftOptions(){
  const selected=leftCase.value;
  const loaded=loadedCases.some(entry=>entry.run_id===selected);
  const carried=!loaded&&keepLeftCase.checked&&isReviewRunId(selected);
  const extra=carried?'<option value="'+escapeHtml(selected)+'">'+escapeHtml(selected)+' (kept from another group)</option>':'';
  leftCase.innerHTML='<option value="">(select a case)</option>'+extra+renderCaseOptions(loadedCases);
  if(loaded||carried) leftCase.value=selected;
  else {
    leftCase.value="";
    if(!inspectedId||inspectedId===selected) clearSaved();
    clearComparison();
  }
}
keepLeftCase.addEventListener('change',renderLeftOptions);
leftCase.addEventListener('change',renderLeftOptions);
function updateHistoryButtons(){
  const full=loadedCases.length>=historyGroupLimit;
  loadHistoryButton.disabled=false;
  olderHistoryButton.disabled=!nextHistoryCursor||full;
  nextHistoryGroupButton.hidden=nextHistoryGroupButton.disabled=!nextHistoryCursor||!full;
}
async function refreshHistory(token,mode="newest"){
  const append=mode==="append";
  const remaining=historyGroupLimit-loadedCases.length;
  if(mode!=="newest"&&!nextHistoryCursor || append&&remaining===0) return;
  // A page may contain unavailable directories. Never advance the cursor past
  // summaries that would have to be discarded at the group boundary.
  const cursor=mode==="newest"?"":"?before="+encodeURIComponent(nextHistoryCursor);
  const limit=append&&remaining<25?"&limit="+remaining:"";
  loadHistoryButton.disabled=olderHistoryButton.disabled=nextHistoryGroupButton.disabled=true;
  historyPageStatus.textContent="Loading case page...";
  let body;
  try { const response=await fetch('/api/history'+cursor+limit); body=await response.json(); if(response.ok===false || !Array.isArray(body?.cases)) throw new Error(body?.error ?? 'Invalid history response'); }
  catch(error){ if(token!==historyToken) return; historyPageStatus.textContent='History unavailable: '+error.message; updateHistoryButtons(); return; }
  if(token!==historyToken) return;
  const cases=[...new Map([...(append?loadedCases:[]),...body.cases].map(entry=>[entry.run_id,entry])).values()].slice(0,historyGroupLimit);
  nextHistoryCursor=typeof body.next_cursor==="string"?body.next_cursor:null;
  // An inspection may come from direct lookup and still be in flight.
  // Refresh it independently of the two comparison selectors.
  const removedFromList=id=>loadedCases.some(entry=>entry.run_id===id)&&!cases.some(entry=>entry.run_id===id);
  if(inspectedId){
    const incoming=body.cases.find(entry=>entry.run_id===inspectedId);
    if(removedFromList(inspectedId)||body.unavailable?.includes(inspectedId)||incoming?.artifacts_unreadable?.length) clearSaved();
    else checkInspectedSummary(incoming);
  }
  for(const entry of comparisonCases){
    if(removedFromList(entry.id)){ clearComparison(); break; }
    const incoming=body.cases.find(row=>row.run_id===entry.id);
    if(!incoming&&!body.unavailable?.includes(entry.id)) continue;
    if(!checkComparisonSummary(entry,incoming??null)) break;
  }
  loadedCases=cases; drawHistory();
  historyPageStatus.textContent=(body.unavailable?.length?body.unavailable.length+" cases on this page could not be read. ":"")+(nextHistoryCursor?"Older cases remain.":"End of history.");
  updateHistoryButtons();
  if(!nextHistoryGroupButton.hidden) historyPageStatus.textContent+=" The next group replaces this list. Tick Keep the left case to hold that selection. Filters stay active.";
  renderLeftOptions();
  const rightValue=rightCase.value;
  rightCase.innerHTML='<option value="">(select a case)</option>'+renderCaseOptions(cases);
  if(cases.some(function(entry){return entry.run_id===rightValue;})) rightCase.value=rightValue;
  else { rightCase.value=""; clearComparison(); }
}
loadHistoryButton.addEventListener('click',function(){ return refreshHistory(++historyToken); });
olderHistoryButton.addEventListener('click',function(){ return refreshHistory(++historyToken,"append"); });
nextHistoryGroupButton.addEventListener('click',function(){ return refreshHistory(++historyToken,"next"); });
async function runComparison(){
  clearComparison();
  const token=compareToken;
  compareButton.disabled=true;
  if(!leftCase.value||!rightCase.value){ compareStatus.textContent='Select two cases to compare.'; compareButton.disabled=false; return; }
  compareStatus.textContent='Comparing...';
  comparisonCases=[{side:"left",id:leftCase.value},{side:"right",id:rightCase.value}];
  for(const entry of comparisonCases) entry.listed=loadedCases.find(row=>row.run_id===entry.id);
  let body;
  try {
    const response=await fetch('/api/compare?a='+encodeURIComponent(leftCase.value)+'&b='+encodeURIComponent(rightCase.value));
    body=await response.json();
    if(response.ok===false || !body?.classification) throw new Error(body?.error ?? 'Invalid comparison response');
  } catch(error){ if(token!==compareToken) return; compareStatus.textContent='Comparison failed: '+error.message; compareButton.disabled=false; return; }
  if(token!==compareToken) return;
  for(const entry of comparisonCases){
    // An explicit null means unavailable. Only a missing field uses the original list.
    const summary=body[entry.side]===undefined?entry.listed:body[entry.side];
    if(!checkComparisonSummary(entry,summary)) return;
  }
  compareResult.innerHTML=compareModel(body);
  // A later request might compare a different version of the same cases.
  const review=new Blob([renderComparisonMarkdown(body)],{type:"text/markdown;charset=utf-8"});
  comparisonDownload.href=URL.createObjectURL(review);
  comparisonDownload.style.display="inline-block";
  compareStatus.textContent='';
  compareButton.disabled=false;
}
compareButton.addEventListener('click',runComparison);
if(bookmarkId) showTab('cases');
`;

/**
 * The page's only script: the embedded helpers, then the controller. Built
 * once, with line endings normalized: fn.toString() returns CRLF source on a
 * CRLF checkout, while the browser hashes the script after the HTML parser
 * has turned CRLF into LF.
 */
export const PAGE_SCRIPT = normalizeNewlines(`\n${PAGE_HELPERS.map((fn) => fn.toString()).join("\n")}\n${PAGE_CONTROLLER}`);

function cspHash(text) {
  return `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
}

/**
 * The page content is static per process, so the policy pins the exact
 * script and style by hash. Case data reaches the DOM only through
 * escapeHtml, and no other inline script or style can run.
 */
export const PAGE_CSP = `default-src 'self'; script-src ${cspHash(PAGE_SCRIPT)}; style-src ${cspHash(PAGE_STYLE)}; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const ATLAS_ASSETS = new Map([
  ["/architecture/", ["index.html", "text/html"]],
  ["/architecture/atlas.css", ["atlas.css", "text/css"]],
  ["/architecture/atlas.js", ["atlas.js", "text/javascript"]],
]);
const ATLAS_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function renderPage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Action Stack</title>
<style>${PAGE_STYLE}</style></head>
<body><header class="top"><h1>Agent Action Stack</h1>
<div class="tabs" role="tablist" aria-label="Workbench"><button type="button" role="tab" id="tab-run" aria-controls="panel-run" aria-selected="true">Run</button><button type="button" role="tab" id="tab-cases" aria-controls="panel-cases" aria-selected="false" tabindex="-1">Saved cases</button><button type="button" role="tab" id="tab-check" aria-controls="panel-check" aria-selected="false" tabindex="-1">Check a file</button></div>
<a href="/architecture/">Evidence atlas</a></header>
<main>
<div id="panel-run" role="tabpanel" aria-labelledby="tab-run"><div class="split">
<div class="panel"><h2>Set up a run</h2>
<fieldset id="scenario"><legend>Start from an example</legend>${["settled", "refusal", "compensated", "review", "disputed"].map((name) => {
    const { title, note } = scenarioPreset(name);
    return `<label class="scenario"><input type="radio" name="scenario" value="${name}"${name === "settled" ? " checked" : ""}><div><strong>${title}</strong><span>${note}</span></div></label>`;
  }).join("")}</fieldset>
<p id="scenario-note" class="hint" role="status"></p>
<div class="fields">
<label>Response <select id="response"><option value="pass">passing example</option><option value="fail">refused example</option><option value="file">my own JSON</option></select></label>
<label>Domain <select id="domain"><option value="refund">refund</option><option value="inventory">inventory allocation</option></select></label>
<label>Fault <select id="fault">${faultOptions("refund")}</select></label>
<label>Prove <select id="prove"><option value="simulate">canned simulation</option><option value="rail">same-case review</option></select></label>
</div>
<label class="check"><input id="dispute" type="checkbox"> Review the case even if it settles</label>
<div id="own-input" class="stack" hidden>
<p class="hint">Paste what your agent returned and the policy it must meet. Only their digests and sizes are saved. The action stays synthetic.</p>
<label>Your response <textarea id="own-response" spellcheck="false" autocomplete="off"></textarea></label>
<label>Your policy <textarea id="own-policy" spellcheck="false" autocomplete="off"></textarea></label>
<p id="own-status" class="hint" role="status"></p>
<button type="button" class="small" id="own-reset">Reset both to the example</button></div>
<div><button id="run">Run stack</button>
<p id="run-status" role="status" aria-live="polite"></p>
<a id="download" class="download" download="agent-action-stack-run.json">Download run bundle</a></div></div>
<div class="stack">
<div class="panel" id="summary">${idleModel()}</div>
<div class="panel" id="bindings"><p class="muted">The evidence behind the result appears here: identities, digests and component revisions.</p></div>
<details><summary>Raw current run report</summary><pre id="output">Ready.</pre></details></div></div>
<p class="boundary">This is a local demo with synthetic accounts, so no real payment or stock moves. A passing response check lets the run continue. It is not a signed authorization of the rail's own proposal. Source truth is unknown and legal effect is not determined.</p></div>

<div id="panel-cases" role="tabpanel" aria-labelledby="tab-cases" hidden>
<div class="panel"><h2>Saved cases</h2>
<p class="muted">Every run is saved on this computer. Inspect one, verify its evidence, or compare two. Nothing here changes or deletes a case.</p>
<div class="fields">
<label>Search loaded cases <input id="history-search" type="search" placeholder="Run, policy, domain, review"></label>
<label>Outcome <select id="history-outcome"><option value="">all</option><option value="settled">settled</option><option value="compensated">compensated</option><option value="disputed">disputed</option><option value="none">none (no outcome)</option></select></label>
<label>Unreadable stage <select id="history-unreadable-stage"><option value="">all cases</option><option value="any">any unreadable stage</option><option value="decide">decide</option><option value="act">act</option><option value="prove">prove</option></select></label>
<label>Saved run ID <input id="saved-case-id" type="text" maxlength="200" placeholder="Enter an exact saved run ID"></label>
<button id="lookup-case">Inspect by ID</button></div></div>
<div class="split even">
<div class="panel"><div class="actions"><button id="load-history">Load newest</button>
<button id="older-history" disabled>Load older cases</button>
<button id="next-history-group" hidden disabled>Load next group of older cases</button></div>
<p id="history-page-status" class="hint" role="status"></p>
<p id="history-count" class="hint" role="status" aria-live="polite">Load recent cases to search.</p>
<div id="history-list"></div></div>
<div class="stack">
<div class="panel" id="panel-inspect"><h2>Inspect</h2>
<div id="saved-status" role="status" aria-live="polite"></div>
<div class="actions"><button id="replay-saved" disabled>Verify saved case</button><button id="restore-settings" disabled>Use saved settings</button></div>
<div id="saved-review-status" role="status"></div><div id="saved-review-result" class="stack"></div>
<div><a id="saved-download" class="download" download>Download selected saved case</a><a id="saved-report" class="download" download>Download case review</a><a id="saved-link" class="download">Bookmark this local case</a></div>
<div id="saved-summary"></div><div id="saved-bindings" class="stack"></div><div id="saved-artifacts" class="stack"></div></div>
<div class="panel" id="panel-compare"><h2>Compare two cases</h2>
<div class="fields"><label>Left <select id="left-case"><option value="">(select a case)</option></select></label>
<label>Right <select id="right-case"><option value="">(select a case)</option></select></label></div>
<label class="check"><input type="checkbox" id="keep-left-case"> Keep the left case across history groups</label>
<div class="actions"><button id="compare">Compare selected cases</button><button id="inspect-case">Inspect left case</button></div>
<div id="compare-status" role="status" aria-live="polite"></div>
<div id="compare-result" class="stack"></div>
<a id="comparison-download" class="download" download="case-comparison.md">Download comparison review</a></div></div></div></div>

<div id="panel-check" role="tabpanel" aria-labelledby="tab-check" hidden>
<div class="split even"><div class="panel"><h2>Check a case someone sent you</h2>
<p class="muted">Choose a case file exported from this page or with <code>aas export</code>. Its evidence is verified again here. No action runs and no remedy is attempted.</p>
<label for="case-file">Exported case JSON</label>
<input id="case-file" type="file" accept="application/json,.json">
<div class="actions"><button id="replay" class="primary">Verify this file</button></div>
<div id="import-status" role="status" aria-live="polite"></div></div>
<div class="panel"><h2>Result</h2><div id="import-result" class="stack"></div></div></div></div>
</main><script>${PAGE_SCRIPT}</script></body></html>`;
}

function savedPathId(pathname, prefix) {
  try {
    return decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return null;
  }
}

export function hasOnlySingleOptions(params, allowed) {
  return [...params.keys()].every((key) => allowed.has(key) && params.getAll(key).length === 1);
}

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(`${JSON.stringify(body, null, 2)}\n`);
}

function isLoopbackPeer(address) {
  if (typeof address !== "string") return false;
  const normalized = address.toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1";
}

function requestBoundaryFailure(request) {
  if (!isLoopbackPeer(request.socket.remoteAddress)) return "peer";
  const port = request.socket.localPort;
  if (!Number.isInteger(port)) return "host";
  const expectedHost = `127.0.0.1:${port}`;
  const hostHeaders = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "host");
  if (hostHeaders.length !== 1 || request.headers.host !== expectedHost) return "host";
  const origin = request.headers.origin;
  // Distinguish a missing-Origin POST (caller forgot to identify itself) from
  // a wrong-Origin POST (caller is some other origin). The first answers 400
  // ("Origin header required for POST"), the second 403 ("Forbidden").
  if (request.method === "POST" && origin === undefined) return "missing-origin";
  if (request.method === "POST" && origin !== `http://${expectedHost}`) return "origin";
  if (origin !== undefined && origin !== `http://${expectedHost}`) return "origin";
  return null;
}

const RUNS_DIRECTORY_REFUSAL = "Runs directory must be a regular directory.";

/** 422 for a case store the orchestrator refuses to read; anything else is a 500. */
function storeErrorStatus(error) {
  return /Runs directory must be a regular directory/.test(error?.message ?? "") ? 422 : 500;
}

export function createGuiServer({
  runDemoFn,
  outputRoot = DEFAULT_PATHS.outputRoot,
  runOptions = {},
  replayRunner,
  depsDir,
  // Injectable so tests can hold a history page open; production pages are
  // read in the worker like every other case-store scan.
  historyTask = (options) => runGuiTask({ operation: "history", options }),
} = {}) {
  let activeWork = false;
  let historyInFlight = false;
  return createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    let ownsWork = false;
    try {
      const boundary = requestBoundaryFailure(request);
      if (boundary === "missing-origin") {
        sendJson(response, 400, { error: "Origin header required for POST" });
        return;
      }
      if (boundary !== null) {
        sendJson(response, 403, { error: "Forbidden" });
        return;
      }
      if (request.method === "POST" && (["/api/run", "/api/replay"].includes(url.pathname) || url.pathname.startsWith("/api/replay-saved/"))) {
        if (activeWork) {
          sendJson(response, 503, { error: "Another run or replay is already running; wait for it to finish." }, { "retry-after": "1" });
          return;
        }
        activeWork = true;
        ownsWork = true;
        // Keep the lease until the handler finishes, even if the client disconnects.
      }
      if (request.method === "GET" && url.pathname === "/") {
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-security-policy": PAGE_CSP,
          "content-type": "text/html; charset=utf-8",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        });
        response.end(renderPage());
        return;
      }
      if (request.method === "GET" && ATLAS_ASSETS.has(url.pathname)) {
        const [filename, mime] = ATLAS_ASSETS.get(url.pathname);
        const content = await readFile(new URL("../docs/atlas/" + filename, import.meta.url));
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-security-policy": ATLAS_CSP,
          "content-type": mime + "; charset=utf-8",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        });
        response.end(content);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/health") {
        sendJson(response, 200, { ok: true, stack: "agent-action-stack", version: stackVersion() });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/fixtures") {
        const domain = url.searchParams.get("domain") ?? "refund";
        if (!hasOnlySingleOptions(url.searchParams, new Set(["domain"])) || !["refund", "inventory"].includes(domain)) {
          sendJson(response, 400, { error: "Invalid options" });
          return;
        }
        const prefix = domain === "inventory" ? "inventory." : "";
        const [exampleResponse, examplePolicy] = await Promise.all(["response.pass.json", "policy.json"]
          .map((name) => readFile(join(DEFAULT_PATHS.fixtures, prefix + name), "utf8")));
        sendJson(response, 200, { response: exampleResponse, policy: examplePolicy });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/run") {
        const allowedKeys = new Set(["response", "fault", "dispute", "prove", "domain"]);
        if (!hasOnlySingleOptions(url.searchParams, allowedKeys)) {
          sendJson(response, 400, { error: "Invalid options" });
          return;
        }
        const selectedResponse = url.searchParams.get("response") ?? "pass";
        const selectedFault = url.searchParams.get("fault") ?? "none";
        const selectedProve = url.searchParams.get("prove") ?? "simulate";
        const selectedDomain = url.searchParams.get("domain") ?? "refund";
        if (!new Set(["pass", "fail", "file"]).has(selectedResponse)
          || !new Set([null, "1"]).has(url.searchParams.get("dispute"))
          || !new Set(["simulate", "rail"]).has(selectedProve)
          || !new Set(["refund", "inventory"]).has(selectedDomain)
          || !demoFaults(selectedDomain).includes(selectedFault)) {
          sendJson(response, 400, { error: "Invalid options" });
          return;
        }
        if (selectedProve === "rail" && NO_RECEIPT_FAULTS[selectedDomain].includes(selectedFault)) {
          sendJson(response, 400, { error: `Fault ${selectedFault} produces no settlement receipt, so same-case rail review has no evidence. Choose the separate canned simulation.` });
          return;
        }
        const args = [...(selectedResponse === "file" ? [] : ["--response", selectedResponse]), "--fault", selectedFault, "--json"];
        if (url.searchParams.get("dispute") === "1") args.push("--dispute");
        if (selectedDomain !== "refund") args.push("--domain", selectedDomain);
        if (selectedProve !== "simulate") args.push("--prove", selectedProve);
        try {
          assertFullStackNodeVersion(
            runOptions.nodeVersion === undefined ? {} : { version: runOptions.nodeVersion },
          );
        } catch (error) {
          sendJson(response, 500, { error: error.message });
          return;
        }
        const options = {
          ...runOptions,
          paths: { ...(runOptions.paths ?? {}), outputRoot },
        };
        // Function injection remains available for local unit tests. The default
        // production path moves Python discovery and every component to a worker.
        let result;
        let inputDir = null;
        try {
          if (selectedResponse === "file") {
            inputDir = mkdtempSync(join(tmpdir(), "aas-gui-input-"));
            args.push(...writeRunInput(await readJsonRequest(request, { maxBytes: RUN_INPUT_LIMIT, label: "Run input" }), inputDir));
          }
          result = runDemoFn
            ? await runDemoFn(args, { ...options, python: options.python ?? selectPython() })
            : await runGuiTask({ operation: "run", args, options });
        } catch (error) {
          sendJson(response, error.status ?? (error instanceof UsageError ? 400 : 500), { error: error.message });
          if (error.closeAfterResponse === true) response.once("finish", () => request.destroy());
          return;
        } finally {
          if (inputDir !== null) rmSync(inputDir, { recursive: true, force: true });
        }
        sendJson(response, result.exitCode === 0 ? 200 : 500, {
          run_id: result.report.run_id,
          exit_code: result.exitCode,
          report: result.report,
          manifest: result.manifest,
        });
        return;
      }
      if (request.method === "POST" && url.pathname.startsWith("/api/replay-saved/")) {
        const runId = savedPathId(url.pathname, "/api/replay-saved/");
        if (!isReviewRunId(runId) || url.search) { sendJson(response, 400, { error: "Invalid saved verification request." }); return; }
        try {
          assertFullStackNodeVersion(
            runOptions.nodeVersion === undefined ? {} : { version: runOptions.nodeVersion },
          );
        } catch (error) {
          sendJson(response, 500, { error: error.message });
          return;
        }
        try {
          const result = await runGuiTask({ operation: "replay-saved", runId, options: { outputRoot, ...(depsDir === undefined ? {} : { depsDir }) } });
          sendJson(response, replayHttpStatus(result), { ok: result.ok, run_id: result.runId, checks: result.checks, reason: result.reason ?? null });
        } catch (error) {
          const status = error.code === "ENOENT" ? 404 : error.code === "AAS_CASE_REJECTED" ? 422 : 500;
          const message = error.code === "ENOENT"
            ? "Saved case not found."
            : error.code === "AAS_CASE_REJECTED"
              ? "Saved case is unreadable or structurally invalid."
              : "Saved verification could not complete.";
          sendJson(response, status, { error: message });
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/replay") {
        try {
          assertFullStackNodeVersion(
            runOptions.nodeVersion === undefined ? {} : { version: runOptions.nodeVersion },
          );
        } catch (error) {
          sendJson(response, 500, { error: error.message });
          return;
        }
        let imported;
        try {
          imported = await readJsonRequest(request);
        } catch (error) {
          sendJson(response, error.status ?? 400, { error: error.message });
          if (error.closeAfterResponse === true) {
            response.once("finish", () => request.destroy());
          }
          return;
        }
        if (!imported || typeof imported !== "object" || Array.isArray(imported)) {
          sendJson(response, 400, { error: "Imported case must be a JSON object." });
          return;
        }
        let result;
        try {
          const options = { ...(depsDir === undefined ? {} : { depsDir }) };
          result = replayRunner
            ? replayBundle(imported, { ...options, runner: replayRunner })
            : await runGuiTask({ operation: "replay", bundle: imported, options });
        } catch (error) {
          sendJson(response, 500, { error: error.message });
          return;
        }
        sendJson(response, replayHttpStatus(result), {
          ok: result.ok,
          run_id: result.runId,
          checks: result.checks,
          reason: result.reason ?? null,
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/history") {
        if (!hasOnlySingleOptions(url.searchParams, new Set(["before", "limit"]))
          || (url.searchParams.has("before") && (!isValidRunId(url.searchParams.get("before")) || url.searchParams.get("before").length > 255))
          || (url.searchParams.has("limit") && !/^(?:[1-9]|[1-4][0-9]|50)$/.test(url.searchParams.get("limit")))) {
          sendJson(response, 400, { error: "Invalid history page options." }); return;
        }
        if (historyInFlight) { sendJson(response, 503, { error: "A history page is already loading." }, { "retry-after": "1" }); return; }
        historyInFlight = true;
        let page;
        try {
          page = await historyTask({ outputRoot, before: url.searchParams.get("before"), limit: Number(url.searchParams.get("limit") ?? 25) });
        } catch (error) {
          const status = storeErrorStatus(error);
          sendJson(response, status, { error: status === 422 ? RUNS_DIRECTORY_REFUSAL : "History could not be loaded." });
          return;
        } finally {
          historyInFlight = false;
        }
        sendJson(response, 200, { ok: true, ...page });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/compare") {
        const left = url.searchParams.get("a");
        const right = url.searchParams.get("b");
        const valid = (value) => isValidRunId(value);
        if (!hasOnlySingleOptions(url.searchParams, new Set(["a", "b", "format"])) || (url.searchParams.has("format") && url.searchParams.get("format") !== "markdown") || !valid(left) || !valid(right)) {
          sendJson(response, 400, { error: "Compare requires two valid run ids." });
          return;
        }
        let comparison;
        try {
          comparison = compareRuns(left, right, { outputRoot });
        } catch (error) {
          if (storeErrorStatus(error) === 422) {
            sendJson(response, 422, { error: RUNS_DIRECTORY_REFUSAL });
            return;
          }
          throw error;
        }
        if (url.searchParams.get("format") === "markdown") {
          response.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-disposition": 'attachment; filename="case-comparison.md"' });
          response.end(renderComparisonMarkdown(comparison)); return;
        }
        sendJson(response, 200, { ok: comparison.classification !== "not-comparable", ...comparison });
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/review/")) {
        const runId = savedPathId(url.pathname, "/api/review/");
        if (!isReviewRunId(runId) || url.search) { sendJson(response, 400, { error: "Invalid case review request." }); return; }
        let content;
        try { content = renderCaseMarkdown(inspectCase(runId, { outputRoot })); }
        catch (error) { sendJson(response, error.code === "ENOENT" ? 404 : 422, { error: "Case review unavailable." }); return; }
        response.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-disposition": 'attachment; filename="case-review-' + runId + '.md"' });
        response.end(content); return;
      }
      const inspecting = url.pathname.startsWith("/api/inspection/");
      if (request.method === "GET" && (inspecting || url.pathname.startsWith("/api/bundle/"))) {
        const runId = savedPathId(url.pathname, inspecting ? "/api/inspection/" : "/api/bundle/");
        if (!isReviewRunId(runId)) { sendJson(response, 400, { error: "Invalid saved run ID." }); return; }
        let bundle;
        try { bundle = exportRunBundle(runId, { outputRoot }); }
        catch (error) { sendJson(response, error.code === "ENOENT" ? 404 : 422, { error: error.code === "ENOENT" ? "Saved case not found." : "Saved case is unreadable or structurally invalid." }); return; }
        if (inspecting) {
          const summary = summarizeRunData(bundle.manifest, bundle.report, bundle.stages.prove);
          sendJson(response, 200, { bundle, summary, markdown: renderCaseMarkdown(inspectBundle(bundle)) });
          return;
        }
        sendJson(response, 200, bundle, {
          "content-disposition": `attachment; filename="agent-action-stack-${runId}.json"`,
        });
        return;
      }
      sendJson(response, 404, { error: "Not found" });
    } catch {
      sendJson(response, 500, { error: "Request failed" });
    } finally {
      if (ownsWork) activeWork = false;
    }
  });
}

export async function startGui({ port = DEFAULT_GUI_PORT, host = "127.0.0.1", ...options } = {}) {
  if (host !== "127.0.0.1") throw new TypeError("GUI host must be 127.0.0.1.");
  const server = createGuiServer(options);
  await new Promise((resolve, reject) => {
    // Without a listener a taken port is an unhandled 'error' event and a
    // stack trace. The server never bound, so there is nothing to close.
    const onError = (error) => {
      reject(error?.code === "EADDRINUSE" || error?.code === "EACCES"
        ? new Error(`Cannot listen on ${host}:${port} (${error.code}). Set AAS_GUI_PORT to a free loopback port.`)
        : error);
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  process.stdout.write(`Agent Action Stack GUI: http://${host}:${actualPort}\n`);
  return server;
}

/** One loopback GET, with no keep-alive so the server can close cleanly. */
function getOnce(port, pathname) {
  return new Promise((resolve, reject) => {
    const call = request({ hostname: "127.0.0.1", port, path: pathname, method: "GET", agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
      response.on("error", reject);
    });
    call.on("error", reject);
    call.end();
  });
}

async function main() {
  if (process.argv.includes("--smoke-test")) {
    const server = await startGui({ port: 0 });
    const port = server.address().port;
    try {
      const health = await getOnce(port, "/api/health");
      if (health.status !== 200 || health.body.includes('"ok": true') !== true) {
        throw new Error(`GUI health check failed: ${health.status}`);
      }
      const page = await getOnce(port, "/");
      if (page.status !== 200 || !/text\/html/.test(page.headers["content-type"] ?? "")) {
        throw new Error(`GUI page request failed: ${page.status}`);
      }
      const policy = page.headers["content-security-policy"];
      if (policy !== PAGE_CSP || policy.includes("unsafe-inline")) {
        throw new Error("GUI page does not send the hash-pinned content security policy.");
      }
      if (!page.body.includes("<script>") || !page.body.includes("</html>")) {
        throw new Error("GUI page body is truncated.");
      }
      if (!page.body.includes(`<script>${PAGE_SCRIPT}</script>`) || !page.body.includes(`<style>${PAGE_STYLE}</style>`)) {
        throw new Error("GUI page script or style differs from the hashed content.");
      }
      for (const fn of PAGE_HELPERS) {
        if (!page.body.includes(normalizeNewlines(fn.toString()))) throw new Error(`GUI page is missing embedded helper ${fn.name}.`);
      }
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    process.stdout.write("GUI smoke test passed.\n");
    return;
  }
  await startGui({ port: resolveGuiPort() });
}

if (isEntrypoint(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ error: { message: error.message } })}\n`);
    process.exitCode = 1;
  });
}
