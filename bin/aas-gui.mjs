#!/usr/bin/env node
/** Lightweight local GUI for the Agent Action Stack orchestrator. */
import { inspectBundle, inspectCase, markdownText, renderCaseMarkdown, renderComparisonMarkdown } from "./case-review.mjs";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { readFile } from "node:fs/promises";
import { runGuiTask } from "./aas-gui-worker.mjs";
import {
  CHILD_JSON_LIMIT,
  DEFAULT_GUI_PORT,
  DEFAULT_PATHS,
  NO_RECEIPT_FAULTS,
  compareRuns,
  exportRunBundle,
  isValidRunId,
  listRunSummaries,
  replayBundle,
  resolveGuiPort,
  runCapture,
  selectPython,
  stackVersion,
  summarizeRunData,
} from "./aas.mjs";
import { assertFullStackNodeVersion, isEntrypoint } from "../scripts/bootstrap.mjs";

/** Bounded, strict JSON request body. The cap is enforced here regardless of any client-side check. */
async function readJsonRequest(request, { maxBytes = CHILD_JSON_LIMIT } = {}) {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:;\s*charset=utf-?8)?$/i.test(contentType.trim())) {
    throw Object.assign(new Error("Imported case must be application/json."), { status: 400 });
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
        throw Object.assign(new Error("Imported case is too large."), { status: 413, closeAfterResponse: true });
      }
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) throw Object.assign(new Error("Imported case is too large."), { status: 413 });
  // Decode exactly as `aas replay` does. Buffer#toString replaced invalid
  // bytes with U+FFFD, so a file the CLI refuses could verify here.
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw Object.assign(new Error("Imported case must be valid UTF-8."), { status: 400 });
  }
  if (text.trim() === "") throw Object.assign(new Error("Imported case is empty."), { status: 400 });
  // Child stdout may recover a JSON value from surrounding logs. An upload
  // is one document: a prefix, a second value, or other trailing text is
  // invalid JSON, not a case to replay.
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Imported case contains invalid JSON."), { status: 400 });
  }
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

function stageHeadline(name, stage) {
  const reasons = {
    policy_failed: "policy refused",
    decide_error: "decide errored",
    no_dispute: "settled and no dispute requested",
    not_reached: "not reached",
    act_error: "act errored",
    act_failed: "act failed",
  };
  if (!stage || typeof stage !== "object") return `${name}: unknown`;
  if (stage.status === "skipped") {
    const reason = typeof stage.reason === "string" && stage.reason !== ""
      ? (reasons[stage.reason] ?? stage.reason)
      : "skipped";
    return `${name}: skipped (${reason})`;
  }
  return `${name}: ${stage.status ?? "unknown"}`;
}

/**
 * Readable decide/act/prove summary. Pure and browser-safe: every
 * interpolated value is escaped, so the same function renders the page and
 * backs the unit tests.
 */
