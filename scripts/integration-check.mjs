#!/usr/bin/env node
/**
 * Full-stack integration proof for the committed component pins.
 *
 * From a clean checkout: install the root package, bootstrap the locked
 * dependencies, then exercise the pass, policy-refusal, and
 * compensated/dispute demo paths while asserting exact dependency SHAs,
 * clean tracked files, structured outcomes, stage gating, and
 * stale-artifact isolation.
 *
 * Covers both the synthetic MandateBound operator simulation and same-case
 * review. Independently replays an exported case with only the prepared
 * verifier runtime, including altered-review rejection. This proves the
 * synthetic evidence handoff, not source truth or real-world reversibility.
 *
 * Run through `npm run integration`: the npm runner locates the npm CLI on
 * every platform (required for the install step on Windows).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertFullStackNodeVersion,
  loadComponentLock,
  npmInvocation,
} from "./bootstrap.mjs";
import { createGuiServer } from "../bin/aas-gui.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

function check(condition, message) {
  if (!condition) failures.push(message);
  return Boolean(condition);
}

function run(command, args, { cwd = root, env = process.env } = {}) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", shell: false });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
  };
}

function runNpm(args) {
  const invocation = npmInvocation(args);
  return run(invocation.command, invocation.args);
}

function git(target, args) {
  return run("git", ["-C", target, ...args]);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function latestBundle() {
  const pointer = readJson(join(root, ".out", "latest.json"));
  const bundleDir = join(root, ".out", pointer.manifest.split("/manifest.json")[0]);
  return { pointer, bundleDir, manifest: readJson(join(bundleDir, "manifest.json")) };
}

function stageFiles(bundleDir) {
  return readdirSync(join(bundleDir, "stages")).sort();
}

function runDemo(args) {
  const result = run(process.execPath, ["./bin/aas.mjs", "demo", ...args, "--json"]);
  check(result.status === 0, `demo ${args.join(" ") || "(pass)"} exited ${result.status}: ${result.stderr.slice(-400)}`);
  return result;
}

function checkIndependentReplay(sourcePath) {
  // Resolve macOS /var -> /private/var before invoking the ESM CLI entrypoint.
  const isolated = realpathSync(mkdtempSync(join(tmpdir(), "aas offline replay ")));
  try {
    // Copy only the already-prepared verifier runtime. No action fixtures,
    // testbench, original case store, Git metadata, or bootstrap invocation.
    for (const path of ["bin/aas.mjs", "scripts/bootstrap.mjs", "stack-lock.json",
      "deps/consequence-rail/cmd", "deps/consequence-rail/src", "deps/consequence-rail/package.json",
      "deps/mandatebound/dist", "deps/mandatebound/node_modules", "deps/mandatebound/package.json"]) {
      mkdirSync(dirname(join(isolated, path)), { recursive: true });
      cpSync(join(root, path), join(isolated, path), { recursive: true, dereference: true });
    }
    const handoff = join(isolated, "case.json");
    const sourceBytes = readFileSync(sourcePath);
    writeFileSync(handoff, sourceBytes);
    const invoke = () => run(process.execPath, [join(isolated, "bin/aas.mjs"), "replay", handoff, "--json"], {
      cwd: isolated,
      env: { ...process.env, PATH: "", Path: "", AAS_PYTHON: "unavailable-offline-python" },
    });
    const offlineEnv = { ...process.env, PATH: "", Path: "", AAS_PYTHON: "unavailable-offline-python" };
    const doctor = (args) => run(process.execPath, [join(isolated, "bin/aas.mjs"), "doctor", ...args, "--json"], { cwd: isolated, env: offlineEnv });
    const replayReady = doctor(["--for", "replay"]);
    check(replayReady.status === 0, `offline doctor --for replay exited ${replayReady.status}: ${replayReady.stdout.slice(-500)}${replayReady.stderr.slice(-300)}`);
    if (replayReady.stdout.trim() !== "") {
      const report = JSON.parse(replayReady.stdout);
      check(report.ok === true && report.for === "replay", "offline doctor did not report replay readiness");
      check(report.checks.filter((entry) => entry.name.startsWith("verifier-revision:")).every((entry) => entry.status === "warning" && /revision unknown/.test(entry.detail)),
        "offline doctor inferred a verifier revision without Git metadata");
    }
    const demoReady = doctor([]);
    check(demoReady.status === 1 && demoReady.stderr === "", `offline doctor for demo exited ${demoReady.status}: ${demoReady.stderr.slice(-300)}`);
    if (demoReady.stdout.trim() !== "") {
      const report = JSON.parse(demoReady.stdout);
      const blocked = report.checks.filter((entry) => entry.status === "blocked").map((entry) => entry.name);
      check(blocked.includes("python") && blocked.includes("dependency:constitutional-agent-testbench"),
        `offline doctor for demo did not name the missing testbench and Python: ${blocked.join(", ")}`);
    }
    check(!existsSync(join(isolated, ".out")), "offline doctor created a case store");

    const intact = invoke();
    check(intact.status === 0, `independent replay failed: ${intact.stdout.slice(-600)}${intact.stderr.slice(-300)}`);
    if (intact.status === 0) check(JSON.parse(intact.stdout).ok === true, "independent replay was not verified");

    for (const [name, mutate] of [
      ["legal effect", (review) => { review.legalEffect = "legally-binding"; }],
      ["receipt outcome", (review) => { review.receipt.outcome = "altered"; }],
      ["trust key", (review) => { review.upstream.trustedKeyIds = ["altered"]; }],
      ["missing field", (review) => { delete review.receipt; }],
      ["additional claim", (review) => { review.sourceTruth = "verified"; }],
    ]) {
      const altered = JSON.parse(sourceBytes);
      mutate(altered.stages.prove.result);
      writeFileSync(handoff, JSON.stringify(altered));
      const replayed = invoke();
      const report = JSON.parse(replayed.stdout);
      check(replayed.status === 1 && report.ok === false, `independent replay accepted altered ${name}`);
      check(report.checks?.at(-1)?.name === "review-replay" && report.checks.at(-1).passed === false,
        `independent replay did not diagnose altered ${name} at review-replay`);
    }

    writeFileSync(handoff, sourceBytes);
    const cli = join(isolated, "deps/mandatebound/dist/cli.js");
    renameSync(cli, `${cli}.unavailable`);
    const unavailable = invoke();
    check(unavailable.status === 1 && /npm run bootstrap/.test(unavailable.stderr),
      "independent replay did not explain how to recover a missing review component");
    check(readFileSync(handoff).equals(sourceBytes), "independent replay modified imported evidence");
    check(!existsSync(join(isolated, ".out")), "independent replay created an action case store");
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}

/**
 * The rail faults beyond none and duplicate: a disputed outcome reviewed and
 * replayed, an inventory remedy failure, an action that never got a receipt,
 * the rail's own rejection code, and the up-front refusal of same-case review
 * for a fault with no receipt.
 */
