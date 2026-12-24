import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadComponentLock, readCheckoutCommit } from "../scripts/bootstrap.mjs";
import { assertRunsDirectory, clipChildStderr, DEFAULT_PATHS, UsageError, exportRunBundle, isValidRunId, replayBundle, reviewOptions, summarizeRun, VERIFIER_ENTRYPOINTS } from "./aas.mjs";

function assertPageOptions(before, limit, pages) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("History limit must be an integer from 1 to 50.");
  if (before !== null && (!isValidRunId(before) || before.length > 255)) throw new Error("Invalid history cursor.");
  if (!Number.isInteger(pages) || pages < 1 || pages > 10) throw new Error("History requires 1 to 10 pages.");
}

/**
 * One newest-first page of saved run ids: at most `limit` candidates older
 * than `before`, and the cursor for the next page. Shared by `aas cases` and
 * `aas verify --all` so both page a store identically.
 */
function listRunIdPage(outputRoot, before, limit) {
  assertRunsDirectory(outputRoot);
  let entries;
  try { entries = readdirSync(join(outputRoot, "runs"), { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return { candidates: [], next_cursor: null }; throw error; }
  const ids = entries.filter((entry) => entry.isDirectory() && isValidRunId(entry.name) && (!before || entry.name < before))
    .map((entry) => entry.name).sort().reverse();
  const candidates = ids.slice(0, limit);
  return { candidates, next_cursor: ids.length > limit ? candidates.at(-1) : null };
}

export function pairedRunPage(left, right, before, limit) {
  // The first N+1 keys from each store contain the first N+1 of their union.
  const ids = [...new Set([left, right].flatMap(root => listRunIdPage(root, before, limit + 1).candidates))]
    .sort().reverse();
  return { candidates: ids.slice(0, limit), next_cursor: ids.length > limit ? ids[limit - 1] : null };
}

function assertUnreadableStage(value) {
  if (!["any", "decide", "act", "prove"].includes(value)) throw new Error("Unreadable stage must be any, decide, act, or prove.");
}

export function utcDay(timestamp) {
  if (typeof timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp)) return 'undated';
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) && date.toISOString() === timestamp ? timestamp.slice(0, 10) : 'undated';
}

function assertDay(day) {
  if (day !== null && day !== 'undated' && (typeof day !== 'string' || utcDay(day + 'T00:00:00.000Z') !== day)) {
    throw new Error('Use a valid UTC date (YYYY-MM-DD) or undated.');
  }
}

export const COMPONENTS = Object.freeze(['constitutional-agent-testbench', 'consequence-rail', 'mandatebound']);
const fullCommit = value => typeof value === 'string' && /^[a-fA-F0-9]{40}$/.test(value);

export function revisionOf(row, component) {
  const entries = row.components.filter(entry => entry.name === component);
  if (!entries.length) return 'missing';
  if (entries.some(entry => !fullCommit(entry.commit))) return 'invalid';
  const commits = new Set(entries.map(entry => entry.commit.toLowerCase()));
  return commits.size === 1 ? entries[0].commit.toLowerCase() : 'conflicting';
}

function assertRevision(revision) {
  if (revision !== null && (!COMPONENTS.includes(revision.component)
      || (!fullCommit(revision.value) && !['missing', 'invalid', 'conflicting'].includes(revision.value)))) {
    throw new Error('Use --revision with a component name and a full commit, missing, invalid or conflicting.');
  }
}

export const STAGE_STATUSES = Object.freeze(['passed', 'failed', 'error', 'skipped']);
export const domainOf = row => ['refund', 'inventory'].includes(row.domain) ? row.domain : 'unknown';

// true counts toward the numerator, false only toward the denominator, null toward neither.
export const CASE_MEASURES = Object.freeze({
  policy_stop({exit_code, stages}) {
    if (!Number.isSafeInteger(exit_code) || !STAGE_STATUSES.includes(stages.decide)
        || !STAGE_STATUSES.includes(stages.act)) return null;
    return exit_code === 0 && stages.decide === 'failed' && stages.act === 'skipped';
  },
  nonzero_exit({exit_code}) {
    return Number.isSafeInteger(exit_code) ? exit_code !== 0 : null;
  },
  compensation_among_recorded_outcomes({outcome}) {
    return ['settled', 'compensated', 'disputed'].includes(outcome) ? outcome === 'compensated' : null;
  },
});