export function summaryModel(report) {
  const stages = report?.stages && typeof report.stages === "object" ? report.stages : {};
  const rows = ["decide", "act", "prove"].map((name) => {
    const stage = stages[name];
    const facts = [];
    if (name === "decide" && stage?.policy_id) facts.push(`policy ${stage.policy_id}`);
    if (name === "decide" && stage?.error) facts.push(`error: ${stage.error}`);
    if (name === "act" && stage?.outcome) facts.push(`outcome ${stage.outcome}`);
    if (name === "act" && stage?.state) facts.push(`state ${stage.state}`);
    if (name === "act" && stage?.fault) facts.push(`fault ${stage.fault}`);
    if (name === "act" && stage?.action_id) facts.push(`action ${stage.action_id}`);
    if (name === "act" && stage?.rejection_code) facts.push(`rail rejection ${stage.rejection_code}`);
    if (name === "act" && stage?.tamper_code) facts.push(`rail tamper detection ${stage.tamper_code}`);
    if (name === "prove" && stage?.mode) facts.push(`mode ${stage.mode}`);
    if (name === "prove" && stage?.scenario) facts.push(`scenario ${stage.scenario}`);
    if (name === "prove" && stage?.triggered_by) facts.push(`triggered by ${stage.triggered_by}`);
    if (name === "prove" && stage?.review_verdict) facts.push(`review ${stage.review_verdict}`);
    if (name === "prove" && stage?.review_id) facts.push(`review ${stage.review_id}`);
    if (stage?.code) facts.push(`code ${stage.code}`);
    if (stage?.reason && stage?.status !== "skipped") facts.push(`reason: ${stage.reason}`);
    const detail = facts.length > 0 ? ` — ${facts.join(", ")}` : "";
    return `<li>${escapeHtml(stageHeadline(name, stage) + detail)}</li>`;
  });
  const flow = typeof report?.flow === "string" ? report.flow : "unknown";
  return `<p>domain: ${escapeHtml(report?.domain ?? "unknown (older case)")}</p><p>flow: ${escapeHtml(flow)}</p><ul>${rows.join("")}</ul>`;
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

  let digestRow = "<li>rail bundle: not persisted for this run</li>";
  if (railBundle && actionId) {
    const recomputed = await sha256HexText(JSON.stringify(railBundle));
    const recorded = typeof review?.evidenceDigest === "string" ? review.evidenceDigest : null;
    if (recomputed && recorded) {
      const match = recorded === `sha256:${recomputed}`;
      digestRow = `<li>evidence digest: ${escapeHtml(recorded)} — recomputed ${match ? "match" : "MISMATCH"}</li>`;
    } else if (recomputed) {
      digestRow = `<li>evidence digest: sha256:${recomputed} (recomputed locally, no review record)</li>`;
    }
  }
  const provenanceRows = provenance.map((entry) => {
    const name = typeof entry?.name === "string" ? entry.name : "unknown";
    const commit = typeof entry?.commit === "string" ? entry.commit : "unknown";
    const state = entry?.detached && entry?.clean ? "detached clean" : "check required";
    return `<li>${escapeHtml(name)} ${escapeHtml(commit)} (${escapeHtml(state)})</li>`;
  });
  const reviewRows = [];
  if (review && typeof review.verdict === "string") {
    reviewRows.push(`<li>review verdict: ${escapeHtml(review.verdict)}</li>`);
    if (review.reviewId) reviewRows.push(`<li>review id: ${escapeHtml(review.reviewId)}</li>`);
    if (review.upstream && typeof review.upstream === "object") {
      reviewRows.push(
        `<li>rail verification (rail's own verifier): ${escapeHtml(String(review.upstream.valid))} via ${escapeHtml(review.upstream.verifier ?? "unknown")} — outcome ${escapeHtml(review.upstream.outcome ?? "unknown")}</li>`,
      );
    }
    reviewRows.push("<li>MandateBound recording: binding only, not signature verification</li>");
    reviewRows.push("<li>source truth: unknown; legal effect: not determined</li>");
    reviewRows.push("<li>recorded proves the handoff, not the rail's claims or any recovery</li>");
  } else if (report?.stages?.prove?.status === "passed" && report?.stages?.prove?.mode !== "rail-review") {
    reviewRows.push("<li>simulation mode: canned operator scenario, unrelated to this action</li>");
  }
  return `<h2>Bindings for run ${escapeHtml(runId)}</h2><ul>`
    + `<li>action: ${escapeHtml(actionId ?? "none")}</li>`
    + digestRow
    + provenanceRows.join("")
    + reviewRows.join("")
    + `</ul>`;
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
  const rows = checks.map((check) => `<li>${escapeHtml(check?.name ?? "check")}: ${check?.passed ? "pass" : "FAIL"} — ${escapeHtml(check?.detail ?? "")}</li>`);
  const reason = typeof body.reason === "string" && body.reason !== ""
    ? `<p class="error">${escapeHtml(body.reason)}</p>`
    : "";
  const verdictLabel = body.ok === true
    ? "replay verified under synthetic demo keys"
    : "not verified";
  return `<h3>${saved ? "Saved" : "Imported"} case ${escapeHtml(runId ?? "(unknown run id)")} — ${verdictLabel}</h3>`
    + `<ul>${rows.join("")}</ul>`
    + reason
    + `<ul><li>verification only: no action execution or remediation runs</li>`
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
    : `<ul>${differences.map((entry) => `<li>${escapeHtml(entry.field)}: ${escapeHtml(JSON.stringify(entry.left))} vs ${escapeHtml(JSON.stringify(entry.right))}</li>`).join("")}</ul>`;
  const notes = Array.isArray(body.notes) && body.notes.length > 0
    ? body.notes
    : ["differences do not establish causation", "matching metadata does not prove matching evidence"];
  return `<h3>Comparison: ${escapeHtml(body.classification ?? "unknown")}</h3>`
    + `<p>${escapeHtml(left ?? "(left unavailable)")} vs ${escapeHtml(right ?? "(right unavailable)")}</p>`
    + errors
    + rows
    + `<ul>${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>`;
}

