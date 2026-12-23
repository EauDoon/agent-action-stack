import { expect, test } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuiServer } from "../../bin/aas-gui.mjs";

/**
 * Real browser workflow tests: actual clicks, file selection, downloads,
 * and asynchronous responses against the real orchestrator and pinned
 * components (no mocked responses).
 */

function caseFile(name, contents) {
  const dir = mkdtempSync(join(tmpdir(), "aas-browser-"));
  const path = join(dir, name);
  writeFileSync(path, contents);
  return path;
}

/** Open a workbench tab: run, cases, or check. Only the open tab's controls are clickable. */
async function openTab(page, name) {
  await page.click(`#tab-${name}`);
  await expect(page.locator(`#panel-${name}`)).toBeVisible();
}

async function runStack(page, { response = "pass", fault = "none", prove = "simulate", domain = "refund", dispute = false } = {}) {
  await openTab(page, "run");
  await page.selectOption("#response", response);
  await page.selectOption("#fault", fault);
  await page.selectOption("#prove", prove);
  await page.selectOption("#domain", domain);
  if (dispute) await page.check("#dispute");
  else await page.uncheck("#dispute");
  await page.click("#run");
  await expect(page.locator("#run")).toBeEnabled({ timeout: 120_000 });
}

test("run, inspect, export, import, and replay through the real UI", async ({ page, request, baseURL }) => {
  await page.goto("/");
  const bundles = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/bundle/")) bundles.push(request.url());
  });
  await runStack(page, { fault: "duplicate", prove: "rail" });
  const displayed = JSON.parse(await page.locator("#output").textContent());
  const downloading = page.waitForEvent("download");
  await page.click("#download");
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("agent-action-stack-" + displayed.run_id + ".json");
  expect(JSON.parse(readFileSync(await download.path(), "utf8")).report).toEqual(displayed);
  expect(bundles).toHaveLength(1);

  await expect(page.locator("#summary")).toContainText("decide: passed");
  await expect(page.locator("#summary")).toContainText("mode: rail-review");
  await expect(page.locator("#summary")).toContainText("review: recorded");
  await expect(page.locator("#bindings")).toContainText("recomputed match");

  const runId = await page.evaluate(async (origin) => {
    const response = await fetch(`${origin}/api/run?response=pass&fault=duplicate&prove=rail`, {
      method: "POST",
      headers: { origin },
    });
    const body = await response.json();
    return body.run_id;
  }, baseURL);

  const bundleResponse = await request.get(`/api/bundle/${runId}`);
  expect(bundleResponse.status()).toBe(200);
  const exported = await bundleResponse.text();
  const path = caseFile("case.json", exported);

  await openTab(page, "check");
  await page.setInputFiles("#case-file", path);
  await page.click("#replay");
  await expect(page.locator("#import-result")).toContainText("Imported case", { timeout: 120_000 });
  // "not verified" also contains "verified", so assert the headline exactly.
  await expect(page.locator("#import-result h3")).toHaveText(/: replay verified under synthetic demo keys$/);
  await expect(page.locator("#import-result")).toContainText("identity-binding: pass");
  await expect(page.locator("#import-result")).toContainText("review-replay: pass");
  await expect(page.locator("#import-result")).toContainText("no action execution or remediation runs");
});

test("the page script and stylesheet run under the hash-pinned policy", async ({ page }) => {
  const violations = [];
  page.on("console", (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations = [...(window.__cspViolations ?? []), event.violatedDirective];
    });
  });
  const response = await page.goto("/");
  expect(response.headers()["content-security-policy"]).not.toContain("unsafe-inline");
  // The stylesheet applied (body background #f3f6f5) and the script ran
  // (choosing an example sets the options).
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(243, 246, 245)");
  await page.check('#scenario input[value=refusal]');
  await expect(page.locator("#response")).toHaveValue("fail");
  expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
  expect(violations).toEqual([]);
});