function assertMeasureOptions(measure, sample) {
  if (measure !== null && !Object.hasOwn(CASE_MEASURES, measure)) throw new Error('Unknown insights measure.');
  if (sample !== null && (measure === null || !['counted', 'eligible', 'excluded'].includes(sample))) {
    throw new Error('Use --sample counted, eligible or excluded with --measure.');
  }
}

const attentionReasons = ['unknown-exit-code', 'nonzero-exit', 'unreadable-stage-artifact', 'disputed'];

export function caseAttention(row) {
  const flags = [];
  if (!Number.isSafeInteger(row.exit_code)) flags.push('unknown-exit-code');
  else if (row.exit_code !== 0) flags.push('nonzero-exit');
  if (row.artifacts_unreadable.length) flags.push('unreadable-stage-artifact');
  if (row.outcome === 'disputed') flags.push('disputed');
  return flags;
}

function assertCaseFilters(day, betweenDays, attention) {
  assertDay(day);
  if (betweenDays !== null && (day !== null || !Array.isArray(betweenDays) || betweenDays.length !== 2
      || betweenDays.some(value => typeof value !== 'string' || value === 'undated'
        || utcDay(value + 'T00:00:00.000Z') !== value) || betweenDays[0] > betweenDays[1])) {
    throw new Error('Use --between-days with two ordered UTC dates (YYYY-MM-DD) without --day.');
  }
  if (attention !== null && attention !== 'any' && !attentionReasons.includes(attention)) {
    throw new Error('Use --attention any or one of ' + attentionReasons.join(', ') + '.');
  }
}

function assertSelection(selected, before, limit, pages) {
  if (selected !== null && (!Array.isArray(selected) || !selected.length || selected.length > 50
      || new Set(selected).size !== selected.length || !selected.every(id => isValidRunId(id) && id.length <= 255)
      || before !== null || pages !== 1 || limit !== 25)) {
    throw new UsageError("Select 1 to 50 distinct run ids without pagination.");
  }
}

function assertPolicyId(value) {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) {
    throw new Error('Provide one recorded policy ID.');
  }
}