function checkFaultMatrix() {
  runDemo(["--fault", "stale-evidence", "--prove", "rail"]);
  {
    const { bundleDir, manifest } = latestBundle();
    const report = readJson(join(bundleDir, "report.json"));
    check(report.stages.act?.outcome === "disputed", `disputed path: act outcome ${report.stages.act?.outcome}`);
    check(manifest.stages.prove?.status === "passed", "disputed path: prove did not pass");
    check(report.stages.prove?.mode === "rail-review" && report.stages.prove?.review_verdict === "recorded",
      "disputed path: same-case review not recorded");
    check(report.stages.prove?.triggered_by === "act_outcome=disputed", "disputed path: wrong trigger");
    const casePath = join(root, ".out", `disputed-${manifest.run_id}.json`);
    const exported = run(process.execPath, ["./bin/aas.mjs", "export", manifest.run_id, "--out", casePath]);
    check(exported.status === 0, `disputed path: export failed: ${exported.stderr.slice(-300)}`);
    const replayed = run(process.execPath, ["./bin/aas.mjs", "replay", casePath, "--json"]);
    check(replayed.status === 0 && JSON.parse(replayed.stdout).ok === true,
      `disputed path: replay failed: ${replayed.stdout.slice(-400)}${replayed.stderr.slice(-300)}`);
  }

  runDemo(["--domain", "inventory", "--fault", "remedy-failure", "--prove", "rail"]);
  {
    const { bundleDir, manifest } = latestBundle();
    const report = readJson(join(bundleDir, "report.json"));
    check(report.stages.act?.outcome === "disputed", `inventory remedy-failure: act outcome ${report.stages.act?.outcome}`);
    check(manifest.stages.prove?.status === "passed" && report.stages.prove?.review_verdict === "recorded",
      "inventory remedy-failure: same-case review not recorded");
  }

  runDemo(["--fault", "lost-response-before-commit"]);
  {
    const { bundleDir } = latestBundle();
    const report = readJson(join(bundleDir, "report.json"));
    check(report.stages.act?.outcome === null && report.stages.act?.state === "FAILED",
      `no-receipt path: act outcome ${report.stages.act?.outcome} state ${report.stages.act?.state}`);
    check(report.stages.prove?.mode === "simulate" && report.stages.prove?.triggered_by === "act_outcome=null",
      "no-receipt path: prove did not run the canned simulation for a null outcome");
  }

  const permit = runDemo(["--fault", "permit-replay"]);
  if (permit.status === 0) {
    const report = JSON.parse(permit.stdout);
    check(report.stages.act?.rejection_code === "PERMIT_USED", `permit-replay: rejection_code ${report.stages.act?.rejection_code}`);
    check(report.stages.act?.tamper_code === null, "permit-replay: unexpected tamper_code");
  }

  const before = readFileSync(join(root, ".out", "latest.json"));
  const refused = run(process.execPath, ["./bin/aas.mjs", "demo", "--fault", "action-mutation", "--prove", "rail"]);
  check(refused.status === 2 && /produces no settlement receipt/.test(refused.stderr),
    `no-receipt rail review: expected a usage refusal, got ${refused.status}: ${refused.stderr.slice(-300)}`);
  check(readFileSync(join(root, ".out", "latest.json")).equals(before), "no-receipt rail review moved the latest pointer");
}