test("refusal shows policy refusal and skips act and prove", async ({ page }) => {
  await page.goto("/");
  await runStack(page, { response: "fail" });
  await expect(page.locator("#summary")).toContainText("decide: failed");
  await expect(page.locator("#summary")).toContainText("act: skipped");
  await expect(page.locator("#summary")).toContainText("prove: skipped");
  await expect(page.locator("#bindings")).toContainText("action: none");
  // The outcome is announced in the visible status, not only in the
  // collapsed raw report.
  await expect(page.locator("#run-status")).toBeVisible();
  await expect(page.locator("#run-status")).toContainText("finished");
  await expect(page.locator("#run-status")).toContainText("decide -> stop (policy failed)");
});

test("repeated runs replace the previous summary instead of stacking", async ({ page }) => {
  await page.goto("/");
  await runStack(page, { response: "fail" });
  await expect(page.locator("#summary")).toContainText("decide: failed");
  await runStack(page, { fault: "duplicate", prove: "rail" });
  await expect(page.locator("#summary")).toContainText("decide: passed");
  await expect(page.locator("#summary")).toContainText("mode: rail-review");
  const summaries = await page.locator("#summary .stages").count();
  expect(summaries).toBe(1);
});

test("imported results are cleared when a new run starts", async ({ page }) => {
  await page.goto("/");
  await runStack(page, { fault: "duplicate", prove: "rail" });
  const junk = caseFile("junk.json", "{not json");
  await openTab(page, "check");
  await page.setInputFiles("#case-file", junk);
  await page.click("#replay");
  await expect(page.locator("#import-status")).toContainText("Replay rejected");
  await runStack(page, { response: "pass" });
  await expect(page.locator("#import-result")).toBeEmpty();
  await expect(page.locator("#import-status")).toBeEmpty();
});

test("malformed and unavailable imports report explicit reasons", async ({ page }) => {
  await page.goto("/");
  await openTab(page, "check");
  await page.setInputFiles("#case-file", caseFile("junk.json", "{not json"));
  await page.click("#replay");
  await expect(page.locator("#import-status")).toContainText("Replay rejected");

  const noEvidence = JSON.stringify({ report: { run_id: "sim-only" }, stages: { act: {}, prove: {} } });
  await openTab(page, "check");
  await page.setInputFiles("#case-file", caseFile("sim.json", noEvidence));
  await page.click("#replay");
  await expect(page.locator("#import-result h3")).toHaveText(/: not verified$/);
  await expect(page.locator("#import-result")).toContainText("unavailable");
});

test("an import with invalid UTF-8 is refused, as aas replay refuses it", async ({ page }) => {
  await page.goto("/");
  await runStack(page, { fault: "duplicate", prove: "rail" });
  const downloading = page.waitForEvent("download");
  await page.click("#download");
  const exported = readFileSync(await (await downloading).path());
  // One invalid byte in a report string, outside the digested evidence: a
  // lossy decode would replace it and the case would still verify.
  const corrupt = Buffer.from(exported);
  corrupt[exported.indexOf(Buffer.from('"flow": "decide')) + '"flow": "'.length] = 0xff;
  await openTab(page, "check");
  await page.setInputFiles("#case-file", caseFile("invalid-utf8.json", corrupt));
  await page.click("#replay");
  await expect(page.locator("#import-status")).toContainText("Replay rejected: Imported case must be valid UTF-8.");
  await expect(page.locator("#import-result")).toBeEmpty();
});

test("an oversized import is rejected by the server", async ({ page }) => {
  await page.goto("/");
  const oversized = JSON.stringify({ pad: "x".repeat(1024 * 1024 + 1024) });
  await openTab(page, "check");
  await page.setInputFiles("#case-file", caseFile("big.json", oversized));
  await page.click("#replay");
  await expect(page.locator("#import-status")).toContainText("too large");
});

