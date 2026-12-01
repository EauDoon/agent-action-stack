import { CHILD_JSON_LIMIT, requireBundleFilename, validateSavedManifest } from "./aas.mjs";
import { digest } from "./desk-journal.mjs";

export const RUN_HANDOFF_SCHEMA = "agent-action-stack.attested-handoff/v2";

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The journals and choice closure have already passed replay. Include every
// binding, even one that was replaced by a later rebind or only exists in a fork.
export function referencedRuns(history, packets) {
  const versions = new Map();
  function collect(events) {
    for (const event of events) {
      const source = event.data.source;
      if ((event.verb === "intake" || event.verb === "rebind") && source) {
        const prior = versions.get(source.sha256);
        if (prior && prior.run !== source.run) throw new Error("One saved-run digest names conflicting run IDs.");
        versions.set(source.sha256, source);
      }
    }
  }
  collect(history.events);
  for (const packet of Object.values(packets)) packet.journals.forEach(collect);
  if (versions.size > 64) throw new Error("Handoff exceeds its 64 bound run versions.");
  return [...versions.values()].sort((a, b) => a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0);
}

export function runDocuments(bundle, binding) {
  if (!record(bundle) || Object.keys(bundle).sort().join(",") !== "manifest,report,stages" ||
    bundle.manifest?.run_id !== binding.run || bundle.report?.run_id !== binding.run || !record(bundle.stages)) {
    throw new Error("Saved run identity or export structure differs from the binding.");
  }
  if (Buffer.byteLength(JSON.stringify(bundle, null, 2)) + 1 > CHILD_JSON_LIMIT || digest(bundle) !== binding.sha256) {
    throw new Error("Saved run exceeds the export limit or differs from its recorded digest.");
  }
  validateSavedManifest(bundle.manifest);
  const documents = new Map(), names = new Set();
  function add(path, value) {
    requireBundleFilename(path, "saved-run JSON path");
    const parts = path.split("/");
    if (parts.some(part => /^(con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)) || names.has(path.toLowerCase())) {
      throw new Error("Saved run has an ambiguous or reserved file path.");
    }
    names.add(path.toLowerCase());
    documents.set(path, value);
  }
  add("manifest.json", bundle.manifest);
  add(bundle.manifest.report, bundle.report);
  const stages = {};
  for (const [key, stage] of Object.entries(bundle.manifest.stages)) {
    if (stage.artifact !== null) {
      if (!Object.hasOwn(bundle.stages, key)) throw new Error("Missing bound stage record.");
      stages[key] = bundle.stages[key];
      add(stage.artifact, stages[key]);
    }
  }
  // Compare with the exact object the saved-run export API reconstructs.
  if (digest({ manifest: bundle.manifest, report: bundle.report, stages }) !== binding.sha256) {
    throw new Error("Stage records cannot reproduce the original bound export.");
  }
  return documents;
}