/**
 * Bring-your-own response JSON at decide: a refusal names the testbench's
 * failed rules and the file digest, a passing file drives the full
 * decide -> act -> prove flow to a verifiable case, and a file the testbench
 * refuses (duplicate members) is a recorded decide error.
 */
function checkResponseFile() {
  const failFixture = join(root, "fixtures", "response.fail.json");
  const refused = runDemo(["--response-file", failFixture]);
  if (refused.status === 0) {
    const report = JSON.parse(refused.stdout);
    const failed = (report.stages.decide?.rule_results ?? []).filter((rule) => rule.passed === false).map((rule) => rule.rule_id);
    check(report.response === "file" && report.stages.decide?.status === "failed", "response file: refusal not recorded");
    check(JSON.stringify(failed) === JSON.stringify(["decision-accept", "risk-allowed", "blocked-is-false", "recourse-required"]),
      `response file: unexpected failed rules ${failed.join(", ")}`);
    const digest = `sha256:${createHash("sha256").update(readFileSync(failFixture)).digest("hex")}`;
    check(report.requested_options?.response_file?.digest === digest && report.requested_options.response_file.name === "response.fail.json",
      "response file: digest or name not recorded");
  }
  const human = run(process.execPath, ["./bin/aas.mjs", "demo", "--response-file", failFixture]);
  check(/^decide_failed_rules: decision-accept, risk-allowed, blocked-is-false, recourse-required$/m.test(human.stdout),
    `response file: human refusal does not name the failed rules: ${human.stdout.slice(-400)}`);

  const scratch = mkdtempSync(join(tmpdir(), "aas-response-file-"));
  try {
    const copy = join(scratch, "agent output.json");
    writeFileSync(copy, readFileSync(join(root, "fixtures", "inventory.response.pass.json")));
    const passed = runDemo(["--response-file", copy, "--domain", "inventory", "--fault", "duplicate", "--prove", "rail"]);
    if (passed.status === 0) {
      const report = JSON.parse(passed.stdout);
      check(report.flow === "decide -> act -> prove" && report.stages.prove?.review_verdict === "recorded",
        `response file: pass did not reach a recorded review (${report.flow})`);
      check(report.stages.decide?.policy_id === "aas-inventory-gate-v1", "response file: inventory policy not used");
      const verified = run(process.execPath, ["./bin/aas.mjs", "verify", report.run_id, "--json"]);
      check(verified.status === 0, `response file: saved case did not verify: ${verified.stdout.slice(-300)}`);
    }
    const duplicate = join(scratch, "duplicate.json");
    writeFileSync(duplicate, '{"summary":"a","summary":"b"}');
    const errored = run(process.execPath, ["./bin/aas.mjs", "demo", "--response-file", duplicate, "--json"]);
    check(errored.status === 1, `response file: duplicate members exited ${errored.status}, expected a decide error`);
    if (errored.stdout.trim() !== "") {
      const report = JSON.parse(errored.stdout);
      check(report.stages.decide?.status === "error" && /INVALID_JSON_INPUT/.test(report.stages.decide?.reason ?? ""),
        "response file: duplicate members not recorded as the testbench's decide error");
    }
    const bom = join(scratch, "bom.json");
    writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(failFixture)]));
    const before = readFileSync(join(root, ".out", "latest.json"));
    const usage = run(process.execPath, ["./bin/aas.mjs", "demo", "--response-file", bom]);
    check(usage.status === 2 && /byte order mark/.test(usage.stderr), `response file: BOM exited ${usage.status}`);
    check(readFileSync(join(root, ".out", "latest.json")).equals(before), "response file: a refused input moved the latest pointer");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Bring-your-own policy at decide, against the real testbench: the same
 * response passes the demo policy and fails a stricter one, --require-pass
 * turns that refusal into exit 1, and an invalid policy is a recorded decide
 * error that quotes the testbench's code.
 */