test("history reaches the next group without clearing the stage filter", async ({ page }) => {
  await page.route("**/api/history*", route => {
    const params = new URL(route.request().url()).searchParams;
    const start = Number(params.get("before") ?? 252) - 1;
    const end = Math.max(0, start - Number(params.get("limit") ?? 25) + 1);
    const cases = [];
    for (let id = start; id >= end; id--) {
      if (id !== 251) cases.push({ run_id: String(id), artifacts_unreadable: id === 0 ? ["act"] : [] });
    }
    return route.fulfill({ json: { cases, next_cursor: end ? String(end) : null } });
  });
  await page.goto("/");
  await openTab(page, "cases");
  await page.selectOption("#history-unreadable-stage", "act");
  await page.click("#load-history");
  for (let i = 0; i < 10; i++) await page.click("#older-history");
  await expect(page.locator("#history-count")).toContainText("0 of 250 loaded");
  await page.selectOption("#left-case", "250");
  await page.check("#keep-left-case");
  await page.click("#next-history-group");
  await expect(page.locator("#history-count")).toContainText("1 of 1 loaded");
  await expect(page.locator("#history-list")).toContainText("Unreadable stages: act");
  await expect(page.locator("#next-history-group")).toBeHidden();
  await expect(page.locator("#left-case")).toHaveValue("250");
  await page.selectOption("#right-case", "0");
  await page.uncheck("#keep-left-case");
  await expect(page.locator("#left-case")).toHaveValue("");
  await expect(page.locator("#right-case")).toHaveValue("0");
});

test("filter older cases by unreadable stage without losing the comparison selection", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/history*", route => {
    const older = new URL(route.request().url()).searchParams.get("before") === "recent";
    return route.fulfill({ json: older
      ? { cases: [{ run_id: "older", artifacts_unreadable: ["act", "prove"] }], next_cursor: null }
      : { cases: [{ run_id: "recent", artifacts_unreadable: [] }], next_cursor: "recent" } });
  });
  await page.goto("/");
  await openTab(page, "cases");
  await page.click("#load-history");
  await page.selectOption("#left-case", "recent");
  await page.selectOption("#history-unreadable-stage", "any");
  await expect(page.locator("#history-list")).toContainText("No matching");
  await page.click("#older-history");
  await expect(page.locator("#history-list li")).toHaveCount(1);
  await expect(page.locator("#history-list")).toContainText("Unreadable stages: act, prove");
  await page.selectOption("#history-unreadable-stage", "decide");
  await expect(page.locator("#history-list li")).toHaveCount(0);
  await expect(page.locator("#left-case")).toHaveValue("recent");
  await page.selectOption("#history-unreadable-stage", "");
  await expect(page.locator("#history-list li")).toHaveCount(2);
});

test("case history loads and two cases can be compared through the UI", async ({ page }) => {
  await page.goto("/");
  await runStack(page, { fault: "duplicate", prove: "rail" });
  await runStack(page, { response: "pass" });

  await openTab(page, "cases");
  await page.click("#load-history");
  await expect(page.locator("#history-list li").first()).toContainText("outcome settled");
  // The placeholder option plus at least the two runs made here (a shared
  // checkout may hold older cases, so this is a lower bound).
  const optionCount = await page.locator("#left-case option").count();
  expect(optionCount).toBeGreaterThanOrEqual(3);

  const values = await page.locator("#right-case option").evaluateAll((options) => options.map((option) => option.value).filter(Boolean));
  expect(values.length).toBeGreaterThanOrEqual(2);
  await page.selectOption("#left-case", values[0]);
  await page.selectOption("#right-case", values[1]);
  await page.click("#compare");

  await expect(page.locator("#compare-result h3")).toHaveText(/Comparison: (identical|different|not-comparable)/);
  await expect(page.locator("#compare-result")).toContainText("differences do not establish causation");
  await expect(page.locator("#compare-result")).toContainText("matching metadata does not prove matching evidence");
});

