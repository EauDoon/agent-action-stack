import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEMO_FAULTS_BY_DOMAIN, NO_RECEIPT_FAULTS, replayBundle, runProveRail } from "../bin/aas.mjs";
import { canonicalJson, digest } from "../deps/consequence-rail/src/canonical.js";
import { createDemoRuntime, buildRefundProposal, DEMO_FAULTS, prepareRefund, runRefundDemo } from "../deps/consequence-rail/src/demo.js";
import { INVENTORY_DEMO_FAULTS } from "../deps/consequence-rail/src/inventory-demo.js";
import { scenarioCatalog } from "../deps/consequence-rail/src/scenarios.js";
import { validateSettlementBundle } from "../deps/consequence-rail/src/bundle-validation.js";
import { MemoryEventStore } from "../deps/consequence-rail/src/event-store.js";
import { createDemoSigner, signArtifact } from "../deps/consequence-rail/src/signing.js";
import { canonicalize } from "../deps/mandatebound/dist/canonical.js";

// Run after bootstrap. These fixed expectations catch compatible-looking pins
// that bring back an upstream validation or canonicalization regression.
test("pinned producers retain independent canonical byte expectations", () => {
  assert.equal(canonicalJson({ "2": 2, "10": 10 }), '{"10":10,"2":2}');
  for (const codepoint of [0x2028, 0x2029]) {
    const separator = String.fromCodePoint(codepoint);
    assert.equal(canonicalize(separator), `"${separator}"`);
    assert.equal(canonicalize({ [separator]: separator }), `{"${separator}":"${separator}"}`);
  }
});

test("pinned rail rejects array currency at both public input boundaries", async () => {
  const runtime = createDemoRuntime();
  const proposal = buildRefundProposal(runtime.clock);
  proposal.parameters.currency = ["USD"];
  assert.throws(() => runtime.rail.propose(proposal), { code: "SCHEMA_INVALID" });
  assert.equal(runtime.rail.actions.size, 0);
  const { bundle } = await runRefundDemo();
  bundle.action.proposal.parameters.currency = ["USD"];
  assert.throws(() => validateSettlementBundle(bundle), { code: "BUNDLE_TAMPERED" });
});

test("same-case handoff refuses re-signed evidence for another currency", async () => {
  const { bundle } = await runRefundDemo();
  const signer = createDemoSigner();
  bundle.outcome_evidence[0].facts.currency = "EUR";
  bundle.outcome_evidence[0] = signArtifact(bundle.outcome_evidence[0], signer);
  const changedDigest = digest(bundle.outcome_evidence[0]);
  bundle.evidence_manifest = [changedDigest];
  for (const event of bundle.events) {
    if (event.payload?.evidence_digest) event.payload.evidence_digest = changedDigest;
  }
  let recordedAt;
  const events = new MemoryEventStore(signer, { now: () => recordedAt });
  bundle.events = bundle.events.map((event) => {
    recordedAt = event.recorded_at;
    return events.append(event.action_id, event.event_type, event.actor, event.payload);
  });
  bundle.settlement_receipt.evidence_digests = [changedDigest];
  bundle.settlement_receipt.event_chain_head = bundle.events.at(-1).event_hash;
  bundle.settlement_receipt = signArtifact(bundle.settlement_receipt, signer);
  assert.throws(() => runProveRail(bundle), (error) =>
    error.stage === "prove" && JSON.parse(error.stderr).code === "SEMANTIC_INVALID");
});

test("ordinary synthetic case exported by the previous pins still replays", () => {
  const legacy = JSON.parse(readFileSync(new URL("../fixtures/legacy-rail-review.json", import.meta.url), "utf8"));
  const previous = Object.fromEntries(legacy.manifest.component_provenance.map((entry) => [entry.name, entry.commit]));
  assert.equal(previous["consequence-rail"], "c65491d914d341e27965f71360fefd59e4e0213b");
  assert.equal(previous.mandatebound, "3a1992b45125b61ed34cad2e372cd491b174f9f2");
  const result = replayBundle(legacy);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.checks.every((check) => check.passed));
});

test("inventory case saved under the pins before the 0.3.0 refresh still replays", () => {
  // Exported by main at 28df480 with Rail 0.2.20 (15f3c11) and MandateBound
  // 1.2.0 (1962e7b). Rail 0.3.0 adds receipt-outcome and evidence-fact checks
  // to verification; a case already in a user's case store must still pass.
  const saved = JSON.parse(readFileSync(new URL("../fixtures/previous-pins-inventory-review.json", import.meta.url), "utf8"));
  const previous = Object.fromEntries(saved.manifest.component_provenance.map((entry) => [entry.name, entry.commit]));
  assert.equal(previous["consequence-rail"], "15f3c11a8ac065d57de55ec4548b8e7dbc837a63");
  assert.equal(previous.mandatebound, "1962e7bad84676f740801c10a60e779e9adc6e54");
  assert.equal(saved.report.domain, "inventory");
  assert.equal(saved.stages.act.outcome, "compensated");
  const result = replayBundle(saved);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.checks.every((check) => check.passed));
});