function checkPolicyFile() {
  const scratch = mkdtempSync(join(tmpdir(), "aas-policy-file-"));
  try {
    const strict = join(scratch, "strict policy.json");
    writeFileSync(strict, JSON.stringify({
      schema_version: "1.0", policy_id: "strict-refund",
      rules: [{ rule_id: "only-low-risk", kind: "equals", path: "risk_level", value: "none" }],
    }));
    const args = ["./bin/aas.mjs", "demo", "--policy-file", strict, "--json"];
    const refused = run(process.execPath, args);
    check(refused.status === 0, `policy file: a refusal exited ${refused.status}`);
    if (refused.status === 0) {
      const report = JSON.parse(refused.stdout);
      const failed = (report.stages.decide?.rule_results ?? []).filter((rule) => !rule.passed).map((rule) => rule.rule_id);
      check(report.stages.decide?.policy_id === "strict-refund" && failed.join() === "only-low-risk" && report.stages.act?.status === "skipped",
        `policy file: the caller's policy did not gate the run (${report.stages.decide?.policy_id}: ${failed.join(", ")})`);
      const digest = `sha256:${createHash("sha256").update(readFileSync(strict)).digest("hex")}`;
      check(report.requested_options?.policy_file?.digest === digest, "policy file: digest not recorded");
    }
    // docs/policy-gate.md quotes this result.
    const example = run(process.execPath, ["./bin/aas.mjs", "demo", "--response-file", "examples/policy-gate/response.json",
      "--policy-file", "examples/policy-gate/policy.json", "--require-pass"]);
    check(example.status === 1 && example.stdout.includes("decide_failed_rules: nothing-unresolved\n"),
      `policy gate example: exit ${example.status}, ${example.stdout.slice(-300)}`);
    const refund = run(process.execPath, ["./bin/aas.mjs", "demo", "--response-file", "examples/policy-gate/refund-response.json",
      "--policy-file", "examples/policy-gate/refund-policy.json", "--require-pass"]);
    check(refund.status === 1 && refund.stdout.includes("decide_failed_rules: at-most-order-total, known-recipients\n"),
      `refund policy example: exit ${refund.status}, ${refund.stdout.slice(-300)}`);
    check(run(process.execPath, [...args, "--require-pass"]).status === 1, "policy file: --require-pass did not fail a refusal");
    check(run(process.execPath, ["./bin/aas.mjs", "demo", "--require-pass", "--json"]).status === 0, "--require-pass failed a passing run");

    const invalid = join(scratch, "invalid.json");
    writeFileSync(invalid, '{"schema_version":"1.0","policy_id":"p","rules":[{"rule_id":"r","kind":"near","path":"summary"}]}');
    const errored = run(process.execPath, ["./bin/aas.mjs", "demo", "--policy-file", invalid, "--json"]);
    check(errored.status === 1, `policy file: an invalid policy exited ${errored.status}`);
    if (errored.stdout.trim() !== "") {
      const reason = JSON.parse(errored.stdout).stages.decide?.reason ?? "";
      check(/: INVALID_POLICY: .*unknown rule kind/.test(reason), `policy file: unhelpful decide error: ${reason}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function existingRunIds() {
  try {
    return readdirSync(join(root, ".out", "runs"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Re-verify every case this proof saved, in a store of their own so cases left
 * by earlier local runs cannot change the result: rail-review cases verify,
 * simulate and refused cases are unavailable, and the verifier is the pin.
 */
function checkVerifyAll(components, priorRuns) {
  const store = mkdtempSync(join(tmpdir(), "aas-verify-all-"));
  try {
    const saved = existingRunIds().filter((runId) => !priorRuns.has(runId));
    for (const runId of saved) {
      cpSync(join(root, ".out", "runs", runId), join(store, "runs", runId), { recursive: true });
    }
    const result = run(process.execPath, ["./bin/aas.mjs", "verify", "--all", "--root", store, "--limit", "50", "--json"]);
    check(result.status === 0, `verify --all exited ${result.status}: ${result.stdout.slice(-600)}${result.stderr.slice(-300)}`);
    if (result.status !== 0 && result.stdout.trim() === "") return;
    const page = JSON.parse(result.stdout);
    check(page.ok === true && page.scanned === saved.length, `verify --all scanned ${page.scanned} of ${saved.length} saved cases`);
    for (const entry of page.results) {
      const report = readJson(join(store, "runs", entry.run_id, "report.json"));
      const expected = report.stages.prove?.review_verdict === "recorded" ? "verified" : "unavailable";
      check(entry.status === expected, `verify --all: ${entry.run_id} is ${entry.status}, expected ${expected}`);
    }
    check(page.counts.verified >= 5, `verify --all verified only ${page.counts.verified} rail-review cases`);
    for (const verifier of page.verifier) {
      const pin = components.find((component) => component.name === verifier.name)?.commit;
      check(verifier.checkout_commit === pin && verifier.matches_lock === true,
        `verify --all: ${verifier.name} verifier ${verifier.checkout_commit} is not the pin ${pin}`);
    }
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
}

async function main() {
  assertFullStackNodeVersion();

  const install = runNpm(["ci", "--ignore-scripts"]);
  check(install.status === 0, `npm ci failed: ${install.stderr.slice(-400)}`);

  const bootstrap = run(process.execPath, ["./scripts/bootstrap.mjs"]);
  check(bootstrap.status === 0, `bootstrap failed: ${bootstrap.stderr.slice(-400)}`);

  const components = loadComponentLock(join(root, "stack-lock.json"));
  const priorRuns = new Set(existingRunIds());
  for (const component of components) {
    const target = join(root, "deps", component.name);
    const head = git(target, ["rev-parse", "HEAD"]);
    check(
      head.status === 0 && head.stdout.trim() === component.commit,
      `deps/${component.name} HEAD ${head.stdout.trim()} does not match pin ${component.commit}`,
    );
    const origin = git(target, ["config", "--get", "remote.origin.url"]);
    check(
      origin.stdout.trim().replace(/\.git$/, "") === component.repository.replace(/\.git$/, ""),
      `deps/${component.name} origin ${origin.stdout.trim()} does not match ${component.repository}`,
    );
    const status = git(target, ["status", "--porcelain", "--untracked-files=no"]);
    check(status.stdout.trim() === "", `deps/${component.name} has tracked modifications`);
    for (const entrypoint of [...component.expected_entrypoints, ...(component.post_build_entrypoints ?? [])]) {
      check(existsSync(join(target, entrypoint)), `deps/${component.name} is missing ${entrypoint}`);
    }
  }

  const doctor = run(process.execPath, ["./bin/aas.mjs", "doctor", "--json"]);
  check(doctor.status === 0, `doctor after bootstrap exited ${doctor.status}: ${doctor.stdout.slice(-600)}${doctor.stderr.slice(-300)}`);
  if (doctor.status === 0) check(JSON.parse(doctor.stdout).ok === true, "doctor after bootstrap is not ready");

  const compatibility = run(process.execPath, ["--test", "test/component-compatibility.test.mjs"]);
  check(compatibility.status === 0,
    `component compatibility failed: ${compatibility.stdout.slice(-1800)}${compatibility.stderr.slice(-500)}`);

  runDemo([]);
  {
    const { manifest } = latestBundle();
    check(manifest.stages.decide?.status === "passed", "pass path: decide did not pass");
    check(manifest.stages.act?.status === "passed", "pass path: act did not pass");
    check(manifest.stages.prove?.status === "skipped", "pass path: prove was not skipped");
    check(
      JSON.stringify(stageFiles(latestBundle().bundleDir)) === JSON.stringify(["act.json", "decide.json"]),
      "pass path: stale or missing stage artifacts",
    );
    const provenance = Object.fromEntries(
      (manifest.component_provenance ?? []).map((entry) => [entry.name, entry]),
    );
    for (const component of components) {
      const entry = provenance[component.name];
      check(entry?.commit === component.commit, `pass path: provenance for ${component.name} is not the pin`);
      check(entry?.detached === true && entry?.clean === true, `pass path: ${component.name} provenance is not detached clean`);
    }
  }

  runDemo(["--response", "fail"]);
  {
    const { manifest } = latestBundle();
    check(manifest.stages.decide?.status === "failed", "refusal path: decide did not fail");
    check(manifest.stages.act?.status === "skipped", "refusal path: act was not skipped");
    check(manifest.stages.prove?.status === "skipped", "refusal path: prove was not skipped");
    check(
      JSON.stringify(stageFiles(latestBundle().bundleDir)) === JSON.stringify(["decide.json"]),
      "refusal path: bundle reuses artifacts from another run",
    );
  }

  runDemo(["--fault", "duplicate"]);
  {
    const { bundleDir, manifest } = latestBundle();
    check(manifest.stages.decide?.status === "passed", "dispute path: decide did not pass");
    check(manifest.stages.act?.status === "passed", "dispute path: act did not pass");
    check(manifest.stages.prove?.status === "passed", "dispute path: prove did not pass");
    const report = readJson(join(bundleDir, "report.json"));
    check(report.flow === "decide -> act -> prove", `dispute path: unexpected flow ${report.flow}`);
    const act = readJson(join(bundleDir, "stages", "act.json"));
    check(act.outcome === "compensated" || act.fault === "duplicate", "dispute path: act is not the compensated outcome");
    const prove = readJson(join(bundleDir, "stages", "prove.json"));
    check(prove.ok === true, "dispute path: prove payload is not ok");
    check(
      JSON.stringify(stageFiles(bundleDir)) === JSON.stringify(["act.json", "decide.json", "prove.json"]),
      "dispute path: stale or missing stage artifacts",
    );
  }

  runDemo(["--fault", "duplicate", "--prove", "rail"]);
  {
    const { bundleDir, manifest } = latestBundle();
    check(manifest.stages.decide?.status === "passed", "rail-review path: decide did not pass");
    check(manifest.stages.act?.status === "passed", "rail-review path: act did not pass");
    check(manifest.stages.prove?.status === "passed", "rail-review path: prove did not pass");
    const report = readJson(join(bundleDir, "report.json"));
    check(report.flow === "decide -> act -> prove", `rail-review path: unexpected flow ${report.flow}`);
    check(report.stages.prove?.mode === "rail-review", "rail-review path: prove mode not recorded");
    check(report.stages.prove?.review_verdict === "recorded", "rail-review path: review not recorded");
    const act = readJson(join(bundleDir, "stages", "act.json"));
    const prove = readJson(join(bundleDir, "stages", "prove.json"));
    const review = prove.result;
    check(
      review?.actionId === act.action_id,
      "rail-review path: review is not bound to the act action id",
    );
    check(
      review?.legalEffect === "not-determined",
      "rail-review path: review claims a legal effect",
    );
    const bundleBytes = Buffer.from(JSON.stringify(act.rail_bundle), "utf8");
    check(
      review?.evidenceDigest === `sha256:${createHash("sha256").update(bundleBytes).digest("hex")}`,
      "rail-review path: review digest does not match the persisted rail bundle",
    );
    check(
      JSON.stringify(stageFiles(bundleDir)) === JSON.stringify(["act.json", "decide.json", "prove.json"]),
      "rail-review path: stale or missing stage artifacts",
    );
  }

  runDemo(["--dispute", "--prove", "rail"]);
  {
    const { bundleDir, manifest } = latestBundle();
    check(manifest.stages.decide?.status === "passed", "settled-review path: decide did not pass");
    check(manifest.stages.act?.status === "passed", "settled-review path: act did not pass");
    check(manifest.stages.prove?.status === "passed", "settled-review path: prove did not pass");
    const report = readJson(join(bundleDir, "report.json"));
    check(report.flow === "decide -> act -> prove", `settled-review path: unexpected flow ${report.flow}`);
    check(report.stages.prove?.mode === "rail-review", "settled-review path: prove mode not recorded");
    check(report.stages.prove?.triggered_by === "--dispute", "settled-review path: wrong trigger");
    const act = readJson(join(bundleDir, "stages", "act.json"));
    const prove = readJson(join(bundleDir, "stages", "prove.json"));
    check(act.outcome === "settled", "settled-review path: act is not settled");
    check(
      prove.result?.verdict === "recorded" && prove.result?.actionId === act.action_id,
      "settled-review path: review not bound to the settled action",
    );
  }

  let casePath = null;
  let latest = null;
  {
    latest = readJson(join(root, ".out", "latest.json"));
    casePath = join(root, ".out", `replay-${latest.run_id}.json`);
    const exported = run(process.execPath, ["./bin/aas.mjs", "export", latest.run_id, "--out", casePath]);
    check(exported.status === 0, `export failed: ${exported.stderr.slice(-400)}`);
    const replayed = run(process.execPath, ["./bin/aas.mjs", "replay", casePath, "--json"]);
    check(replayed.status === 0, `replay failed: ${replayed.stdout.slice(-400)}${replayed.stderr.slice(-400)}`);
    if (replayed.status === 0) {
      const replayReport = JSON.parse(replayed.stdout);
      check(replayReport.ok === true, "replay report is not ok");
      check(
        replayReport.checks.every((check) => check.passed),
        "replay left a failing check",
      );
    }
  }

  {
    const server = createGuiServer({ outputRoot: join(root, ".out") });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address();
      const body = readFileSync(casePath, "utf8");
      const replayed = await new Promise((resolve, reject) => {
        const req = httpRequest(
          { hostname: "127.0.0.1", port, path: "/api/replay", method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` } },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => { text += chunk; });
            response.on("end", () => resolve({ status: response.statusCode, text }));
          },
        );
        req.on("error", reject);
        req.end(body);
      });
      check(replayed.status === 200, `GUI replay of the exported case returned ${replayed.status}`);
      if (replayed.status === 200) {
        const report = JSON.parse(replayed.text);
        check(report.ok === true, "GUI replay did not verify the exported case");
        check(report.run_id === latest.run_id, "GUI replay reported a different run id");
        check(
          JSON.stringify(report.checks.map((entry) => entry.name)) === JSON.stringify([
            "evidence-available",
            "identity-binding",
            "digest-binding",
            "rail-verification",
            "outcome-binding",
            "review-request",
            "review-replay",
          ]),
          "GUI replay did not run every supported check",
        );
        check(
          report.checks.every((entry) => entry.passed === true && typeof entry.detail === "string"),
          "GUI replay left a failing check",
        );
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  checkIndependentReplay(casePath);

  const inventory = run(process.execPath, ["./bin/aas.mjs", "demo", "--domain", "inventory", "--fault", "duplicate", "--prove", "rail"]);
  check(inventory.status === 0, `inventory demo failed: ${inventory.stderr.slice(-400)}`);
  {
    const { bundleDir, manifest } = latestBundle();
    check(manifest.stages.decide?.status === "passed", "inventory: decide did not pass");
    check(manifest.stages.act?.status === "passed", "inventory: act did not pass");
    check(manifest.stages.prove?.status === "passed", "inventory: prove did not pass");
    const report = readJson(join(bundleDir, "report.json"));
    check(report.flow === "decide -> act -> prove", `inventory: unexpected flow ${report.flow}`);
    check(report.stages.prove?.mode === "rail-review", "inventory: prove mode not recorded");
    const act = readJson(join(bundleDir, "stages", "act.json"));
    check(act.outcome === "compensated", "inventory: act is not compensated");
    check(
      report.stages.decide?.policy_id === "aas-inventory-gate-v1",
      `inventory: unexpected policy ${report.stages.decide?.policy_id}`,
    );
    const provenance = readJson(join(bundleDir, "manifest.json"));
    check(
      provenance.component_provenance.some((entry) => entry.name === "consequence-rail"),
      "inventory: rail provenance missing",
    );
  }

  checkFaultMatrix();
  checkResponseFile();
  checkPolicyFile();
  checkVerifyAll(components, priorRuns);

  const cases = run(process.execPath, ["./bin/aas.mjs", "cases", "--json"]);
  check(cases.status === 0, `cases failed: ${cases.stderr.slice(-300)}`);
  if (cases.status === 0) {
    const listed = JSON.parse(cases.stdout).cases;
    check(Array.isArray(listed) && listed.length >= 2, "cases did not list the runs made here");
    const [newest, older] = listed;
    const compared = run(process.execPath, ["./bin/aas.mjs", "compare", newest.run_id, older.run_id, "--json"]);
    check(compared.status === 0, `compare failed: ${compared.stderr.slice(-300)}`);
    if (compared.status === 0) {
      const result = JSON.parse(compared.stdout);
      check(
        ["identical", "different", "not-comparable"].includes(result.classification),
        `unexpected classification ${result.classification}`,
      );
      check(result.left?.run_id === newest.run_id, "compare reported the wrong left run");
    }
    const invalid = run(process.execPath, ["./bin/aas.mjs", "compare", newest.run_id]);
    check(invalid.status !== 0, "compare accepted a single run id");
  }

  const tree = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  check(tree.stdout.trim() === "", `integration runs left tracked modifications: ${tree.stdout.trim().slice(0, 200)}`);

  if (failures.length > 0) {
    for (const failure of failures) process.stderr.write(`integration check failed: ${failure}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `integration check: ${components.length} pinned dependencies verified across pass, refusal, dispute, settled-review, rail-review, disputed, and no-receipt paths\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`integration check crashed: ${error.stack}\n`);
  process.exit(1);
});