test("comparison download follows refreshed case summaries across an outcome change and reversion", async ({ page }, testInfo) => {
  const outputRoot = testInfo.outputPath("cases");
  const fixture = JSON.parse(readFileSync(new URL("../../fixtures/v0.3.0-pins-disputed-review.json", import.meta.url), "utf8"));
  const writeReport = (id, outcome) => {
    const report = structuredClone(fixture.report);
    report.run_id = id;
    report.stages.act.outcome = outcome;
    writeFileSync(join(outputRoot, "runs", id, fixture.manifest.report), JSON.stringify(report));
  };
  for (const id of ["earlier", "later"]) {
    const dir = join(outputRoot, "runs", id);
    mkdirSync(join(dir, "stages"), { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...fixture.manifest, run_id: id }));
    for (const [name, stage] of Object.entries(fixture.manifest.stages)) {
      if (stage.artifact) writeFileSync(join(dir, stage.artifact), JSON.stringify(fixture.stages[name]));
    }
    writeReport(id, "disputed");
  }
  const server = createGuiServer({ outputRoot });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    await page.goto("http://127.0.0.1:" + server.address().port);
    const history = page.locator("#load-history");
    const link = page.locator("#comparison-download");
    await openTab(page, "cases");
    await history.click();
    await page.selectOption("#left-case", "earlier");
    await page.selectOption("#right-case", "later");
    writeReport("later", "settled");
    await page.click("#compare");
    await expect(link).toBeVisible();
    const url = await link.getAttribute("href");
    await history.click();
    await expect(page.locator("#history-list")).toContainText("later outcome settled");
    await expect(link).toHaveAttribute("href", url);
    const downloading = page.waitForEvent("download");
    await link.click();
    const file = await downloading;
    expect(readFileSync(await file.path(), "utf8")).toContain("settled");
    writeReport("later", "disputed");
    await history.click();
    await expect(link).toBeHidden();
    await expect(page.locator("#compare-result")).toBeEmpty();
    await page.click("#compare");
    await expect(page.locator("#compare-result h3")).toHaveText("Comparison: identical");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("the inventory domain runs through the UI with its own policy", async ({ page }) => {
  await page.goto("/");
  await runStack(page, { domain: "inventory", fault: "duplicate", prove: "rail" });
  await expect(page.locator("#summary")).toContainText("decide: passed");
  await expect(page.locator("#summary")).toContainText("policy: aas-inventory-gate-v1");
  await expect(page.locator("#summary")).toContainText("mode: rail-review");
  await expect(page.locator("#bindings")).toContainText("recomputed match");
});

test("comparison reports an explicit error when a selection is missing", async ({ page }) => {
  await page.goto("/");
  await openTab(page, "cases");
  await page.click("#compare");
  await expect(page.locator("#compare-status")).toContainText("Select two cases");
});

test("tampered evidence is reported as conflicting, not verified", async ({ page }) => {
  await page.goto("/");
  const tampered = JSON.stringify({
    report: { run_id: "tampered-case" },
    stages: {
      act: { action_id: "act_t", rail_bundle: { action: { action_id: "act_t" }, settlement_receipt: { outcome: "settled" } } },
      prove: { result: { verdict: "recorded", actionId: "act_t", evidenceDigest: "sha256:stale", legalEffect: "not-determined", upstream: {} } },
    },
  });
  await openTab(page, "check");
  await page.setInputFiles("#case-file", caseFile("tampered.json", tampered));
  await page.click("#replay");
  await expect(page.locator("#import-result h3")).toHaveText(/: not verified$/);
  await expect(page.locator("#import-result")).toContainText("conflicting");
  await expect(page.locator("#import-result")).toContainText("digest-binding: FAIL");
});

test("a downloaded review with altered claims fails replay without running another action", async ({ page }) => {
  await page.goto("/");
  let executions = 0;
  page.on("request", (request) => { if (request.url().includes("/api/run?")) executions++; });
  await page.check('#scenario input[value=compensated]');
  await page.click("#run");
  await expect(page.locator("#run")).toBeEnabled({ timeout: 120_000 });
  await expect(page.locator("#summary")).toContainText("review: recorded");
  const downloading = page.waitForEvent("download");
  await page.click("#download");
  const download = await downloading;
  const path = await download.path();
  await openTab(page, "check");
  await page.setInputFiles("#case-file", path);
  await page.click("#replay");
  await expect(page.locator("#import-result h3")).toHaveText(/: replay verified under synthetic demo keys$/);

  const bundle = JSON.parse(readFileSync(path, "utf8"));
  bundle.stages.prove.result.legalEffect = "legally-binding";
  bundle.stages.prove.result.receipt.outcome = "settled";
  await openTab(page, "check");
  await page.setInputFiles("#case-file", caseFile("altered-review.json", JSON.stringify(bundle)));
  await expect(page.locator("#import-result")).toBeEmpty();
  await page.click("#replay");
  await expect(page.locator("#import-result h3")).toHaveText(/: not verified$/);
  await expect(page.locator("#import-result")).toContainText("digest-binding: pass");
  await expect(page.locator("#import-result")).toContainText("rail-verification: pass");
  await expect(page.locator("#import-result")).toContainText("review-replay: FAIL");
  await expect(page.locator("#import-result")).toContainText("conflicting");
  expect(executions).toBe(1);
});

test("guided inventory cases can be searched inspected and downloaded on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.selectOption('#domain','inventory');
  await page.check('#scenario input[value=compensated]');
  await expect(page.locator('#fault')).toHaveValue('duplicate');
  await expect(page.locator('#domain')).toHaveValue('inventory');
  await page.click('#run');
  await expect(page.locator('#run')).toBeEnabled({timeout:120000});
  await expect(page.locator('#summary')).toContainText('domain: inventory');
  await expect(page.locator('#bindings')).toContainText('recomputed match');
  await openTab(page, 'cases');
  await page.click('#load-history');
  await expect(page.locator('#left-case option')).not.toHaveCount(1);
  const id=await page.locator('#left-case option').nth(1).getAttribute('value');
  await page.fill('#history-search',id);
  await expect(page.locator('#history-list li')).toHaveCount(1);
  await page.selectOption('#left-case',id);
  const inspectionReads = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/(inspection|review|bundle)\//.test(path)) inspectionReads.push(path);
  });
  await page.click('#inspect-case');
  await expect(page.locator('#saved-status')).toContainText('Inspection only');
  await expect(page.locator('#saved-summary')).toContainText('inventory');
  const downloading=page.waitForEvent('download');
  await page.click('#saved-download');
  const download=await downloading;
  expect(download.suggestedFilename()).toBe('agent-action-stack-' + id + '.json');
  expect(JSON.parse(readFileSync(await download.path(), 'utf8')).report.run_id).toBe(id);
  const reviewing = page.waitForEvent('download');
  await page.click('#saved-report');
  expect((await reviewing).suggestedFilename()).toBe('case-review-' + id + '.md');
  expect(inspectionReads).toEqual(['/api/inspection/' + id]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});