export function listCasePage({ outputRoot = DEFAULT_PATHS.outputRoot, before = null, limit = 25, day = null, betweenDays = null, attention = null, domain = null, outcome = null, unreadableStage = null, search = null, measure = null, sample = null, sameActionAs = null, revision = null, selected = null, policyId = null, failedRule = null, includeRules = false } = {}, pages = 1) {
  assertPageOptions(before, limit, pages);
  assertCaseFilters(day, betweenDays, attention);
  assertSelection(selected, before, limit, pages);
  if (policyId !== null) assertPolicyId(policyId);
  const readRules = includeRules || failedRule !== null;
  const missingRules = [];
  assertRevision(revision);
  assertMeasureOptions(measure, sample);
  if (domain !== null && !['refund','inventory','unknown'].includes(domain)) throw new Error('Domain filter must be refund, inventory, or unknown.');
  if (outcome !== null && !['settled','compensated','disputed','none'].includes(outcome)) throw new Error('Outcome filter must be settled, compensated, disputed, or none.');
  if (unreadableStage !== null) assertUnreadableStage(unreadableStage);
  if (search !== null && (typeof search !== 'string' || !search.trim() || search.length > 200)) throw new Error('Search must contain 1 to 200 characters.');
  const { candidates, next_cursor } = selected === null
    ? listRunIdPage(outputRoot, before, limit * pages)
    : { candidates: [...selected], next_cursor: null };
  let reference;
  if (sameActionAs !== null) {
    if (!isValidRunId(sameActionAs) || sameActionAs.length > 255) throw new Error('Invalid reference run ID.');
    reference = summarizeRun(sameActionAs, { outputRoot, includeRules: readRules });
    if (typeof reference.action_id !== 'string' || !reference.action_id.trim()) {
      throw new Error('The reference has no recorded action ID.');
    }
  }
  const cases = [], unavailable = [];
  for (const runId of candidates) {
    try {
      const summary = reference?.run_id === runId ? reference : summarizeRun(runId, { outputRoot, includeRules: readRules });
      if (policyId !== null && summary.policy_id !== policyId) continue;
      if (reference && summary.action_id !== reference.action_id) continue;
      if (revision && revisionOf(summary, revision.component) !== revision.value.toLowerCase()) continue;
      if (day !== null && utcDay(summary.created_at) !== day) continue;
      if (betweenDays) {
        const recorded = utcDay(summary.created_at);
        if (recorded === 'undated' || recorded < betweenDays[0] || recorded > betweenDays[1]) continue;
      }
      if (attention !== null) {
        const reasons = caseAttention(summary);
        if (attention === 'any' ? !reasons.length : !reasons.includes(attention)) continue;
      }
      if (domain !== null && domainOf(summary) !== domain) continue;
      if (outcome !== null && (summary.outcome ?? 'none') !== outcome) continue;
      if (measure !== null) {
        const value = CASE_MEASURES[measure](summary);
        if (sample === 'eligible' ? value === null : sample === 'excluded' ? value !== null : value !== true) continue;
      }
      if (unreadableStage !== null) {
        const stages = summary.artifacts_unreadable;
        if (unreadableStage === "any" ? stages.length === 0 : !stages.includes(unreadableStage)) continue;
      }
      if (search !== null && !['run_id','domain','policy_id','action_id','outcome','review_verdict','evidence_digest'].some(key => typeof summary[key] === 'string' && summary[key].toLowerCase().includes(search.trim().toLowerCase()))) continue;
      if (failedRule !== null) {
        if (summary.failed_rule_ids === null) missingRules.push(runId);
        if (!summary.failed_rule_ids?.includes(failedRule)) continue;
      }
      cases.push(summary);
    }
    catch { unavailable.push(runId); }
  }
  return { cases, next_cursor, scanned: candidates.length, unavailable,
    ...(failedRule === null ? {} : {rules_unavailable: missingRules}) };
}

export const VERIFY_STATUSES = Object.freeze(["verified", "unavailable", "conflicting", "unsupported", "unreadable", "error"]);
/** Statuses that make `aas verify --all` exit 1. Unavailable is reported only. */
export const VERIFY_FAILING_STATUSES = Object.freeze(["conflicting", "unsupported", "unreadable", "error"]);

/**
 * Which revisions will verify: each verifier checkout's actual detached commit,
 * read from its .git/HEAD, beside the commit stack-lock.json names. Replay runs
 * whatever checkout is in deps/ (that is what makes cross-pin replay work), so
 * the lock commit is never reported as the revision that ran.
 */
export function verifierRevisions({ depsDir = DEFAULT_PATHS.deps, lockPath = DEFAULT_PATHS.lock } = {}) {
  let locked = {};
  try {
    locked = Object.fromEntries(loadComponentLock(lockPath).map((component) => [component.name, component.commit]));
  } catch {
    locked = {};
  }
  return VERIFIER_ENTRYPOINTS.map(([name]) => {
    const checkout = readCheckoutCommit(join(depsDir, name));
    const lockedCommit = typeof locked[name] === "string" ? locked[name] : null;
    return {
      name,
      checkout_commit: checkout,
      locked_commit: lockedCommit,
      matches_lock: checkout !== null && lockedCommit !== null ? checkout === lockedCommit : null,
    };
  });
}

function replayStatus(result) {
  if (result.ok) return "verified";
  const prefix = /^(unavailable|conflicting|unsupported):/.exec(String(result.reason ?? ""));
  return prefix ? prefix[1] : "unsupported";
}

/**
 * Re-verify a bounded window of a saved-case store: export each case and
 * replay it exactly as `aas verify <run-id>` does. Never runs an action and
 * never writes to the store. Throws once, before any case, when a verifier
 * entrypoint is missing.
 */