test("moving-clock rail evidence survives the same-case handoff and replay", async () => {
  let tick = Date.parse("2035-01-01T00:00:00.000Z");
  const runtime = createDemoRuntime({ clock: { now: () => new Date(tick++).toISOString() } });
  const { actionId } = prepareRefund(runtime);
  await runtime.rail.execute(actionId, { fault: "duplicate" });
  await runtime.rail.verifyOutcome(actionId);
  await runtime.rail.remediate(actionId);
  const bundle = runtime.rail.exportBundle(actionId, { profile: "audit" });
  const proved = runProveRail(bundle);
  assert.equal(proved.ok, true);
  const replayed = replayBundle({
    report: { run_id: "moving-clock" },
    stages: { act: { action_id: actionId, rail_bundle: bundle }, prove: proved.raw },
  });
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
});

test("the stack's per-domain fault lists match the pinned rail's demo catalog", () => {
  assert.deepEqual([...DEMO_FAULTS_BY_DOMAIN.refund], [...DEMO_FAULTS]);
  assert.deepEqual([...DEMO_FAULTS_BY_DOMAIN.inventory], [...INVENTORY_DEMO_FAULTS]);
  const catalog = Object.fromEntries(scenarioCatalog().scenarios.map((scenario) => [scenario.name, scenario.faults]));
  for (const domain of ["refund", "inventory"]) {
    assert.deepEqual(catalog[domain].map((fault) => fault.name), [...DEMO_FAULTS_BY_DOMAIN[domain]], domain);
    // A fault whose expected outcome is null ends without a settlement
    // receipt; the stack refuses same-case review for exactly these.
    assert.deepEqual(
      catalog[domain].filter((fault) => fault.expected.outcome === null).map((fault) => fault.name),
      [...NO_RECEIPT_FAULTS[domain]],
      domain,
    );
  }
});

test("disputed refund case saved under the 0.3.0 pins still replays", () => {
  // Saved with `aas demo --fault stale-evidence --prove rail` and exported by
  // the 0.4.0 branch with Rail 717f023 and MandateBound dc6567f, the pins
  // 0.3.0 released with. A disputed case in a user's store must still verify
  // after the next pin refresh.
  const saved = JSON.parse(readFileSync(new URL("../fixtures/v0.3.0-pins-disputed-review.json", import.meta.url), "utf8"));
  const recorded = Object.fromEntries(saved.manifest.component_provenance.map((entry) => [entry.name, entry.commit]));
  assert.equal(recorded["consequence-rail"], "717f023209187d8279f0fa827c53c5d5c3e3d81f");
  assert.equal(recorded.mandatebound, "dc6567f0f06811405bca3ba5a4f3d9e9b0d09b21");
  assert.equal(saved.report.stages.act.outcome, "disputed");
  assert.equal(saved.report.stages.act.fault, "stale-evidence");
  assert.equal(saved.report.stages.prove.review_verdict, "recorded");
  const result = replayBundle(saved);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.checks.every((check) => check.passed));
});

test("compensated refund case saved under the 2.10.0 pins still replays", () => {
  // Saved by release 2.10.0's pins, Rail 9860349 and MandateBound af6cbbd, with
  // `aas demo --fault remedy-lost-response-after-commit --prove rail`.
  const saved = JSON.parse(readFileSync(new URL("../fixtures/v2.10.0-pins-compensated-review.json", import.meta.url), "utf8"));
  const recorded = Object.fromEntries(saved.manifest.component_provenance.map((entry) => [entry.name, entry.commit]));
  assert.equal(recorded["constitutional-agent-testbench"], "f2085be3ef06a13d2cf12ec53030ed8f501fb6f6");
  assert.equal(recorded["consequence-rail"], "9860349211982b65b829e1b0a81b7009326f8dd5");
  assert.equal(recorded.mandatebound, "af6cbbdb77739fbb382bb36288084060b32ae348");
  assert.equal(saved.report.stages.act.outcome, "compensated");
  assert.equal(saved.report.stages.act.fault, "remedy-lost-response-after-commit");
  assert.equal(saved.report.stages.prove.review_verdict, "recorded");
  const result = replayBundle(saved);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.checks.every((check) => check.passed));
});