test('saved case review supports keyboard lookup verification handoff and local bookmarks', async ({page})=>{
  await page.setViewportSize({width:390,height:844});await page.goto('/');
  let executions=0;page.on('request',request=>{if(request.url().includes('/api/run?')) executions++;});
  await runStack(page,{domain:'inventory',fault:'duplicate',prove:'rail'});
  const runId=JSON.parse(await page.locator('#output').textContent()).run_id;
  await openTab(page,'cases');
  await page.fill('#saved-case-id',runId);await page.locator('#lookup-case').focus();await page.keyboard.press('Enter');
  await page.click('#load-history');
  await expect(page.locator('#history-list')).toContainText(runId);
  await expect(page.locator('#saved-download')).toBeVisible();
  await expect(page.locator('#saved-summary')).toContainText('inventory');
  await page.locator('#saved-artifacts details').first().locator('summary').click();
  await expect(page.locator('#saved-artifacts pre').first()).toBeVisible();
  await openTab(page,'run');await page.selectOption('#domain','refund');
  await openTab(page,'cases');await page.click('#restore-settings');
  await expect(page.locator('#domain')).toBeVisible();await expect(page.locator('#domain')).toHaveValue('inventory');
  await openTab(page,'cases');
  expect(executions).toBe(1);
  await page.click('#replay-saved');await expect(page.locator('#saved-review-result h3')).toContainText('Saved case');
  await expect(page.locator('#saved-review-result h3')).toContainText('replay verified under synthetic demo keys');
  expect(executions).toBe(1);
  const downloading=page.waitForEvent('download');await page.click('#saved-report');
  const report=await downloading;expect(readFileSync(await report.path(),'utf8')).toContain('This export performs no receipt verification.');
  await page.fill('#saved-case-id','another-case');
  await expect(page.locator('#saved-download')).toBeHidden();
  await expect(page.locator('#saved-report')).toBeHidden();
  await expect(page.locator('#saved-link')).toBeHidden();
  await expect(page.locator('#saved-summary')).toBeEmpty();
  await expect(page.locator('#saved-review-result')).toBeEmpty();
  await expect(page.locator('#restore-settings')).toBeDisabled();
  await expect(page.locator('#replay-saved')).toBeDisabled();
  await page.fill('#saved-case-id',runId);
  await page.click('#lookup-case');
  await page.click('#saved-link');await page.reload();await expect(page.locator('#saved-case-id')).toHaveValue(runId);expect(executions).toBe(1);
  await page.fill('#saved-case-id','missing-case');await page.click('#lookup-case');await expect(page.locator('#saved-status')).toContainText('not found');await expect(page.locator('#saved-report')).toBeHidden();
  await runStack(page,{response:'fail'});const second=JSON.parse(await page.locator('#output').textContent()).run_id;
  await openTab(page,'cases');await page.click('#load-history');await expect(page.locator('#left-case option')).not.toHaveCount(1);
  const comparisons = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/compare') comparisons.push(request.url());
  });
  await page.selectOption('#left-case',runId);await page.selectOption('#right-case',second);await page.click('#compare');
  await expect(page.locator('#comparison-download')).toBeVisible();
  const comparing=page.waitForEvent('download');await page.click('#comparison-download');const comparison=await comparing;
  expect(readFileSync(await comparison.path(),'utf8')).toContain('Differences do not establish causation.');
  expect(comparison.suggestedFilename()).toBe('case-comparison.md');
  expect(comparisons).toHaveLength(1);
  await page.selectOption('#right-case',runId);await expect(page.locator('#comparison-download')).toBeHidden();
  const inspections = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/inspection/')) inspections.push(request.url());
  });
  await page.fill('#saved-case-id', second);
  await page.click('#lookup-case');
  await page.click('#saved-link');
  await expect(page.locator('#saved-download')).toBeVisible();
  await page.goBack();
  await expect(page.locator('#saved-case-id')).toHaveValue(runId);
  await expect(page.locator('#saved-download')).toBeHidden();
  await expect(page.locator('#replay-saved')).toBeDisabled();
  await page.goForward();
  await expect(page.locator('#saved-case-id')).toHaveValue(second);
  await expect(page.locator('#saved-link')).toBeHidden();
  expect(inspections).toHaveLength(1);
  expect(executions).toBe(2);
  await page.click('#lookup-case');
  await expect(page.locator('#saved-link')).toHaveAttribute('href', '#case=' + second);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});