export function verifyCasePage({ outputRoot = DEFAULT_PATHS.outputRoot, before = null, limit = 25, depsDir = DEFAULT_PATHS.deps, lockPath = DEFAULT_PATHS.lock, runner, selected = null } = {}, pages = 1) {
  assertPageOptions(before, limit, pages);
  assertSelection(selected, before, limit, pages);
  for (const [name, entrypoint] of VERIFIER_ENTRYPOINTS) {
    if (!existsSync(join(depsDir, name, entrypoint))) {
      throw new Error(`Missing verifier deps/${name}/${entrypoint}. Run: npm run bootstrap`);
    }
  }
  const verifier = verifierRevisions({ depsDir, lockPath });
  const { candidates, next_cursor } = selected === null
    ? listRunIdPage(outputRoot, before, limit * pages)
    : { candidates: [...selected], next_cursor: null };
  const counts = Object.fromEntries(VERIFY_STATUSES.map((status) => [status, 0]));
  const results = [];
  for (const runId of candidates) {
    let bundle;
    let entry;
    try {
      bundle = exportRunBundle(runId, { outputRoot });
    } catch (error) {
      entry = { run_id: runId, status: "unreadable", reason: error.message, recorded_pins: [], pins_differ: null };
    }
    if (entry === undefined) {
      const provenance = Array.isArray(bundle.manifest?.component_provenance) ? bundle.manifest.component_provenance : [];
      const recorded = VERIFIER_ENTRYPOINTS.map(([name]) => {
        const commit = provenance.find((item) => item?.name === name)?.commit;
        return { name, commit: typeof commit === "string" ? commit : null };
      });
      const compared = recorded.filter((pin) => {
        const checkout = verifier.find((item) => item.name === pin.name)?.checkout_commit ?? null;
        return pin.commit !== null && checkout !== null;
      });
      const pinsDiffer = compared.length === 0
        ? null
        : compared.filter((pin) => pin.commit !== verifier.find((item) => item.name === pin.name).checkout_commit).map((pin) => pin.name);
      try {
        const result = replayBundle(bundle, { depsDir, ...(runner ? { runner } : {}) });
        const status = replayStatus(result);
        entry = { run_id: runId, status, reason: result.ok ? null : result.reason ?? null, recorded_pins: recorded, pins_differ: pinsDiffer };
      } catch (error) {
        entry = { run_id: runId, status: "error", reason: error.message, recorded_pins: recorded, pins_differ: pinsDiffer };
      }
    }
    counts[entry.status] += 1;
    results.push(entry);
  }
  return {
    schema_version: "agent-action-stack.verify-batch/v1",
    verifier,
    results,
    counts,
    scanned: candidates.length,
    next_cursor,
  };
}