function renderCaseOptions(cases) {
  return (Array.isArray(cases) ? cases : [])
    .map((entry) => `<option value="${escapeHtml(entry.run_id)}">${escapeHtml(entry.run_id)} — ${escapeHtml(entry.outcome ?? "none")}</option>`)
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
  if (list.length === 0) return "<p>No cases yet.</p>";
  return `<ul>${list.map((entry) => {
    const warning = entry.artifacts_unreadable?.length
      ? ` <strong>Unreadable stages: ${escapeHtml(entry.artifacts_unreadable.join(", "))}</strong>` : "";
    return `<li>${escapeHtml(entry.run_id)} — outcome ${escapeHtml(entry.outcome ?? "none")}, policy ${escapeHtml(entry.policy_id ?? "none")}, review ${escapeHtml(entry.review_verdict ?? "none")}${warning}</li>`;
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
  return '<h3>Persisted stage artifacts</h3>' + ["decide", "act", "prove"].map((name) => {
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
  if (!value || !["refund", "inventory"].includes(value.domain)
    || !["pass", "fail"].includes(value.response) || !demoFaults(value.domain).includes(value.fault)
    || !["simulate", "rail"].includes(value.prove) || typeof value.dispute !== "boolean") return null;
  return { domain: value.domain, response: value.response, fault: value.fault, prove: value.prove, dispute: value.dispute };
}

export function scenarioPreset(name) {
  const presets = {
    settled: { response: "pass", fault: "none", prove: "simulate", dispute: false, note: "Expected: decide passes, synthetic action settles, prove is skipped." },
    refusal: { response: "fail", fault: "none", prove: "rail", dispute: false, note: "Expected: policy refusal stops before act and prove." },
    compensated: { response: "pass", fault: "duplicate", prove: "rail", dispute: false, note: "Expected: duplicate synthetic action is compensated and same-case review records the handoff." },
    review: { response: "pass", fault: "none", prove: "rail", dispute: true, note: "Expected: settled synthetic action receives a requested same-case review." },
    disputed: { response: "pass", fault: "stale-evidence", prove: "rail", dispute: false, note: "Expected: stale evidence leaves the synthetic action disputed, and same-case review records the handoff." },
  };
  return Object.hasOwn(presets, name) ? presets[name] : null;
}

/**
 * Helpers the page script runs in the browser. Listed once so the rendered
 * page and the smoke test cannot disagree about what is embedded.
 */
const PAGE_HELPERS = [demoFaults, faultOptions, stageDetailsModel, isReviewRunId, validatedRunSettings, scenarioPreset, filterHistory, validateRunBundle, escapeHtml, stageHeadline, summaryModel, bindingsModel, replayResultModel, compareModel, markdownText, renderComparisonMarkdown, historyModel, renderCaseOptions, sha256HexText];

function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, "\n");
}

/** The workbench stylesheet, emitted verbatim as the page's only <style>. */
export const PAGE_STYLE = "html{color-scheme:light}body{font:16px/1.55 system-ui,sans-serif;max-width:1000px;margin:32px auto;padding:0 20px;color:#17202a;background:#f7f9fc}h1{font-size:2.2rem;line-height:1.2}h2{font-size:1.35rem}.state,.panel{background:white;border:1px solid #d7e0ea;border-radius:12px;padding:20px}label{display:inline-block;margin:6px 12px 6px 0}input[type=search]{padding:9px;max-width:100%;box-sizing:border-box}button{background:#183f71;color:white;border:1px solid #183f71;border-radius:6px}a{color:#164d8e}button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #b46b00;outline-offset:3px}.boundary{border-left:4px solid #183f71;padding:12px 16px;background:#eaf1fa}select,input[type=file]{max-width:100%;box-sizing:border-box}.panel,.boundary{overflow-wrap:anywhere}@media(max-width:600px){body{margin:16px auto;padding:0 12px}.state,.panel{padding:14px}label{display:block}button{min-height:44px}pre{font-size:13px}}button{padding:10px 14px;margin:4px 0;cursor:pointer}button:disabled{cursor:wait;opacity:.6}select{padding:9px;margin:4px}pre{background:#f3f5f7;padding:16px;overflow:auto;border-radius:6px}.state{margin:16px 0}.download{display:none}.panel{margin:16px 0}.error{color:#7a1f1f}";

const PAGE_CONTROLLER = `document.getElementById('apply-scenario').addEventListener('click',()=>{
  const preset=scenarioPreset(document.getElementById('scenario').value);
  if(!preset) return;
  for(const name of ['response','fault','prove']) document.getElementById(name).value=preset[name];
  document.getElementById('dispute').checked=preset.dispute;
  document.getElementById('scenario-note').textContent=preset.note+' Domain stays selected. Press Run stack to start the synthetic demo.';
});
for(const name of ['response','fault','prove','dispute']) document.getElementById(name).addEventListener('change',()=>{ document.getElementById('scenario-note').textContent='Custom options selected. Review the controls before running.'; });
// Each domain has its own rail fault list. Keep the selected fault when the new
// domain offers it; otherwise fall back to none.
function setFaultChoices(domain, preferred){
  const select=document.getElementById('fault');
  select.innerHTML=faultOptions(domain);
  select.value=demoFaults(domain).includes(preferred)?preferred:'none';
}
document.getElementById('domain').addEventListener('change',()=>setFaultChoices(document.getElementById('domain').value,document.getElementById('fault').value));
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
  document.getElementById("scenario-note").textContent="Saved settings loaded. Review them and press Run stack to start a new synthetic run.";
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
    savedStatus.textContent='Saved case '+runId+'. Inspection only; use imported replay for verification.';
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
const historyPageStatus=document.getElementById("history-page-status");
let loadedCases=[];
function drawHistory(){
  const cases=filterHistory(loadedCases,document.getElementById("history-search").value,
    document.getElementById("history-outcome").value,document.getElementById("history-unreadable-stage").value);
  historyList.innerHTML=loadedCases.length && !cases.length ? "<p>No matching cases in loaded history.</p>" : historyModel(cases);
  document.getElementById("history-count").textContent=cases.length+" of "+loadedCases.length+" loaded cases shown. Filters apply to this list only. Comparison selectors retain all loaded cases.";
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
  summary.innerHTML='';
  bindings.innerHTML='';
  clearImported();
  // Progress and failures go to the visible status line, which screen
  // readers announce; #output under the collapsed details holds raw JSON only.
  runStatus.textContent='Running the synthetic stack...';
  output.textContent='';
  const query=new URLSearchParams({response:document.getElementById('response').value,fault:document.getElementById('fault').value,prove:document.getElementById('prove').value,domain:document.getElementById('domain').value});
  if(document.getElementById('dispute').checked) query.set('dispute','1');
  let runBody;
  try {
    const response=await fetch('/api/run?'+query,{method:'POST'});
    runBody=await response.json();
  } catch(error) { if(token!==latestToken) return; runStatus.textContent='Run request failed: '+error.message; runButton.disabled=false; return; }
  if(token!==latestToken) return;
  if(!runBody || typeof runBody.run_id!=='string') { runStatus.textContent='Run not started: '+(runBody?.error ?? 'No run identity returned.'); runButton.disabled=false; return; }
  const runId=runBody.run_id;
  const finished=runBody.exit_code!==0
    ? 'Run '+runId+' finished with a stage failure; see the summary.'
    : 'Run '+runId+' finished: '+(typeof runBody.report?.flow==='string'?runBody.report.flow:'flow unavailable');
  output.textContent=JSON.stringify(runBody.report ?? runBody,null,2);
  try { summary.innerHTML=summaryModel(runBody.report ?? {}); } catch(error) { summary.innerHTML='<p class="error">Summary unavailable.</p>'; }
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
  historyPageStatus.textContent=(body.unavailable?.length??0)+" unavailable entries in this page. "+(nextHistoryCursor?"Older cases remain.":"End of history.");
  updateHistoryButtons();
  if(!nextHistoryGroupButton.hidden) historyPageStatus.textContent+=" The next group replaces this list. Check the box below to keep the left case. Filters stay active.";
  renderLeftOptions();
  const rightValue=rightCase.value;
  rightCase.innerHTML='<option value="">(select a case)</option>'+renderCaseOptions(cases);
  if(cases.some(function(entry){return entry.run_id===rightValue;})) rightCase.value=rightValue;
  else { rightCase.value=""; clearComparison(); }
}
loadHistoryButton.addEventListener('click',function(){ return refreshHistory(++historyToken); });
olderHistoryButton.addEventListener('click',function(){ return refreshHistory(++historyToken,"append"); });
nextHistoryGroupButton.addEventListener('click',function(){ return refreshHistory(++historyToken,"next"); });
compareButton.addEventListener('click',async()=>{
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
});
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
<body><main><h1>Agent Action Stack</h1><p>Run the local decide, act, and prove flow using the reviewed component lock. <a href="/architecture/">Explore the evidence atlas</a>.</p>
<p class="boundary">Synthetic local demo only. No real account operations. The testbench response check gates the run; it is not a signed authorization over the rail proposal. Rail receipt verification and MandateBound recording remain separate authorities. Source truth is unknown; legal effect is not determined.</p>
<div class="state"><label>Scenario <select id="scenario"><option value="settled">Clean settlement</option><option value="refusal">Policy refusal</option><option value="compensated">Duplicate compensation and review</option><option value="review">Settled action review</option><option value="disputed">Disputed outcome review</option></select></label> <button id="apply-scenario">Apply scenario</button>
<p id="scenario-note">Choose a scenario or configure the options below. Applying a scenario only changes controls.</p>
<label>Response <select id="response"><option value="pass">pass</option><option value="fail">fail</option></select></label>
<label>Fault <select id="fault">${faultOptions("refund")}</select></label>
<label>Domain <select id="domain"><option value="refund">refund</option><option value="inventory">inventory allocation</option></select></label>
<label><input id="dispute" type="checkbox"> force dispute proof</label>
<label>Prove <select id="prove"><option value="simulate">separate canned simulation</option><option value="rail">same-case rail review</option></select></label>
<br><button id="run">Run stack</button>
<p id="run-status" role="status" aria-live="polite"></p>
<a id="download" class="download" download="agent-action-stack-run.json">Download run bundle</a></div>
<div class="panel" id="summary" aria-live="polite"></div>
<div class="panel" id="bindings"></div>
<details><summary>Raw current run report</summary><pre id="output">Ready.</pre></details>
<div class="panel"><h2>Replay an imported case</h2>
<p>Import an exported case to inspect and re-verify it. Verification only: no action runs and no remedy is attempted. The imported case is reported separately from any live run above.</p>
<label for="case-file">Exported case JSON</label>
<input id="case-file" type="file" accept="application/json,.json"> <button id="replay">Replay imported case</button>
<div id="import-status" role="status" aria-live="polite"></div>
<div id="import-result"></div></div>
<div class="panel"><h2>Case history and comparison</h2>
<p>Compare two persisted cases by identity, policy reference, component revisions, outcome, evidence digest, and review result. This view loads summaries only, never raw evidence, and never modifies or deletes a case.</p>
<button id="load-history">Load history</button>
<button id="older-history" disabled>Load older cases</button>
<button id="next-history-group" hidden disabled>Load next group of older cases</button><p id="history-page-status" role="status"></p>
<label>Search loaded cases <input id="history-search" type="search" placeholder="Run, policy, domain, review"></label>
<label>Outcome <select id="history-outcome"><option value="">all</option><option value="settled">settled</option><option value="compensated">compensated</option><option value="disputed">disputed</option><option value="none">none (no outcome)</option></select></label>
<label>Unreadable stage <select id="history-unreadable-stage"><option value="">all cases</option><option value="any">any unreadable stage</option><option value="decide">decide</option><option value="act">act</option><option value="prove">prove</option></select></label>
<p id="history-count" role="status" aria-live="polite">Load recent cases to search. The bounded history may omit older or unreadable cases.</p>
<label>Left <select id="left-case"><option value="">(select a case)</option></select></label>
<label><input type="checkbox" id="keep-left-case"> Keep the left case across history groups</label>
<label>Right <select id="right-case"><option value="">(select a case)</option></select></label>
<button id="compare">Compare selected cases</button>
<a id="comparison-download" class="download" download="case-comparison.md">Download comparison review</a>
<button id="inspect-case">Inspect left case</button>
<label>Saved run ID <input id="saved-case-id" type="text" maxlength="200" placeholder="Enter an exact saved run ID"></label><button id="lookup-case">Inspect by ID</button>
<a id="saved-link" class="download">Bookmark this local case</a>
<a id="saved-report" class="download" download>Download case review</a>
<button id="restore-settings" disabled>Use saved settings</button>
<button id="replay-saved" disabled>Verify saved case</button><div id="saved-review-status" role="status"></div><div id="saved-review-result"></div>
<a id="saved-download" class="download" download>Download selected saved case</a>
<div id="saved-status" role="status" aria-live="polite"></div><div id="saved-summary"></div><div id="saved-bindings"></div><div id="saved-artifacts"></div>
<div id="history-list"></div>
<div id="compare-status" role="status" aria-live="polite"></div>
<div id="compare-result"></div></div>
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
        if (!new Set(["pass", "fail"]).has(selectedResponse)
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
        const args = ["--response", selectedResponse, "--fault", selectedFault, "--json"];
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
        try {
          result = runDemoFn
            ? await runDemoFn(args, { ...options, python: options.python ?? selectPython() })
            : await runGuiTask({ operation: "run", args, options });
        } catch (error) {
          sendJson(response, 500, { error: error.message });
          return;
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