test("the disputed preset runs a same-case review and the domain switch keeps only offered faults", async ({ page }) => {
  await page.goto("/");
  await page.check('#scenario input[value=disputed]');
  await expect(page.locator("#fault")).toHaveValue("stale-evidence");
  await expect(page.locator("#prove")).toHaveValue("rail");
  await page.click("#run");
  await expect(page.locator("#run")).toBeEnabled({ timeout: 120_000 });
  await expect(page.locator("#summary")).toContainText("outcome: disputed");
  await expect(page.locator("#summary")).toContainText("mode: rail-review");
  await expect(page.locator("#summary")).toContainText("review: recorded");
  await openTab(page, "cases");
  await page.click("#load-history");
  await page.selectOption("#history-outcome", "disputed");
  await expect(page.locator("#history-list li").first()).toContainText("outcome disputed");

  await openTab(page, "run");
  await page.selectOption("#fault", "permit-replay");
  await page.selectOption("#domain", "inventory");
  await expect(page.locator("#fault")).toHaveValue("none");
  await expect(page.locator("#fault option[value=permit-replay]")).toHaveCount(0);
  await expect(page.locator("#fault option[value=remedy-failure]")).toHaveCount(1);
});

test("a person can gate their own response with their own policy and see which rule failed", async ({ page }) => {
  await page.goto("/");
  await page.selectOption("#response", "file");
  await expect(page.locator("#own-policy")).toHaveValue(/aas-refund-gate-v1/);
  await page.fill("#own-response", JSON.stringify({ tool: "wire_transfer", amount_band: "high" }));
  await page.fill("#own-policy", JSON.stringify({
    policy_id: "my-gate", schema_version: "1.0",
    rules: [
      { kind: "required_field", path: "tool", rule_id: "tool-named" },
      { kind: "one_of", path: "amount_band", rule_id: "small-amounts-only", values: ["low", "medium"] },
    ],
  }));
  await page.click("#run");
  await expect(page.locator("#run")).toBeEnabled({ timeout: 120_000 });
  await expect(page.locator("#summary .verdict")).toContainText("Stopped by policy");
  await expect(page.locator("#summary .verdict")).toContainText("1 of 2 rules failed");
  await expect(page.locator("#summary .rules li").first()).toContainText("small-amounts-only amount_band: VALUE_NOT_ALLOWED");
  await expect(page.locator("#summary")).toContainText("policy: my-gate");
  await expect(page.locator("#bindings")).toContainText("policy used");

  await page.fill("#own-response", "{");
  await expect(page.locator("#own-status")).toContainText("Response is not valid JSON");
  await page.click("#run");
  await expect(page.locator("#run-status")).toContainText("Run not started: Response does not contain valid JSON");

  // A policy the testbench refuses is a failed stage with its own reason, not a silent pass.
  await page.fill("#own-response", "{}");
  await page.fill("#own-policy", "{}");
  await page.click("#run");
  await expect(page.locator("#summary .verdict")).toContainText("The policy check could not run", { timeout: 120_000 });
  await expect(page.locator("#summary")).toContainText("INVALID_POLICY");
});

test("history rows open and compare cases, and the tabs work from the keyboard at 320 pixels", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await runStack(page, { fault: "duplicate", prove: "rail" });
  await runStack(page, { response: "fail" });
  // The result starts below the form at this width, so a finished run shows it.
  await expect(page.locator("#summary .verdict h2")).toBeInViewport();
  await page.locator("#tab-run").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#tab-cases")).toBeFocused();
  await expect(page.locator("#tab-cases")).toHaveAttribute("aria-selected", "true");
  const rows = page.locator("#history-list li");
  await expect(rows.first()).toContainText("outcome none");
  await rows.first().getByRole("button", { name: "Inspect" }).click();
  await expect(page.locator("#saved-summary")).toContainText("Stopped by policy");
  await expect(page.locator("#saved-status")).toBeInViewport();
  await rows.nth(0).getByRole("button", { name: "Compare" }).click();
  await rows.nth(1).getByRole("button", { name: "Compare" }).click();
  await expect(page.locator("#compare-result h3")).toHaveText("Comparison: different");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator("#tab-cases").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#panel-check")).toBeVisible();
  await expect(page.locator("#panel-cases")).toBeHidden();
});