export function parseCasePageArgs(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--json") continue;
    const field = key === "--unreadable-stage" ? "unreadableStage" : key.slice(2);
    if (key === "--select") {
      (result.selected ??= []).push(args[++i]);
      continue;
    }
    if (key === "--failed-rule") {
      const id = args[++i];
      if (result.failedRule !== undefined || !id?.trim() || id.startsWith("--")) {
        throw new Error('Provide one failed rule ID.');
      }
      result.failedRule = id;
      continue;
    }
    if (key === "--policy-id") {
      if (result.policyId !== undefined) throw new Error('Repeated --policy-id option.');
      result.policyId = args[++i];
      assertPolicyId(result.policyId);
      continue;
    }
    if (key === "--same-action-as") {
      const id = args[++i];
      if (!isValidRunId(id) || id.length > 255 || result.sameActionAs) throw new Error('Choose one valid reference run ID.');
      result.sameActionAs = id;
      continue;
    }
    if (key === "--between-days") {
      if (result.betweenDays) throw new Error('Repeated --between-days option.');
      result.betweenDays = [args[++i], args[++i]];
      continue;
    }
    if (key === "--revision") {
      if (result.revision) throw new Error("Repeated --revision option.");
      result.revision = {component: args[++i], value: args[++i]};
      assertRevision(result.revision);
      continue;
    }
    if (!["--before", "--limit", "--pages", "--day", "--attention", "--domain", "--outcome", "--measure", "--sample", "--unreadable-stage", "--search"].includes(key) || i + 1 >= args.length || Object.hasOwn(result, field)) throw new Error("Usage: aas cases [--root output-dir] [--before run-id] [--limit 1..50] [--pages 1..10] [--select run-id ...] [--policy-id ID] [--failed-rule ID] [--domain refund|inventory|unknown] [--outcome settled|compensated|disputed|none] [--day YYYY-MM-DD|undated | --between-days start end] [--attention reason] [--revision component sha|missing|invalid|conflicting] [--measure name] [--sample counted|eligible|excluded] [--unreadable-stage any|decide|act|prove] [--same-action-as run-id] [--search text] [--json]");
    const value = args[++i];
    if (key === "--unreadable-stage") assertUnreadableStage(value);
    if (key === "--search" && value.startsWith("-")) throw new Error("Missing value for cases option: --search");
    if (key === '--domain' && !['refund','inventory','unknown'].includes(value)) throw new Error('Invalid domain filter.');
    if (key === '--outcome' && !['settled','compensated','disputed','none'].includes(value)) throw new Error('Invalid outcome filter.');
    if (key === '--search' && (!value.trim() || value.length > 200)) throw new Error('Search must contain 1 to 200 characters.');
    if (key === "--limit" && !/^[1-9][0-9]?$/.test(value)) throw new Error("Invalid history limit.");
    if (key === "--pages" && !/^(?:[1-9]|10)$/.test(value)) throw new Error("History requires 1 to 10 pages.");
    result[field] = key === "--limit" || key === "--pages" ? Number(value) : value;
  }
  if (result.selected) {
    if (['before', 'limit', 'pages'].some(key => Object.hasOwn(result, key))) {
      throw new Error('Cannot paginate an explicit selection.');
    }
    assertSelection(result.selected, null, 25, 1);
  }
  assertCaseFilters(result.day ?? null, result.betweenDays ?? null, result.attention ?? null);
  assertMeasureOptions(result.measure ?? null, result.sample ?? null);
  return result;
}

export function inspectCase(runId, options = {}) {
  return inspectBundle(exportRunBundle(runId, options));
}

/** Describe an already exported case without reading its files a second time. */
export function inspectBundle(bundle) {
  const report = bundle.report;
  const runId = report.run_id;
  const review = bundle.stages.prove?.result;
  const rail = bundle.stages.act?.rail_bundle;
  const failedRules = (Array.isArray(bundle.stages.decide?.rule_results) ? bundle.stages.decide.rule_results : []).filter(rule => rule?.passed === false);
  const policyFailures = { total: failedRules.length, omitted: Math.max(0, failedRules.length - 50), rules: failedRules.slice(0, 50).map(rule => Object.fromEntries(['rule_id','path','kind','reason_code'].map(key => [key, typeof rule[key] === 'string' ? rule[key].slice(0, 300) : null]))) };
  const computed = rail && typeof rail === 'object' ? 'sha256:' + createHash('sha256').update(JSON.stringify(rail)).digest('hex') : null;
  let readiness;
  if (!rail || typeof rail !== 'object' || Array.isArray(rail)) readiness = {state:'unavailable',reason:'No same-case rail bundle was saved.',next_step:'Inspect stage records. A skipped action or simulation-only case has no same-case evidence to verify.'};
  else if (review?.verdict !== 'recorded') readiness = {state:'unavailable',reason:'No recorded same-case review was saved.',next_step:'Inspect the prove stage diagnostic. Existing evidence cannot be repaired by rerunning verification.'};
  else if (computed !== review.evidenceDigest || typeof bundle.stages.act?.action_id !== 'string' || review.actionId !== bundle.stages.act.action_id) readiness = {state:'conflicting',reason:'Recorded review identity or digest differs from the saved action evidence.',next_step:'Preserve the case and compare it with the original handoff; do not treat it as verified.'};
  else readiness = {state:'ready',reason:'The saved action identity and evidence digest agree. Receipts remain unverified.',next_step:'Run aas verify '+runId+' with the correct --root and installed pinned components.'};
  return {
    verification_readiness: readiness,
    schema_version: 'agent-action-stack.case-review/v1', run_id: runId,
    created_at: bundle.manifest.created_at ?? null,
    stack_version: typeof bundle.manifest.stack_version === 'string' ? bundle.manifest.stack_version : null,
    domain: report.domain ?? null,
    requested_options: reviewOptions(report.requested_options),
    policy_failures: policyFailures,
    stages: ['decide','act','prove'].map(name => ({ name, status: bundle.manifest.stages[name]?.status ?? 'unknown', reason: bundle.manifest.stages[name]?.reason ?? null, code: bundle.manifest.stages[name]?.code ?? null, stderr: clipChildStderr(bundle.manifest.stages[name]?.stderr) || null, artifact_available: Object.hasOwn(bundle.stages,name) })),
    policy_id: report.stages?.decide?.policy_id ?? null,
    action_id: bundle.stages.act?.action_id ?? null, outcome: report.stages?.act?.outcome ?? null,
    review_verdict: review?.verdict ?? null,
    recorded_evidence_digest: review?.evidenceDigest ?? null, recomputed_evidence_digest: computed,
    digest_matches: computed && typeof review?.evidenceDigest === 'string' ? computed === review.evidenceDigest : null,
    component_provenance: (Array.isArray(report.component_provenance)?report.component_provenance:[]).map(entry=>({name:entry.name??null,commit:entry.commit??null})),
    limits: ['Receipt verification was not performed by this report.', 'A matching digest binds bytes only; it does not prove source truth.', 'Synthetic demo keys only; legal effect is not determined.'],
  };
}

