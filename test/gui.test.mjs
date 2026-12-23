import { renderComparisonMarkdown, parseInspectArgs, inspectCase, renderCaseMarkdown, listCasePage, parseCasePageArgs } from "../bin/case-review.mjs";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { runGuiTask } from "../bin/aas-gui-worker.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { demoFaults, faultOptions, stageDetailsModel, validatedRunSettings, scenarioPreset, filterHistory, bindingsModel, compareModel, createGuiServer, historyModel, renderPage, replayHttpStatus, replayResultModel, runVerdict, startGui, summaryModel } from "../bin/aas-gui.mjs";
import { compareRuns, DEMO_FAULTS_BY_DOMAIN, exportRunBundle, runDemo, selectPython } from "../bin/aas.mjs";

const provenance = [
  { name: "constitutional-agent-testbench", repository: "https://github.com/EauDoon/constitutional-agent-testbench.git", commit: "a7a51907eaaab68a52b66edef28b3ee0fcb3ff97", detached: true, clean: true, entrypoints: [] },
  { name: "consequence-rail", repository: "https://github.com/EauDoon/consequence-rail.git", commit: "d1bacc66618591231270902b657ffaa752954ee6", detached: true, clean: true, entrypoints: [] },
  { name: "mandatebound", repository: "https://github.com/EauDoon/mandatebound.git", commit: "468fce7e0d4dcc1e86bad07a469b3d9217914bb0", detached: true, clean: true, entrypoints: [] },
];

function requestServer(server, path, { method = "GET", headers = {}, body = null } = {}) {
  const address = server.address();
  let settled = false;
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: address.port, path, method, headers }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        settled = true;
        resolve({ status: response.statusCode, headers: response.headers, body: text });
      });
    });
    // A bounded server destroys an oversized upload while the client is
    // still writing; that write error must not mask the response.
    req.on("error", (error) => { if (!settled) reject(error); });
    if (body === null) req.end();
    else req.end(body);
  });
}