export function markdownText(value) {
  const punctuation = new Set(['\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '.', '!', '|', '-']);
  return [...String(value ?? 'unavailable')].map(character => {
    if (character === '&') return '&amp;';
    if (character === '<') return '&lt;';
    if (character === '>') return '&gt;';
    if (character === '\r' || character === '\n') return ' ';
    // Persisted case labels are untrusted, including terminal and bidi controls.
    if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(character)) {
      return 'U+' + character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
    }
    return punctuation.has(character) ? '\\' + character : character;
  }).join('');
}

export function renderCaseMarkdown(review) {
  const lines = ['# Saved case review', '', 'Read-only summary of persisted synthetic evidence. This export performs no receipt verification.', '',
    '- Run ID: '+markdownText(review.run_id), '- Created: '+markdownText(review.created_at),
    '- Orchestrator version: '+markdownText(review.stack_version), '- Domain: '+markdownText(review.domain),
    '- Policy: '+markdownText(review.policy_id), '- Action: '+markdownText(review.action_id), '- Outcome: '+markdownText(review.outcome),
    '- Recorded review verdict: '+markdownText(review.review_verdict), '', '## Stage record', ''];
  const stageHeading = lines.splice(-2);
  lines.push('## Requested settings', '');
  for (const key of ['response','domain','fault','prove','dispute']) {
    const value = review.requested_options?.[key];
    lines.push('- '+key+': '+markdownText(typeof value === 'string' || typeof value === 'boolean' ? value : null));
  }
  // Present only for runs on the caller's own files; their content stays out of the review.
  for (const key of ['response_file', 'policy_file']) {
    const file = review.requested_options?.[key];
    if (!file || typeof file !== 'object') continue;
    lines.push('- '+key+': '+markdownText(typeof file.name === 'string' ? file.name : null)+'; '+markdownText(typeof file.digest === 'string' ? file.digest : null)+'; '+markdownText(Number.isInteger(file.bytes) ? file.bytes : null)+' bytes');
  }
  lines.push('', '## Policy failures', '');
  if (!review.policy_failures?.total) lines.push('No failed rule records are available; this alone does not prove a policy pass.');
  for (const rule of review.policy_failures?.rules ?? []) lines.push('- '+markdownText(rule.rule_id)+': '+markdownText(rule.path)+'; '+markdownText(rule.kind)+'; '+markdownText(rule.reason_code));
  if (review.policy_failures?.omitted) lines.push(review.policy_failures.omitted+' additional failures omitted; inspect the decide artifact for all records.');
  lines.push('', ...stageHeading);
  for(const stage of review.stages??[]) lines.push('- '+markdownText(stage.name)+': '+markdownText(stage.status)+'; artifact '+(stage.artifact_available?'present':'absent')+'; reason '+markdownText(stage.reason)+'; code '+markdownText(stage.code)+(stage.stderr?'; stderr '+markdownText(stage.stderr):''));
  lines.push('', '## Evidence binding', '', '- Recorded digest: '+markdownText(review.recorded_evidence_digest), '- Recomputed digest: '+markdownText(review.recomputed_evidence_digest), '- Digests match: '+markdownText(review.digest_matches), '', '## Component revisions', '');
  for(const entry of review.component_provenance??[]) lines.push('- '+markdownText(entry.name)+': '+markdownText(entry.commit));
  lines.push('', '## Verification next step', '', '- Readiness: '+markdownText(review.verification_readiness?.state), '- Reason: '+markdownText(review.verification_readiness?.reason), '- Next step: '+markdownText(review.verification_readiness?.next_step));
  lines.push('', '## Limits', '');
  for(const limit of review.limits??[]) lines.push('- '+markdownText(limit));
  return lines.join('\n')+'\n';
}

export function parseInspectArgs(args) {
  let runId=null, outputRoot=DEFAULT_PATHS.outputRoot, format=null, seenRoot=false, bundle=null;
  const selected = [];
  let requireReady = false;
  for(let index=0;index<args.length;index++) {
    const token=args[index];
    if (token === '--select') {
      const id = args[++index];
      if (!isValidRunId(id) || id.length > 200) throw new UsageError('Use --select with a saved run ID.');
      selected.push(id);
    } else if (token === '--require-ready') {
      if (requireReady) throw new UsageError('Use --require-ready only once.');
      requireReady = true;
    } else if(token==='--bundle') {
      const source=args[++index];
      if(bundle!==null || !source?.trim() || (source.startsWith('-') && source!=='-')) {
        throw new UsageError('Use --bundle with one file or - for stdin.');
      }
      bundle=source;
    } else if(token==='--root') {
      if (seenRoot || !args[index + 1]?.trim() || args[index + 1].startsWith("--")) throw new UsageError("inspect requires one output root path.");
      seenRoot=true;outputRoot=args[++index];
    } else if(token==='--json'||token==='--markdown') {
      if(format!==null) throw new UsageError('Choose one inspect output format.');
      format=token.slice(2);
    } else if(token.startsWith('-') || runId!==null || !isValidRunId(token) || token.length>200) {
      throw new UsageError('Usage: aas inspect <run-id> [--root output-dir] [--json|--markdown]');
    } else runId=token;
  }
  const options = {format: format ?? 'markdown', ...(requireReady ? {requireReady} : {})};
  if (selected.length) {
    if (runId !== null || bundle !== null) throw new UsageError('Use --select without a positional ID or --bundle.');
    assertSelection(selected, null, 25, 1);
    return {selected, outputRoot, ...options};
  }
  if(bundle!==null) {
    if(runId!==null || seenRoot) throw new UsageError('Use --bundle without a run ID or --root.');
    return {bundle, ...options};
  }
  if(runId===null) throw new UsageError('inspect requires a saved run ID.');
  return {runId, outputRoot, ...options};
}

export function renderComparisonMarkdown(result) {
  const lines=['# Saved case comparison','','- Classification: '+markdownText(result.classification),'- Left case: '+markdownText(result.left?.run_id),'- Right case: '+markdownText(result.right?.run_id),'','## Compared differences',''];
  if(!result.differences?.length) lines.push(result.classification==='not-comparable'?'Comparison unavailable.':'No compared field differs.');
  for(const difference of result.differences??[]) lines.push('- '+markdownText(difference.field)+': '+markdownText(JSON.stringify(difference.left))+' vs '+markdownText(JSON.stringify(difference.right)));
  if(result.errors?.length){lines.push('','## Unavailable evidence','');for(const error of result.errors) lines.push('- '+markdownText(error));}
  lines.push('','## Limits','','- Differences do not establish causation.','- Matching metadata does not prove matching evidence.','- No receipt verification, action execution, or remediation was performed.');
  return lines.join('\n')+'\n';
}