test("GUI exposes a guided page and uses the orchestrator run bundle", async () => {
  assert.match(renderPage(), /Run stack/);
  const outputRoot = mkdtempSync(join(tmpdir(), "agent-action-stack-gui-"));
  const server = createGuiServer({
    outputRoot,
    runDemoFn: (args, options) => runDemo(args, {
      ...options,
      runId: "gui-run",
      componentResolver: () => provenance,
      runDecideFn: async () => ({ ok: true, raw: { passed: true }, status: 0 }),
      runActFn: async () => ({ ok: true, raw: { outcome: "settled", state: "CLOSED" }, status: 0 }),
    }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const health = await requestServer(server, "/api/health");
    assert.equal(health.status, 200);
    const packageVersion = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;
    assert.deepEqual(JSON.parse(health.body), { ok: true, stack: "agent-action-stack", version: packageVersion });
    const address = server.address();
    const run = await requestServer(server, "/api/run?response=pass&fault=none", {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${address.port}` },
    });
    assert.equal(run.status, 200);
    const runBody = JSON.parse(run.body);
    assert.equal(runBody.run_id, "gui-run");
    const bundle = await requestServer(server, "/api/bundle/gui-run");
    assert.equal(bundle.status, 200);
    assert.match(bundle.headers["content-disposition"], /attachment/);
    assert.equal(JSON.parse(bundle.body).manifest.run_id, "gui-run");
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI rejects rebinding requests, cross-origin runs, unsafe options, and unsafe artifact paths", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "agent-action-stack-gui-boundary-"));
  const server = createGuiServer({ outputRoot });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const badHost = await requestServer(server, "/api/health", { headers: { host: `localhost:${address.port}` } });
    assert.equal(badHost.status, 403);
    const foreignOrigin = await requestServer(server, "/api/run", {
      method: "POST",
      headers: { origin: "https://example.invalid" },
    });
    assert.equal(foreignOrigin.status, 403);
    const missingOrigin = await requestServer(server, "/api/run", { method: "POST" });
    assert.equal(missingOrigin.status, 400);
    assert.equal(JSON.parse(missingOrigin.body).error, "Origin header required for POST");
    const getRun = await requestServer(server, "/api/run?response=pass&fault=none");
    assert.equal(getRun.status, 404);
    const unsafeOption = await requestServer(server, "/api/run?response=..%2Fsecret&fault=none", {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${address.port}` },
    });
    assert.equal(unsafeOption.status, 400);

    const bundleDir = join(outputRoot, "runs", "unsafe-run");
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(join(bundleDir, "manifest.json"), `${JSON.stringify({ report: "../outside.json", stages: {} })}\n`);
    const unsafeBundle = await requestServer(server, "/api/bundle/unsafe-run");
    assert.equal(unsafeBundle.status, 422);
    assert.deepEqual(JSON.parse(unsafeBundle.body), { error: "Saved case is unreadable or structurally invalid." });
    assert.equal((await requestServer(server, "/api/bundle/missing")).status, 404);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI run rejects an old runtime before invoking the orchestrator", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "agent-action-stack-gui-node-"));
  let calls = 0;
  const server = createGuiServer({
    outputRoot,
    runDemoFn: () => {
      calls += 1;
      throw new Error("must not run on an old runtime");
    },
    runOptions: { nodeVersion: "20.19.0" },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const run = await requestServer(server, "/api/run?response=pass&fault=none", {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${address.port}` },
    });
    assert.equal(run.status, 500);
    assert.match(JSON.parse(run.body).error, /full-stack workflow requires Node\.js 22\.12\.0\+/);
    assert.equal(calls, 0);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI run accepts a rail prove mode and rejects unknown modes", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "agent-action-stack-gui-prove-"));
  const seen = [];
  const server = createGuiServer({
    outputRoot,
    runDemoFn: async (args, options) => {
      seen.push(args);
      return {
        exitCode: 0,
        report: { run_id: "gui-prove-run", stages: { prove: { status: "passed" } } },
        manifest: { run_id: "gui-prove-run" },
      };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const origin = `http://127.0.0.1:${address.port}`;
    const rail = await requestServer(server, "/api/run?response=pass&fault=duplicate&prove=rail", {
      method: "POST",
      headers: { origin },
    });
    assert.equal(rail.status, 200);
    assert.deepEqual(seen[0].slice(-2), ["--prove", "rail"]);
    const bogus = await requestServer(server, "/api/run?response=pass&fault=none&prove=canned", {
      method: "POST",
      headers: { origin },
    });
    assert.equal(bogus.status, 400);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI page exposes a prove-mode selector defaulting to simulation", () => {
  const page = renderPage();
  assert.match(page, /<select id="prove">/);
  assert.match(page, /<option value="simulate">canned simulation<\/option>/);
  assert.match(page, /<option value="rail">same-case review<\/option>/);
  assert.match(page, /id="summary"/);
  assert.match(page, /id="bindings"/);
});

test("summary model narrates status, gating reasons, and review results", () => {
  const refused = summaryModel({
    flow: "decide -> stop (policy failed)",
    stages: {
      decide: { status: "failed", passed: false, error: "blocked" },
      act: { status: "skipped", reason: "policy_failed" },
      prove: { status: "skipped", reason: "policy_failed" },
    },
  });
  assert.match(visibleText(refused), /decide: failed/);
  assert.match(visibleText(refused), /act: skipped \(policy refused\)/);
  assert.match(visibleText(refused), /error: blocked/);

  const settled = summaryModel({
    flow: "decide -> act",
    stages: {
      decide: { status: "passed", passed: true, policy_id: "p" },
      act: { status: "passed", outcome: "settled", state: "CLOSED", fault: "none", action_id: "act_1" },
      prove: { status: "skipped", reason: "no_dispute" },
    },
  });
  assert.match(visibleText(settled), /act: passed .*outcome: settled state: CLOSED fault: none action: act_1 /);
  assert.match(visibleText(settled), /prove: skipped \(settled and no dispute requested\)/);

  const rail = summaryModel({
    flow: "decide -> act -> prove",
    stages: {
      decide: { status: "passed", passed: true },
      act: { status: "passed", outcome: "compensated", state: "CLOSED", fault: "duplicate", action_id: "act_9" },
      prove: { status: "passed", mode: "rail-review", triggered_by: "act_outcome=compensated", ok: true, review_verdict: "recorded", review_id: "review-abc" },
    },
  });
  assert.match(visibleText(rail), /mode: rail-review/);
  assert.match(visibleText(rail), /review: recorded/);
  assert.match(visibleText(rail), /review id: review-abc/);

  const actErrored = summaryModel({
    flow: "decide -> act error",
    stages: {
      decide: { status: "passed", passed: true },
      act: { status: "error", reason: "act child process exited with status 7" },
      prove: { status: "skipped", reason: "act_error" },
    },
  });
  assert.match(visibleText(actErrored), /prove: skipped \(act errored\)/);

  const actFailed = summaryModel({
    flow: "decide -> act -> stop (act failed)",
    stages: {
      decide: { status: "passed", passed: true },
      act: { status: "failed" },
      prove: { status: "skipped", reason: "act_failed" },
    },
  });
  assert.match(visibleText(actFailed), /prove: skipped \(act failed\)/);
  assert.doesNotMatch(actFailed, /act_failed/);
});

test("summary model escapes untrusted values", () => {
  const html = summaryModel({
    flow: "decide -> act",
    stages: {
      decide: { status: "passed", passed: true },
      act: { status: "passed", outcome: "settled", action_id: "<script>alert(1)</script>" },
      prove: { status: "skipped", reason: "no_dispute" },
    },
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("bindings model shows identity, recomputed digest, provenance, and limits", async () => {
  const railBundle = { action: { action_id: "act_bind_1" }, settlement_receipt: { outcome: "compensated" } };
  const bytes = Buffer.from(JSON.stringify(railBundle), "utf8");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const bundle = {
    report: {
      run_id: "run-bind-1",
      component_provenance: [
        { name: "consequence-rail", commit: "abc123", detached: true, clean: true },
      ],
      stages: { prove: { status: "passed", mode: "rail-review" } },
    },
    stages: {
      act: { action_id: "act_bind_1", rail_bundle: railBundle },
      prove: {
        result: {
          verdict: "recorded",
          reviewId: "review-bind-1",
          evidenceDigest: digest,
          legalEffect: "not-determined",
          upstream: { valid: true, verifier: "consequence-rail:bundle-verify", outcome: "compensated", trustedKeyIds: ["k"] },
        },
      },
    },
  };
  const html = visibleText(await bindingsModel(bundle));
  assert.match(html, /Bindings for run run-bind-1/);
  assert.match(html, /action: act_bind_1/);
  assert.match(html, new RegExp(`evidence digest: ${digest} \\(recomputed match\\)`));
  assert.match(html, /consequence-rail: abc123 \(detached clean\)/);
  assert.match(html, /review verdict: recorded/);
  assert.match(html, /binding only, not signature verification/);
  assert.match(html, /source truth: unknown; legal effect: not determined/);
  assert.match(html, /proves the handoff, not the rail&#39;s claims/);
});

test("bindings model marks simulation mode and missing bundles honestly", async () => {
  const simulated = await bindingsModel({
    report: { run_id: "run-sim-1", component_provenance: [], stages: { prove: { status: "passed", mode: "simulate" } } },
    stages: { act: { action_id: "act_sim_1" } },
  });
  assert.match(simulated, /canned operator scenario, unrelated to this action/);

  const missing = await bindingsModel({
    report: { run_id: "run-missing-1", component_provenance: [] },
    stages: { act: { action_id: "act_missing_1" } },
  });
  assert.match(visibleText(missing), /rail bundle: not persisted for this run/);
});

test("bindings model escapes untrusted bundle values", async () => {
  const html = await bindingsModel({
    report: { run_id: 'run-"quoted"', component_provenance: [{ name: "<b>rail</b>", commit: "c", detached: true, clean: true }] },
    stages: { act: { action_id: "<img src=x>" } },
  });
  assert.doesNotMatch(html, /<img src=x>/);
  assert.doesNotMatch(html, /<b>rail<\/b>/);
  assert.match(html, /run-&quot;quoted&quot;/);
});

function pageScript() {
  const page = renderPage();
  const match = page.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match, "page has no inline script");
  return match[1];
}

/** What a reader sees: tags removed, entities kept, whitespace collapsed. */
function visibleText(html) {
  return html.replace(/<\/(div|p|li|h\d)>/g, " ").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

function stubDocument() {
  const elements = {};
  for (const id of ["response", "fault", "dispute", "prove", "run", "run-status", "download", "output", "summary", "bindings", "case-file", "replay", "import-status", "import-result", "load-history", "left-case", "right-case", "compare", "compare-status", "compare-result", "history-list", "domain", "history-search", "history-outcome", "history-unreadable-stage", "history-count", "inspect-case", "saved-download", "saved-status", "saved-summary", "saved-bindings", "scenario", "scenario-note", "tab-run", "tab-cases", "tab-check", "panel-run", "panel-cases", "panel-check", "panel-inspect", "panel-compare", "own-input", "own-response", "own-policy", "own-status", "own-reset", "restore-settings", "older-history", "next-history-group", "keep-left-case", "history-page-status", "saved-case-id", "lookup-case", "saved-link", "replay-saved", "saved-review-status", "saved-review-result", "saved-artifacts", "saved-report", "comparison-download"]) {
    elements[id] = { value: "pass", checked: false, disabled: false, textContent: "", innerHTML: "", href: null, style: {}, listeners: {},
      addEventListener(name, fn) { const prior = this.listeners[name]; this.listeners[name] = prior ? (...args) => { prior(...args); return fn(...args); } : fn; },
      removeAttribute(name) { delete this[name]; } };
  }
  elements["history-unreadable-stage"].value = "";
  elements.response.value = "pass";
  elements.fault.value = "duplicate";
  elements.prove.value = "rail";
  return {
    elements,
    getElementById: (id) => elements[id],
  };
}

test("page script ties every result and export to the latest run id", async () => {
  const script = pageScript();
  const run = new Function("document", "fetch", "crypto", `${script}; return { click: () => document.getElementById('run').listeners.click() };`);
  const document = stubDocument();
  let calls = 0;
  const pending = [];
  const fetch = (url) => {
    if (url.startsWith("/api/run")) {
      calls += 1;
      const id = calls === 1 ? "run-first" : "run-second";
      return new Promise((resolve) => pending.push(() => resolve({ json: async () => ({ run_id: id, report: { run_id: id, flow: id, stages: {} }, manifest: { run_id: id } }) })));
    }
    const id = url.split("/").at(-1);
    return Promise.resolve({ json: async () => ({ report: { run_id: id, flow: id, stages: {} }, manifest: { run_id: id }, stages: {} }) });
  };
  const ui = run(document, fetch, globalThis.crypto);
  const first = ui.click();
  assert.equal(document.elements.run.disabled, true);
  assert.equal(document.elements.download.href, undefined);
  const second = ui.click();
  assert.equal(document.elements.run.disabled, true);
  pending[1]();
  await second;
  assert.match(document.elements.summary.innerHTML, /flow: run-second/);
  const href = document.elements.download.href;
  assert.equal((await (await globalThis.fetch(href)).json()).report.run_id, "run-second");
  assert.equal(document.elements.run.disabled, false);
  pending[0]();
  await first;
  assert.match(document.elements.summary.innerHTML, /flow: run-second/);
  assert.equal(document.elements.download.href, href);
});

test("run download keeps the displayed bundle and refuses an intervening change", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-run-download-"));
  const runId = "finished";
  const report = { run_id: runId, domain: "refund", stages: {} };
  writeCase(outputRoot, runId, { report });
  const original = exportRunBundle(runId, { outputRoot });
  const server = createGuiServer({ outputRoot, runDemoFn: async () => ({ exitCode: 0, report, manifest: original.manifest }) });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    const document = stubDocument();
    const ui = document.elements;
    ui.domain.value = "refund";
    const request = (url, options) => fetch(origin + url, { ...options, headers: { origin } });
    new Function("document", "fetch", "crypto", pageScript())(document, request, globalThis.crypto);
    await ui.run.listeners.click();
    const href = new URL(ui.download.href, origin);
    writeCase(outputRoot, runId, { report: { ...report, domain: "inventory" } });
    assert.match(ui.summary.innerHTML, /refund/);
    assert.equal(await (await fetch(href)).text(), JSON.stringify(original, null, 2) + "\n");
    assert.equal(ui.download.download, "agent-action-stack-finished.json");
    await ui.run.listeners.click();
    await assert.rejects(fetch(href));
    assert.equal(ui.download.href, undefined);
    assert.match(ui.bindings.textContent, /changed/);
    assert.equal(ui.run.disabled, false);
    writeCase(outputRoot, runId, { report });
    await ui.run.listeners.click();
    assert.deepEqual(await (await fetch(ui.download.href)).json(), original);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("page script surfaces request failures without stale exports", async () => {
  const script = pageScript();
  const run = new Function("document", "fetch", "crypto", `${script}; return { click: () => document.getElementById('run').listeners.click() };`);
  const document = stubDocument();
  const fetch = () => Promise.reject(new Error("boom"));
  const ui = run(document, fetch, globalThis.crypto);
  await ui.click();
  assert.equal(document.elements["run-status"].textContent, "Run request failed: boom");
  assert.equal(document.elements.output.textContent, "");
  assert.equal(document.elements.download.href, undefined);
  assert.equal(document.elements.run.disabled, false);
});

test("page script announces run progress, refusals, and outcomes in the visible status", async () => {
  const script = pageScript();
  const run = new Function("document", "fetch", "crypto", `${script}; return { click: () => document.getElementById('run').listeners.click() };`);
  const page = renderPage();
  // The status sits in the run panel, outside the collapsed raw-report details.
  assert.match(page, /<button id="run">Run stack<\/button>\s*<p id="run-status" role="status" aria-live="polite"><\/p>/);
  assert.ok(page.indexOf('id="run-status"') < page.indexOf("<details>"));

  const busy = "Another run or replay is already running; wait for it to finish.";
  const missingDeps = "Missing deps/constitutional-agent-testbench. Run: npm run bootstrap";
  for (const error of [busy, missingDeps]) {
    const document = stubDocument();
    let release;
    const fetch = () => new Promise((resolve) => { release = () => resolve({ ok: false, json: async () => ({ error }) }); });
    const ui = run(document, fetch, globalThis.crypto);
    const pending = ui.click();
    assert.equal(document.elements["run-status"].textContent, "Running the synthetic stack...");
    release();
    await pending;
    assert.equal(document.elements["run-status"].textContent, `Run not started: ${error}`);
    assert.equal(document.elements.run.disabled, false);
  }

  const bundleFor = (id, flow) => ({
    report: { run_id: id, flow, stages: {} }, manifest: { run_id: id }, stages: {},
  });
  const runResponse = (bundle, exit_code) => async url => ({
    json: async () => url.startsWith("/api/run")
      ? { run_id: bundle.report.run_id, exit_code, report: bundle.report, manifest: bundle.manifest }
      : bundle,
  });
  const completed = stubDocument();
  await run(completed, runResponse(bundleFor("run-ok", "decide -> stop (policy failed)"), 0), globalThis.crypto).click();
  assert.equal(completed.elements["run-status"].textContent, "Run run-ok finished: decide -> stop (policy failed)");
  assert.match(completed.elements.output.textContent, /"flow": "decide -> stop \(policy failed\)"/);

  const failed = stubDocument();
  await run(failed, runResponse(bundleFor("run-bad", "decide -> act error"), 1), globalThis.crypto).click();
  assert.equal(failed.elements["run-status"].textContent, "Run run-bad finished with a stage failure; see the summary.");

  const unavailable = stubDocument();
  await run(unavailable, async (url) => (url.startsWith("/api/run")
    ? { json: async () => ({ run_id: "run-gone", exit_code: 0, report: { flow: "decide -> act", stages: {} } }) }
    : { ok: false, json: async () => ({ error: "Saved case not found." }) }), globalThis.crypto).click();
  assert.equal(unavailable.elements["run-status"].textContent, "Run run-gone finished, but its bundle is unavailable.");
  assert.match(unavailable.elements.bindings.textContent, /Saved case not found/);
});

test("GUI rail run and CLI agree on the same review binding", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "agent-action-stack-gui-agree-"));
  const railBundle = { action: { action_id: "act_agree_1" }, settlement_receipt: { outcome: "compensated" } };
  const bytes = Buffer.from(JSON.stringify(railBundle), "utf8");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const review = { verdict: "recorded", reviewId: "review-agree-1", actionId: "act_agree_1", evidenceDigest: digest, legalEffect: "not-determined", upstream: { valid: true, verifier: "consequence-rail:bundle-verify", outcome: "compensated", trustedKeyIds: ["k"] } };
  const runOptions = {
    componentResolver: () => [],
    runDecideFn: async () => ({ ok: true, raw: { passed: true }, status: 0 }),
    runActFn: async () => ({ ok: true, raw: { outcome: "compensated", state: "CLOSED", fault: "duplicate", action_id: "act_agree_1", rail_bundle: railBundle }, status: 0 }),
    runProveRailFn: async () => ({ ok: true, raw: { ok: true, result: review }, status: 0 }),
  };
  const direct = await runDemo(["--fault", "duplicate", "--prove", "rail"], { ...runOptions, runId: "cli-agree-run", paths: { outputRoot } });
  const server = createGuiServer({ outputRoot, runDemoFn: (args, options) => runDemo(args, { ...options, ...runOptions, runId: "gui-agree-run" }) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const posted = await requestServer(server, "/api/run?response=pass&fault=duplicate&prove=rail", {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${address.port}` },
    });
    assert.equal(posted.status, 200);
    const body = JSON.parse(posted.body);
    assert.deepEqual({ ...body.report, run_id: "run" }, { ...direct.report, run_id: "run" });
    const bundleRes = await requestServer(server, `/api/bundle/${body.run_id}`);
    assert.equal(bundleRes.status, 200);
    const rendered = await bindingsModel(JSON.parse(bundleRes.body));
    assert.match(visibleText(rendered), new RegExp(`evidence digest: ${digest} \\(recomputed match\\)`));
    assert.match(rendered, /review-agree-1/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("CLI export and GUI bundle download agree on the same run", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "agent-action-stack-export-agree-"));
  const server = createGuiServer({
    outputRoot,
    runDemoFn: (args, options) => runDemo(args, {
      ...options,
      runId: "agree-run",
      componentResolver: () => [],
      runDecideFn: async () => ({ ok: true, raw: { passed: true }, status: 0 }),
      runActFn: async () => ({ ok: true, raw: { outcome: "settled", state: "CLOSED" }, status: 0 }),
    }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const posted = await requestServer(server, "/api/run?response=pass&fault=none", {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${address.port}` },
    });
    assert.equal(posted.status, 200);
    const downloaded = await requestServer(server, "/api/bundle/agree-run");
    assert.equal(downloaded.status, 200);
    assert.deepEqual(exportRunBundle("agree-run", { outputRoot }), JSON.parse(downloaded.body));
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

function replayPost(server, body, headers = { "content-type": "application/json" }) {
  return requestServer(server, "/api/replay", {
    method: "POST",
    headers: { origin: `http://127.0.0.1:${server.address().port}`, ...headers },
    body,
  });
}

test("GUI replay never invokes execution or remediation", async () => {
  const seen = [];
  const railBundle = { action: { action_id: "act_noexec" }, settlement_receipt: { outcome: "compensated" } };
  const bytes = Buffer.from(JSON.stringify(railBundle), "utf8");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const review = { verdict: "recorded", reviewId: "r", actionId: "act_noexec", evidenceDigest: digest, legalEffect: "not-determined", receipt: { outcome: "compensated" }, upstream: { valid: true, verifier: "consequence-rail:bundle-verify", outcome: "compensated", trustedKeyIds: ["k"] }, reviewDigest: "sha256:x" };
  const doc = { report: { run_id: "noexec-run" }, stages: { act: { action_id: "act_noexec", rail_bundle: railBundle }, prove: { result: review } } };
  const server = createGuiServer({
    replayRunner: (bin, args) => {
      seen.push(args.join(" "));
      if (args.includes("bundle")) {
        return { status: 0, stdout: `${JSON.stringify({ valid: true, action_id: "act_noexec", outcome: "compensated", trusted_key_id: "k", trusted_connector_key_id: "c" })}\n`, stderr: "", error: null };
      }
      return { status: 0, stdout: `${JSON.stringify({ ok: true, result: { ...review } })}\n`, stderr: "", error: null };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const posted = await replayPost(server, JSON.stringify(doc));
    assert.equal(posted.status, 200);
    assert.ok(seen.length >= 2);
    assert.equal(seen.length, 2, `expected exactly two verification commands, saw ${JSON.stringify(seen)}`);
    assert.match(seen[0], /bundle verify/);
    assert.match(seen[1], /review --input/);
    for (const command of seen) {
      assert.doesNotMatch(command, /\bdemo\b/, `replay invoked a demo: ${command}`);
      assert.doesNotMatch(command, /execute|remediate/, `replay invoked execution: ${command}`);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI replay reports conflicting, unavailable, malformed, and oversized imports", async () => {
  const server = createGuiServer({
    replayRunner: () => ({ status: 0, stdout: '{"valid":true,"action_id":"a","outcome":"o","trusted_key_id":"k","trusted_connector_key_id":"c"}\n', stderr: "", error: null }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const tampered = {
      report: { run_id: "tampered" },
      stages: {
        act: { action_id: "a", rail_bundle: { action: { action_id: "a" }, settlement_receipt: { outcome: "settled" } } },
        prove: { result: { verdict: "recorded", actionId: "a", evidenceDigest: "sha256:stale", legalEffect: "not-determined", upstream: {} } },
      },
    };
    const conflicting = await replayPost(server, JSON.stringify(tampered));
    assert.equal(conflicting.status, 409);
    assert.match(JSON.parse(conflicting.body).reason, /conflicting/);

    const unavailable = await replayPost(server, JSON.stringify({ report: { run_id: "sim" }, stages: { act: {}, prove: {} } }));
    assert.equal(unavailable.status, 422);
    assert.match(JSON.parse(unavailable.body).reason, /unavailable/);

    const malformed = await replayPost(server, "{not json");
    assert.equal(malformed.status, 400);
    // A body that is not itself JSON must not be salvaged from a trailing
    // object. Child-stdout recovery is for process output, not this upload.
    const embedded = await replayPost(server, 'note\n{"report":{"run_id":"embedded"},"stages":{}}');
    assert.equal(embedded.status, 400);
    const concatenated = await replayPost(server, '{"report":{"run_id":"a"}}\n{"report":{"run_id":"b"}}');
    assert.equal(concatenated.status, 400);
    const notObject = await replayPost(server, "[]");
    assert.equal(notObject.status, 400);
    const empty = await replayPost(server, "   ");
    assert.equal(empty.status, 400);
    const wrongType = await replayPost(server, JSON.stringify({ report: {} }), { "content-type": "text/plain" });
    assert.equal(wrongType.status, 400);
    const oversized = await replayPost(server, JSON.stringify({ pad: "x".repeat(1024 * 1024 + 1024) }));
    assert.equal(oversized.status, 413);
    const repeated = await replayPost(server, JSON.stringify({ report: { run_id: "sim" }, stages: {} }));
    assert.equal(repeated.status, 422);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI replay decodes uploads like aas replay: invalid UTF-8 is refused, a BOM is not", async () => {
  const railBundle = { action: { action_id: "act_utf8" }, settlement_receipt: { outcome: "compensated" } };
  const digest = `sha256:${createHash("sha256").update(Buffer.from(JSON.stringify(railBundle), "utf8")).digest("hex")}`;
  const review = { verdict: "recorded", reviewId: "r", actionId: "act_utf8", evidenceDigest: digest, legalEffect: "not-determined", upstream: { valid: true, verifier: "consequence-rail:bundle-verify", outcome: "compensated", trustedKeyIds: ["k"] }, reviewDigest: "sha256:x" };
  // The invalid byte sits in a report string, outside the digested evidence,
  // so a lossy decode would replace it and still verify the case.
  const doc = { report: { run_id: "utf8-run", flow: "decide -> act -> prove" }, stages: { act: { action_id: "act_utf8", rail_bundle: railBundle }, prove: { result: review } } };
  const valid = Buffer.from(JSON.stringify(doc), "utf8");
  const invalid = Buffer.from(valid);
  invalid[valid.indexOf(Buffer.from("decide ->"))] = 0xff;
  const seen = [];
  const server = createGuiServer({
    replayRunner: (bin, args) => {
      seen.push(args.join(" "));
      if (args.includes("bundle")) {
        return { status: 0, stdout: `${JSON.stringify({ valid: true, action_id: "act_utf8", outcome: "compensated", trusted_key_id: "k", trusted_connector_key_id: "c" })}\n`, stderr: "", error: null };
      }
      return { status: 0, stdout: `${JSON.stringify({ ok: true, result: { ...review } })}\n`, stderr: "", error: null };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const refused = await replayPost(server, invalid);
    assert.equal(refused.status, 400);
    assert.match(JSON.parse(refused.body).error, /valid UTF-8/);
    assert.deepEqual(seen, [], "an undecodable upload must not reach verification");

    // aas replay strips a leading byte order mark before parsing; so does the GUI.
    const withBom = await replayPost(server, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]));
    assert.equal(withBom.status, 200);
    assert.equal(JSON.parse(withBom.body).ok, true);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("replay status mapping and result rendering stay stable", () => {
  assert.equal(replayHttpStatus({ ok: true }), 200);
  assert.match(replayResultModel({ ok: true, run_id: "r", checks: [{ name: "digest-binding", passed: true, detail: "ok" }] }), /replay verified under synthetic demo keys/);
  assert.equal(replayHttpStatus({ ok: false, reason: "conflicting: digest" }), 409);
  assert.equal(replayHttpStatus({ ok: false, reason: "unavailable: no bundle" }), 422);
  assert.equal(replayHttpStatus({ ok: false, reason: "unsupported: rail failed" }), 422);

  const html = replayResultModel({
    ok: false,
    run_id: "<b>run</b>",
    reason: "conflicting: <script>x</script>",
    checks: [{ name: "digest-binding", passed: false, detail: "mismatch <x>" }, { name: "identity-binding", passed: true, detail: "bound" }],
  });
  assert.doesNotMatch(html, /<script>x/);
  assert.doesNotMatch(html, /<b>run<\/b>/);
  assert.match(html, /Imported case &lt;b&gt;run&lt;\/b&gt;: not verified/);
  assert.match(html, /proves no provenance and no link to a local run/);
  assert.match(visibleText(html), /digest-binding: FAIL/);
  assert.match(visibleText(html), /identity-binding: pass/);
  assert.match(html, /no action execution or remediation runs/);
  assert.match(html, /source truth unknown, legal effect not determined/);
});

test("history and comparison models escape untrusted values and state limits", () => {
  assert.match(historyModel([]), /No cases yet/);
  const listed = historyModel([
    { run_id: "<b>run</b>", outcome: "settled", policy_id: "p", review_verdict: "recorded" },
  ]);
  assert.doesNotMatch(listed, /<b>run<\/b>/);
  assert.match(listed, /&lt;b&gt;run&lt;\/b&gt;/);

  const html = compareModel({
    classification: "different",
    left: { run_id: "<img src=x>" },
    right: { run_id: "ok" },
    errors: ["left (<b>): missing"],
    differences: [{ field: "outcome", left: "<script>", right: "settled" }],
  });
  assert.doesNotMatch(html, /<img src=x>/);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /<b>/);
  assert.match(html, /Comparison: different/);
  assert.match(html, /differences do not establish causation/);
  assert.match(html, /matching metadata does not prove matching evidence/);

  const empty = compareModel({ classification: "identical", left: { run_id: "a" }, right: { run_id: "b" } });
  assert.match(empty, /No compared field differs/);

  const unavailable = compareModel({
    classification: "not-comparable",
    left: null,
    right: null,
    errors: ["left (missing): Cannot read run missing."],
    differences: [],
  });
  assert.match(unavailable, /Comparison unavailable/);
  assert.doesNotMatch(unavailable, /No compared field differs/);
  assert.match(unavailable, /Cannot read run missing/);
});


function writeCase(outputRoot, runId, { stageStatus = { decide: "passed", act: "passed", prove: "passed" }, report, prove } = {}) {
  const dir = join(outputRoot, "runs", runId);
  mkdirSync(join(dir, "stages"), { recursive: true });
  const stages = {};
  for (const name of ["decide", "act", "prove"]) {
    stages[name] = { status: stageStatus[name] ?? "skipped", reason: null, code: null, stderr: null, artifact: `stages/${name}.json` };
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schema_version: "agent-action-stack.run/v1",
    run_id: runId,
    created_at: "2026-09-06T00:00:00.000Z",
    exit_code: 0,
    component_provenance: [{ name: "consequence-rail", commit: "abc", detached: true, clean: true }],
    stages,
    report: "report.json",
  }));
  writeFileSync(join(dir, "report.json"), JSON.stringify(report ?? {
    run_id: runId,
    flow: "decide -> act -> prove",
    component_provenance: [{ name: "consequence-rail", commit: "abc" }],
    stages: {
      decide: { status: "passed", policy_id: "p1" },
      act: { status: "passed", outcome: "compensated", state: "CLOSED", fault: "duplicate", action_id: `act_${runId}` },
      prove: { status: "passed", mode: "rail-review" },
    },
  }));
  for (const name of ["decide", "act"]) {
    writeFileSync(join(dir, stages[name].artifact), JSON.stringify({status: stages[name].status}));
  }
  writeFileSync(join(dir, "stages", "prove.json"), JSON.stringify(prove ?? {
    ok: true,
    result: { verdict: "recorded", reviewId: `review_${runId}`, actionId: `act_${runId}`, evidenceDigest: "sha256:abc", legalEffect: "not-determined" },
  }));
  return dir;
}

test("GUI history and compare endpoints serve summaries and classifications", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-gui-history-"));
  writeCase(outputRoot, "2026-09-06T050000000Z-one");
  writeCase(outputRoot, "2026-09-06T050000001Z-two", {
    report: {
      run_id: "2026-09-06T050000001Z-two",
      flow: "decide -> act",
      component_provenance: [{ name: "consequence-rail", commit: "def" }],
      stages: {
        decide: { status: "passed", policy_id: "p1" },
        act: { status: "passed", outcome: "settled", state: "CLOSED", fault: "none", action_id: "act_two" },
        prove: { status: "skipped", mode: null },
      },
    },
    prove: {},
  });

  const server = createGuiServer({ outputRoot });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const history = await requestServer(server, "/api/history");
    assert.equal(history.status, 200);
    const cases = JSON.parse(history.body).cases;
    assert.deepEqual(cases.map((entry) => entry.run_id), ["2026-09-06T050000001Z-two", "2026-09-06T050000000Z-one"]);
    assert.equal(cases[0].review_verdict, null);
    assert.equal(cases[1].review_verdict, "recorded");

    const compared = await requestServer(server, "/api/compare?a=2026-09-06T050000000Z-one&b=2026-09-06T050000001Z-two");
    assert.equal(compared.status, 200);
    const result = JSON.parse(compared.body);
    assert.equal(result.classification, "different");
    assert.ok(result.differences.some((entry) => entry.field === "evidence_digest"));

    const same = await requestServer(server, "/api/compare?a=2026-09-06T050000000Z-one&b=2026-09-06T050000000Z-one");
    assert.equal(JSON.parse(same.body).classification, "identical");
    assert.equal(JSON.parse(same.body).ok, true);

    const missing = await requestServer(server, "/api/compare?a=2026-09-06T050000000Z-absent&b=2026-09-06T050000001Z-absent");
    assert.equal(missing.status, 200);
    const missingBody = JSON.parse(missing.body);
    assert.equal(missingBody.classification, "not-comparable");
    assert.equal(missingBody.ok, false);

    for (const query of ["", "?a=2026-09-06T050000000Z-one", "?a=../escape&b=x", "?a=x&b=y/z", "?a=..&b=x", "?a=.&b=x", "?a=...&b=x"]) {
      const rejected = await requestServer(server, `/api/compare${query}`);
      assert.equal(rejected.status, 400, `expected 400 for ${query}`);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI compare refuses a symlinked runs directory", (t) => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-gui-runs-link-"));
  const outside = mkdtempSync(join(tmpdir(), "aas-gui-runs-outside-"));
  const runId = "2026-09-06T050000000Z-outside";
  writeCase(outside, runId, {
    report: {
      run_id: runId,
      flow: "decide -> act",
      domain: "inventory",
      policy_id: "outside-only-policy",
      component_provenance: [],
      stages: { decide: { status: "passed", policy_id: "outside-only-policy" }, act: { status: "skipped" }, prove: { status: "skipped" } },
    },
  });
  try {
    symlinkSync(join(outside, "runs"), join(outputRoot, "runs"));
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) {
      t.skip("symlinks are unavailable on this platform");
      return;
    }
    throw error;
  }
  const server = createGuiServer({ outputRoot });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)).then(async () => {
    try {
      const compared = await requestServer(server, `/api/compare?a=${runId}&b=${runId}`);
      assert.equal(compared.status, 422);
      assert.match(compared.body, /regular directory/);
      assert.doesNotMatch(compared.body, /outside-only-policy/);
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

test("malformed percent-encoding in a saved-case path is a client error", async () => {
  const server = createGuiServer({ outputRoot: mkdtempSync(join(tmpdir(), "aas-gui-pct-")) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ["/api/bundle/%ZZ", "/api/review/%E0%A4%A", "/api/replay-saved/%"]) {
      const response = await requestServer(server, path, {
        method: path.startsWith("/api/replay-saved/") ? "POST" : "GET",
        headers: { origin },
      });
      assert.equal(response.status, 400, path);
      assert.match(response.body, /Invalid/);
      assert.doesNotMatch(response.body, /Request failed/);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI content security policy pins the page script and style by hash", async () => {
  const page = renderPage();
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  const styles = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
  assert.equal(scripts.length, 1);
  assert.equal(styles.length, 1);
  // No other way to run inline code or style: no attributes on the two
  // elements, no inline handlers, no style attributes.
  assert.doesNotMatch(page, /<script\s[^>]*>|<style\s[^>]*>/);
  assert.doesNotMatch(page, /\son[a-z]+=|\sstyle=/i);
  assert.ok(!scripts[0].includes("\r"), "the hashed script must be LF-only");
  const sha = (text) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

  const server = createGuiServer({ outputRoot: mkdtempSync(join(tmpdir(), "aas-gui-csp-")) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const served = await requestServer(server, "/");
    assert.equal(served.status, 200);
    assert.equal(served.body, page);
    const policy = served.headers["content-security-policy"];
    assert.ok(policy.includes(`script-src ${sha(scripts[0])}`), policy);
    assert.ok(policy.includes(`style-src ${sha(styles[0])}`), policy);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
    for (const directive of ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"]) {
      assert.ok(policy.includes(directive), `policy is missing ${directive}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("GUI exposes a domain selector defaulting to refund", () => {
  const page = renderPage();
  assert.match(page, /<select id="domain">/);
  assert.match(page, /<option value="refund">refund<\/option>/);
  assert.match(page, /<option value="inventory">inventory allocation<\/option>/);
  const script = pageScript();
  assert.match(script, /domain:document\.getElementById\('domain'\)\.value/);
});

test("GUI run accepts a domain and rejects an unknown one", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-gui-domain-"));
  const seen = [];
  const server = createGuiServer({
    outputRoot,
    runDemoFn: async (args, options) => {
      seen.push(args);
      return runDemo(args, { ...options, runId: "domain-run", componentResolver: () => [], runDecideFn: async () => ({ ok: true, raw: { passed: true }, status: 0 }), runActFn: async () => ({ ok: true, raw: { outcome: "settled", state: "CLOSED" }, status: 0 }) });
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const origin = `http://127.0.0.1:${address.port}`;
    const posted = await requestServer(server, "/api/run?response=pass&fault=none&domain=inventory", {
      method: "POST",
      headers: { origin },
    });
    assert.equal(posted.status, 200);
    assert.deepEqual(seen[0].slice(-2), ["--domain", "inventory"]);
    assert.equal(JSON.parse(posted.body).report.domain, "inventory");
    const bogus = await requestServer(server, "/api/run?response=pass&fault=none&domain=payments", {
      method: "POST",
      headers: { origin },
    });
    assert.equal(bogus.status, 400);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("GUI rejects duplicate and unknown options before invoking a run", async () => {
  let calls = 0;
  const server = createGuiServer({ runDemoFn: () => { calls++; throw new Error("must not run"); } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const query of ["domain=refund&domain=inventory", "response=pass&response=fail", "fault=none&fault=none", "dispute=1&dispute=1", "prove=rail&prove=simulate", "account=live"]) {
      const res = await requestServer(server, "/api/run?" + query, { method: "POST", headers: { origin: "http://127.0.0.1:" + server.address().port } });
      assert.equal(res.status, 400, query);
    }
    assert.equal(calls, 0);
    const compare = await requestServer(server, "/api/compare?a=x&a=y&b=z");
    assert.equal(compare.status, 400);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("GUI bounds concurrent synthetic work and releases the lease after failure", async () => {
  let release, started;
  const entered = new Promise((resolve) => { started = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  const server = createGuiServer({ runOptions: { python: "synthetic" }, runDemoFn: async () => { started(); await pending; throw new Error("fixture failure"); } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const headers = { origin: "http://127.0.0.1:" + server.address().port };
  try {
    const first = requestServer(server, "/api/run", { method: "POST", headers });
    await entered;
    assert.equal((await requestServer(server, "/api/health")).status, 200);
    for (const path of ["/api/run", "/api/replay"]) {
      const blocked = await requestServer(server, path, { method: "POST", headers });
      assert.equal(blocked.status, 503);
      assert.equal(blocked.headers["retry-after"], "1");
    }
    release();
    assert.equal((await first).status, 500);
    assert.equal((await requestServer(server, "/api/run?domain=bad", { method: "POST", headers })).status, 400);
  } finally { release(); await new Promise((resolve) => server.close(resolve)); }
});

test("page reports actionable API failures and refuses mismatched bundle exports", async () => {
  const run = new Function("document", "fetch", "crypto", pageScript() + "; return () => document.getElementById('run').listeners.click();");
  for (const mismatch of [false, true]) {
    const document = stubDocument();
    const fetch = async (url) => ({ json: async () => url.startsWith("/api/run") ? (mismatch ? { run_id: "selected", report: {} } : { error: "Another run is active" }) : { report: { run_id: "wrong" }, manifest: { run_id: "wrong" }, stages: {} } });
    await run(document, fetch, globalThis.crypto)();
    assert.equal(document.elements.download.href, undefined);
    assert.equal(document.elements.run.disabled, false);
    assert.match(mismatch ? document.elements.bindings.textContent : document.elements["run-status"].textContent, mismatch ? /identity does not match/ : /Run not started: Another run is active/);
  }
});

test("import file changes release stale requests and reject oversized files before reading", async () => {
  const document = stubDocument();
  let resolveBytes, reads = 0, calls = 0;
  const run = new Function("document", "fetch", "crypto", pageScript());
  run(document, async () => { calls++; return { json: async () => ({}) }; }, globalThis.crypto);
  document.elements['case-file'].files = [{ size: 10, arrayBuffer: () => new Promise((resolve) => { resolveBytes = resolve; }) }];
  const pending = document.elements.replay.listeners.click();
  assert.equal(document.elements.replay.disabled, true);
  document.elements['case-file'].listeners.change();
  assert.equal(document.elements.replay.disabled, false);
  resolveBytes(new TextEncoder().encode('{}').buffer); await pending;
  assert.equal(calls, 0);
  document.elements['case-file'].files = [{ size: 2 * 1024 * 1024, arrayBuffer: () => { reads++; return new ArrayBuffer(2); } }];
  await document.elements.replay.listeners.click();
  assert.equal(reads, 0);
  assert.match(document.elements['import-status'].textContent, /too large/);
  assert.equal(document.elements.replay.disabled, false);
});

test("import uploads the file's own bytes so the server can refuse invalid UTF-8", async () => {
  const document = stubDocument();
  const sent = [];
  const fetch = async (url, init) => { sent.push({ url, init }); return { json: async () => ({ error: "Imported case must be valid UTF-8." }) }; };
  new Function("document", "fetch", "crypto", pageScript())(document, fetch, globalThis.crypto);
  const bytes = Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
  // No text(): decoding in the page replaced invalid bytes before upload.
  document.elements['case-file'].files = [{ size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(0) }];
  await document.elements.replay.listeners.click();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "/api/replay");
  assert.equal(sent[0].init.headers["content-type"], "application/json");
  assert.deepEqual(new Uint8Array(sent[0].init.body), bytes);
  assert.match(document.elements['import-status'].textContent, /Replay rejected: Imported case must be valid UTF-8/);
  assert.equal(document.elements.replay.disabled, false);
});

test("history refresh does not strand comparisons and selection changes invalidate results", async () => {
  const document = stubDocument(); let complete;
  const fetch = async (url) => url.startsWith('/api/compare') ? new Promise((resolve) => { complete = resolve; }) : { json: async () => ({ cases: [{run_id:'pass'}] }) };
  new Function('document', 'fetch', 'crypto', pageScript())(document, fetch, globalThis.crypto);
  const pending = document.elements.compare.listeners.click();
  await document.elements['load-history'].listeners.click();
  complete({ json: async () => ({ classification: 'identical' }) }); await pending;
  assert.equal(document.elements.compare.disabled, false);
  assert.match(document.elements['compare-result'].innerHTML, /identical/);
  document.elements['left-case'].listeners.change();
  assert.equal(document.elements['compare-result'].innerHTML, '');
});

test("a kept comparison follows an older page that returns before or after the result", async () => {
  const left = { run_id: "older" };
  const right = { run_id: "recent" };
  for (const delayed of [false, true]) {
    for (const incoming of [left, { ...left, artifacts_unreadable: ["prove"] }, null]) {
      const document = stubDocument();
      const ui = document.elements;
      const click = id => ui[id].listeners.click();
      let page = { cases: [left] };
      let finish;
      const fetch = async url => {
        if (url.startsWith("/api/history")) return { json: async () => page };
        if (delayed) await new Promise(resolve => { finish = resolve; });
        return { json: async () => ({ classification: "identical", left, right }) };
      };
      new Function("document", "fetch", "crypto", pageScript())(document, fetch, globalThis.crypto);
      await click("load-history");
      ui["left-case"].value = left.run_id;
      ui["keep-left-case"].checked = true;
      page = { cases: [right], next_cursor: right.run_id };
      await click("load-history");
      ui["right-case"].value = right.run_id;
      const pending = click("compare");
      if (!delayed) await pending;
      page = incoming ? { cases: [incoming] } : { cases: [], unavailable: [left.run_id] };
      await click("older-history");
      if (delayed) finish();
      await pending;
      assert.equal(ui["left-case"].value, left.run_id);
      assert.equal(ui["right-case"].value, right.run_id);
      assert.equal(ui.compare.disabled, false);
      if (incoming === left) {
        assert.match(ui["compare-result"].innerHTML, /identical/);
        assert.ok(ui["comparison-download"].href);
      } else {
        assert.equal(ui["compare-result"].innerHTML, "");
        assert.equal(ui["comparison-download"].href, undefined);
      }
    }
  }
});

test("history checks both sides against the comparison even when the previous page was stale", async () => {
  const original = { run_id: "a", outcome: "disputed" };
  const updated = { ...original, outcome: "settled" };
  const other = { run_id: "b", outcome: "disputed" };
  for (const leftChanged of [true, false]) {
    for (const delayed of [true, false]) {
      for (const current of [original, updated]) {
        const document = stubDocument();
        const ui = document.elements;
        const click = id => ui[id].listeners.click();
        const left = leftChanged ? updated : other;
        const right = leftChanged ? other : updated;
        let listed = original;
        let finish;
        const request = async url => {
          if (url.startsWith("/api/history")) return { json: async () => ({ cases: [listed, other] }) };
          if (delayed) await new Promise(resolve => { finish = resolve; });
          return { json: async () => ({ classification: "different", left, right }) };
        };
        new Function("document", "fetch", "crypto", pageScript())(document, request, globalThis.crypto);
        await click("load-history");
        ui["left-case"].value = left.run_id;
        ui["right-case"].value = right.run_id;
        const pending = click("compare");
        if (!delayed) await pending;
        const link = ui["comparison-download"].href;
        listed = current;
        await click("load-history");
        if (delayed) finish();
        await pending;
        assert.equal(ui.compare.disabled, false);
        if (current === original) {
          assert.equal(ui["comparison-download"].href, undefined);
          assert.equal(ui["compare-result"].innerHTML, "");
        } else {
          assert.ok(ui["comparison-download"].href);
          if (!delayed) assert.equal(ui["comparison-download"].href, link);
          assert.match(ui["compare-result"].innerHTML, /different/);
        }
      }
    }
  }
});

test("a changed selected summary clears stale comparisons and ignores late responses", async () => {
  const document = stubDocument();
  const ui = document.elements;
  const click = id => ui[id].listeners.click();
  let cases = [{run_id:"a"}, {run_id:"b"}, {run_id:"c"}];
  let finish;
  const fetch = async url => url.startsWith("/api/compare")
    ? new Promise(resolve => { finish = () => resolve({json:async () => ({classification:"identical"})}); })
    : {json:async () => ({cases})};
  new Function("document", "fetch", "crypto", pageScript())(document, fetch, globalThis.crypto);
  await click("load-history");
  ui["left-case"].value = "a";
  ui["right-case"].value = "b";
  const first = click("compare");
  finish();
  await first;
  cases = [cases[0], cases[1], {run_id:"c", outcome:"settled"}];
  await click("load-history");
  assert.match(ui["compare-result"].innerHTML, /identical/);
  cases = [cases[0], {run_id:"b", artifacts_unreadable:["prove"]}];
  await click("load-history");
  assert.equal(ui["compare-result"].innerHTML, "");
  assert.equal(ui["comparison-download"].href, undefined);
  const pending = click("compare");
  cases = [{run_id:"a", outcome:"settled"}, cases[1]];
  await click("load-history");
  finish();
  await pending;
  assert.equal(ui["compare-result"].innerHTML, "");
  assert.equal(ui["comparison-download"].href, undefined);
  assert.equal(ui["left-case"].value, "a");
  assert.equal(ui["right-case"].value, "b");
  assert.equal(ui.compare.disabled, false);
});

test("history search matches case metadata without broadening outcome filters", () => {
  const cases = [{run_id: 'A', policy_id: 'Inventory-Gate', domain: 'inventory', outcome: 'settled'}, {run_id: 'B', review_verdict: 'recorded', outcome: 'compensated'}];
  assert.deepEqual(filterHistory(cases, ' INVENTORY ', 'settled'), [cases[0]]);
  assert.deepEqual(filterHistory(cases, 'inventory', 'compensated'), []);
  assert.deepEqual(filterHistory(cases, 'recorded'), [cases[1]]);
  assert.deepEqual(filterHistory(cases), cases);
});

test('history names unreadable files and intersects stage, outcome and search filters', () => {
  const first = {run_id:'first', outcome:'disputed', artifacts_unreadable:['act', 'prove']};
  const second = {run_id:'second', outcome:'settled', artifacts_unreadable:['decide']};
  const cases = [first, second, {run_id:'ok', artifacts_unreadable:[]}, {run_id:'old'}];
  assert.deepEqual(filterHistory(cases, '', '', 'any'), [first, second]);
  assert.deepEqual(filterHistory(cases, '', '', 'prove'), [first]);
  assert.deepEqual(filterHistory(cases, 'first', 'disputed', 'act'), [first]);
  assert.deepEqual(filterHistory(cases, 'first', '', 'decide'), []);
  assert.deepEqual(filterHistory(cases, '', 'disputed', 'decide'), []);
  assert.match(historyModel([first]), /Unreadable stages: act, prove/);
  assert.doesNotMatch(historyModel(cases.slice(2)), /Unreadable/);
});

test('GUI history search matches the same fields as aas cases --search', () => {
  const outputRoot = mkdtempSync(join(tmpdir(), 'aas-search-parity-'));
  writeCase(outputRoot, '2026-09-06T050000000Z-alpha', {
    report: {
      run_id: '2026-09-06T050000000Z-alpha',
      flow: 'decide -> act',
      domain: 'inventory',
      component_provenance: [],
      stages: {
        decide: { status: 'passed', policy_id: 'aas-inventory-gate-v1' },
        act: { status: 'passed', outcome: 'compensated', state: 'CLOSED', fault: 'duplicate', action_id: 'act_alpha_9' },
        prove: { status: 'passed', mode: 'rail-review' },
      },
    },
    prove: { ok: true, result: { verdict: 'recorded', reviewId: 'review_alpha', actionId: 'act_alpha_9', evidenceDigest: 'sha256:'.padEnd(71, 'a'), legalEffect: 'not-determined' } },
  });
  writeCase(outputRoot, '2026-09-06T050000001Z-beta');
  const summaries = listCasePage({ outputRoot }).cases;
  assert.equal(summaries.length, 2);
  const alpha = summaries.find((entry) => entry.run_id.endsWith('alpha'));
  for (const field of ['run_id', 'domain', 'policy_id', 'action_id', 'outcome', 'review_verdict', 'evidence_digest']) {
    assert.equal(typeof alpha[field], 'string', `fixture case is missing ${field}`);
    const needle = field === 'evidence_digest' ? alpha[field].slice(0, 14) : alpha[field];
    const viaCli = listCasePage({ outputRoot, search: needle }).cases.map((entry) => entry.run_id);
    const viaGui = filterHistory(summaries, needle).map((entry) => entry.run_id);
    assert.deepEqual(viaGui, viaCli, `aas cases --search and the GUI search disagree on ${field}`);
  }
  assert.deepEqual(filterHistory(summaries, 'alpha').map((entry) => entry.run_id), [alpha.run_id]);
});

test("inspection downloads follow the displayed case until it is reopened", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-inspected-downloads-"));
  const runId = "inspection";
  const replace = domain => writeCase(outputRoot, runId, { report: { run_id: runId, domain, stages: {} } });
  replace("refund");
  const server = createGuiServer({ outputRoot });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    const document = stubDocument();
    const ui = document.elements;
    new Function("document", "fetch", "crypto", pageScript())(document, url => fetch(base + url), globalThis.crypto);
    const download = async href => (await fetch(new URL(href, base))).text();
    const expected = await Promise.all([download("/api/bundle/" + runId), download("/api/review/" + runId)]);
    ui["saved-case-id"].value = runId;
    await ui["lookup-case"].listeners.click();
    const links = () => [ui["saved-download"].href, ui["saved-report"].href];
    const first = links();
    replace("inventory");
    assert.match(ui["saved-summary"].innerHTML, /refund/);
    assert.deepEqual(await Promise.all(first.map(download)), expected);

    ui["left-case"].value = runId;
    await ui["inspect-case"].listeners.click();
    assert.match(ui["saved-summary"].innerHTML, /inventory/);
    const second = links();
    for (const href of first) await assert.rejects(download(href));
    assert.equal(JSON.parse(await download(second[0])).report.domain, "inventory");
    assert.match(await download(second[1]), /Domain: inventory/);
    ui["left-case"].listeners.change();
    for (const href of second) await assert.rejects(download(href));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("saved case inspection binds its download and keeps live output separate", async () => {
  const document = stubDocument(); document.elements['left-case'].value='saved-1';
  document.elements.summary.innerHTML='live result';
  const bundle = { manifest: {run_id: 'saved-1'}, report: {run_id: 'saved-1', domain: 'inventory', stages: {}}, stages: {} };
  const fetch = async () => ({ json: async () => ({ bundle, markdown: "saved review" }) });
  new Function('document','fetch','crypto',pageScript())(document,fetch,globalThis.crypto);
  await document.elements['inspect-case'].listeners.click();
  assert.deepEqual(await (await globalThis.fetch(document.elements['saved-download'].href)).json(), bundle);
  assert.match(document.elements['saved-summary'].innerHTML, /inventory/);
  assert.equal(document.elements.summary.innerHTML, 'live result');
  document.elements['left-case'].listeners.change();
  assert.equal(document.elements['saved-download'].href, undefined);
});

test("first history page retires a changed direct inspection in either response order", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-first-summary-"));
  const runId = "saved";
  const replace = outcome => writeCase(outputRoot, runId, {
    report: { run_id: runId, stages: { act: { outcome } } },
  });
  const server = createGuiServer({ outputRoot });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    for (const late of [false, true]) {
      const document = stubDocument();
      const ui = document.elements;
      let signal, resume;
      const started = new Promise(resolve => { signal = resolve; });
      const delivery = new Promise(resolve => { resume = resolve; });
      const request = async url => {
        const response = await fetch(base + url);
        if (url.startsWith("/api/inspection/")) {
          signal();
          await delivery;
        }
        return response;
      };
      new Function("document", "fetch", "crypto", pageScript())(document, request, globalThis.crypto);
      ui["history-search"].value = ui["history-outcome"].value = "";
      replace("disputed");
      ui["saved-case-id"].value = runId;
      const pending = ui["lookup-case"].listeners.click();
      await started;
      if (!late) {
        resume();
        await pending;
        assert.ok(ui["saved-download"].href);
      }
      replace("settled");
      await ui["load-history"].listeners.click();
      resume();
      await pending;
      assert.match(ui["history-list"].innerHTML, /outcome settled/);
      assert.equal(ui["saved-download"].href, undefined);
      assert.equal(ui["saved-summary"].innerHTML, "");
      assert.equal(ui["replay-saved"].disabled, true);
      assert.equal(ui["saved-case-id"].value, runId);
      await ui["lookup-case"].listeners.click();
      const link = ui["saved-download"].href;
      await ui["load-history"].listeners.click();
      assert.equal(ui["saved-download"].href, link);
      assert.equal((await (await fetch(link)).json()).report.stages.act.outcome, "settled");
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("a new inspection survives history catching up to its summary in either response order", async () => {
  const saved = { run_id: "saved" };
  const summary = { ...saved, outcome: "settled" };
  const report = { ...saved, stages: { act: { outcome: "settled" } } };
  const bundle = { manifest: saved, report, stages: {} };
  for (const late of [false, true]) {
    const document = stubDocument();
    const ui = document.elements;
    const click = id => ui[id].listeners.click();
    let listed = { ...saved, outcome: "disputed" };
    let finish;
    const request = async url => {
      if (url.startsWith("/api/history")) return { json: async () => ({ cases: [listed] }) };
      if (late) await new Promise(resolve => { finish = resolve; });
      return { json: async () => ({ summary, bundle, markdown: "current" }) };
    };
    new Function("document", "fetch", "crypto", pageScript())(document, request, globalThis.crypto);
    await click("load-history");
    ui["saved-case-id"].value = saved.run_id;
    const pending = click("lookup-case");
    if (!late) await pending;
    const link = ui["saved-download"].href;
    listed = summary;
    await click("load-history");
    if (late) finish();
    await pending;
    assert.ok(ui["saved-download"].href);
    if (!late) assert.equal(ui["saved-download"].href, link);
    assert.deepEqual(await (await fetch(ui["saved-download"].href)).json(), bundle);
    assert.equal(ui["replay-saved"].disabled, false);
    listed = { ...saved, outcome: "disputed" };
    await click("load-history");
    assert.equal(ui["saved-download"].href, undefined);
    assert.equal(ui["replay-saved"].disabled, true);
  }
});

test("direct inspection follows the first history page that reports its case", async () => {
  const document = stubDocument();
  const ui = document.elements;
  const click = id => ui[id].listeners.click();
  const saved = { run_id: "older" };
  const bundle = { manifest: saved, report: saved, stages: {} };
  let page = { cases: [{ run_id: "recent" }], next_cursor: "recent", unavailable: ["other"] };
  let finish;
  let delay = false;
  const fetch = async url => {
    if (url.startsWith("/api/history")) return { json: async () => page };
    if (delay) await new Promise(resolve => { finish = resolve; });
    return { json: async () => ({ bundle, markdown: "older" }) };
  };
  new Function("document", "fetch", "crypto", pageScript())(document, fetch, globalThis.crypto);
  ui["saved-case-id"].value = "older";
  await click("lookup-case");
  await click("load-history");
  assert.deepEqual(await (await globalThis.fetch(ui["saved-download"].href)).json(), bundle);
  page = { cases: [{ ...saved, artifacts_unreadable: ["prove"] }] };
  await click("older-history");
  assert.equal(ui["saved-download"].href, undefined);
  assert.equal(ui["saved-summary"].innerHTML, "");
  assert.equal(ui["replay-saved"].disabled, true);

  page = { cases: [] };
  await click("load-history");
  delay = true;
  const pending = click("lookup-case");
  page = { cases: [], unavailable: ["older"] };
  await click("load-history");
  finish();
  await pending;
  assert.equal(ui["saved-report"].href, undefined);
  assert.equal(ui["inspect-case"].disabled, false);
  delay = false;
  await click("lookup-case");
  page = { cases: [saved] };
  await click("load-history");
  assert.deepEqual(await (await globalThis.fetch(ui["saved-download"].href)).json(), bundle);
});

test("history refresh tracks the inspected case independently of the left selector", async () => {
  const document = stubDocument();
  const ui = document.elements;
  const click = id => ui[id].listeners.click();
  const saved = { run_id: "saved" };
  let cases = [saved, { run_id: "other" }];
  let delayed = false;
  let finish;
  const fetch = async url => {
    if (url.startsWith("/api/history")) return { json: async () => ({ cases }) };
    const response = { json: async () => ({ bundle: { manifest: saved, report: saved, stages: {} }, markdown: "saved" }) };
    if (!delayed) return response;
    return new Promise(resolve => { finish = () => resolve(response); });
  };
  new Function("document", "fetch", "crypto", pageScript())(document, fetch, globalThis.crypto);
  ui["left-case"].value = "";
  await click("load-history");
  ui["saved-case-id"].value = "saved";
  await click("lookup-case");
  await click("load-history");
  assert.equal((await (await globalThis.fetch(ui["saved-download"].href)).json()).report.run_id, "saved");
  cases = [{ ...saved, artifacts_unreadable: ["prove"] }, cases[1]];
  await click("load-history");
  assert.equal(ui["saved-download"].href, undefined);
  assert.equal(ui["saved-summary"].innerHTML, "");
  assert.equal(ui["replay-saved"].disabled, true);
  ui["left-case"].value = "other";
  delayed = true;
  const pending = click("lookup-case");
  cases = [saved, cases[1]];
  await click("load-history");
  finish();
  await pending;
  assert.equal(ui["saved-report"].href, undefined);
  assert.equal(ui["inspect-case"].disabled, false);
  assert.equal(ui["saved-case-id"].value, "saved");
  assert.equal(ui["left-case"].value, "other");
});

test("scenario presets prepare explicit synthetic workflows without calling execution", () => {
  const document=stubDocument(); let calls=0;
  document.elements.domain.value='inventory';
  new Function('document','fetch','crypto',pageScript())(document,()=>{calls++;},globalThis.crypto);
  document.elements.scenario.listeners.change({ target: { value: 'compensated' } });
  assert.equal(document.elements.fault.value,'duplicate');
  assert.equal(document.elements.prove.value,'rail');
  assert.equal(document.elements.domain.value,'inventory');
  assert.equal(calls,0);
  assert.equal(scenarioPreset('__proto__'),null);
  assert.equal(scenarioPreset('refusal').response,'fail');
  assert.equal(scenarioPreset('review').dispute,true);
});

test("comparison detects domain changes and refreshed missing selections clear saved exports", async () => {
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-domain-comparison-'));
  const report={flow:'decide',stages:{},component_provenance:[]};
  writeCase(outputRoot,'left',{report:{...report,run_id:'left',domain:'refund'},prove:{}});
  writeCase(outputRoot,'right',{report:{...report,run_id:'right',domain:'inventory'},prove:{}});
  assert.ok(compareRuns('left','right',{outputRoot}).differences.some((entry)=>entry.field==='domain'));
  const document=stubDocument();
  new Function('document','fetch','crypto',pageScript())(document,async()=>({json:async()=>({cases:[]})}),globalThis.crypto);
  document.elements['saved-download'].href='/api/bundle/removed';
  await document.elements['load-history'].listeners.click();
  assert.equal(document.elements['left-case'].value,'');
  assert.equal(document.elements['saved-download'].href,undefined);
});

// These cases use the default GUI worker and actual runCapture/spawnSync child
// processes. Promise-only runDemoFn mocks cannot detect a blocked HTTP loop.
function blockingChild(started, release, output) {
  return "const fs=require('node:fs');fs.writeFileSync("+JSON.stringify(started)+",'started');"+
    "const until=Date.now()+8000;while(!fs.existsSync("+JSON.stringify(release)+")&&Date.now()<until){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);}"+
    "process.stdout.write("+JSON.stringify(JSON.stringify(output))+");";
}
async function awaitStarted(path) {
  for(let attempt=0;attempt<200&&!existsSync(path);attempt++) await delay(25);
  assert.ok(existsSync(path), 'blocking component started');
}
async function assertResponsiveAndBusy(server) {
  const headers={origin:'http://127.0.0.1:'+server.address().port};
  const requests=await Promise.all([
    requestServer(server,'/api/health'),
    requestServer(server,'/api/run',{method:'POST',headers}),
    requestServer(server,'/api/replay',{method:'POST',headers}),
  ]);
  assert.deepEqual(requests.map((entry)=>entry.status),[200,503,503]);
}

test('production GUI worker keeps HTTP responsive during a synchronous decide child', {timeout:20000}, async()=>{
  const root=mkdtempSync(join(tmpdir(),'aas-worker-run-'));
  const deps=join(root,'deps');
  const components=JSON.parse(readFileSync(new URL('../stack-lock.json',import.meta.url),'utf8')).components;
  for(const component of components){
    const dir=join(deps,component.name); mkdirSync(dir,{recursive:true});
    for(const file of [...component.expected_entrypoints,...(component.post_build_entrypoints??[])]){
      const path=join(dir,file);mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,'fixture');
    }
    const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    git('init','-q');git('remote','add','origin',component.repository);git('add','.');git('commit','-qm','Synthetic component fixture');
    component.commit=git('rev-parse','HEAD');git('checkout','--detach','-q');
  }
  const lock=join(root,'lock.json');writeFileSync(lock,JSON.stringify({schema_version:'agent-action-stack.lock/v1',components}));
  const started=join(root,'started');const release=join(root,'release');const child=join(root,'decide.cjs');
  writeFileSync(child,blockingChild(started,release,{passed:false}));
  const options={paths:{deps,lock},python:{bin:process.execPath,prefix:[child]},childTimeoutMs:10000};
  const server=createGuiServer({outputRoot:join(root,'out'),runOptions:options});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const headers={origin:'http://127.0.0.1:'+server.address().port};
  let pending;
  try {
    pending=requestServer(server,'/api/run',{method:'POST',headers});
    await awaitStarted(started);await assertResponsiveAndBusy(server);
    writeFileSync(release,'release');
    const first=await pending;assert.equal(first.status,200);
    assert.equal(JSON.parse(first.body).report.stages.decide.status,'failed');
    // A real child timeout retains the existing diagnostic and releases admission.
    writeFileSync(child,'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000)');
    options.childTimeoutMs=100;
    const failed=await requestServer(server,'/api/run',{method:'POST',headers});
    assert.equal(failed.status,500);
    assert.equal(JSON.parse(failed.body).report.stages.decide.code,'AAS_CHILD_TIMEOUT');
    options.childTimeoutMs=10000;
    writeFileSync(child,"process.stdout.write('x'.repeat(2*1024*1024))");
    const oversized=await requestServer(server,'/api/run',{method:'POST',headers});
    assert.equal(oversized.status,500);
    assert.equal(JSON.parse(oversized.body).report.stages.decide.status,'error');
    assert.ok(oversized.body.length<10000,'bounded diagnostic response');
    const originalLock=options.paths.lock;options.paths.lock=join(root,'missing-lock');
    const workerFailure=await requestServer(server,'/api/run',{method:'POST',headers});
    assert.equal(workerFailure.status,500);assert.match(JSON.parse(workerFailure.body).error,/lock/i);
    options.paths.lock=originalLock;
    writeFileSync(child,'process.stdout.write(JSON.stringify({passed:false}))');
    assert.equal((await requestServer(server,'/api/run',{method:'POST',headers})).status,200);
    const disconnectedStarted=join(root,'disconnected-started'),disconnectedRelease=join(root,'disconnected-release');
    writeFileSync(child,blockingChild(disconnectedStarted,disconnectedRelease,{passed:false}));
    const disconnected=request({hostname:'127.0.0.1',port:server.address().port,path:'/api/run',method:'POST',headers});
    disconnected.on('error',()=>{});disconnected.end();await awaitStarted(disconnectedStarted);disconnected.destroy();
    try {await assertResponsiveAndBusy(server);} finally {writeFileSync(disconnectedRelease,'release');}
    let available;
    for(let attempt=0;attempt<100;attempt++){
      available=await requestServer(server,'/api/run?domain=invalid',{method:'POST',headers});
      if(available.status!==503) break;await delay(25);
    }
    assert.equal(available.status,400,'disconnected work releases only after completion');
  } finally {writeFileSync(release,'release');if(pending) await pending;await new Promise(resolve=>server.close(resolve));}
});

test('production GUI replay worker rejects overlapping work while its verifier blocks', {timeout:15000}, async()=>{
  const root=mkdtempSync(join(tmpdir(),'aas-worker-replay-'));
  const started=join(root,'started'),release=join(root,'release');
  mkdirSync(join(root,'consequence-rail','cmd'),{recursive:true});mkdirSync(join(root,'mandatebound','dist'),{recursive:true});
  writeFileSync(join(root,'consequence-rail','cmd','crctl.js'),blockingChild(started,release,{valid:false}));
  writeFileSync(join(root,'mandatebound','dist','cli.js'),'throw new Error("must not reach review")');
  const rail={action:{action_id:'synthetic'}};
  const bundle={report:{run_id:'synthetic'},stages:{act:{action_id:'synthetic',rail_bundle:rail},prove:{result:{verdict:'recorded',actionId:'synthetic',evidenceDigest:'sha256:'+createHash('sha256').update(JSON.stringify(rail)).digest('hex')}}}};
  const server=createGuiServer({depsDir:root});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let pending;
  try {
    pending=replayPost(server,JSON.stringify(bundle));await awaitStarted(started);
    await assertResponsiveAndBusy(server);writeFileSync(release,'release');
    assert.equal((await pending).status,422);
    assert.equal((await replayPost(server,JSON.stringify({stages:{}}))).status,422);
  } finally {writeFileSync(release,'release');if(pending) await pending;await new Promise(resolve=>server.close(resolve));}
});

test('importing the GUI from an unrelated worker preserves its data and parent channel', {timeout:10000}, async()=>{
  const guiUrl=new URL('../bin/aas-gui.mjs',import.meta.url).href;
  const worker=new Worker(
    "const {parentPort,workerData}=require('node:worker_threads');"+
    "import("+JSON.stringify(guiUrl)+").then(()=>{"+
    "parentPort.on('message',message=>{parentPort.postMessage({echo:message,data:workerData});parentPort.close();});"+
    "parentPort.postMessage({ready:true});"+
    "});",
    {eval:true,workerData:{operation:'run',owner:'unrelated-worker'}}
  );
  try {
    const messages=[];
    await new Promise((resolve,reject)=>{
      worker.on('error',reject);
      worker.on('message',message=>{
        messages.push(message);
        if(message.ready===true) worker.postMessage('still connected');
      });
      worker.on('exit',code=>code===0?resolve():reject(new Error('Worker exit '+code)));
    });
    assert.deepEqual(messages,[{ready:true},{echo:'still connected',data:{operation:'run',owner:'unrelated-worker'}}]);
  } finally {await worker.terminate();}
});

test('marked GUI tasks retain normal replay and unsupported-operation handling', async()=>{
  const result=await runGuiTask({operation:'replay',bundle:{report:{run_id:'marked'},stages:{}}});
  assert.equal(result.runId,'marked');assert.match(result.reason,/unavailable/);
  await assert.rejects(runGuiTask({operation:'unrecognized'}),/Unsupported GUI worker operation/);
});

test('saved run settings preserve refused request options and reject ambiguous restores', async()=>{
  const result=await runDemo(['--domain','inventory','--response','fail','--fault','duplicate','--prove','rail','--dispute'],{
    paths:{outputRoot:mkdtempSync(join(tmpdir(),'aas-settings-'))},componentResolver:()=>[],
    runDecideFn:async()=>({ok:false,raw:{passed:false},status:0})
  });
  assert.deepEqual(validatedRunSettings(result.report),{domain:'inventory',response:'fail',fault:'duplicate',prove:'rail',dispute:true});
  assert.equal(validatedRunSettings({}),null);
  assert.equal(validatedRunSettings({requested_options:{...result.report.requested_options,dispute:'true'}}),null);
});

test('history pages advance across unreadable cases without duplicates or skipping older cases',()=>{
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-pages-'));
  writeCase(outputRoot,'case-c');writeCase(outputRoot,'case-a');mkdirSync(join(outputRoot,'runs','case-b'),{recursive:true});
  const first=listCasePage({outputRoot,limit:2});
  assert.deepEqual(first.cases.map(x=>x.run_id),['case-c']);assert.deepEqual(first.unavailable,['case-b']);assert.equal(first.next_cursor,'case-b');
  const second=listCasePage({outputRoot,limit:2,before:first.next_cursor});
  assert.deepEqual(second.cases.map(x=>x.run_id),['case-a']);assert.equal(second.next_cursor,null);
  assert.throws(()=>listCasePage({outputRoot,limit:51}),/limit/);
  assert.throws(()=>listCasePage({outputRoot,before:'../x'}),/cursor/);
  assert.throws(()=>parseCasePageArgs(['--limit','2','--limit','3']),/Usage/);
  // A flag-looking value is a missing value, as it is for every other
  // value-taking option in this CLI, not a literal search term.
  assert.throws(()=>parseCasePageArgs(['--search','--json']),/Missing value for cases option: --search/);
  assert.throws(()=>parseCasePageArgs(['--search','-refund']),/Missing value for cases option: --search/);
  assert.deepEqual(parseCasePageArgs(['--search','refund','--json']),{search:'refund'});
});

test('GUI loads older history pages while retaining selected comparison cases',async()=>{
  const document=stubDocument();const urls=[];
  const fetch=async url=>{urls.push(url);return {json:async()=>urls.length===1?{cases:[{run_id:'case-c'}],next_cursor:'case-b',unavailable:['case-b']}:{cases:[{run_id:'case-a'}],next_cursor:null,unavailable:[]}};};
  new Function('document','fetch','crypto',pageScript())(document,fetch,globalThis.crypto);
  await document.elements['load-history'].listeners.click();document.elements['left-case'].value='case-c';
  assert.equal(document.elements['older-history'].disabled,false);
  await document.elements['older-history'].listeners.click();
  assert.equal(urls[1],'/api/history?before=case-b');
  assert.equal(document.elements['left-case'].value,'case-c');
  assert.match(document.elements['left-case'].innerHTML,/case-a/);
  assert.equal(document.elements['older-history'].disabled,true);
});

test('the comparison download keeps the displayed review until the next comparison', async () => {
  const document = stubDocument();
  const ui = document.elements;
  const left = { run_id: "first" };
  const right = { run_id: "second" };
  const original = { classification: "identical", left, right };
  const changed = { classification: "different", left, right,
    differences: [{ field: "flow", left: "manual", right: "standard" }] };
  let current = original;
  const request = async () => ({ json: async () => current });
  new Function("document", "fetch", "crypto", pageScript())(document, request, globalThis.crypto);
  ui["left-case"].value = left.run_id;
  ui["right-case"].value = right.run_id;
  await ui.compare.listeners.click();
  const first = ui["comparison-download"].href;
  current = changed;
  assert.match(ui["compare-result"].innerHTML, /identical/);
  assert.equal(await (await fetch(first)).text(), renderComparisonMarkdown(original));
  await ui.compare.listeners.click();
  const second = ui["comparison-download"].href;
  await assert.rejects(fetch(first));
  assert.equal(await (await fetch(second)).text(), renderComparisonMarkdown(changed));
  ui["right-case"].listeners.change();
  assert.equal(ui["comparison-download"].href, undefined);
  await assert.rejects(fetch(second));
});

test('a kept left case survives history changes until explicitly released', async () => {
  const document = stubDocument();
  const ui = document.elements;
  const click = id => ui[id].listeners.click();
  const urls = [];
  let run = 'recent';
  const fetch = async url => {
    urls.push(url);
    return {json:async () => url.startsWith('/api/compare')
      ? {classification:'identical',left:{run_id:'recent'},right:{run_id:'other'}}
      : {cases:[{run_id:run}]}};
  };
  new Function('document', 'fetch', 'crypto', pageScript())(document, fetch, globalThis.crypto);
  await click('load-history');
  ui['left-case'].value = 'recent';
  ui['keep-left-case'].checked = true;
  run = 'other';
  await click('load-history');
  assert.equal(ui['left-case'].value, 'recent');
  assert.match(ui['left-case'].innerHTML, /value="recent"/);
  assert.doesNotMatch(ui['right-case'].innerHTML, /recent/);
  ui['right-case'].value = 'other';
  await click('compare');
  assert.equal(urls.at(-1), '/api/compare?a=recent&b=other');
  const review = await globalThis.fetch(ui['comparison-download'].href);
  assert.equal(await review.text(), renderComparisonMarkdown({
    classification:'identical', left:{run_id:'recent'}, right:{run_id:'other'},
  }));
  ui['keep-left-case'].checked = false;
  ui['keep-left-case'].listeners.change();
  assert.equal(ui['left-case'].value, '');
  assert.equal(ui['right-case'].value, 'other');
  assert.equal(ui['comparison-download'].href, undefined);
  assert.equal(ui['compare-result'].innerHTML, '');
});

test('history continues after a partial page fills the group and retries without losing selection', async () => {
  const document = stubDocument();
  const ui = document.elements;
  ui['history-search'].value = '';
  ui['history-outcome'].value = '';
  ui['history-unreadable-stage'].value = 'act';
  const urls = [];
  let interrupted = true;
  const fetch = async url => {
    urls.push(url);
    const params = new URL(url, 'http://localhost').searchParams;
    const start = Number(params.get('before') ?? 256) - 1;
    const end = Math.max(0, start - Number(params.get('limit') ?? 25) + 1);
    if (start === 4 && interrupted) throw new Error('interrupted');
    const cases = [];
    for (let id = start; id >= end; id--) {
      if (id !== 255) cases.push({run_id:String(id), artifacts_unreadable:id === 4 ? ['act'] : []});
    }
    return {json:async () => ({cases, next_cursor:end ? String(end) : null})};
  };
  new Function('document', 'fetch', 'crypto', pageScript())(document, fetch, globalThis.crypto);
  const click = id => ui[id].listeners.click();
  await click('load-history');
  ui['left-case'].value = '254';
  for (let page = 0; page < 10; page++) await click('older-history');
  assert.equal(urls.at(-1), '/api/history?before=6&limit=1');
  assert.equal(ui['next-history-group'].disabled, false);
  await click('next-history-group');
  assert.equal(ui['left-case'].value, '254');
  assert.equal(ui['older-history'].disabled, true);
  assert.equal(ui['next-history-group'].disabled, false);
  interrupted = false;
  await click('next-history-group');
  assert.equal(urls.at(-1), '/api/history?before=5');
  assert.match(ui['history-count'].textContent, /1 of 5 loaded/);
  assert.match(ui['history-list'].innerHTML, /4<\/span>.*outcome/);
  assert.equal(ui['left-case'].value, '');
  assert.equal(ui['next-history-group'].disabled, true);
});

test('partial history pages never retain more than 250 unique summaries',async()=>{
  const document=stubDocument();let pages=0;
  document.elements['history-search'].value='';document.elements['history-outcome'].value='';
  const fetch=async()=>({json:async()=>{const page=pages++;return {cases:Array.from({length:page===0?24:25},(_,index)=>({run_id:'case-'+page+'-'+index})),next_cursor:'cursor-'+page,unavailable:page===0?['unreadable']:[]};}});
  new Function('document','fetch','crypto',pageScript())(document,fetch,globalThis.crypto);
  await document.elements['load-history'].listeners.click();
  document.elements['left-case'].value='case-0-0';
  for(let index=0;index<10;index++) await document.elements['older-history'].listeners.click();
  assert.match(document.elements['history-count'].textContent,/250 of 250 loaded/);
  assert.equal((document.elements['left-case'].innerHTML.match(/<option /g)??[]).length,251);
  assert.equal(document.elements['left-case'].value,'case-0-0');
  assert.equal(document.elements['older-history'].disabled,true);
});

test('saved replay runtime rejection precedes its worker and releases admission',async()=>{
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-saved-runtime-'));
  const runOptions={nodeVersion:'20.19.0'};
  const server=createGuiServer({outputRoot,runOptions});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const headers={origin:'http://127.0.0.1:'+server.address().port};
  try{
    for(let index=0;index<2;index++){
      const response=await requestServer(server,'/api/replay-saved/missing',{method:'POST',headers});
      assert.equal(response.status,500);
      assert.match(JSON.parse(response.body).error,/full-stack workflow requires Node\.js 22\.12\.0\+/);
      assert.equal((await requestServer(server,'/api/health')).status,200);
    }
    runOptions.nodeVersion='22.12.0';
    assert.equal((await requestServer(server,'/api/replay-saved/missing',{method:'POST',headers})).status,404);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test("editing the saved ID retires downloads and a delayed lookup cannot replace the new input", async () => {
  const document = stubDocument();
  const ui = document.elements;
  const requests = [];
  const fetchCase = url => new Promise(resolve => {
    const run_id = url.split("/").at(-1);
    const bundle = { manifest: { run_id }, report: { run_id }, stages: {} };
    requests.push(() => resolve({ json: async () => ({ bundle, markdown: run_id }) }));
  });
  new Function("document", "fetch", "crypto", pageScript())(document, fetchCase, globalThis.crypto);
  const input = ui["saved-case-id"];
  const type = value => {
    input.value = value;
    input.listeners.input();
  };
  const lookup = ui["lookup-case"].listeners.click;
  type("first");
  const first = lookup();
  requests[0]();
  await first;
  const links = [ui["saved-report"].href, ui["saved-download"].href];
  type(" first ");
  assert.equal(ui["saved-download"].href, links[1]);
  type("second");
  assert.equal(requests.length, 1);
  for (const id of ["saved-link", "saved-report", "saved-download"]) assert.equal(ui[id].href, undefined);
  for (const link of links) await assert.rejects(fetch(link));
  assert.equal(ui["saved-summary"].innerHTML, "");
  assert.equal(ui["replay-saved"].disabled, true);
  const pending = lookup();
  type("third");
  assert.equal(ui["inspect-case"].disabled, false);
  requests[1]();
  await pending;
  assert.equal(input.value, "third");
  assert.equal(ui["saved-download"].href, undefined);
  const third = lookup();
  requests[2]();
  await third;
  assert.equal(ui["saved-link"].href, "#case=third");
  assert.equal(requests.length, 3);
});

test("bookmark history prefills the ID without inspecting and retires a late lookup", async () => {
  const document = stubDocument();
  const ui = document.elements;
  const events = {};
  const browser = {
    location: { hash: "#case=older" },
    addEventListener(name, fn) { events[name] = fn; },
  };
  const navigate = hash => {
    browser.location.hash = hash;
    events.hashchange?.();
  };
  const requests = [];
  let finish;
  const fetch = url => {
    requests.push(url);
    return new Promise(resolve => {
      finish = () => resolve({ json: async () => ({
        bundle: { manifest: { run_id: "older" }, report: { run_id: "older" }, stages: {} },
        markdown: "older",
      }) });
    });
  };
  new Function("document", "fetch", "crypto", "globalThis", pageScript())(document, fetch, globalThis.crypto, browser);
  const field = ui["saved-case-id"];
  assert.equal(field.value, "older");
  const pending = ui["lookup-case"].listeners.click();
  navigate("#case=newer");
  finish();
  await pending;
  assert.equal(field.value, "newer");
  assert.equal(ui["saved-download"].href, undefined);
  assert.equal(ui["inspect-case"].disabled, false);
  navigate("");
  assert.equal(field.value, "");
  field.value = "draft";
  navigate("#notes");
  assert.equal(field.value, "draft");
  assert.deepEqual(requests, ["/api/inspection/older"]);
});

test('direct saved lookup validates identity and creates a local-only bookmark',async()=>{
  const document=stubDocument();const urls=[];
  const fetch=async url=>{urls.push(url);return {json:async()=>({bundle:{manifest:{run_id:'older-case'},report:{run_id:'older-case'},stages:{}},markdown:'older'})};};
  new Function('document','fetch','crypto',pageScript())(document,fetch,globalThis.crypto);
  document.elements['saved-case-id'].value='../bad';await document.elements['lookup-case'].listeners.click();assert.equal(urls.length,0);
  document.elements['saved-case-id'].value='older-case';await document.elements['lookup-case'].listeners.click();
  assert.deepEqual(urls,['/api/inspection/older-case']);assert.equal(document.elements['saved-link'].href,'#case=older-case');
});

test('saved verification rereads the selected case through a worker without execution',async()=>{
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-saved-replay-'));
  await runDemo([],{paths:{outputRoot},runId:'saved-refusal',componentResolver:()=>[],runDecideFn:async()=>({ok:false,raw:{passed:false},status:0})});
  let executions=0;const server=createGuiServer({outputRoot,runDemoFn:()=>{executions++;}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const headers={origin:'http://127.0.0.1:'+server.address().port};
  try {
    const res=await requestServer(server,'/api/replay-saved/saved-refusal',{method:'POST',headers});
    assert.equal(res.status,422);assert.equal(JSON.parse(res.body).run_id,'saved-refusal');assert.equal(executions,0);
    assert.equal((await requestServer(server,'/api/replay-saved/missing',{method:'POST',headers})).status,404);
    assert.equal((await requestServer(server,'/api/replay-saved/saved-refusal',{method:'POST'})).status,400);
  } finally {await new Promise(resolve=>server.close(resolve));}
});

test('stage inspection exposes skipped artifacts and diagnostics without rendering untrusted markup',()=>{
  const html=stageDetailsModel({manifest:{stages:{decide:{status:'error',code:'AAS_CHILD_TIMEOUT',stderr:'<script>bad</script>'},act:{status:'skipped'}}},stages:{decide:{message:'<img src=x>'}}});
  assert.match(html,/AAS_CHILD_TIMEOUT/);assert.match(html,/No persisted artifact/);assert.match(html,/act: skipped/);
  assert.doesNotMatch(html,/<script>|<img src=x>/);assert.match(html,/&lt;img/);assert.match(html,/not proof of source truth/);
});

test('case review downloads readable evidence limits and escapes injected Markdown',async()=>{
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-case-review-'));
  await runDemo([],{paths:{outputRoot},runId:'review-case',componentResolver:()=>[],runDecideFn:async()=>({ok:false,raw:{passed:false},status:0})});
  const model=inspectCase('review-case',{outputRoot});assert.equal(model.digest_matches,null);
  const markdown=renderCaseMarkdown({...model,domain:'<script>x</script> [go](https://example.invalid)'});
  assert.equal(markdown.includes("<script>"),false);assert.equal(markdown.includes("[go](https:"),false);assert.match(markdown,/no receipt verification/);
  const server=createGuiServer({outputRoot});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {const res=await requestServer(server,'/api/review/review-case');assert.equal(res.status,200);assert.match(res.headers['content-disposition'],/case-review-review-case.md/);assert.match(res.body,/decide: failed/);}
  finally {await new Promise(resolve=>server.close(resolve));}
});

test('standalone inspect CLI produces the same review model and rejects ambiguous output formats',async()=>{
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-inspect-cli-'));
  await runDemo([],{paths:{outputRoot},runId:'cli-review',componentResolver:()=>[],runDecideFn:async()=>({ok:false,raw:{passed:false},status:0})});
  const cli=new URL('../bin/aas.mjs',import.meta.url);
  const actual=JSON.parse(execFileSync(process.execPath,[fileURLToPath(cli),'inspect','cli-review','--root',outputRoot,'--json'],{encoding:'utf8'}));
  assert.equal(actual.schema_version,'agent-action-stack.case-review/v1');assert.equal(actual.run_id,'cli-review');assert.equal(actual.digest_matches,null);
  assert.throws(()=>parseInspectArgs(['cli-review','--json','--markdown']),/one inspect/);
  assert.throws(()=>parseInspectArgs(['../escape']),/Usage/);
  const markdown=execFileSync(process.execPath,[fileURLToPath(cli),'inspect','cli-review','--root',outputRoot],{encoding:'utf8'});
  assert.match(markdown,/# Saved case review/);assert.match(markdown,/no receipt verification/);
});

test('comparison Markdown preserves uncertainty and escapes hostile difference fields',async()=>{
  const markdown=renderComparisonMarkdown({classification:'not-comparable',errors:['<script>bad</script>'],differences:[{field:'[link]',left:'<img>',right:'safe'}]});
  assert.ok(markdown.includes("not")&&markdown.includes("comparable"));assert.match(markdown,/Differences do not establish causation/);assert.equal(markdown.includes('<script>'),false);assert.equal(markdown.includes('[link]'),false);
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-comparison-report-'));writeCase(outputRoot,'compare-one');writeCase(outputRoot,'compare-two');
  const server=createGuiServer({outputRoot});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {const res=await requestServer(server,'/api/compare?a=compare-one&b=compare-two&format=markdown');assert.equal(res.status,200);assert.match(res.body,/# Saved case comparison/);assert.match(res.headers['content-type'],/markdown/);assert.equal((await requestServer(server,'/api/compare?a=x&b=y&format=html')).status,400);}
  finally {await new Promise(resolve=>server.close(resolve));}
});

test("saved verification uses 422 for a structurally invalid case and 404 when it is missing", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-verify-saved-status-"));
  const runId = "invalid-saved-case";
  mkdirSync(join(outputRoot, "runs", runId), { recursive: true });
  writeFileSync(join(outputRoot, "runs", runId, "manifest.json"), "{not json");
  const server = createGuiServer({ outputRoot });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const invalid = await requestServer(server, `/api/replay-saved/${runId}`, { method: "POST", headers: { origin } });
    assert.equal(invalid.status, 422);
    assert.equal(JSON.parse(invalid.body).error, "Saved case is unreadable or structurally invalid.");
    const missing = await requestServer(server, "/api/replay-saved/missing-saved-case", { method: "POST", headers: { origin } });
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

async function occupiedPort() {
  const blocker = createNetServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  return { port: blocker.address().port, close: () => new Promise((resolve) => blocker.close(resolve)) };
}

test("GUI start reports a busy port with a recovery hint instead of crashing", async () => {
  const busy = await occupiedPort();
  try {
    await assert.rejects(startGui({ port: busy.port }), (error) => {
      assert.equal(error.message, `Cannot listen on 127.0.0.1:${busy.port} (EADDRINUSE). Set AAS_GUI_PORT to a free loopback port.`);
      return true;
    });
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/aas-gui.mjs", import.meta.url))], {
      encoding: "utf8",
      env: { ...process.env, AAS_GUI_PORT: String(busy.port) },
      timeout: 30_000,
    });
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, /AAS_GUI_PORT/);
    assert.doesNotMatch(cli.stderr, /Unhandled 'error' event/);
    assert.deepEqual(JSON.parse(cli.stderr), { error: { message: `Cannot listen on 127.0.0.1:${busy.port} (EADDRINUSE). Set AAS_GUI_PORT to a free loopback port.` } });
  } finally {
    await busy.close();
  }
});

test("GUI history answers store refusals with 422, worker failures with 500, and overlap with Retry-After", async () => {
  // A runs path that is a regular file is the same refusal compare maps to 422.
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-gui-history-store-"));
  writeFileSync(join(outputRoot, "runs"), "not a directory\n");
  const real = createGuiServer({ outputRoot });
  await new Promise((resolve) => real.listen(0, "127.0.0.1", resolve));
  try {
    const refused = await requestServer(real, "/api/history");
    assert.equal(refused.status, 422);
    assert.deepEqual(JSON.parse(refused.body), { error: "Runs directory must be a regular directory." });
    const compared = await requestServer(real, "/api/compare?a=run-a&b=run-b");
    assert.equal(compared.status, 422);
  } finally {
    await new Promise((resolve) => real.close(resolve));
  }

  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const server = createGuiServer({
    outputRoot,
    historyTask: async (options) => {
      calls.push(options);
      if (calls.length === 1) {
        entered();
        await held;
        return { cases: [], next_cursor: null, scanned: 0, unavailable: [] };
      }
      throw new Error("GUI worker exited with code 1.");
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const first = requestServer(server, "/api/history?limit=5");
    await started;
    const overlapping = await requestServer(server, "/api/history");
    assert.equal(overlapping.status, 503);
    assert.equal(overlapping.headers["retry-after"], "1");
    release();
    const loaded = await first;
    assert.equal(loaded.status, 200);
    assert.equal(calls[0].limit, 5);
    assert.equal(calls[0].outputRoot, outputRoot);
    // The lease is released, and an unexpected worker failure is a 500 with
    // a stable message rather than the generic "Request failed".
    const failed = await requestServer(server, "/api/history");
    assert.equal(failed.status, 500);
    assert.deepEqual(JSON.parse(failed.body), { error: "History could not be loaded." });
  } finally {
    release();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the page's embedded fault lists equal the orchestrator's per-domain lists", () => {
  assert.deepEqual(Object.keys(DEMO_FAULTS_BY_DOMAIN).sort(), ["inventory", "refund"]);
  for (const [domain, faults] of Object.entries(DEMO_FAULTS_BY_DOMAIN)) {
    assert.deepEqual(demoFaults(domain), [...faults], domain);
    assert.equal(faultOptions(domain), faults.map((fault) => `<option value="${fault}">${fault}</option>`).join(""));
  }
  assert.deepEqual(demoFaults("__proto__"), []);
  assert.deepEqual(demoFaults("unknown"), []);
  // The rendered page starts with the refund list, the default domain.
  assert.match(renderPage(), new RegExp(`<select id="fault">${faultOptions("refund")}</select>`));
  assert.match(renderPage(), /<input type="radio" name="scenario" value="disputed"><div><strong>Disputed outcome<\/strong>/);
  assert.match(renderPage(), /<option value="disputed">disputed<\/option><option value="none">none \(no outcome\)<\/option>/);
});

test("GUI runs accept every fault of the selected domain and refuse cross-domain or no-receipt rail runs", async () => {
  const seen = [];
  const server = createGuiServer({
    outputRoot: mkdtempSync(join(tmpdir(), "agent-action-stack-gui-faults-")),
    runDemoFn: (args, options) => {
      seen.push(args);
      return runDemo(args, {
        ...options,
        componentResolver: () => provenance,
        runDecideFn: async () => ({ ok: true, raw: { passed: true }, status: 0 }),
        runActFn: async () => ({ ok: true, raw: { outcome: "settled", state: "CLOSED" }, status: 0 }),
        runProveRailFn: async () => ({ ok: true, raw: { ok: true, result: { verdict: "recorded" } }, status: 0 }),
      });
    },
    runOptions: { python: { bin: "python3", prefix: [], version: [3, 12] } },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const headers = { origin: `http://127.0.0.1:${server.address().port}` };
  try {
    const accepted = await requestServer(server, "/api/run?domain=inventory&fault=stale-evidence&prove=rail", { method: "POST", headers });
    assert.equal(accepted.status, 200, accepted.body);
    assert.deepEqual(seen.at(-1), ["--response", "pass", "--fault", "stale-evidence", "--json", "--domain", "inventory", "--prove", "rail"]);
    const simulated = await requestServer(server, "/api/run?fault=lost-response-before-commit", { method: "POST", headers });
    assert.equal(simulated.status, 200, simulated.body);
    const calls = seen.length;
    for (const query of ["domain=inventory&fault=permit-replay", "domain=inventory&fault=tampered-bundle", "fault=explode", "domain=refund&fault="]) {
      const refused = await requestServer(server, `/api/run?${query}`, { method: "POST", headers });
      assert.equal(refused.status, 400, query);
      assert.deepEqual(JSON.parse(refused.body), { error: "Invalid options" }, query);
    }
    for (const query of ["fault=action-mutation&prove=rail", "fault=lost-response-before-commit&prove=rail", "domain=inventory&fault=lost-response-before-commit&prove=rail"]) {
      const refused = await requestServer(server, `/api/run?${query}`, { method: "POST", headers });
      assert.equal(refused.status, 400, query);
      assert.match(JSON.parse(refused.body).error, /produces no settlement receipt, so same-case rail review has no evidence/, query);
    }
    assert.equal(seen.length, calls, "a refused option combination started a run");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("switching domain rebuilds the fault choices and keeps only a fault the new domain offers", () => {
  const document = stubDocument();
  new Function("document", "fetch", "crypto", pageScript())(document, () => { throw new Error("must not fetch"); }, globalThis.crypto);
  document.elements.domain.value = "inventory";
  document.elements.fault.value = "permit-replay";
  document.elements.domain.listeners.change();
  assert.equal(document.elements.fault.innerHTML, faultOptions("inventory"));
  assert.equal(document.elements.fault.value, "none");
  document.elements.fault.value = "stale-evidence";
  document.elements.domain.value = "refund";
  document.elements.domain.listeners.change();
  assert.equal(document.elements.fault.innerHTML, faultOptions("refund"));
  assert.equal(document.elements.fault.value, "stale-evidence");
});

test("saved settings restore the domain before its fault, and presets cover the disputed review", async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "aas-settings-faults-"));
  const result = await runDemo(["--domain", "inventory", "--fault", "remedy-failure", "--prove", "rail"], {
    paths: { outputRoot }, componentResolver: () => [], runId: "restore-faults",
    runDecideFn: async () => ({ ok: false, raw: { passed: false }, status: 0 }),
  });
  assert.deepEqual(validatedRunSettings(result.report), { domain: "inventory", response: "pass", fault: "remedy-failure", prove: "rail", dispute: false });
  assert.equal(validatedRunSettings({ requested_options: { ...result.report.requested_options, fault: "permit-replay" } }), null);
  assert.deepEqual(validatedRunSettings({ requested_options: { ...result.report.requested_options, domain: "refund", fault: "permit-replay" } }).fault, "permit-replay");

  // Neither the text of an own response nor of an own policy is saved, so neither run can be set up again.
  const own = { name: "p.json", digest: `sha256:${"a".repeat(64)}`, bytes: 2 };
  assert.equal(validatedRunSettings({ requested_options: { ...result.report.requested_options, policy_file: own } }), null);
  assert.equal(validatedRunSettings({ requested_options: { ...result.report.requested_options, response: "file", response_file: own } }), null);

  const document = stubDocument();
  const bundle = exportRunBundle("restore-faults", { outputRoot });
  new Function("document", "fetch", "crypto", pageScript())(document, async () => ({ json: async () => ({ bundle, markdown: "review" }) }), globalThis.crypto);
  document.elements["saved-case-id"].value = "restore-faults";
  await document.elements["lookup-case"].listeners.click();
  assert.equal(document.elements["restore-settings"].disabled, false);
  document.elements.domain.value = "refund";
  document.elements.fault.value = "none";
  document.elements["restore-settings"].listeners.click();
  assert.equal(document.elements.domain.value, "inventory");
  assert.equal(document.elements.fault.innerHTML, faultOptions("inventory"));
  assert.equal(document.elements.fault.value, "remedy-failure");
  assert.equal(document.elements.prove.value, "rail");

  assert.deepEqual(
    { ...scenarioPreset("disputed"), note: undefined, title: undefined },
    { response: "pass", fault: "stale-evidence", prove: "rail", dispute: false, note: undefined, title: undefined },
  );
  for (const domain of ["refund", "inventory"]) assert.ok(demoFaults(domain).includes(scenarioPreset("disputed").fault));
  document.elements.scenario.listeners.change({ target: { value: "disputed" } });
  assert.equal(document.elements.fault.value, "stale-evidence");
  assert.equal(document.elements.prove.value, "rail");
});

test("history outcome filter covers disputed and cases without an outcome", () => {
  const cases = [
    { run_id: "A", outcome: "settled" },
    { run_id: "B", outcome: "disputed" },
    { run_id: "C", outcome: null },
    { run_id: "D" },
  ];
  assert.deepEqual(filterHistory(cases, "", "disputed").map((entry) => entry.run_id), ["B"]);
  assert.deepEqual(filterHistory(cases, "", "none").map((entry) => entry.run_id), ["C", "D"]);
  assert.deepEqual(filterHistory(cases, "", "").map((entry) => entry.run_id), ["A", "B", "C", "D"]);
  assert.deepEqual(filterHistory(cases, "c", "none").map((entry) => entry.run_id), ["C"]);
});

test("the run summary names the rail's rejection and tamper codes", () => {
  const html = summaryModel({ flow: "decide -> act", stages: { act: { status: "passed", outcome: "settled", rejection_code: "PERMIT_USED", tamper_code: "BUNDLE_<TAMPERED>" } } });
  assert.match(visibleText(html), /rail rejection: PERMIT_USED/);
  assert.match(visibleText(html), /rail tamper detection: BUNDLE_&lt;TAMPERED&gt;/);
  assert.doesNotMatch(summaryModel({ stages: { act: { status: "passed", rejection_code: null, tamper_code: null } } }), /rail rejection|tamper/);
});

test("the summary lists every policy rule with failures first, and escapes rule text", () => {
  const html = summaryModel({ flow: "decide -> stop (policy failed)", stages: {
    decide: { status: "failed", policy_id: "mine", rule_results: [
      { rule_id: "ok-rule", passed: true, path: "a", reason_code: "REQUIRED_VALUE_PRESENT" },
      { rule_id: "<b>cap</b>", passed: false, path: "amount", reason_code: "VALUE_NOT_ALLOWED" },
    ] },
    act: { status: "skipped", reason: "policy_failed" },
    prove: { status: "skipped", reason: "policy_failed" },
  } });
  assert.match(visibleText(html), /Stopped by policy ?1 of 2 rules failed\. Nothing was executed\./);
  assert.match(visibleText(html), /fail &lt;b&gt;cap&lt;\/b&gt; amount: VALUE_NOT_ALLOWED pass ok-rule/);
  assert.doesNotMatch(html, /<b>cap/);
  // A report from before rule results were recorded still renders.
  assert.doesNotMatch(summaryModel({ stages: { decide: { status: "passed" } } }), /class="rules"/);
});

test("the verdict restates the recorded statuses and never reports success for an incomplete run", () => {
  const passed = { status: "passed" };
  const title = (stages) => runVerdict({ stages }).title;
  assert.equal(title({ decide: { status: "error" } }), "The policy check could not run");
  assert.equal(title({ decide: { status: "failed" } }), "Stopped by policy");
  assert.equal(title({ decide: passed, act: { status: "error" } }), "The action stage failed");
  assert.equal(title({ decide: passed, act: { status: "passed", outcome: "settled" }, prove: { status: "error" } }), "The review stage failed");
  for (const [outcome, expected] of [["settled", "Settled"], ["compensated", "Compensated"], ["disputed", "Disputed"], [null, "No settlement receipt"]]) {
    assert.equal(title({ decide: passed, act: { status: "passed", outcome } }), expected);
  }
  const act = { status: "passed", outcome: "compensated" };
  assert.match(runVerdict({ stages: { decide: passed, act, prove: { status: "passed", mode: "rail-review" } } }).detail, /review of the same case is recorded/);
  assert.match(runVerdict({ stages: { decide: passed, act, prove: { status: "passed", mode: "simulate" } } }).detail, /separate canned simulation/);
  for (const report of [undefined, {}, { stages: {} }, { stages: { act: { outcome: "settled" } } }]) {
    assert.equal(runVerdict(report).title, "Result unavailable");
  }
});

test("a run accepts the caller's own response and policy, and always removes its scratch copy", async () => {
  const seen = [];
  const server = createGuiServer({
    outputRoot: mkdtempSync(join(tmpdir(), "aas-gui-own-")),
    runOptions: { python: { bin: "python3", prefix: [], version: [3, 12] } },
    runDemoFn: async (args) => {
      const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
      const paths = [value("--response-file"), value("--policy-file")];
      seen.push({ args, paths, texts: paths.map((path) => path && readFileSync(path, "utf8")) });
      if (seen.length === 3) throw new Error("stage crashed");
      return { exitCode: 0, report: { run_id: "own", stages: {} }, manifest: { run_id: "own" } };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const headers = { origin: `http://127.0.0.1:${server.address().port}`, "content-type": "application/json" };
  const post = (body, extra = {}) => requestServer(server, "/api/run?response=file", {
    method: "POST", headers: { ...headers, ...extra }, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  try {
    const response = '{ "note": "caf\u00e9" }\n';
    const policy = '{"policy_id":"mine"}';
    assert.equal((await post({ response, policy })).status, 200);
    assert.deepEqual(seen[0].texts, [response, policy]);
    assert.equal(seen[0].args.includes("--response"), false);
    // Without a policy the domain's own demo policy applies.
    assert.equal((await post({ response })).status, 200);
    assert.deepEqual(seen[1].texts, [response, null]);
    assert.equal((await post({ response, policy })).status, 500);
    for (const { paths } of seen) assert.equal(existsSync(paths[0]), false);

    const refused = [
      [{ policy }, /must carry the response/],
      [{ response: {}, policy }, /must carry the response/],
      [{ response, policy: null }, /must carry the response/],
      [{ response, policy, extra: "x" }, /must carry the response/],
      [{ response: "{", policy }, /^Response does not contain valid JSON$/],
      [{ response, policy: "[]" }, /^Policy must contain one JSON object$/],
      [{ response: JSON.stringify({ pad: "x".repeat(1_000_000) }), policy }, /^Response exceeds the decide stage's 1000000-byte input limit$/],
      ["[]", /must carry the response/],
      ["{", /^Run input contains invalid JSON\.$/],
      ["", /^Run input is empty\.$/],
    ];
    for (const [body, message] of refused) {
      const result = await post(body);
      assert.equal(result.status, 400, result.body);
      assert.match(JSON.parse(result.body).error, message);
    }
    assert.equal((await post({ response }, { "content-type": "text/plain" })).status, 400);
    assert.equal((await post({ response: "x".repeat(4_100_000) })).status, 413);
    assert.equal(seen.length, 3, "a refused input started a run");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the page's starting example is the selected domain's passing fixture", async () => {
  const server = createGuiServer({ outputRoot: mkdtempSync(join(tmpdir(), "aas-gui-fixtures-")) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fixture = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
  try {
    for (const [query, prefix] of [["", ""], ["?domain=refund", ""], ["?domain=inventory", "inventory."]]) {
      const result = await requestServer(server, `/api/fixtures${query}`);
      assert.equal(result.status, 200);
      assert.deepEqual(JSON.parse(result.body), { response: fixture(`${prefix}response.pass.json`), policy: fixture(`${prefix}policy.json`) });
    }
    for (const query of ["?domain=..%2Fpolicy", "?domain=refund&domain=inventory", "?file=x"]) {
      assert.equal((await requestServer(server, `/api/fixtures${query}`)).status, 400, query);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("own input starts from the domain example, keeps edited text, and is sent as written", async () => {
  const document = stubDocument();
  const ui = document.elements;
  const requests = [];
  const fetch = async (url, options) => {
    requests.push([url, options]);
    if (url.startsWith("/api/fixtures")) {
      const domain = url.split("=").at(-1);
      return { ok: true, json: async () => ({ response: `{"from":"${domain}"}`, policy: `{"policy_id":"${domain}"}` }) };
    }
    return { ok: false, json: async () => ({ error: "stop here" }) };
  };
  new Function("document", "fetch", "crypto", pageScript())(document, fetch, globalThis.crypto);
  for (const id of ["own-response", "own-policy"]) ui[id].value = "";
  ui.domain.value = "refund";
  ui.response.value = "file";
  await ui.response.listeners.change();
  assert.equal(ui["own-input"].hidden, false);
  assert.equal(ui["own-response"].value, '{"from":"refund"}');
  ui["own-response"].value = '{"mine":1}';
  ui.domain.value = "inventory";
  await ui.domain.listeners.change();
  assert.equal(ui["own-response"].value, '{"mine":1}');
  assert.equal(ui["own-policy"].value, '{"policy_id":"inventory"}');
  ui["own-policy"].value = "{";
  ui["own-policy"].listeners.input();
  assert.match(ui["own-status"].textContent, /^Policy is not valid JSON/);
  ui.fault.value = "none";
  await ui.run.listeners.click();
  const [url, options] = requests.at(-1);
  assert.match(url, /^\/api\/run\?.*response=file/);
  assert.deepEqual(JSON.parse(options.body), { response: '{"mine":1}', policy: "{" });
  assert.equal(ui["run-status"].textContent, "Run not started: stop here");
  await ui["own-reset"].listeners.click();
  assert.equal(ui["own-response"].value, '{"from":"inventory"}');
  ui.scenario.listeners.change({ target: { value: "settled" } });
  assert.equal(ui["own-input"].hidden, true);
});

test("tabs show one panel, and history rows inspect and compare without the selectors", async () => {
  const document = stubDocument();
  const ui = document.elements;
  const urls = [];
  const cases = [{ run_id: "case-b", outcome: "settled" }, { run_id: "case-a", outcome: "compensated" }];
  const fetch = async (url) => {
    urls.push(url);
    if (url.startsWith("/api/history")) return { ok: true, json: async () => ({ cases, next_cursor: null }) };
    if (url.startsWith("/api/compare")) return { ok: true, json: async () => ({ classification: "different", left: { run_id: "case-b" }, right: { run_id: "case-a" }, errors: [], differences: [] }) };
    const run_id = url.split("/").at(-1);
    return { ok: true, json: async () => ({ bundle: { manifest: { run_id }, report: { run_id, stages: {} }, stages: {} }, markdown: "review" }) };
  };
  new Function("document", "fetch", "crypto", pageScript())(document, fetch, globalThis.crypto);
  for (const id of ["left-case", "right-case", "saved-case-id", "history-search", "history-outcome"]) ui[id].value = "";
  assert.deepEqual(urls, []);
  await ui["tab-cases"].listeners.click();
  assert.deepEqual(["run", "cases", "check"].map((name) => ui[`panel-${name}`].hidden), [true, false, true]);
  assert.equal(ui["tab-cases"].ariaSelected, "true");
  assert.equal(urls.length, 1);
  assert.match(ui["history-list"].innerHTML, /data-inspect="case-b"/);
  await ui["tab-run"].listeners.click();
  await ui["tab-cases"].listeners.click();
  assert.equal(urls.length, 1, "a second visit loaded the list again");

  const row = (dataset) => ui["history-list"].listeners.click({ target: { dataset } });
  await row({ inspect: "case-a" });
  assert.equal(urls.at(-1), "/api/inspection/case-a");
  assert.equal(ui["saved-case-id"].value, "case-a");
  await row({ compare: "case-b" });
  assert.equal(ui["left-case"].value, "case-b");
  assert.match(ui["compare-status"].textContent, /second case/);
  await row({ compare: "case-a" });
  assert.match(urls.at(-1), /^\/api\/compare\?a=case-b&b=case-a$/);
  assert.match(ui["compare-result"].innerHTML, /Comparison: different/);
  await row({});
  assert.equal(urls.length, 3);
});
