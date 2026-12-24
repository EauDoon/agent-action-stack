#!/usr/bin/env node
/**
 * Agent Action Stack orchestrator.
 *
 * Flow:
 *   1. Decide with Constitutional Agent Testbench.
 *   2. On pass, act with Consequence Rail.
 *   3. On dispute, prove with MandateBound.
 *
 * Public dependencies only. Each invocation receives an isolated run bundle.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  constants, openSync, closeSync, fstatSync, readSync, lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync, linkSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  assertDependencyDirectory,
  assertFullStackNodeVersion,
  classifyDependency,
  inspectDependencyDirectory,
  isEntrypoint,
  loadComponentLock,
  MIN_FULL_STACK_NODE,
  readCheckoutCommit,
} from "../scripts/bootstrap.mjs";

/**
 * @typedef {object} ChildResult
 * @property {number} status
 * @property {string} stdout
 * @property {string} stderr
 * @property {Error} [error]
 *
 * @typedef {object} ComponentProvenance
 * @property {string} name
 * @property {string} repository
 * @property {string} commit
 * @property {string} [origin]
 * @property {boolean} [detached]
 * @property {boolean} [clean]
 * @property {string[]} [entrypoints]
 *
 * @typedef {"pending"|"passed"|"failed"|"skipped"|"error"} StageStatus
 *
 * @typedef {object} DecideStage
 * @property {StageStatus} status
 * @property {boolean} [passed]
 * @property {string|null} [policy_id]
 * @property {unknown} [rule_results]
 * @property {unknown} [error]
 * @property {string} [reason]
 * @property {string} [code]
 * @property {string} [stderr]
 *
 * @typedef {object} ActStage
 * @property {StageStatus} status
 * @property {string|null} [outcome]
 * @property {string|null} [state]
 * @property {string|null} [fault]
 * @property {string|null} [action_id]
 * @property {unknown} [assurance_mode]
 * @property {unknown} [bundle_verification]
 * @property {string} [reason]
 * @property {string} [code]
 * @property {string} [stderr]
 *
 * @typedef {object} ProveStage
 * @property {StageStatus} status
 * @property {string} [scenario]
 * @property {string} [triggered_by]
 * @property {boolean} [ok]
 * @property {string[]} [result_keys]
 * @property {string} [reason]
 * @property {string} [code]
 * @property {string} [stderr]
 *
 * @typedef {object} RunReport
 * @property {"agent-action-stack"} stack
 * @property {"pass"|"fail"} response
 * @property {string} flow
 * @property {string} run_id
 * @property {ComponentProvenance[]} component_provenance
 * @property {{decide: DecideStage, act: ActStage, prove: ProveStage}} stages
 *
 * @typedef {object} DemoResult
 * @property {RunReport} report
 * @property {object} manifest
 * @property {string} bundleDir
 * @property {number} exitCode
 * @property {boolean} asJson
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_PATHS = Object.freeze({
  root,
  deps: join(root, "deps"),
  fixtures: join(root, "fixtures"),
  outputRoot: join(root, ".out"),
  lock: join(root, "stack-lock.json"),
});

let cachedStackVersion;

/**
 * The orchestrator version, read from this package's package.json, which is
 * the single source of truth for it. Read lazily and cached: the integration
 * proof's offline replay copies bin/aas.mjs without package.json, so an
 * import-time read would break every command there. Returns null when the
 * file is missing, unreadable, or not this package's manifest.
 *
 * @returns {string|null}
 */
export function stackVersion() {
  if (cachedStackVersion === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(join(DEFAULT_PATHS.root, "package.json"), "utf8"));
      cachedStackVersion = pkg?.name === "agent-action-stack" && typeof pkg.version === "string" && pkg.version !== ""
        ? pkg.version
        : null;
    } catch {
      cachedStackVersion = null;
    }
  }
  return cachedStackVersion;
}

const STAGE_NAMES = ["decide", "act", "prove"];
const DEMO_FLAG_OPTIONS = new Set(["--dispute", "--json", "--require-pass"]);
const DEMO_VALUE_OPTIONS = new Set(["--response", "--response-file", "--policy-file", "--fault", "--prove", "--domain"]);
const DEMO_DOMAINS = new Set(["refund", "inventory"]);
const PROVE_MODES = new Set(["simulate", "rail"]);
const STDERR_LIMIT = 800;
/** Child stdout is capped so a runaway tool cannot inflate the run bundle. */
export const CHILD_JSON_LIMIT = 1024 * 1024;
/** Fail closed if a decide/act/prove child hangs. Override with AAS_CHILD_TIMEOUT_MS. */
export const DEFAULT_CHILD_TIMEOUT_MS = 30_000;
export const CHILD_TIMEOUT_MAX_MS = 600_000;
/** Loopback port for `aas-gui`. Override with AAS_GUI_PORT. */
export const DEFAULT_GUI_PORT = 8787;
/**
 * The testbench's own input ceiling (MAX_JSON_INPUT_BYTES), not
 * CHILD_JSON_LIMIT: a larger response file would pass a stack check and then
 * fail inside decide.
 */
export const RESPONSE_FILE_LIMIT = 1_000_000;
const BYTE_ORDER_MARKS = [[0xef, 0xbb, 0xbf], [0xff, 0xfe], [0xfe, 0xff]];
/**
 * Every synthetic fault the pinned Consequence Rail demo accepts, per domain,
 * in the rail's own order (`crctl demo list --json`). The integration
 * compatibility test pins these lists to the rail catalog, and a unit test pins
 * the GUI's embedded copy to this one.
 */
export const DEMO_FAULTS_BY_DOMAIN = Object.freeze({
  refund: Object.freeze([
    "none",
    "duplicate",
    "lost-response-after-commit",
    "lost-response-before-commit",
    "stale-evidence",
    "remedy-failure",
    "remedy-lost-response-after-commit",
    "remedy-lost-response-before-commit",
    "post-remedy-stale-evidence",
    "post-remedy-false-evidence",
    "permit-replay",
    "action-mutation",
    "tampered-bundle",
  ]),
  inventory: Object.freeze([
    "none",
    "duplicate",
    "remedy-failure",
    "remedy-lost-response-before-commit",
    "remedy-lost-response-after-commit",
    "post-remedy-stale-evidence",
    "post-remedy-false-evidence",
    "lost-response-before-commit",
    "lost-response-after-commit",
    "stale-evidence",
  ]),
});
/**
 * Faults whose rail run ends without a settlement receipt (outcome null). The
 * rail cannot export a bundle for them, so same-case review has no evidence.
 */
export const NO_RECEIPT_FAULTS = Object.freeze({
  refund: Object.freeze(["lost-response-before-commit", "action-mutation"]),
  inventory: Object.freeze(["lost-response-before-commit"]),
});
const PROVE_SCENARIOS = new Set([
  "principal",
  "operator",
  "model_vendor",
  "unresolved",
  "expiry",
  "replay",
  "tamper",
  "conflict",
  "appeal",
]);
/** The two components replay runs, and the entrypoint each needs. */
export const VERIFIER_ENTRYPOINTS = Object.freeze([
  Object.freeze(["consequence-rail", "cmd/crctl.js"]),
  Object.freeze(["mandatebound", "dist/cli.js"]),
]);
/** Minimum Python required by the locked Constitutional Agent Testbench. */
export const MIN_PYTHON = Object.freeze([3, 11]);
const PYTHON_VERSION_PROBE = "import sys; print(\"%d.%d\" % (sys.version_info[0], sys.version_info[1]))";
export const DIAGNOSTIC = Object.freeze({
  CHILD_SPAWN: "AAS_CHILD_SPAWN",
  CHILD_EXIT: "AAS_CHILD_EXIT",
  CHILD_JSON: "AAS_CHILD_JSON",
  CHILD_TIMEOUT: "AAS_CHILD_TIMEOUT",
});

/**
 * Parse an optional integer environment value.
 * Unset or blank values use `fallback`. Other non-integers fail closed.
 *
 * @param {string} name
 * @param {string|undefined} raw
 * @param {{fallback: number, min: number, max: number}} bounds
 * @returns {number}
 */
export function parseEnvInteger(name, raw, { fallback, min, max }) {
  if (raw === undefined) return fallback;
  const trimmed = String(raw).trim();
  if (trimmed === "") return fallback;
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function resolveChildTimeoutMs(env = process.env) {
  return parseEnvInteger("AAS_CHILD_TIMEOUT_MS", env.AAS_CHILD_TIMEOUT_MS, {
    fallback: DEFAULT_CHILD_TIMEOUT_MS,
    min: 1,
    max: CHILD_TIMEOUT_MAX_MS,
  });
}

export function resolveGuiPort(env = process.env) {
  return parseEnvInteger("AAS_GUI_PORT", env.AAS_GUI_PORT, {
    fallback: DEFAULT_GUI_PORT,
    min: 1,
    max: 65535,
  });
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

function has(args, name) {
  return args.includes(name);
}

function option(args, name, fallback = null) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? fallback : fallback;
}

function isHelpFlag(value) {
  return value === "--help" || value === "-h";
}

function isHelpToken(value) {
  return value === "help" || isHelpFlag(value);
}

function demoRequestsHelp(args) {
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (isHelpFlag(name)) return true;
    if (DEMO_VALUE_OPTIONS.has(name)) index += 1;
  }
  return false;
}

function validateDemoArgs(args) {
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (!DEMO_FLAG_OPTIONS.has(name) && !DEMO_VALUE_OPTIONS.has(name)) {
      if (typeof name === "string" && name.startsWith("-")) {
        throw new UsageError(`Unsupported demo option: ${name}`);
      }
      throw new UsageError(`Unexpected argument: ${name}`);
    }
    if (seen.has(name)) throw new UsageError(`Duplicate demo option: ${name}`);
    seen.add(name);
    if (DEMO_VALUE_OPTIONS.has(name)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) throw new UsageError(`Missing value for demo option: ${name}`);
      if (value.trim() === "") throw new UsageError(`Empty value for demo option: ${name}`);
      index += 1;
    }
  }
}

function helpFaultList(domain) {
  const faults = DEMO_FAULTS_BY_DOMAIN[domain];
  const lines = [];
  let line = `  ${domain}:`;
  faults.forEach((fault, index) => {
    const token = index < faults.length - 1 ? `${fault},` : fault;
    if (line.trim() !== "" && line.length + 1 + token.length > 78) {
      lines.push(line);
      line = "   ";
    }
    line += ` ${token}`;
  });
  lines.push(line);
  return lines.join("\n");
}

export function helpText() {
  return `Agent Action Stack

Usage:
  aas demo [--response pass|fail] [--response-file <path>] [--policy-file <path>] [--require-pass] [--fault <name>] [--dispute] [--prove simulate|rail] [--domain refund|inventory] [--json]
  aas export <run-id> [--root output-dir] [--out <path>] [--overwrite] [--json]
  aas export --latest [--root output-dir] [--out <path>] [--overwrite] [--json]
  aas replay <bundle-file|-> [--json]
  aas latest [--root output-dir] [--json]
  aas verify <run-id> [--root output-dir] [--json]
  aas verify --all [--root output-dir] [--before run-id] [--limit 1..50] [--pages 1..10] [--require-verified] [--json]
  aas verify --select run-id [--select run-id ...] [--root output-dir] [--require-verified] [--json]
  aas inspect <run-id> [--root output-dir] [--require-ready] [--json|--markdown]
  aas inspect --select run-id [--select run-id ...] [--root output-dir] [--require-ready] [--json|--markdown]
  aas inspect --bundle <file|-> [--require-ready] [--json|--markdown]
  aas runs [--root output-dir] [--limit 1..50] [--before run-id] [--json]
  aas insights [--root output-dir] [--select run-id ...] [--rate-policy ID] [--max-increase measure points] [--min-sample N] [--before run-id] [--limit 1..50] [--pages 1..10] [--compare-days earlier later | --compare-periods start end start end] [--rate-revision component sha] [--max-rate measure percent [--rate-domain refund|inventory|unknown]] [--action-outcomes] [--failed-rules] [--require-consistent-actions] [--by-domain] [--by-revision component] [--require-readable] [--json]
  aas desk help
  aas cases [--root output-dir] [--before run-id] [--limit 1..50] [--pages 1..10] [--select run-id ...] [--policy-id ID] [--failed-rule ID] [--domain refund|inventory|unknown] [--outcome settled|compensated|disputed|none] [--day YYYY-MM-DD|undated | --between-days start end] [--attention reason] [--revision component sha|missing|invalid|conflicting] [--measure name] [--sample counted|eligible|excluded] [--unreadable-stage any|decide|act|prove] [--same-action-as run-id] [--search text] [--json]
  aas compare --bundles <left-file> <right-file> [--require-identical | --require-same field] [--require-present field] [--json|--markdown]
  aas compare <run-id> <run-id> [--require-identical | --require-same field] [--require-present field] [--root output-dir] [--against-root output-dir] [--json|--markdown]
  aas compare --pair-page 1..25 [--before run-id] --against-root output-dir [--root output-dir] [--require-identical | --allow-change field] [--json|--markdown]
  aas compare --pair <run-id> [--pair <run-id> ...] --against-root output-dir [--root output-dir] [--require-identical | --require-same field] [--require-present field] [--json|--markdown]
  aas compare <reference> --against run-id [--against run-id ...] [--require-identical | --require-same field] [--require-present field] [--root output-dir] [--against-root output-dir] [--json|--markdown]
  aas prune --keep <n> [--root output-dir] [--dry-run] [--json]
  aas doctor [--for demo|replay] [--json]
  aas --version [--json]
  aas help [command | --all]

Commands:
  demo    Run decide, act, and prove and persist one run bundle
  export  Print one run bundle as portable JSON (or write it with --out)
  replay  Re-verify an exported bundle offline without rerunning the action
  verify  Re-verify one saved case, or up to ten pages with --all, without
          exporting or rerunning actions
  inspect Read a saved case as Markdown or JSON without verifying receipts
  latest  Print the latest complete saved run identity
  runs    List persisted runs newest-first
  insights Summarize a bounded window of saved cases, including cross-page repeats
  cases   List bounded case summaries (outcome, policy, review, digest)
  compare Compare two cases and classify identical, different, or not comparable
  prune   Remove oldest runs beyond --keep (latest stays; --dry-run previews)
  doctor  Report, read-only, whether this checkout can run demo or replay,
          with a remedy for each blocker
  version Print the orchestrator version (also --version)
  help    Show an overview, one command, or everything with --all

Options:
  --response pass|fail     Policy fixture to evaluate (default: pass)
  --response-file <path>   Gate your own response JSON at decide instead of a
                           fixture (not with --response): one JSON object, UTF-8
                           without a byte order mark, at most 1,000,000 bytes.
                           Gates orchestration only; act still runs the rail's
                           fixed synthetic proposal. The case records its
                           basename, sha256 digest, and size, not its content
  --policy-file <path>     Evaluate against your own testbench policy JSON instead
                           of the domain's demo policy, under the same input rules.
                           Same record: basename, digest, and size only
  --require-pass           demo: exit 1 unless the policy passed, for scripts and CI.
                           The saved case still records the run's own exit code
  --fault <name>           Rail demo fault for the selected domain (default: none;
                           see Faults below)
  --dispute                Force MandateBound prove after a settled act
  --prove simulate|rail    Prove path: canned operator simulation (default)
                           or review of the same-case rail bundle
  --domain refund|inventory  Synthetic action domain (default: refund)
  --root output-dir        Saved-case storage for latest, verify, inspect, runs, cases,
                           insights, compare, export, and prune (default: .out)
  --bundle <file|->        inspect: read a complete export from a file or pipe
  --bundles <left> <right> compare: compare two exported JSON files without a store
  --latest                 export: use the saved latest pointer instead of typing a run id
  --out <path>             Write an export to this file (refuses to replace; see --overwrite)
  --overwrite              Allow --out to replace an existing file
  --by-revision component  insights: group rates by the recorded revision of
                           constitutional-agent-testbench, consequence-rail or mandatebound
  --revision component pin cases: full commit, missing, invalid or conflicting
  --same-action-as run-id  Cases with the exact action ID of a saved reference
  --action-outcomes        Review divergent or missing outcomes for repeated action IDs
  --compare-days DATE DATE Compare insights rates for earlier and later UTC dates
  --compare-periods A B C D Compare pooled rates over inclusive UTC periods A to B and C to D
  --rate-policy ID         Limit rate decisions to the exact recorded policy ID
  --rate-revision NAME SHA Limit rate decisions to cases with this exact component revision
  --max-increase NAME PTS  Cap each measured rate increase across two UTC periods
  --min-sample N           Require N eligible cases per measured sample (1..500)
  --max-rate MEASURE PCT   Limit one measure, repeat for distinct measures (later day if comparing)
  --rate-domain DOMAIN     Apply the rate limit to one domain in the same window or later day
  --by-domain              insights: show rates and requested day comparisons per domain
  --require-consistent-actions
                           Require readable cases with action IDs and one known outcome per ID
  --require-readable       insights: fail on empty, unreadable or damaged pages
  --pages 1..10            Combine pages for cases, insights or verify --all (default: 1)
  --select run-id          List, summarize, inspect or verify 1 to 50 distinct cases in order
  --require-ready          inspect: exit 1 unless all cases are ready for verification
  --policy-id ID           Match the exact recorded policy ID in cases
  --failed-rule ID         Find cases that failed this exact recorded rule
  --failed-rules           Rank failed rules within policies in insights
  --require-verified       Fail an empty batch or any case without verified proof
  --all                    verify: re-verify saved cases newest first and
                           name the verifier revisions (exit 1 on a conflicting,
                           unsupported, unreadable, or failed case; unavailable
                           cases are reported only)
  --before run-id          Start a runs, cases or verify --all page older than this run id
  --limit 1..50            Page size for runs, cases and verify --all (default page: 25)
  --outcome settled|compensated|disputed|none
                           Filter a cases page by saved act outcome
  --day YYYY-MM-DD|undated Filter cases by the UTC day used in insights
  --between-days start end Filter cases by inclusive UTC dates (YYYY-MM-DD)
  --attention reason       any, disputed, unknown-exit-code, nonzero-exit or
                           unreadable-stage-artifact from the insights report
  --measure name           Cases behind an insights measure (policy_stop,
                           nonzero_exit or compensation_among_recorded_outcomes)
  --sample counted|eligible|excluded
                           Show numerator (default), denominator or excluded cases
  --unreadable-stage any|decide|act|prove
                           Show cases with an unreadable saved stage file
  --search text            Filter a cases page by case metadata (1 to 200 characters)
  --keep <n>               prune: keep the n newest runs, plus the latest pointer's run
  --dry-run                prune: report what would be removed without deleting
  --for demo|replay        doctor: the workflow to check (default: demo)
  --allow-change field     Fail on any unlisted difference (repeatable, all comparison modes)
  --pair-page 1..25        Compare a page of IDs from both stores, including one-sided entries
  --pair run-id            Match each selected ID to itself in a second store (up to 25)
  --against run-id         Compare up to 25 distinct saved cases with one reference
  --against-root PATH      Read comparison targets from a second saved store
  --require-present field  Fail on missing scalar metadata on either side (repeatable)
  --require-identical      Fail if any compared field or recorded component differs
  --require-same field     Fail on a changed comparison field, e.g. exit_code (repeatable)
  --markdown               Print the readable Markdown form (compare, inspect)
  --json                   Print machine-readable JSON
  --version                Print the orchestrator version
  -h, --help               Show the overview, or a command's own help after its name

Flow:
  decide -> constitutional-agent-testbench evaluate
  on pass -> consequence-rail demo <domain>
  on dispute -> mandatebound simulate --scenario operator
  on dispute --prove rail -> rail bundle verify + mandatebound review

Faults (--fault, per --domain; any outcome other than settled goes to prove):
${helpFaultList("refund")}
${helpFaultList("inventory")}
  No settlement receipt, so --prove rail is refused (use --prove simulate):
    refund: ${NO_RECEIPT_FAULTS.refund.join(", ")}
    inventory: ${NO_RECEIPT_FAULTS.inventory.join(", ")}
  permit-replay, action-mutation, and tampered-bundle also print the rail's own
  rejection or tamper code as act_rejection or act_tamper.

First-time setup:
  npm run bootstrap
  aas doctor               (aas doctor --for replay on an offline replay machine)

Requires Node.js 22.12+ and Python 3.11+.

Missing child tools fail closed with a bootstrap hint. Each run is written to
.out/runs/<run-id>. The .out/latest.json pointer identifies the most recent
complete bundle.

Environment:
  AAS_CHILD_TIMEOUT_MS  Child process timeout in milliseconds (default: 30000)
  AAS_GUI_PORT          Loopback port for the local GUI (default: 8787)
  AAS_PYTHON            Interpreter for the decide stage (default: first Python 3.11+ found)

Exit codes:
  0  completed run (including fail-closed policy denial)
  1  stage or environment error, or a denial under --require-pass
  2  usage error
`;
}

/** The named section of the full reference, without its heading. */
function helpSection(heading) {
  const text = helpText();
  const start = text.indexOf(`\n${heading}`);
  const body = text.slice(text.indexOf("\n", start + 1) + 1);
  const end = body.search(/^\S/m);
  return (end < 0 ? body : body.slice(0, end)).trimEnd();
}

/** Commands named by the reference, in its order. */
export function helpCommands() {
  return [...helpSection("Commands:").matchAll(/^ {2}([a-z]+) +\S/gm)].map(([, name]) => name);
}

/** What `aas` and `aas help` print: where to start, then every command in one line. */
export function overviewText() {
  return `Agent Action Stack: check an agent's response against a policy, run a synthetic
action, and keep evidence a reviewer can replay.

Start here:
  aas doctor                     Check that this checkout is ready
  aas demo                       Run the passing example
  aas demo --response fail       See the policy stop an action
  aas demo --response-file response.json --policy-file policy.json --require-pass
                                 Test your own response against your own policy

Commands:
${helpSection("Commands:")}

Run \`aas help <command>\` for one command, or \`aas help --all\` for the full reference.
For a browser interface, run \`npm run gui\` from the checkout.
`;
}

/** Break a long usage line between its bracketed groups. */
function wrapUsage(line, width = 78) {
  const lines = [];
  let current = "";
  // Keep each bracketed group whole, including the one group that nests another.
  for (const token of line.trim().match(/\[(?:[^[\]]|\[[^\]]*\])*\]|\S+/g)) {
    if (current && current.length + 1 + token.length + 2 > width) {
      lines.push(current);
      current = `    ${token}`;
    } else current = current ? `${current} ${token}` : token;
  }
  return [...lines, current].map((part) => `  ${part}`).join("\n");
}

/**
 * Help for one command, cut from the full reference so the two cannot drift:
 * its usage lines, its description, and each option its usage names.
 */
export function commandHelp(command) {
  const usage = helpSection("Usage:").split("\n")
    .filter((line) => line.startsWith(`  aas ${command === "version" ? "--version" : command}`));
  const describe = helpSection("Commands:").split(/\n(?= {2}\S)/).find((entry) => entry.trim().startsWith(`${command} `));
  const flags = new Set(usage.join(" ").match(/--[a-z][a-z-]*/g) ?? []);
  // Entries that name another command first ("doctor: ...") describe only that command's use.
  const options = helpSection("Options:").split(/\n(?= {2}-)/)
    .filter((entry) => flags.has(entry.trim().split(/[\s,]/)[0]))
    .filter((entry) => {
      const owner = entry.match(/^ {2}--\S+(?: \S+)*? {2,}([a-z]+): /)?.[1];
      return owner === undefined || owner === command || !helpCommands().includes(owner);
    });
  const parts = [
    describe.trim().replace(/^\S+ +/, "").replace(/\s+/g, " "),
    `Usage:\n${usage.map((line) => wrapUsage(line)).join("\n")}`,
  ];
  if (options.length > 0) parts.push(`Options:\n${options.join("\n")}`);
  if (command === "demo") parts.push(`Faults (--fault, per --domain; any outcome other than settled goes to prove):\n${helpSection("Faults (")}`);
  return `${parts.join("\n\n")}\n`;
}

/** The closest command to a mistyped one, or null when nothing is near. */
export function suggestCommand(input) {
  const distance = (left, right) => {
    let row = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let i = 1; i <= left.length; i += 1) {
      const next = [i];
      for (let j = 1; j <= right.length; j += 1) {
        next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
      }
      row = next;
    }
    return row[right.length];
  };
  if (typeof input !== "string" || input.length > 20) return null;
  const [best] = [...helpCommands(), "desk"]
    .map((name) => ({ name, away: distance(input.toLowerCase(), name) }))
    .sort((left, right) => left.away - right.away);
  return best.away <= Math.max(1, Math.floor(best.name.length / 3)) ? best.name : null;
}

function missingChildTool(label) {
  return new Error(`Missing ${label}. Run: npm run bootstrap`);
}

/** @returns {ChildResult} */
export function runCapture(command, args, opts = {}) {
  const {
    timeout = resolveChildTimeoutMs(),
    // These three are safety limits. Spreading `opts` after them used to let a
    // caller turn the shell on or raise the stdout cap.
    shell: _shell,
    maxBuffer: _maxBuffer,
    encoding: _encoding,
    ...rest
  } = opts;
  const result = spawnSync(command, args, {
    ...rest,
    encoding: "utf8",
    shell: false,
    maxBuffer: CHILD_JSON_LIMIT,
    timeout,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

/** Keep the trailing `limit` characters after stripping ANSI/control chars. */
export function clipChildStderr(stderr, limit = STDERR_LIMIT) {
  if (typeof stderr !== "string" || stderr.length === 0) return "";
  const cleaned = stderr
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  const trimmed = cleaned.trim();
  if (!trimmed) return "";
  return trimmed.length <= limit ? trimmed : trimmed.slice(trimmed.length - limit);
}

function attachChildDiagnostics(error, { stage, code, stderr }) {
  error.stage = stage;
  error.code = code;
  error.stderr = clipChildStderr(stderr);
  return error;
}

/**
 * "CODE: message" from a component's own JSON error, or null when stderr is
 * anything else. Clipping the raw JSON from the front cut its error code off.
 */
function componentErrorText(stderr) {
  if (typeof stderr !== "string" || stderr.length > CHILD_JSON_LIMIT) return null;
  let error;
  try { error = JSON.parse(stderr)?.error; } catch { return null; }
  if (typeof error?.message !== "string" || typeof error.code !== "string") return null;
  return clipChildStderr(`${error.code}: ${error.message}`.replace(/\s+/g, " ").slice(0, 400), 400);
}

function childProcessError(label, result) {
  const timedOut = result.error?.code === "ETIMEDOUT";
  const spawn = Boolean(result.error);
  const code = timedOut
    ? DIAGNOSTIC.CHILD_TIMEOUT
    : spawn
      ? DIAGNOSTIC.CHILD_SPAWN
      : DIAGNOSTIC.CHILD_EXIT;
  const base = timedOut
    ? `${label} child process timed out`
    : spawn
      ? `${label} child process error (${result.error.code ?? "spawn-error"})`
      : `${label} child process exited with status ${result.status}`;
  const detail = componentErrorText(result.stderr) ?? clipChildStderr(result.stderr, 200).replace(/\s+/g, " ");
  const error = new Error(detail ? `${base}: ${detail}` : base);
  return attachChildDiagnostics(error, { stage: label, code, stderr: result.stderr });
}

function failedStderr(result) {
  const stderr = clipChildStderr(result?.stderr);
  return stderr ? { stderr } : {};
}

function stageErrorFields(error) {
  const stderr = clipChildStderr(error.stderr);
  return {
    reason: error.message,
    ...(error.code ? { code: error.code } : {}),
    ...(stderr ? { stderr } : {}),
  };
}

/**
 * Parse the last complete JSON value from mixed child stdout.
 *
 * @param {string} text
 * @param {string} label Stage name used in error messages.
 * @param {number} [limit]
 * @returns {unknown}
 */
export function parseJsonOutput(text, label, limit = CHILD_JSON_LIMIT) {
  if (typeof text !== "string") {
    throw new Error(`${label} produced empty output.`);
  }
  if (text.length > limit) {
    throw new Error(`${label} JSON output exceeds ${limit} characters.`);
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(`${label} produced empty output.`);
  }
  let parseError;
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    parseError = error;
  }
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (let end = lines.length; end > 0; end -= 1) {
    if (!/[}\]]$/.test(lines[end - 1].trim())) continue;
    for (let start = 0; start < end; start += 1) {
      if (!/^[\[{]/.test(lines[start].trim())) continue;
      try {
        return JSON.parse(lines.slice(start, end).join("\n"));
      } catch {
        // Keep looking for the last complete JSON range.
      }
    }
  }
  throw new Error(`${label} did not return JSON: ${parseError.message}`);
}

function booleanField(payload, field, label) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || typeof payload[field] !== "boolean") {
    throw new Error(`${label} did not return a boolean ${field} field`);
  }
  return payload[field];
}

function jsonType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function optionalField(payload, field, allowed, label) {
  if (payload[field] === undefined) return;
  if (!allowed.includes(jsonType(payload[field]))) {
    throw new Error(`${label} did not return a valid ${field} field`);
  }
}

function parseStageJson(label, result) {
  try {
    return parseJsonOutput(result.stdout, label);
  } catch (error) {
    if (result.status !== 0) throw childProcessError(label, result);
    throw attachChildDiagnostics(error, {
      stage: label,
      code: DIAGNOSTIC.CHILD_JSON,
      stderr: result.stderr,
    });
  }
}

/**
 * Interpreters to try for the decide stage, most specific first.
 * `AAS_PYTHON` overrides selection with an explicit interpreter.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {Array<[string, string[]]>}
 */
export function pythonCandidates(env = process.env) {
  const override = typeof env.AAS_PYTHON === "string" ? env.AAS_PYTHON.trim() : "";
  const overrideEntry = override === "" ? [] : [[override, []]];
  if (process.platform === "win32") {
    return [
      ...overrideEntry,
      ["py", ["-3"]],
      ["py", ["-3.14"]],
      ["py", ["-3.13"]],
      ["py", ["-3.12"]],
      ["py", ["-3.11"]],
      ["python", []],
      ["python3", []],
    ];
  }
  return [
    ...overrideEntry,
    ["python3", []],
    ["python3.14", []],
    ["python3.13", []],
    ["python3.12", []],
    ["python3.11", []],
    ["python", []],
  ];
}

/**
 * @param {string} stdout
 * @returns {[number, number]|null}
 */
export function parsePythonVersion(stdout) {
  if (typeof stdout !== "string") return null;
  const match = /^(\d{1,3})\.(\d{1,3})$/u.exec(stdout.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

/**
 * Pick an interpreter that satisfies the locked testbench's `requires-python`.
 *
 * Returns null when no interpreter could be read, so the existing decide
 * error path still reports a missing Python. Throws an actionable error when
 * interpreters exist but every one is too old.
 *
 * @returns {{bin: string, prefix: string[], version: [number, number]}|null}
 */
export function selectPython({ runner = runCapture, env = process.env, candidates = pythonCandidates(env) } = {}) {
  const minimum = MIN_PYTHON.join(".");
  const override = typeof env.AAS_PYTHON === "string" ? env.AAS_PYTHON.trim() : "";
  if (override !== "") {
    const probe = runner(override, ["-c", PYTHON_VERSION_PROBE], { env: { ...env, PYTHONUTF8: "1" } });
    const version = probe.error || probe.status !== 0 ? null : parsePythonVersion(probe.stdout);
    if (version === null) {
      throw new Error(
        `AAS_PYTHON (${override}) did not report a usable Python version. Set AAS_PYTHON to a working Python ${minimum}+ interpreter.`,
      );
    }
    if (version[0] < MIN_PYTHON[0] || (version[0] === MIN_PYTHON[0] && version[1] < MIN_PYTHON[1])) {
      throw new Error(
        `AAS_PYTHON (${override}) is Python ${version[0]}.${version[1]} but the decide stage requires Python ${minimum}+.`,
      );
    }
    return { bin: override, prefix: [], version };
  }
  const tooOld = [];
  let readable = false;
  for (const [bin, prefix] of candidates) {
    const probe = runner(bin, [...prefix, "-c", PYTHON_VERSION_PROBE], {
      env: { ...env, PYTHONUTF8: "1" },
    });
    if (probe.error || probe.status !== 0) continue;
    const version = parsePythonVersion(probe.stdout);
    if (version === null) continue;
    readable = true;
    if (version[0] > MIN_PYTHON[0] || (version[0] === MIN_PYTHON[0] && version[1] >= MIN_PYTHON[1])) {
      return { bin, prefix, version };
    }
    tooOld.push(`${bin} is Python ${version[0]}.${version[1]}`);
  }
  if (!readable) return null;
  throw new Error(
    `decide stage requires Python ${minimum}+ (constitutional-agent-testbench declares requires-python >= ${minimum}); found ${tooOld.join(", ")}. Install Python ${minimum}+ or set AAS_PYTHON to its interpreter.`,
  );
}

/** @returns {ComponentProvenance[]} */
export function resolveComponentProvenance(
  depsDir = DEFAULT_PATHS.deps,
  lockPath = DEFAULT_PATHS.lock,
) {
  assertDependencyDirectory(depsDir);
  const components = loadComponentLock(lockPath);
  return components.map((component) => {
    const target = join(depsDir, component.name);
    const state = inspectDependencyDirectory(target, {
      ...component,
      expected_entrypoints: [
        ...component.expected_entrypoints,
        ...(component.post_build_entrypoints ?? []),
      ],
    });
    if (!state.exists) {
      throw new Error(`Missing deps/${component.name}. Run: npm run bootstrap`);
    }
    return {
      name: component.name,
      repository: component.repository,
      commit: state.commit,
      origin: state.origin,
      detached: state.detached,
      clean: state.clean,
      entrypoints: state.entrypoints,
    };
  });
}

/**
 * Evaluate a response against the domain's demo policy, or the caller's own.
 *
 * @returns {{ok: boolean, raw: object, status: number}}
 */
export function runDecide(
  responsePath,
  {
    depsDir = DEFAULT_PATHS.deps,
    fixturesDir = DEFAULT_PATHS.fixtures,
    runner = runCapture,
    python = null,
    domain = "refund",
    policyPath = join(fixturesDir, domain === "inventory" ? "inventory.policy.json" : "policy.json"),
  } = {},
) {
  if (!DEMO_DOMAINS.has(domain)) {
    throw new Error("decide domain must be refund or inventory");
  }
  const pythonPath = join(depsDir, "constitutional-agent-testbench", "src");
  const decideCli = join(pythonPath, "constitutional_agent_testbench", "cli.py");
  if (runner === runCapture && !existsSync(decideCli)) {
    throw missingChildTool("decide CLI (deps/constitutional-agent-testbench/src/constitutional_agent_testbench/cli.py)");
  }
  const env = { ...process.env, PYTHONPATH: pythonPath, PYTHONUTF8: "1" };
  let lastError = null;
  const candidates = python === null ? pythonCandidates() : [[python.bin, python.prefix]];
  for (const [bin, prefix] of candidates) {
    const result = runner(
      bin,
      [...prefix, "-m", "constitutional_agent_testbench.cli", "evaluate", policyPath, responsePath],
      { env },
    );
    if (result.error) {
      if (result.error.code === "ETIMEDOUT") throw childProcessError("decide", result);
      lastError = result.error;
      continue;
    }
    const evaluation = parseStageJson("decide", result);
    if (result.status !== 0) {
      return { ok: false, raw: evaluation, status: result.status, ...failedStderr(result) };
    }
    try {
      const ok = booleanField(evaluation, "passed", "decide");
      optionalField(evaluation, "policy_id", ["string"], "decide");
      optionalField(evaluation, "rule_results", ["array"], "decide");
      return { ok, raw: evaluation, status: 0, ...(ok ? {} : failedStderr(result)) };
    } catch (error) {
      throw attachChildDiagnostics(error, {
        stage: "decide",
        code: DIAGNOSTIC.CHILD_JSON,
        stderr: result.stderr,
      });
    }
  }
  const missing = new Error(`Python not found for decide stage${lastError ? ` (${lastError.code ?? "spawn-error"})` : ""}`);
  throw attachChildDiagnostics(missing, {
    stage: "decide",
    code: DIAGNOSTIC.CHILD_SPAWN,
    stderr: lastError?.message,
  });
}

/**
 * Execute the locked Consequence Rail refund demo.
 *
 * @param {string} fault Demo fault name, or "none".
 * @returns {{ok: true, raw: object, status: number}}
 */
export function runAct(
  fault,
  {
    depsDir = DEFAULT_PATHS.deps,
    runner = runCapture,
    persistRailBundle = false,
    domain = "refund",
  } = {},
) {
  if (!DEMO_DOMAINS.has(domain)) {
    throw new Error("act domain must be refund or inventory");
  }
  const crctl = join(depsDir, "consequence-rail", "cmd", "crctl.js");
  if (runner === runCapture && !existsSync(crctl)) {
    throw missingChildTool("act CLI (deps/consequence-rail/cmd/crctl.js)");
  }
  const args = ["demo", domain, "--json"];
  if (fault && fault !== "none") args.push("--fault", fault);
  const railDir = join(depsDir, "consequence-rail");
  let scratch = null;
  let bundlePath = null;
  if (persistRailBundle) {
    scratch = mkdtempSync(join(tmpdir(), "aas-act-"));
    bundlePath = join(scratch, "rail-bundle.json");
    args.push("--out", bundlePath);
  }
  // The runner call belongs inside the try so a runner that throws cannot
  // strand the scratch directory; runProveRail already has this shape.
  try {
    const result = runner(process.execPath, [crctl, ...args], {
      cwd: railDir,
    });
    if (result.error) throw childProcessError("act", result);
    const payload = parseStageJson("act", result);
    if (result.status !== 0) {
      // A nonzero exit with parseable JSON is an unsuccessful act (the CLI
      // surfaces structured errors as JSON on stdout), not a child-process
      // error. Mirror runProve so persistRunBundle and printHuman see the
      // structured failure and the GUI can render the stage artifact.
      return { ok: false, raw: payload, status: result.status, ...failedStderr(result) };
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || ![null, "settled", "compensated", "disputed"].includes(payload.outcome)) {
      throw attachChildDiagnostics(new Error("act did not return a valid outcome"), {
        stage: "act",
        code: DIAGNOSTIC.CHILD_JSON,
        stderr: result.stderr,
      });
    }
    try {
      optionalField(payload, "state", ["string", "null"], "act");
      optionalField(payload, "fault", ["string", "null"], "act");
      optionalField(payload, "action_id", ["string", "null"], "act");
      optionalField(payload, "assurance_mode", ["string", "null"], "act");
      optionalField(payload, "bundle_verification", ["string", "null"], "act");
      // The rail reports its own rejections (a consumed permit, a mutated
      // action) and tamper detection in these objects, not in the outcome.
      optionalField(payload, "expected_rejection", ["object", "null"], "act");
      optionalField(payload, "tamper_detection", ["object", "null"], "act");
      if (payload.expected_rejection && typeof payload.expected_rejection.code !== "string") {
        throw new Error("act did not return a valid expected_rejection field");
      }
      const tamper = payload.tamper_detection;
      if (tamper && (typeof tamper.detected !== "boolean" || (tamper.detected && typeof tamper.code !== "string"))) {
        throw new Error("act did not return a valid tamper_detection field");
      }
    } catch (error) {
      throw attachChildDiagnostics(error, {
        stage: "act",
        code: DIAGNOSTIC.CHILD_JSON,
        stderr: result.stderr,
      });
    }
    if (scratch !== null) {
      try {
        // Same bounds as a saved case file. readFileSync followed a symlink
        // and accepted a bundle larger than the child stdout cap.
        payload.rail_bundle = readBoundedCaseJson(bundlePath);
      } catch (error) {
        throw attachChildDiagnostics(
          new Error(`act did not persist a readable rail bundle: ${error.message}`),
          { stage: "act", code: DIAGNOSTIC.CHILD_JSON, stderr: result.stderr },
        );
      }
    }
    return { ok: true, raw: payload, status: 0 };
  } finally {
    if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Run MandateBound's operator simulation as the prove stage.
 *
 * @param {string} scenario MandateBound simulate scenario id.
 * @returns {{ok: boolean, raw: object, status: number}}
 */
export function runProve(
  scenario,
  { depsDir = DEFAULT_PATHS.deps, runner = runCapture } = {},
) {
  if (typeof scenario !== "string" || scenario.trim() === "") {
    throw new Error("prove requires a non-empty scenario");
  }
  if (!PROVE_SCENARIOS.has(scenario)) {
    throw new Error(`prove scenario is not supported: ${scenario}`);
  }
  const cli = join(depsDir, "mandatebound", "dist", "cli.js");
  if (runner === runCapture && !existsSync(cli)) {
    throw missingChildTool("prove CLI (deps/mandatebound/dist/cli.js)");
  }
  const result = runner(
    process.execPath,
    [cli, "simulate", "--scenario", scenario],
    { cwd: join(depsDir, "mandatebound") },
  );
  if (result.error) throw childProcessError("prove", result);
  const payload = parseStageJson("prove", result);
  if (result.status !== 0) {
    return { ok: false, raw: payload, status: result.status, ...failedStderr(result) };
  }
  try {
    const ok = booleanField(payload, "ok", "prove");
    optionalField(payload, "result", ["object"], "prove");
    return { ok, raw: payload, status: 0, ...(ok ? {} : failedStderr(result)) };
  } catch (error) {
    throw attachChildDiagnostics(error, {
      stage: "prove",
      code: DIAGNOSTIC.CHILD_JSON,
      stderr: result.stderr,
    });
  }
}

/**
 * Build a MandateBound review request binding same-case rail evidence.
 *
 * Pure: no child processes or filesystem access, safe to unit-test. The
 * caller supplies the rail bundle bytes (as first persisted by the act
 * stage) and the rail verifier's own verdict over those exact bytes.
 * Upstream validity stays a caller assertion; MandateBound binds it without
 * re-verifying rail signatures.
 *
 * @returns {{request: object, digest: string, bundleBytes: Buffer}}
 */
export function buildRailReviewRequest({ bundle, verification }) {
  const actionId = bundle?.action?.action_id;
  const receipt = bundle?.settlement_receipt;
  if (typeof actionId !== "string" || actionId === "" || !receipt || typeof receipt !== "object") {
    throw new Error("prove rail-review requires an act rail bundle with action and settlement_receipt");
  }
  if (!verification || typeof verification !== "object" || verification.valid !== true) {
    throw new Error("prove rail-review requires a passing rail bundle verification for the handed-off bytes");
  }
  for (const [label, value] of [["action_id", verification.action_id], ["outcome", verification.outcome]]) {
    if (typeof value !== "string" || value === "") {
      throw new Error(`prove rail-review verification is missing ${label}`);
    }
  }
  if (verification.action_id !== actionId || verification.outcome !== receipt.outcome) {
    throw new Error("prove rail-review verification does not match the handed-off rail bundle");
  }
  const keyIds = [verification.trusted_key_id, verification.trusted_connector_key_id]
    .filter((key) => typeof key === "string" && key !== "");
  if (keyIds.length === 0) {
    throw new Error("prove rail-review verification names no trusted keys");
  }
  const bundleBytes = Buffer.from(JSON.stringify(bundle), "utf8");
  const digest = `sha256:${createHash("sha256").update(bundleBytes).digest("hex")}`;
  return {
    request: {
      source: { sourceId: "consequence-rail", eventClass: "settlement" },
      evidence: {
        mediaType: "application/json",
        bytesBase64: bundleBytes.toString("base64"),
        digest,
        byteLength: bundleBytes.length,
      },
      anchors: { expectedDigest: digest },
      upstream: {
        verifier: "consequence-rail:bundle-verify",
        valid: true,
        actionId,
        outcome: receipt.outcome,
        trustedKeyIds: keyIds,
      },
    },
    digest,
    bundleBytes,
  };
}

/**
 * Confirm a MandateBound review record is bound to the handed-off case.
 * Throws instead of recording a mismatched review.
 */
export function validateRailReview({ review, digest, bundle }) {
  const actionId = bundle?.action?.action_id;
  if (!review || typeof review !== "object" || review.verdict !== "recorded") {
    throw new Error("prove rail-review did not record the handed-off evidence");
  }
  if (review.actionId !== actionId || review.evidenceDigest !== digest) {
    throw new Error("prove rail-review record is not bound to the handed-off rail bundle");
  }
  if (review.legalEffect !== "not-determined") {
    throw new Error("prove rail-review record claims a legal effect");
  }
}

/**
 * Prove by reviewing the same-case rail bundle: verify it with the rail's
 * own verifier, then bind it into a MandateBound review record. Fails
 * closed on any verification, digest, identity, or verdict mismatch.
 *
 * @returns {{ok: boolean, raw: object, status: number}}
 */
export function runProveRail(bundle, { depsDir = DEFAULT_PATHS.deps, runner = runCapture } = {}) {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    throw new Error("prove rail-review requires the act stage rail bundle; the act stage did not persist one");
  }
  const railDir = join(depsDir, "consequence-rail");
  const mbDir = join(depsDir, "mandatebound");
  const crctl = join(railDir, "cmd", "crctl.js");
  const cli = join(mbDir, "dist", "cli.js");
  if (runner === runCapture) {
    if (!existsSync(crctl)) throw missingChildTool("prove CLI (deps/consequence-rail/cmd/crctl.js)");
    if (!existsSync(cli)) throw missingChildTool("prove CLI (deps/mandatebound/dist/cli.js)");
  }
  const scratch = mkdtempSync(join(tmpdir(), "aas-prove-"));
  try {
    const bundlePath = join(scratch, "rail-bundle.json");
    const requestPath = join(scratch, "review-request.json");
    writeFileSync(bundlePath, JSON.stringify(bundle));
    const verifyResult = runner(process.execPath, [crctl, "bundle", "verify", bundlePath, "--json"], {
      cwd: railDir,
    });
    if (verifyResult.error) throw childProcessError("prove", verifyResult);
    const verification = parseStageJson("prove", verifyResult);
    if (verifyResult.status !== 0) {
      return { ok: false, raw: verification, status: verifyResult.status, ...failedStderr(verifyResult) };
    }
    const stored = readFileSync(bundlePath);
    let request;
    let digest;
    try {
      ({ request, digest } = buildRailReviewRequest({
        bundle: JSON.parse(stored.toString("utf8")),
        verification,
      }));
    } catch (error) {
      throw attachChildDiagnostics(error, {
        stage: "prove",
        code: DIAGNOSTIC.CHILD_JSON,
        stderr: verifyResult.stderr,
      });
    }
    writeFileSync(requestPath, JSON.stringify(request));
    const reviewResult = runner(process.execPath, [cli, "review", "--input", requestPath], {
      cwd: mbDir,
    });
    if (reviewResult.error) throw childProcessError("prove", reviewResult);
    const payload = parseStageJson("prove", reviewResult);
    if (reviewResult.status !== 0) {
      return { ok: false, raw: payload, status: reviewResult.status, ...failedStderr(reviewResult) };
    }
    try {
      const ok = booleanField(payload, "ok", "prove");
      optionalField(payload, "result", ["object"], "prove");
      validateRailReview({ review: payload.result, digest, bundle });
      return { ok, raw: payload, status: 0, ...(ok ? {} : failedStderr(reviewResult)) };
    } catch (error) {
      throw attachChildDiagnostics(error, {
        stage: "prove",
        code: DIAGNOSTIC.CHILD_JSON,
        stderr: reviewResult.stderr,
      });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Reproduce the supported verification/review process for one exported run
 * bundle without rerunning the action. Every check is explicit: digest
 * recomputation, the rail's own bundle verification over the exported
 * bytes, and a deterministic re-execution of the MandateBound review whose
 * digest and complete result must equal the recorded review. Trust basis:
 * the rail's synthetic demo keys via its own verifier; nothing embedded in the bundle is
 * trusted for its own integrity, and caller-owned digests come from the
 * recorded review, never from untrusted annotations.
 *
 * @returns {{ok: boolean, runId: string|null, checks: Array<{name: string, passed: boolean, detail: string}>}}
 */
export function replayBundle(bundleDoc, { depsDir = DEFAULT_PATHS.deps, runner = runCapture } = {}) {
  const checks = [];
  const record = (name, passed, detail) => {
    checks.push({ name, passed, detail });
    return passed;
  };
  const fail = (reason) => ({ ok: false, runId: null, checks, reason });
  if (!bundleDoc || typeof bundleDoc !== "object" || Array.isArray(bundleDoc)) {
    return fail("bundle document is not an object");
  }
  const runId = bundleDoc.report?.run_id ?? null;
  const stages = bundleDoc.stages && typeof bundleDoc.stages === "object" ? bundleDoc.stages : null;
  const railBundle = stages?.act && typeof stages.act === "object" ? stages.act.rail_bundle ?? null : null;
  const review = stages?.prove && typeof stages.prove === "object" && stages.prove.result && typeof stages.prove.result === "object"
    ? stages.prove.result
    : null;
  if (!stages || railBundle === null || typeof railBundle !== "object" || Array.isArray(railBundle)) {
    record("evidence-available", false, "no same-case rail bundle in this run");
    return { ok: false, runId, checks, reason: "unavailable: this run persisted no rail bundle (simulate mode or skipped act)" };
  }
  if (review === null || review.verdict !== "recorded") {
    record("evidence-available", false, "no recorded same-case review in this run");
    return { ok: false, runId, checks, reason: "unavailable: this run recorded no review verdict" };
  }
  record("evidence-available", true, "rail bundle and recorded review present");
  const actionId = stages.act.action_id ?? null;
  const bundleBytes = Buffer.from(JSON.stringify(railBundle), "utf8");
  const digest = `sha256:${createHash("sha256").update(bundleBytes).digest("hex")}`;
  if (!record("identity-binding", review.actionId === actionId && actionId !== null,
    review.actionId === actionId && actionId !== null
      ? `review bound to ${actionId}`
      : "review action id does not match the act action id")) {
    return { ok: false, runId, checks, reason: "conflicting: review is not bound to this run's action" };
  }
  if (!record("digest-binding", review.evidenceDigest === digest,
    review.evidenceDigest === digest ? `evidence digest ${digest}` : "recomputed digest does not match the review")) {
    return { ok: false, runId, checks, reason: "conflicting: exported bytes do not match the recorded digest" };
  }
  const railDir = join(depsDir, "consequence-rail");
  const mbDir = join(depsDir, "mandatebound");
  const crctl = join(railDir, "cmd", "crctl.js");
  const cli = join(mbDir, "dist", "cli.js");
  if (runner === runCapture) {
    if (!existsSync(crctl)) throw missingChildTool("replay CLI (deps/consequence-rail/cmd/crctl.js)");
    if (!existsSync(cli)) throw missingChildTool("replay CLI (deps/mandatebound/dist/cli.js)");
  }
  const scratch = mkdtempSync(join(tmpdir(), "aas-replay-"));
  try {
    const bundlePath = join(scratch, "rail-bundle.json");
    const requestPath = join(scratch, "review-request.json");
    writeFileSync(bundlePath, bundleBytes);
    const verifyResult = runner(process.execPath, [crctl, "bundle", "verify", bundlePath, "--json"], {
      cwd: railDir,
    });
    if (verifyResult.error) throw childProcessError("replay", verifyResult);
    const verification = parseStageJson("replay", verifyResult);
    const verified = verifyResult.status === 0 && verification && verification.valid === true
      && verification.action_id === actionId && verification.outcome === review.upstream?.outcome;
    if (!record("rail-verification", verified, verified
      ? `rail verifier accepts ${actionId} with outcome ${verification.outcome}`
      : "rail verifier rejected the exported bytes")) {
      return { ok: false, runId, checks, reason: "unsupported: rail verification failed for the exported bytes" };
    }
    // The review and the receipt are bound above, but cases, inspect, and
    // compare print the outcome and action id saved beside them. Those saved
    // fields must name the same verified receipt. A document that omits one
    // states nothing to contradict, except a report that carries stages: the
    // case list reads its outcome from there and prints a missing one as
    // "none", so a full report must state the verified outcome. A saved
    // case carries a manifest and is listed too, and an export is that same
    // document, so a document with a manifest must state the outcome even
    // when the whole stages object was removed.
    const reportStages = bundleDoc.report?.stages;
    const reportAct = reportStages?.act;
    const agrees = (saved, verified) => saved === undefined || saved === verified;
    const summaryBound = agrees(stages.act.outcome, verification.outcome)
      && (reportStages === undefined && bundleDoc.manifest === undefined ? true : reportAct?.outcome === verification.outcome)
      && agrees(reportAct?.action_id, actionId);
    if (!record("outcome-binding", summaryBound, summaryBound
      ? `saved act outcome ${verification.outcome} matches the verified receipt`
      : "saved act outcome or action id does not match the verified receipt")) {
      return { ok: false, runId, checks, reason: "conflicting: saved act outcome or action id differs from the verified receipt" };
    }
    let request;
    try {
      ({ request } = buildRailReviewRequest({ bundle: JSON.parse(bundleBytes.toString("utf8")), verification }));
    } catch (error) {
      record("review-request", false, `cannot rebuild the review request: ${error.message}`);
      return { ok: false, runId, checks, reason: "unsupported: review request cannot be rebuilt" };
    }
    record("review-request", true, "review request rebuilt from exported bytes");
    writeFileSync(requestPath, JSON.stringify(request));
    const reviewResult = runner(process.execPath, [cli, "review", "--input", requestPath], {
      cwd: mbDir,
    });
    if (reviewResult.error) throw childProcessError("replay", reviewResult);
    const replayed = parseStageJson("replay", reviewResult);
    const reproduced = reviewResult.status === 0 && replayed && replayed.ok === true
      && replayed.result && replayed.result.verdict === "recorded"
      && replayed.result.reviewDigest === review.reviewDigest
      // A copied digest alone does not bind the saved review's claims. Compare
      // every field against the component's deterministic result, ignoring only
      // JSON object key order (array order and additional/missing fields matter).
      && isDeepStrictEqual(replayed.result, review);
    if (!record("review-replay", reproduced,
      reproduced ? `complete review matches re-executed digest ${replayed.result.reviewDigest}` : "re-executed review contents or digest do not match the record")) {
      return { ok: false, runId, checks, reason: "conflicting: replayed review differs from the record" };
    }
    return { ok: true, runId, checks };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function createRunId(now = new Date(), nonce = randomUUID()) {
  return `${now.toISOString().replace(/[:.]/g, "")}-${nonce.slice(0, 12)}`;
}

export function requireBundleFilename(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > 100) {
    throw new Error(`Invalid ${label}.`);
  }
  if (isAbsolute(value) || !/^(?:[A-Za-z0-9_-]+\/)?[A-Za-z0-9_-][A-Za-z0-9._-]*\.json$/.test(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

function safeBundleFile(bundleDir, value, label) {
  return join(bundleDir, requireBundleFilename(value, label));
}

/**
 * Read one persisted run bundle: manifest, report, and every stage artifact
 * the manifest references. Shared by the GUI download and `aas export`, so
 * both produce the identical portable document.
 */
export function readBoundedCaseJson(path, limit = CHILD_JSON_LIMIT) {
  if (lstatSync(dirname(path)).isSymbolicLink() || lstatSync(path).isSymbolicLink()) throw new Error("Case files must not be symbolic links.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("Case file exceeds the byte limit or is not a regular file.");
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > limit) throw new Error("Case file exceeds the byte limit.");
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    try { return JSON.parse(decoded); }
    catch { throw new Error("Case file contains invalid JSON."); }
  } finally { closeSync(fd); }
}

export function validateSavedManifest(manifest) {
  if (manifest?.schema_version !== COMPARABLE_SCHEMA) throw new Error("Case uses unsupported manifest schema.");
  const stages = manifest.stages;
  if (!stages || typeof stages !== "object" || Array.isArray(stages)
    || Object.keys(stages).length !== STAGE_NAMES.length
    || !STAGE_NAMES.every((name) => Object.hasOwn(stages, name))) throw new Error("Invalid case stages.");
  for (const name of STAGE_NAMES) {
    const stage = stages[name];
    if (!stage || typeof stage !== "object" || Array.isArray(stage)) throw new Error("Invalid case stage entry.");
    if (stage.artifact !== null) requireBundleFilename(stage.artifact, "stage artifact path");
  }
}

export function readRunBundle(outputRoot, runId) {
  try {
    return readRunBundleBody(outputRoot, runId);
  } catch (error) {
    if (error && !error.code) error.code = "AAS_CASE_REJECTED";
    throw error;
  }
}

/**
 * Replace a filesystem error from a saved-case read with one that names the
 * case instead of the absolute local path. The code is kept, so callers that
 * map ENOENT to "not found" (the GUI's 404s) behave exactly as before.
 */
function caseReadError(error, runId, file) {
  if (!error || typeof error.syscall !== "string") return error;
  const message = error.code === "ENOENT"
    ? (file === null ? `Saved case not found: ${runId}` : `Saved case ${runId} is missing ${file}.`)
    : `Saved case ${runId} could not be read${file === null ? "" : ` (${file})`}: ${error.code ?? "filesystem error"}.`;
  return Object.assign(new Error(message), { code: error.code });
}

function readRunBundleBody(outputRoot, runId) {
  if (!isValidRunId(runId)) throw new Error("Invalid run id.");
  assertRunsDirectory(outputRoot);
  const bundleDir = join(outputRoot, "runs", runId);
  let directory;
  try {
    directory = lstatSync(bundleDir);
  } catch (error) {
    throw caseReadError(error, runId, null);
  }
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("Case directory must be a regular directory.");
  // `file` is the manifest-relative name, already restricted by safeBundleFile.
  const readCaseFile = (path, file) => {
    try {
      return readBoundedCaseJson(path);
    } catch (error) {
      throw caseReadError(error, runId, file);
    }
  };
  const manifest = readCaseFile(join(bundleDir, "manifest.json"), "manifest.json");
  validateSavedManifest(manifest);
  const report = readCaseFile(safeBundleFile(bundleDir, manifest.report, "report path"), manifest.report);
  if (manifest.run_id !== runId || report?.run_id !== runId) throw new Error("Case identity does not match its directory.");
  const stages = {};
  for (const [name, stage] of Object.entries(manifest.stages)) {
    if (stage.artifact) stages[name] = readCaseFile(safeBundleFile(bundleDir, stage.artifact, "stage artifact path"), stage.artifact);
  }
  const bundle = { manifest, report, stages };
  if (Buffer.byteLength(JSON.stringify(bundle, null, 2) + "\n") > CHILD_JSON_LIMIT) throw new Error("Exported case exceeds the replay byte limit.");
  return bundle;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * A run id must look like a real run id: the pattern alone also matches "."
 * and "..", which would resolve outside the runs directory.
 */
export function isValidRunId(runId) {
  return typeof runId === "string" && RUN_ID_PATTERN.test(runId) && /^[A-Za-z0-9]/.test(runId);
}

function runsDirectory(outputRoot) {
  return join(outputRoot, "runs");
}

/**
 * Case stores must be a real directory. A symlink here is followed by
 * readdir, export, and prune, so a planted link reads or deletes another tree.
 */
export function assertRunsDirectory(outputRoot) {
  const dir = runsDirectory(outputRoot);
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Runs directory must be a regular directory.");
  }
}

function listRunIds(outputRoot, limit = Number.MAX_SAFE_INTEGER) {
  assertRunsDirectory(outputRoot);
  const dir = runsDirectory(outputRoot);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  // Names sort newest-first, so order the candidates before reading any
  // manifest: that keeps the result correct and the scan bounded.
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && isValidRunId(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .slice(0, limit);
}

/**
 * List persisted runs newest-first. Entries without a readable manifest
 * (interrupted writes, stray files) are omitted; export and replay still
 * fail closed on them when addressed directly.
 */
export function listRuns({ outputRoot = DEFAULT_PATHS.outputRoot, limit = Number.MAX_SAFE_INTEGER } = {}) {
  return readRunRows(outputRoot, listRunIds(outputRoot, limit));
}

function readRunRows(outputRoot, candidates) {
  const dir = runsDirectory(outputRoot);
  const runs = [];
  for (const name of candidates) {
    let manifest;
    try {
      manifest = readBoundedCaseJson(join(dir, name, "manifest.json"));
    } catch {
      continue;
    }
    if (!manifest || typeof manifest !== "object") continue;
    const stages = {};
    for (const name2 of STAGE_NAMES) stages[name2] = manifest.stages?.[name2]?.status ?? "unknown";
    runs.push({
      run_id: name,
      created_at: typeof manifest.created_at === "string" ? manifest.created_at : null,
      exit_code: manifest.exit_code ?? null,
      stages,
    });
  }
  return runs;
}

function readLatestRunId(outputRoot) {
  try {
    const pointer = readBoundedCaseJson(join(outputRoot, "latest.json"));
    const runId = pointer?.run_id;
    if (!isValidRunId(runId) || pointer.manifest !== `runs/${runId}/manifest.json`) return null;
    if (pointer.schema_version !== undefined && pointer.schema_version !== "agent-action-stack.latest/v1") return null;
    return runId;
  } catch {
    return null;
  }
}

function requireRetentionCount(keep) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new UsageError("prune requires --keep <positive integer>");
  }
}

/**
 * Select eligible saved runs without writing. Only matching stack records
 * count toward the retention window; an unavailable case is left alone.
 * This checks the saved-case format, not cryptographic ownership.
 */
export function planRunPrune(newestFirstIds, { keep, latest, readCase }) {
  requireRetentionCount(keep);
  const oldestFirstIds = newestFirstIds.filter((runId) => {
    if (!isValidRunId(runId)) return false;
    try {
      const { manifest, report } = readCase(runId);
      validateSavedManifest(manifest);
      return manifest.run_id === runId
        && manifest.report === "report.json"
        && STAGE_NAMES.every((name) => {
          const artifact = manifest.stages[name].artifact;
          return artifact === null || artifact === `stages/${name}.json`;
        })
        && report?.stack === "agent-action-stack"
        && report.run_id === runId;
    } catch {
      return false;
    }
  }).reverse();
  const keepSet = new Set(oldestFirstIds.slice(-keep));
  if (oldestFirstIds.includes(latest)) keepSet.add(latest);
  return { kept: [...keepSet], removed: oldestFirstIds.filter((runId) => !keepSet.has(runId)) };
}

/**
 * Remove only eligible saved runs outside the newest-first retention window.
 * The run identified by the latest pointer is always protected.
 */
export function pruneRuns({ outputRoot = DEFAULT_PATHS.outputRoot, keep, dryRun = false } = {}) {
  requireRetentionCount(keep);
  const ids = listRunIds(outputRoot);
  const dir = runsDirectory(outputRoot);
  const latest = readLatestRunId(outputRoot);
  const plan = planRunPrune(ids, {
    keep,
    latest,
    readCase: (runId) => {
      const bundleDir = join(dir, runId);
      return {
        manifest: readBoundedCaseJson(join(bundleDir, "manifest.json")),
        report: readBoundedCaseJson(join(bundleDir, "report.json")),
      };
    },
  });
  if (!dryRun) {
    for (const runId of plan.removed) rmSync(join(dir, runId), { recursive: true, force: true });
  }
  return { ...plan, latest, dryRun };
}

const HISTORY_LIMIT = 50;
const COMPARABLE_SCHEMA = "agent-action-stack.run/v1";

function readJsonFile(path, label) {
  try { return readBoundedCaseJson(path); }
  catch { throw new Error(`Cannot read ${label}.`); }
}

function readRunManifest(dir, runId) {
  if (!isValidRunId(runId)) throw new Error("Invalid run id.");
  const bundleDir = join(dir, runId);
  return { bundleDir, manifest: readJsonFile(join(bundleDir, "manifest.json"), `run ${runId} manifest`) };
}

function readRunReport(bundleDir, manifest) {
  return readJsonFile(safeBundleFile(bundleDir, manifest.report, "report path"), "the run report");
}

/**
 * Read a stage artifact. Missing artifacts are normal (a skipped stage has
 * none); an artifact the manifest names but cannot be parsed is reported so
 * callers fail closed instead of treating the field as absent.
 */
function readStageArtifact(bundleDir, manifest, name) {
  const entry = manifest.stages?.[name];
  if (!entry?.artifact) return { value: null, unreadable: false };
  try {
    return { value: readJsonFile(safeBundleFile(bundleDir, entry.artifact, `${name} artifact path`), `the ${name} artifact`), unreadable: false };
  } catch {
    return { value: null, unreadable: true };
  }
}

function isReviewOption(key, value) {
  switch (key) {
    case "response": return ["pass", "fail", "file"].includes(value);
    case "domain": return ["refund", "inventory"].includes(value);
    case "prove": return ["simulate", "rail"].includes(value);
    case "fault": return Object.values(DEMO_FAULTS_BY_DOMAIN).some(faults => faults.includes(value));
    default: return false;
  }
}

function fileRecord(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) return null;
  // The producer records a basename, digest and byte count only. Reject
  // paths from other platforms as well as inconsistent metadata types.
  return {
    name: typeof file.name === "string" && file.name.length <= 200 && !/[\\/]/u.test(file.name) ? file.name : null,
    digest: typeof file.digest === "string" && /^sha256:[a-f0-9]{64}$/u.test(file.digest) ? file.digest : null,
    bytes: Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= RESPONSE_FILE_LIMIT ? file.bytes : null,
  };
}

// Exports are operator-facing summaries, not a copy of a saved options object.
export function reviewOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) return null;
  const result = {};
  for (const key of ["response", "domain", "fault", "prove"]) {
    if (isReviewOption(key, options[key])) result[key] = options[key];
  }
  if (typeof options.dispute === "boolean") result.dispute = options.dispute;
  const responseFile = result.response === "file" ? fileRecord(options.response_file) : null;
  if (responseFile) result.response_file = responseFile;
  const policyFile = fileRecord(options.policy_file);
  if (policyFile) result.policy_file = policyFile;
  return result;
}

/**
 * Bounded, summary-only view of one persisted run. Raw evidence is never
 * included: callers get identities, statuses, outcomes, digests, and
 * component revisions only.
 */
export function summarizeRun(runId, { outputRoot = DEFAULT_PATHS.outputRoot, includeRules = false } = {}) {
  // Same store rule as list, export, and prune. Otherwise a symlinked runs
  // directory is followed and comparison reads the link target.
  assertRunsDirectory(outputRoot);
  const { bundleDir, manifest } = readRunManifest(runsDirectory(outputRoot), runId);
  validateSavedManifest(manifest);
  const report = readRunReport(bundleDir, manifest);
  if (manifest.run_id !== runId || report?.run_id !== runId) throw new Error("Case identity does not match its directory.");
  const artifacts_unreadable = [];
  let proof = null, rules = null;
  for (const name of STAGE_NAMES) {
    const artifact = readStageArtifact(bundleDir, manifest, name);
    if (includeRules && name === "decide") rules = artifact.value?.rule_results;
    if (artifact.unreadable) artifacts_unreadable.push(name);
    if (name === "prove") proof = artifact.value;
  }
  const row = summarizeRunData(manifest, report, proof, artifacts_unreadable);
  if (includeRules) {
    const usable = Array.isArray(rules) && rules.every(rule =>
      typeof rule?.passed === "boolean" && typeof rule.rule_id === "string" && rule.rule_id.trim());
    row.failed_rule_ids = usable
      ? [...new Set(rules.filter(rule => !rule.passed).map(rule => rule.rule_id))]
      : null;
  }
  return row;
}

/** Build the history row from the data already read for this inspection or listing. */
export function summarizeRunData(manifest, report, proof, artifacts_unreadable = []) {
  const stages = Object.fromEntries(STAGE_NAMES.map(name => [name, manifest.stages?.[name]?.status ?? "unknown"]));
  const settings = reviewOptions(report.requested_options);
  return {
    run_id: manifest.run_id,
    created_at: typeof manifest.created_at === "string" ? manifest.created_at : null,
    schema_version: manifest.schema_version,
    // Informational only, never compared: a release changes it on every case.
    stack_version: typeof manifest.stack_version === "string" ? manifest.stack_version : null,
    domain: typeof report.domain === "string" ? report.domain : null,
    exit_code: manifest.exit_code ?? null,
    flow: typeof report.flow === "string" ? report.flow : null,
    requested_settings: Object.fromEntries(["response", "domain", "fault", "prove", "dispute"].map(
      key => [key, settings?.[key] ?? null])),
    response_file_digest: settings?.response_file?.digest ?? null,
    policy_file_digest: settings?.policy_file?.digest ?? null,
    stages,
    policy_id: report.stages?.decide?.policy_id ?? null,
    action_id: report.stages?.act?.action_id ?? null,
    outcome: report.stages?.act?.outcome ?? null,
    state: report.stages?.act?.state ?? null,
    fault: report.stages?.act?.fault ?? null,
    prove_mode: report.stages?.prove?.mode ?? null,
    review_verdict: proof?.result?.verdict ?? null,
    review_id: proof?.result?.reviewId ?? null,
    evidence_digest: proof?.result?.evidenceDigest ?? null,
    artifacts_unreadable,
    components: (Array.isArray(report.component_provenance) ? report.component_provenance : [])
      .map((entry) => ({ name: entry?.name ?? "unknown", commit: entry?.commit ?? null }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)),
  };
}

/** Newest-first bounded history of run summaries. */
export function listRunSummaries({ outputRoot = DEFAULT_PATHS.outputRoot, limit = HISTORY_LIMIT } = {}) {
  // Bound the scan itself: names sort newest-first, so only the newest
  // `limit` entries are opened at all.
  const ids = listRuns({ outputRoot, limit }).map((run) => run.run_id);
  const summaries = [];
  for (const runId of ids.slice(0, limit)) {
    try {
      summaries.push(summarizeRun(runId, { outputRoot }));
    } catch {
      // A run whose artifacts are missing or unsupported is skipped from the
      // history rather than failing the whole list; direct selection still
      // reports the problem explicitly.
    }
  }
  return summaries;
}

const COMPARISON_NOTES = [
  "differences do not establish causation",
  "matching metadata does not prove matching evidence",
  "only the listed compared fields are checked; raw evidence is never loaded into this view",
];

const COMPARED_FIELDS = [
  "requested_settings",
  "response_file_digest",
  "policy_file_digest",
  "domain",
  "flow",
  "stages",
  "policy_id",
  "action_id",
  "outcome",
  "state",
  "fault",
  "prove_mode",
  "review_verdict",
  "review_id",
  "evidence_digest",
  "exit_code",
];

/**
 * Compare two persisted runs. Reports which supported fields differ and
 * classifies the pair as identical, different, or not comparable. It never
 * infers causation, and identical metadata is not presented as proof of
 * identical evidence.
 */
export function compareRuns(leftId, rightId, { outputRoot = DEFAULT_PATHS.outputRoot, againstRoot = outputRoot } = {}) {
  assertRunsDirectory(outputRoot);
  if (againstRoot !== outputRoot) assertRunsDirectory(againstRoot);
  return compareSummaries(comparisonInput("left", leftId, outputRoot), comparisonInput("right", rightId, againstRoot));
}

function comparisonInput(label, runId, outputRoot) {
  try {
    const summary = summarizeRun(runId, { outputRoot });
    const errors = summary.artifacts_unreadable.map(
      (artifact) => `${label} (${summary.run_id}): the ${artifact} artifact is unreadable`,
    );
    return { summary, errors };
  } catch (error) {
    return { summary: null, errors: [`${label} (${runId}): ${error.message}`] };
  }
}

function compareSummaries(leftInput, rightInput) {
  const left = leftInput.summary;
  const right = rightInput.summary;
  const errors = [...leftInput.errors, ...rightInput.errors];
  if (errors.length > 0) {
    return { classification: "not-comparable", differences: [], errors, notes: COMPARISON_NOTES, left, right };
  }
  const differences = [];
  for (const field of COMPARED_FIELDS) {
    if (JSON.stringify(left[field]) !== JSON.stringify(right[field])) {
      differences.push({ field, left: left[field], right: right[field] });
    }
  }
  const leftComponents = JSON.stringify(left.components);
  const rightComponents = JSON.stringify(right.components);
  if (leftComponents !== rightComponents) {
    differences.push({ field: "components", left: left.components, right: right.components });
  }
  return {
    classification: differences.length === 0 ? "identical" : "different",
    differences,
    errors,
    notes: COMPARISON_NOTES,
    left,
    right,
  };
}

/** Export one run bundle as a single portable JSON document. */


export function exportRunBundle(runId, { outputRoot = DEFAULT_PATHS.outputRoot } = {}) {
  return readRunBundle(outputRoot, runId);
}

export function writeAtomicFile(
  target,
  data,
  {
    replace = true,
    link = linkSync,
    writeFile = writeFileSync,
    rename = renameSync,
    unlink = unlinkSync,
    mkdir = mkdirSync,
  } = {},
) {
  mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  let written = false;
  try {
    const fd = openSync(temporary, "wx");
    written = true;
    try { writeFile(fd, data, { encoding: "utf8" }); }
    finally { closeSync(fd); }
    if (replace) rename(temporary, target);
    else link(temporary, target);
  } catch (error) {
    throw error;
  } finally {
    if (written) {
      // Clean up only the temporary we created, including partial writes.
      try {
        unlink(temporary);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") {
          // A non-ENOENT unlink failure is a real problem: the
          // temporary is still on disk and will not be retried. Surface
          // it for the operator but do not mask the original error.
          process.emitWarning(
            `writeAtomicFile: failed to unlink ${temporary}: ${cleanupError.message}`,
            "WriteAtomicFileCleanup",
          );
        }
      }
    }
  }
}

function stageArtifact(stage, raw) {
  return raw === undefined ? null : { name: stage, path: `stages/${stage}.json` };
}

export function persistRunBundle({
  outputRoot = DEFAULT_PATHS.outputRoot,
  runId,
  report,
  stages,
  componentProvenance,
  exitCode,
  now = new Date().toISOString(),
  orchestratorVersion = stackVersion(),
}) {
  // The same rule as readers. The regex alone accepts ".", "..", and "...",
  // and `RegExp.test` stringifies non-strings, so ".." was a path escape.
  if (!isValidRunId(runId)) throw new Error("Invalid run id.");
  assertRunsDirectory(outputRoot);
  const runsDir = join(outputRoot, "runs");
  const finalDir = join(runsDir, runId);
  const temporaryDir = join(runsDir, `.${runId}.${process.pid}.${randomUUID()}.tmp`);
  // Assemble and size the exact documents before publishing any case files.
  // Individually bounded child outputs can exceed the portable case budget
  // when combined or pretty-printed. Such a case cannot be reopened by any
  // reader, so it must not replace latest.json or appear as a successful save.
  const serializedStages = {};
  const stageValues = {};
  const stageManifest = {};
  for (const stage of STAGE_NAMES) {
    const current = stages[stage] ?? { status: "skipped", reason: "not_reached" };
    const artifact = stageArtifact(stage, current.raw);
    stageManifest[stage] = {
      status: current.status,
      reason: current.reason ?? null,
      code: current.code ?? null,
      stderr: current.stderr ? clipChildStderr(current.stderr) : null,
      artifact: artifact?.path ?? null,
    };
    if (artifact) {
      stageValues[stage] = current.raw;
      serializedStages[artifact.path] = `${JSON.stringify(current.raw, null, 2)}\n`;
    }
  }
  const manifest = {
    schema_version: "agent-action-stack.run/v1",
    run_id: runId,
    created_at: now,
    exit_code: exitCode,
    // Additive within run/v1: readers treat a missing field as null.
    stack_version: orchestratorVersion,
    component_provenance: componentProvenance,
    stages: stageManifest,
    report: "report.json",
  };
  const serializedManifest = `${JSON.stringify(manifest, null, 2)}\n`;
  const serializedReport = `${JSON.stringify(report, null, 2)}\n`;
  const serializedBundle = `${JSON.stringify({ manifest, report, stages: stageValues }, null, 2)}\n`;
  if ([serializedManifest, serializedReport, serializedBundle, ...Object.values(serializedStages)]
    .some((text) => Buffer.byteLength(text, "utf8") > CHILD_JSON_LIMIT)) {
    throw new Error("Run bundle exceeds the replay byte limit; no case was saved.");
  }
  mkdirSync(temporaryDir, { recursive: true });
  try {
    for (const [path, text] of Object.entries(serializedStages)) {
      writeAtomicFile(join(temporaryDir, path), text);
    }
    writeAtomicFile(join(temporaryDir, "manifest.json"), serializedManifest);
    writeAtomicFile(join(temporaryDir, "report.json"), serializedReport);
    if (existsSync(finalDir)) throw new Error(`Run bundle already exists: ${runId}`);
    renameSync(temporaryDir, finalDir);
    const pointer = {
      schema_version: "agent-action-stack.latest/v1",
      run_id: runId,
      manifest: `runs/${runId}/manifest.json`,
      updated_at: now,
    };
    writeAtomicFile(join(outputRoot, "latest.json"), `${JSON.stringify(pointer, null, 2)}\n`);
    return { manifest, bundleDir: finalDir, pointer };
  } catch (error) {
    rmSync(temporaryDir, { recursive: true, force: true });
    throw error;
  }
}

function stageRecord(status, fields = {}) {
  return { status, ...fields };
}

function printable(value) {
  return String(value ?? "unknown").replace(/[\u0000-\u001F\u007F]/g, " ");
}

const FAILED_RULE_LIMIT = 50;

/** The failed rule ids of a policy refusal, capped, or null for any other decide result. */
function failedRuleIds(decide) {
  if (!decide || decide.status !== "failed" || !Array.isArray(decide.rule_results)) return null;
  const ids = decide.rule_results
    .filter((rule) => rule && rule.passed === false && typeof rule.rule_id === "string")
    .map((rule) => printable(rule.rule_id).slice(0, 200));
  if (ids.length === 0) return null;
  const shown = ids.slice(0, FAILED_RULE_LIMIT).join(", ");
  return ids.length > FAILED_RULE_LIMIT ? `${shown} +${ids.length - FAILED_RULE_LIMIT} more` : shown;
}

/**
 * Print the CLI human report. Field order is part of the public surface and
 * must match the pass-path sample in README.md.
 *
 * @param {RunReport} report
 * @param {string|null} [bundleDir]
 */
export function printHuman(report, bundleDir = null) {
  const lines = [
    "stack: agent-action-stack",
    `response: ${report.response}`,
    `decide: ${report.stages.decide.status}`,
    `decide_passed: ${report.stages.decide.passed ?? false}`,
    `act: ${report.stages.act.status}`,
    `act_outcome: ${report.stages.act.outcome ?? "none"}`,
    `act_state: ${report.stages.act.state ?? "none"}`,
    `act_fault: ${report.stages.act.fault ?? "none"}`,
    `prove: ${report.stages.prove.status}`,
    `prove_scenario: ${report.stages.prove.scenario ?? "none"}`,
    `prove_triggered_by: ${report.stages.prove.triggered_by ?? "none"}`,
    `prove_mode: ${report.stages.prove.mode ?? "none"}`,
    `flow: ${report.flow}`,
  ];
  // Conditional lines follow flow: so the fixed block above keeps its positions.
  const responseFile = report.requested_options?.response_file;
  if (responseFile && typeof responseFile === "object") {
    lines.push(`response_file: ${printable(responseFile.name)} ${printable(responseFile.digest)}`);
  }
  const policyFile = report.requested_options?.policy_file;
  if (policyFile && typeof policyFile === "object") {
    lines.push(`policy_file: ${printable(policyFile.name)} ${printable(policyFile.digest)}`);
  }
  const failedRules = failedRuleIds(report.stages.decide);
  if (failedRules !== null) lines.push(`decide_failed_rules: ${failedRules}`);
  const act = report.stages.act ?? {};
  if (typeof act.rejection_code === "string") lines.push(`act_rejection: ${clipChildStderr(act.rejection_code, 200)}`);
  if (typeof act.tamper_code === "string") lines.push(`act_tamper: ${clipChildStderr(act.tamper_code, 200)}`);
  for (const name of STAGE_NAMES) {
    const stage = report.stages[name];
    if (!stage || (stage.status !== "error" && stage.status !== "failed")) continue;
    if (stage.code) lines.push(`${name}_code: ${stage.code}`);
    if (stage.reason) lines.push(`${name}_reason: ${stage.reason}`);
    if (stage.stderr) lines.push(`${name}_stderr: ${clipChildStderr(stage.stderr).replace(/\s+/g, " ")}`);
  }
  if (bundleDir) lines.push(`bundle: ${bundleDir}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

/**
 * Validate demo flags and their values without touching the environment.
 * `main` calls this before probing Node.js and Python, so a usage error
 * exits 2 even when the runtime is broken, and costs no interpreter spawns.
 *
 * @param {string[]} args
 * @returns {{responseName: "pass"|"fail"|"file", responseFile: string|null, policyFile: string|null, fault: string, forceDispute: boolean, asJson: boolean, proveMode: string, domain: string, requirePass: boolean}}
 */
export function parseDemoOptions(args) {
  validateDemoArgs(args);
  const responseFile = option(args, "--response-file", null);
  if (responseFile !== null && has(args, "--response")) {
    throw new UsageError("Choose either --response or --response-file, not both");
  }
  const policyFile = option(args, "--policy-file", null);
  const responseName = responseFile !== null ? "file" : option(args, "--response", "pass");
  if (responseName !== "pass" && responseName !== "fail" && responseName !== "file") {
    throw new UsageError("--response must be pass or fail");
  }
  const domain = option(args, "--domain", "refund");
  if (!DEMO_DOMAINS.has(domain)) {
    throw new UsageError("--domain must be refund or inventory");
  }
  const fault = option(args, "--fault", "none");
  if (!DEMO_FAULTS_BY_DOMAIN[domain].includes(fault)) {
    throw new UsageError(`--fault must be one of the ${domain} faults: ${DEMO_FAULTS_BY_DOMAIN[domain].join(", ")}`);
  }
  const forceDispute = has(args, "--dispute");
  const asJson = has(args, "--json");
  const requirePass = has(args, "--require-pass");
  const proveMode = option(args, "--prove", "simulate");
  if (!PROVE_MODES.has(proveMode)) {
    throw new UsageError("--prove must be simulate or rail");
  }
  if (proveMode === "rail" && NO_RECEIPT_FAULTS[domain].includes(fault)) {
    throw new UsageError(`fault ${fault} produces no settlement receipt, so --prove rail has no same-case evidence; use --prove simulate`);
  }
  return { responseName, responseFile, policyFile, fault, forceDispute, asJson, proveMode, domain, requirePass };
}

/**
 * Read a caller's response or policy file under the testbench's own input contract, so
 * an input it would refuse is a usage error (exit 2) before any stage runs or
 * any case is written: a regular file read through a nonblocking descriptor
 * (a named pipe cannot hold the reader open), at most RESPONSE_FILE_LIMIT
 * bytes, no byte order mark, strict UTF-8, and one JSON object. Errors never
 * echo file content. Returns the exact bytes decide will evaluate.
 *
 * @param {string} path
 * @param {string} [flag] The option to name in errors.
 * @returns {{bytes: Buffer, name: string, digest: string}}
 */
export function readResponseFile(path, flag = "--response-file") {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new UsageError(`${flag} cannot be read (${error.code ?? "read error"}): ${path}`);
  }
  let bytes;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new UsageError(`${flag} must name a regular file: ${path}`);
    const tooLarge = () => new UsageError(`${flag} exceeds the decide stage's ${RESPONSE_FILE_LIMIT}-byte input limit`);
    if (stat.size > RESPONSE_FILE_LIMIT) throw tooLarge();
    const buffer = Buffer.alloc(RESPONSE_FILE_LIMIT + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > RESPONSE_FILE_LIMIT) throw tooLarge();
    bytes = Buffer.from(buffer.subarray(0, size));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`${flag} cannot be read (${error.code ?? "read error"}): ${path}`);
  } finally {
    closeSync(fd);
  }
  if (BYTE_ORDER_MARKS.some((mark) => mark.every((byte, index) => bytes[index] === byte))) {
    throw new UsageError(`${flag} starts with a byte order mark; the decide stage requires UTF-8 JSON without one`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new UsageError(`${flag} is not valid UTF-8`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UsageError(`${flag} does not contain valid JSON`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new UsageError(`${flag} must contain one JSON object`);
  }
  return {
    bytes,
    name: basename(path).slice(0, 200),
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  };
}

/**
 * Run decide → act → prove and persist an isolated bundle.
 *
 * @param {string[]} [args] Demo flags: --response, --fault, --dispute, --json.
 * @param {object} [options]
 * @returns {Promise<DemoResult>}
 */
export async function runDemo(args = [], options = {}) {
  const { responseName, responseFile, policyFile, fault, forceDispute, asJson, proveMode, domain } = parseDemoOptions(args);
  // Read before any stage or provenance probe: an input the decide stage would
  // refuse is a usage error that writes nothing.
  const responseInput = responseFile === null ? null : readResponseFile(responseFile);
  const policyInput = policyFile === null ? null : readResponseFile(policyFile, "--policy-file");
  const fileMetadata = (input) => ({ name: input.name, digest: input.digest, bytes: input.bytes.length });
  const childTimeoutMs = options.childTimeoutMs ?? resolveChildTimeoutMs();
  const runner = options.runner ?? ((command, args, opts = {}) =>
    runCapture(command, args, { timeout: childTimeoutMs, ...opts }));
  const paths = {
    ...DEFAULT_PATHS,
    ...(options.paths ?? {}),
  };
  const fixtureFile =
    domain === "inventory"
      ? `inventory.response.${responseName}.json`
      : `response.${responseName}.json`;
  let responsePath = responseInput === null ? join(paths.fixtures, fixtureFile) : null;
  if (responsePath !== null && !existsSync(responsePath) && !options.runDecideFn) throw new Error(`Missing fixture: ${responsePath}`);
  const runId = options.runId ?? createRunId(options.now ? new Date(options.now) : new Date());
  const componentProvenance = options.componentResolver
    ? await options.componentResolver(paths)
    : resolveComponentProvenance(paths.deps, paths.lock);
  const stages = {
    decide: stageRecord("pending"),
    act: stageRecord("skipped", { reason: "not_reached" }),
    prove: stageRecord("skipped", { reason: "not_reached" }),
  };
  let exitCode = 0;
  const report = {
    stack: "agent-action-stack",
    stack_version: stackVersion(),
    response: responseName,
    requested_options: {
      response: responseName,
      ...(responseInput === null
        ? {}
        : { response_file: fileMetadata(responseInput) }),
      ...(policyInput === null ? {} : { policy_file: fileMetadata(policyInput) }),
      domain,
      fault,
      prove: proveMode,
      dispute: forceDispute,
    },
    domain,
    flow: "decide",
    run_id: runId,
    component_provenance: componentProvenance,
    stages: {
      decide: stageRecord("pending", { passed: false }),
      act: stageRecord("skipped", { reason: "not_reached" }),
      prove: stageRecord("skipped", { reason: "not_reached" }),
    },
  };
  // Return this promise without awaiting it inside the stage handlers below.
  // Persistence failures must escape, not be rewritten as component failures
  // that discard raw evidence and publish a different, smaller error case.
  const finalize = async () => {
    report.stages = Object.fromEntries(STAGE_NAMES.map((stage) => {
      const { raw: _raw, ...visible } = report.stages[stage] ?? stages[stage];
      return [stage, { ...visible, status: stages[stage].status }];
    }));
    const persisted = persistRunBundle({
      outputRoot: paths.outputRoot,
      runId,
      report,
      stages,
      componentProvenance,
      exitCode,
      orchestratorVersion: report.stack_version,
    });
    return { report, manifest: persisted.manifest, bundleDir: persisted.bundleDir, exitCode, asJson };
  };
  // Caller files are evaluated from private copies of the exact bytes that
  // were checked and digested, so a later edit of the original cannot change
  // what decide sees.
  let inputScratch = null;
  try {
    let decide;
    try {
      let policyPath;
      if (responseInput !== null || policyInput !== null) inputScratch = mkdtempSync(join(tmpdir(), "aas-response-"));
      if (responseInput !== null) {
        responsePath = join(inputScratch, "response.json");
        writeFileSync(responsePath, responseInput.bytes);
      }
      if (policyInput !== null) {
        policyPath = join(inputScratch, "policy.json");
        writeFileSync(policyPath, policyInput.bytes);
      }
      decide = await (options.runDecideFn ?? runDecide)(responsePath, {
        depsDir: paths.deps,
        fixturesDir: paths.fixtures,
        runner,
        domain,
        ...(policyPath === undefined ? {} : { policyPath }),
        ...(options.python ? { python: options.python } : {}),
      });
    } finally {
      if (inputScratch !== null) rmSync(inputScratch, { recursive: true, force: true });
    }
    const decideStderr = clipChildStderr(decide.stderr);
    stages.decide = stageRecord(decide.ok ? "passed" : "failed", {
      raw: decide.raw,
      ...(decideStderr ? { stderr: decideStderr } : {}),
    });
    report.stages.decide = {
      status: stages.decide.status,
      passed: decide.ok,
      policy_id: decide.raw?.policy_id ?? null,
      rule_results: decide.raw?.rule_results ?? null,
      error: decide.raw?.error ?? null,
      ...(decideStderr ? { stderr: decideStderr } : {}),
    };
    if (!decide.ok) {
      stages.act = stageRecord("skipped", { reason: "policy_failed" });
      stages.prove = stageRecord("skipped", { reason: "policy_failed" });
      report.stages.act = stages.act;
      report.stages.prove = stages.prove;
      report.flow = "decide -> stop (policy failed)";
      return finalize();
    }
  } catch (error) {
    exitCode = 1;
    stages.decide = stageRecord("error", stageErrorFields(error));
    stages.act = stageRecord("skipped", { reason: "decide_error" });
    stages.prove = stageRecord("skipped", { reason: "decide_error" });
    report.stages.decide = stages.decide;
    report.stages.act = stages.act;
    report.stages.prove = stages.prove;
    report.flow = "decide -> error";
    return finalize();
  }

  let actStarted = false;
  let proveStarted = false;
  try {
    actStarted = true;
    const act = await (options.runActFn ?? runAct)(fault, {
      depsDir: paths.deps,
      runner,
      domain,
      persistRailBundle: proveMode === "rail" && options.runActFn === undefined,
    });
    const outcome = act.raw?.outcome ?? null;
    const actStderr = clipChildStderr(act.stderr);
    stages.act = stageRecord(act.ok ? "passed" : "failed", {
      raw: act.raw,
      ...(actStderr ? { stderr: actStderr } : {}),
    });
    if (!act.ok) exitCode = 1;
    report.stages.act = {
      status: stages.act.status,
      outcome,
      state: act.raw?.state ?? null,
      fault: act.raw && Object.hasOwn(act.raw, "fault") ? act.raw.fault : fault,
      action_id: act.raw?.action_id ?? null,
      assurance_mode: act.raw?.assurance_mode ?? null,
      bundle_verification: act.raw?.bundle_verification ?? null,
      rejection_code: typeof act.raw?.expected_rejection?.code === "string" ? act.raw.expected_rejection.code : null,
      tamper_code: act.raw?.tamper_detection?.detected === true && typeof act.raw.tamper_detection.code === "string"
        ? act.raw.tamper_detection.code
        : null,
      ...(actStderr ? { stderr: actStderr } : {}),
    };
    if (!act.ok) {
      stages.prove = stageRecord("skipped", { reason: "act_failed" });
      report.stages.prove = stages.prove;
      report.flow = "decide -> act -> stop (act failed)";
      return finalize();
    }
    report.flow = "decide -> act";
    const shouldProve = forceDispute || outcome !== "settled";
    if (!shouldProve) {
      stages.prove = stageRecord("skipped", { reason: "no_dispute" });
      report.stages.prove = stages.prove;
      return finalize();
    }
    const scenario = "operator";
    proveStarted = true;
    const prove = proveMode === "rail"
      ? await (options.runProveRailFn ?? runProveRail)(act.raw?.rail_bundle ?? null, { depsDir: paths.deps, runner })
      : await (options.runProveFn ?? runProve)(scenario, { depsDir: paths.deps, runner });
    const proveStderr = clipChildStderr(prove.stderr);
    stages.prove = stageRecord(prove.ok ? "passed" : "failed", {
      raw: prove.raw,
      ...(proveStderr ? { stderr: proveStderr } : {}),
    });
    if (!prove.ok) exitCode = 1;
    report.stages.prove = {
      status: stages.prove.status,
      mode: proveMode === "rail" ? "rail-review" : "simulate",
      scenario: proveMode === "rail" ? null : scenario,
      triggered_by: forceDispute && outcome === "settled" ? "--dispute" : `act_outcome=${outcome}`,
      ok: prove.ok,
      result_keys: prove.raw?.result && typeof prove.raw.result === "object" ? Object.keys(prove.raw.result) : [],
      ...(proveMode === "rail" && prove.ok
        ? {
          review_verdict: prove.raw?.result?.verdict ?? null,
          review_id: prove.raw?.result?.reviewId ?? null,
          review_action_id: prove.raw?.result?.actionId ?? null,
        }
        : {}),
      ...(proveStderr ? { stderr: proveStderr } : {}),
    };
    report.flow = "decide -> act -> prove";
    return finalize();
  } catch (error) {
    exitCode = 1;
    if (actStarted && !proveStarted) {
      stages.act = stageRecord("error", stageErrorFields(error));
      report.stages.act = stages.act;
    } else {
      stages.prove = stageRecord("error", stageErrorFields(error));
      report.stages.prove = stages.prove;
    }
    if (actStarted && !proveStarted) {
      // Record the same skip reason the manifest carries; the report used to
      // keep its initial not_reached here.
      stages.prove = stageRecord("skipped", { reason: "act_error" });
      report.stages.prove = stages.prove;
    }
    if (proveStarted && stages.act.status === "pending") {
      stages.act = stageRecord("skipped", { reason: "prove_error" });
      report.stages.act = stages.act;
    }
    // Only strip the raw child payload. Rebuilding these from `stages` would
    // discard the act fields the report already carries when prove errors.
    report.stages.act = { ...report.stages.act, raw: undefined };
    report.stages.prove = { ...report.stages.prove, raw: undefined };
    report.flow = actStarted && !proveStarted ? "decide -> act error" : "decide -> act -> prove error";
    return finalize();
  }
}

function writeCliError(error, { asJson = false, usage = false } = {}) {
  if (asJson) {
    const body = { message: error.message };
    if (error.code) body.code = error.code;
    if (error.stage) body.stage = error.stage;
    const stderr = clipChildStderr(error.stderr);
    if (stderr) body.stderr = stderr;
    process.stderr.write(`${JSON.stringify({ error: body })}\n`);
    return;
  }
  process.stderr.write(`${error.message}\n`);
  if (error.code) process.stderr.write(`code: ${error.code}\n`);
  const stderr = clipChildStderr(error.stderr);
  if (stderr) process.stderr.write(`${stderr}\n`);
  if (usage) process.stderr.write("Try `aas help` for usage.\n");
}

async function readReplayInput(source, { stdin = process.stdin } = {}) {
  let bytes;
  if (source === "-") {
    if (stdin.isTTY) throw new UsageError("replay reads stdin only from a pipe; pass a bundle file instead");
    const chunks = [];
    let size = 0;
    for await (const chunk of stdin) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      size += buffer.length;
      if (size > CHILD_JSON_LIMIT) throw new Error(`replay bundle exceeds the ${CHILD_JSON_LIMIT} byte limit`);
      chunks.push(buffer);
    }
    bytes = Buffer.concat(chunks);
  } else {
    let fd;
    try {
      fd = openSync(source, constants.O_RDONLY | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > CHILD_JSON_LIMIT) throw new Error("replay file exceeds the byte limit or is not a regular file");
      bytes = Buffer.alloc(CHILD_JSON_LIMIT + 1);
      let size = 0;
      while (size < bytes.length) {
        const read = readSync(fd, bytes, size, bytes.length - size, null);
        if (!read) break;
        size += read;
      }
      if (size > CHILD_JSON_LIMIT) throw new Error("replay bundle exceeds the byte limit");
      bytes = bytes.subarray(0, size);
    } catch (error) {
      if (error.code) throw new Error("replay cannot read bundle file");
      throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("replay requires valid UTF-8"); }
  if (!text.trim()) throw new Error("replay received an empty bundle document");
  try { return JSON.parse(text); }
  catch { throw new Error("replay bundle contains invalid JSON"); }
}

/** Read only the portable document. No stage is loaded from a case directory. */
async function readPortableBundle(source, stdin) {
  let bundle;
  try {
    bundle = await readReplayInput(source, { stdin });
  } catch (error) {
    error.message = error.message.replace(/^replay /, "Portable review ");
    throw error;
  }
  const { manifest, report, stages } = bundle ?? {};
  validateSavedManifest(manifest);
  requireBundleFilename(manifest.report, "report path");
  if (!isValidRunId(manifest.run_id) || manifest.run_id !== report?.run_id) {
    throw new Error("The exported manifest and report must identify the same run.");
  }
  if (!stages || typeof stages !== "object" || Array.isArray(stages)
      || Object.keys(stages).some(name => !STAGE_NAMES.includes(name))
      || STAGE_NAMES.some(name => (manifest.stages[name].artifact !== null) !== Object.hasOwn(stages, name))) {
    throw new Error("The exported stage records do not match the manifest.");
  }
  return bundle;
}

async function portableComparisonInput(file) {
  const { manifest, report, stages } = await readPortableBundle(file);
  return { summary: summarizeRunData(manifest, report, stages.prove), errors: [] };
}

function runRunsCommand(args, { asJson, outputRoot = DEFAULT_PATHS.outputRoot } = {}) {
  let limit, before;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--json") continue;
    if (flag === "--limit" && limit === undefined) {
      const value = args[++i];
      if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(value)) throw new UsageError("--limit must be an integer from 1 to 50.");
      limit = Number(value);
    } else if (flag === "--before" && before === undefined) {
      before = args[++i];
      if (!isValidRunId(before) || before.length > 255) throw new UsageError("Invalid --before run id.");
    } else {
      throw new UsageError("Unsupported or duplicate runs option. See aas help runs.");
    }
  }

  let runs, page;
  if (limit === undefined && before === undefined) {
    runs = listRuns({ outputRoot });
  } else {
    // Page by directory names, so even a completely unreadable page advances.
    const size = limit ?? 25;
    const ids = listRunIds(outputRoot).filter(id => before === undefined || id < before);
    const scanned = ids.slice(0, size);
    runs = readRunRows(outputRoot, scanned);
    const readable = new Set(runs.map(run => run.run_id));
    page = {
      scanned: scanned.length,
      unavailable: scanned.filter(id => !readable.has(id)),
      next_cursor: ids.length > size ? scanned.at(-1) : null,
    };
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, runs, ...page }, null, 2)}\n`);
  } else {
    if (!runs.length) process.stdout.write(page ? "no readable runs on this page\n" : "no runs yet\n");
    for (const run of runs) {
      process.stdout.write(
        `${run.run_id} exit=${run.exit_code ?? "?"} decide=${run.stages.decide} act=${run.stages.act} prove=${run.stages.prove}\n`,
      );
    }
    if (page) {
      for (const id of page.unavailable) process.stdout.write(`unavailable: ${id}\n`);
      if (page.next_cursor) process.stdout.write(`Continue with --before ${page.next_cursor} --limit ${limit ?? 25}\n`);
    }
  }
  process.exitCode = 0;
}

async function runCasesCommand(args, { asJson, outputRoot = DEFAULT_PATHS.outputRoot } = {}) {
  const { listCasePage, parseCasePageArgs } = await import("./case-review.mjs");
  let pageOptions;
  try { pageOptions = parseCasePageArgs(args); } catch (error) { throw new UsageError(error.message); }
  if ((pageOptions.limit !== undefined && (pageOptions.limit < 1 || pageOptions.limit > 50)) || (pageOptions.before !== undefined && (!isValidRunId(pageOptions.before) || pageOptions.before.length > 255))) throw new UsageError("Invalid history page options.");
  const page = listCasePage({ ...pageOptions, outputRoot }, pageOptions.pages);
  const cases = page.cases;
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...page }, null, 2)}\n`);
  } else if (cases.length === 0) {
    // Filters can exclude every readable case; only a page whose every
    // scanned entry is unavailable has no readable cases.
    const message = page.scanned === 0
      ? "no cases in this page"
      : page.unavailable.length === page.scanned
        ? "no readable cases in this page"
        : "no cases in this page match the filters";
    process.stdout.write(`${message}\n`);
  } else {
    for (const entry of cases) {
      process.stdout.write(
        `${entry.run_id} outcome=${entry.outcome ?? "none"} policy=${entry.policy_id ?? "none"} `
          + `review=${entry.review_verdict ?? "none"} exit=${entry.exit_code ?? "?"}`
          + (entry.artifacts_unreadable.length ? ` unreadable_stages=${entry.artifacts_unreadable.join(",")}` : "")
          + "\n",
      );
    }
  }
  if (!asJson) {
    if (page.rules_unavailable?.length) process.stdout.write("rules unavailable: " + JSON.stringify(page.rules_unavailable) + "\n");
    process.stdout.write(`scanned: ${page.scanned}\n`);
    for (const runId of page.unavailable) process.stdout.write(`unavailable: ${runId}\n`);
    process.stdout.write(`next_cursor: ${page.next_cursor ?? "none"}\n`);
    if (page.next_cursor) process.stdout.write(`Continue with --before ${page.next_cursor} and the same root and page options.\n`);
  }
  process.exitCode = 0;
}

function printComparison(result) {
  process.stdout.write(`comparison: ${result.classification}\n`);
  for (const error of result.errors) process.stdout.write(`  ${error}\n`);
  if (result.classification !== "not-comparable") {
    if (result.differences.length === 0) {
      process.stdout.write("  no compared field differs\n");
    } else {
      for (const difference of result.differences) {
        process.stdout.write(
          `  ${difference.field}: ${JSON.stringify(difference.left)} vs ${JSON.stringify(difference.right)}\n`,
        );
      }
    }
  }
  for (const note of result.notes ?? []) process.stdout.write(`  ${note}\n`);
}

async function runCompareCommand(args, { asJson, outputRoot = DEFAULT_PATHS.outputRoot } = {}) {
  const ids = [];
  const targets = [];
  const required = new Set();
  const present = new Set();
  const allowed = new Set();
  let identical = false;
  let pageLimit, before = null, page;
  const scalarFields = COMPARED_FIELDS.filter(field => field !== "requested_settings" && field !== "stages");
  let againstRoot;
  let bundleFiles;
  let targetMode;
  let format;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--json" || token === "--markdown") {
      if (format) throw new UsageError("Choose one comparison output format");
      format = token;
    } else if (token === "--bundles") {
      if (bundleFiles) throw new UsageError("Use --bundles only once.");
      bundleFiles = [args[++i], args[++i]];
      if (bundleFiles.some(file => !file?.trim() || file.startsWith("-"))) {
        throw new UsageError("Use --bundles with two export files.");
      }
    } else if (token === "--pair-page") {
      const value = args[++i];
      if (targetMode || !/^(?:[1-9]|1[0-9]|2[0-5])$/.test(value)) throw new UsageError("Use one --pair-page size from 1 to 25.");
      targetMode = token;
      pageLimit = Number(value);
    } else if (token === "--before") {
      const id = args[++i];
      if (before !== null || !isValidRunId(id) || id.startsWith("-") || id.length > 255) throw new UsageError("Invalid comparison cursor.");
      before = id;
    } else if (token === "--require-identical") {
      if (identical) throw new UsageError("Use --require-identical once.");
      identical = true;
    } else if (token === "--allow-change") {
      const field = args[++i];
      if (allowed.has(field) || !(COMPARED_FIELDS.includes(field) || field === "components")) {
        throw new UsageError("Choose distinct comparison fields for --allow-change.");
      }
      allowed.add(field);
    } else if (token === "--against" || token === "--pair") {
      if (targetMode && targetMode !== token) throw new UsageError("Choose either --pair or --against");
      targetMode = token;
      const id = args[++i];
      if (!isValidRunId(id) || id.startsWith("-") || targets.includes(id) || targets.length >= 25) {
        throw new UsageError("Use " + token + " with up to 25 distinct run IDs");
      }
      targets.push(id);
    } else if (token === "--against-root") {
      const path = args[++i];
      if (againstRoot !== undefined || !path?.trim() || path.startsWith("--")) {
        throw new UsageError("--against-root requires one output directory path");
      }
      againstRoot = path;
    } else if (token === "--require-present") {
      const field = args[++i];
      if (present.has(field) || !scalarFields.includes(field)) {
        throw new UsageError("Choose distinct scalar fields from " + scalarFields.join(", "));
      }
      present.add(field);
    } else if (token === "--require-same") {
      const field = args[++i];
      if (required.has(field) || !(COMPARED_FIELDS.includes(field) || field === "components")) {
        throw new UsageError("Choose distinct fields from " + [...COMPARED_FIELDS, "components"].join(", "));
      }
      required.add(field);
    } else if (token.startsWith("-")) {
      throw new UsageError(`Unsupported compare option: ${token}`);
    } else ids.push(token);
  }

  if (identical) {
    if (allowed.size || required.size) throw new UsageError("Choose one comparison policy.");
    for (const field of [...COMPARED_FIELDS, "components"]) required.add(field);
  }
  if (allowed.size && required.size) throw new UsageError("Choose either --allow-change or --require-same.");
  if (before !== null && !pageLimit) throw new UsageError("Use --before only with --pair-page.");
  const batch = targets.length > 0 || Boolean(pageLimit);
  const paired = targetMode === "--pair" || Boolean(pageLimit);
  if (paired && (ids.length || !againstRoot)) {
    throw new UsageError("Use --pair or --pair-page with --against-root and no positional run IDs");
  }
  if (bundleFiles && (ids.length || batch || againstRoot !== undefined)) {
    throw new UsageError("Use --bundles without saved runs or store options.");
  }
  if (!paired && !bundleFiles && ids.length !== (batch ? 1 : 2)) {
    throw new UsageError("Usage: aas compare <reference> <run-id> or aas compare <reference> --against <run-id> ...");
  }
  const portable = bundleFiles ? await Promise.all(bundleFiles.map(portableComparisonInput)) : null;
  if (!batch) targets.push(portable ? portable[1].summary.run_id : ids[1]);
  if (!portable) assertRunsDirectory(outputRoot);
  if (againstRoot !== undefined) assertRunsDirectory(againstRoot);
  if (pageLimit) {
    const { pairedRunPage } = await import("./case-review.mjs");
    page = pairedRunPage(outputRoot, againstRoot, before, pageLimit);
    targets.push(...page.candidates);
  }
  const reference = paired ? null : portable?.[0] ?? comparisonInput("left", ids[0], outputRoot);
  const missingFields = summary => [...present].filter(field => {
    const value = summary?.[field];
    return value == null || (typeof value === "string" && !value.trim());
  });
  const comparisons = targets.map((id) => {
    const left = reference ?? comparisonInput("left", id, outputRoot);
    const result = compareSummaries(left, portable?.[1] ?? comparisonInput("right", id, againstRoot ?? outputRoot));
    const changed = result.differences.map(({ field }) => field)
      .filter(field => allowed.size ? !allowed.has(field) : required.has(field));
    const missing = { left: missingFields(result.left), right: missingFields(result.right) };
    return {
      ok: result.classification !== "not-comparable" && changed.length === 0 &&
        missing.left.length === 0 && missing.right.length === 0,
      ...(present.size ? { missing_fields: missing } : {}),
      ...(batch ? { run_id: id } : {}),
      ...(required.size ? { required_differences: changed } : {}),
      ...(allowed.size ? { unexpected_differences: changed } : {}),
      ...result,
    };
  });
  const ok = comparisons.length > 0 && comparisons.every((item) => item.ok);
  if (asJson) {
    const report = paired ? { ok, paired: true, comparisons,
      ...(page ? {scanned: comparisons.length, next_cursor: page.next_cursor} : {}) }
      : batch ? { ok, reference: ids[0], comparisons } : comparisons[0];
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const markdown = format === "--markdown";
    const renderer = markdown ? await import("./case-review.mjs") : null;
    if (page) process.stdout.write("Pairs scanned: " + comparisons.length + " / next cursor: " + (page.next_cursor ?? "(end)") + "\n");
    for (const result of comparisons) {
      if (batch && !markdown) process.stdout.write(`case: ${result.run_id}\n`);
      if (paired && markdown) process.stdout.write("## Pair " + renderer.markdownText(result.run_id) + "\n\n");
      if (markdown) process.stdout.write(renderer.renderComparisonMarkdown(result));
      else printComparison(result);
      if (required.size) {
        const status = result.classification === "not-comparable" ? "unavailable"
          : result.required_differences.join(", ") || "none";
        process.stdout.write(`Required differences: ${status}\n`);
      }
      if (allowed.size) {
        const status = result.classification === "not-comparable" ? "unavailable"
          : result.unexpected_differences.join(", ") || "none";
        process.stdout.write("Unexpected differences: " + status + "\n");
      }
      if (present.size) {
        const absent = Object.entries(result.missing_fields).flatMap(
          ([side, fields]) => fields.map(field => side + "." + field),
        );
        process.stdout.write("Missing fields: " + (absent.join(", ") || "none") + "\n");
      }
      if (batch) process.stdout.write("\n");
    }
  }
  process.exitCode = ok ? 0 : 1;
}

function runPruneCommand(args, { asJson, outputRoot = DEFAULT_PATHS.outputRoot } = {}) {
  let keep = null;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--keep") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) throw new UsageError("Missing value for prune option: --keep");
      if (keep !== null) throw new UsageError("Duplicate prune option: --keep");
      if (!/^[0-9]+$/.test(value) || Number(value) < 1) throw new UsageError("prune requires --keep <positive integer>");
      keep = Number(value);
      index += 1;
    } else if (token === "--dry-run") {
      dryRun = true;
    } else if (token !== "--json") {
      throw new UsageError(`Unsupported prune option: ${token} (expected --keep <n> [--root output-dir] [--dry-run] [--json])`);
    }
  }
  if (keep === null) throw new UsageError("Usage: aas prune --keep <positive integer> [--root output-dir] [--dry-run] [--json]");
  const result = pruneRuns({ keep, dryRun, outputRoot });
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
  } else if (dryRun) {
    process.stdout.write(
      result.removed.length === 0
        ? `would keep ${result.kept.length} run(s); nothing to remove\n`
        : `would remove ${result.removed.length} run(s): ${result.removed.join(", ")}\n`,
    );
  } else {
    process.stdout.write(
      result.removed.length === 0
        ? `kept ${result.kept.length} run(s); nothing removed\n`
        : `removed ${result.removed.length} run(s): ${result.removed.join(", ")}\n`,
    );
  }
  process.exitCode = 0;
}

function printReplayReport(result, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const lines = [
    `replay: ${result.ok ? "verified" : "failed"}`,
    `run: ${result.runId ?? "unknown"}`,
    ...result.checks.map((check) => `check ${check.name}: ${check.passed ? "pass" : "FAIL"} — ${check.detail}`),
  ];
  if (!result.ok && result.reason) lines.push(`reason: ${result.reason}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function runExportCommand(args, { asJson, outputRoot = DEFAULT_PATHS.outputRoot } = {}) {
  let runId = null;
  let out = null;
  let overwrite = false;
  let latest = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--latest") {
      if (latest) throw new UsageError("Duplicate export option: --latest");
      latest = true;
    } else if (token === "--overwrite") {
      if (overwrite) throw new UsageError("Duplicate export option: --overwrite");
      overwrite = true;
    } else if (token === "--json") {
      continue;
    } else if (token === "--out") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) throw new UsageError("Missing value for export option: --out");
      if (out !== null) throw new UsageError("Duplicate export option: --out");
      out = value;
      index += 1;
    } else if (typeof token === "string" && token.startsWith("-")) {
      throw new UsageError(`Unsupported export option: ${token}`);
    } else if (runId !== null) {
      throw new UsageError("export accepts exactly one run id");
    } else if (token.trim() === "") {
      throw new UsageError("export requires a non-empty run id");
    } else {
      runId = token;
    }
  }
  if (latest && runId !== null) throw new UsageError("Choose a run id or --latest.");
  if (!latest && runId === null) throw new UsageError("Usage: aas export <run-id> [--root output-dir] [--out <path>] [--overwrite] [--json] (or use --latest instead of <run-id>)");
  if (overwrite && out === null) throw new UsageError("--overwrite requires --out");
  let bundle;
  try {
    if (latest) {
      runId = readLatestRunId(outputRoot);
      if (runId === null) throw new Error("Latest case pointer is missing or invalid");
    }
    bundle = exportRunBundle(runId, { outputRoot });
  } catch (error) {
    writeCliError(error, { asJson, usage: false });
    process.exitCode = 1;
    return;
  }
  const text = `${JSON.stringify(bundle, null, 2)}\n`;
  if (out === null) {
    process.stdout.write(text);
    process.exitCode = 0;
    return;
  }
  try {
    writeAtomicFile(out, text, { replace: overwrite });
  } catch (error) {
    writeCliError(error, { asJson, usage: false });
    process.exitCode = 1;
    return;
  }
  if (!asJson) process.stdout.write(`exported: ${out}\n`);
  else process.stdout.write(`${JSON.stringify({ ok: true, out }, null, 2)}\n`);
  process.exitCode = 0;
}

async function runReplayCommand(args, { asJson, nodeVersion, stdin } = {}) {
  let source = null;
  let json = false;
  for (const token of args) {
    if (token === "--json") {
      json = true;
    } else if (typeof token === "string" && token.startsWith("-") && token !== "-") {
      throw new UsageError(`Unsupported replay option: ${token}`);
    } else if (source !== null) {
      throw new UsageError("replay accepts exactly one bundle file or -");
    } else {
      source = token;
    }
  }
  if (source === null) throw new UsageError("Usage: aas replay <bundle-file|-> [--json]");
  assertFullStackNodeVersion(nodeVersion === undefined ? {} : { version: nodeVersion });
  let bundleDoc;
  try {
    bundleDoc = await readReplayInput(source, { stdin });
  } catch (error) {
    if (error instanceof UsageError) throw error;
    writeCliError(error, { asJson: json || asJson, usage: false });
    process.exitCode = 1;
    return;
  }
  let result;
  try {
    result = replayBundle(bundleDoc, {});
  } catch (error) {
    writeCliError(error, { asJson: json || asJson, usage: false });
    process.exitCode = 1;
    return;
  }
  printReplayReport(result, json || asJson);
  process.exitCode = result.ok ? 0 : 1;
}

const DOCTOR_USAGE = "Usage: aas doctor [--for demo|replay] [--json]";
const DOCTOR_MODES = new Set(["demo", "replay"]);
const PYTHON_REMEDY = `Install Python ${MIN_PYTHON.join(".")}+ or set AAS_PYTHON to its interpreter`;

function shortSha(commit) {
  return typeof commit === "string" && commit !== "" ? commit.slice(0, 7) : "unknown";
}

function doctorDependencyCheck(classified) {
  const { name } = classified;
  const remove = `remove deps/${name} and run npm run bootstrap`;
  switch (classified.state) {
    case "ready":
      return ["ok", `${classified.commit} detached clean, at the locked commit`, null];
    case "missing":
      return ["blocked", `deps/${name} is missing`, "npm run bootstrap"];
    case "stale":
      return ["blocked", `deps/${name} is at ${shortSha(classified.commit)} but the lock pins ${shortSha(classified.locked_commit)}`, "npm run bootstrap:update"];
    case "missing-entrypoints":
      return ["blocked", `deps/${name} is missing ${classified.missing_entrypoints.join(", ")}`, "npm run bootstrap"];
    case "dirty":
      return ["blocked", `deps/${name} has local changes`, remove];
    case "substituted":
      return ["blocked", `deps/${name} has origin ${classified.origin}, not the locked repository`, remove];
    case "attached":
      return ["blocked", `deps/${name} is on a branch, not detached at the locked commit`, remove];
    default:
      return ["blocked", `deps/${name} cannot be used (${classified.detail ?? classified.state})`, remove];
  }
}

/**
 * Read-only readiness for one workflow. `demo` checks the Node.js floor, a
 * Python 3.11+ interpreter, the lock, and every pinned checkout (spawning git
 * and Python version probes); `replay` checks the Node.js floor and the two
 * verifier entrypoints, and compares each verifier's .git/HEAD with the lock
 * as a warning only, spawning nothing, so it also works on an offline copy.
 * Never clones, installs, builds, runs a stage, or writes a file.
 */
export function runDoctor({
  mode = "demo",
  nodeVersion,
  env = process.env,
  pythonRunner = runCapture,
  command,
  depsDir = DEFAULT_PATHS.deps,
  lockPath = DEFAULT_PATHS.lock,
} = {}) {
  if (!DOCTOR_MODES.has(mode)) throw new UsageError(`--for must be demo or replay. ${DOCTOR_USAGE}`);
  const checks = [];
  const add = (name, status, detail, remedy = null) => checks.push({ name, status, detail, remedy });
  const floor = MIN_FULL_STACK_NODE.join(".");
  try {
    const parsed = assertFullStackNodeVersion(nodeVersion === undefined ? {} : { version: nodeVersion });
    add("node", "ok", `Node.js ${parsed.join(".")} (needs ${floor}+)`);
  } catch (error) {
    add("node", "blocked", error.message, `Install Node.js ${floor} or newer`);
  }
  if (mode === "demo") {
    try {
      const python = selectPython({ runner: pythonRunner, env });
      if (python === null) add("python", "blocked", "No Python interpreter was found for the decide stage", PYTHON_REMEDY);
      else add("python", "ok", `${[python.bin, ...python.prefix].join(" ")} is Python ${python.version.join(".")} (needs ${MIN_PYTHON.join(".")}+)`);
    } catch (error) {
      add("python", "blocked", error.message, PYTHON_REMEDY);
    }
  } else {
    add("python", "not-needed", "replay does not run the decide stage");
  }
  let components = null;
  try {
    components = loadComponentLock(lockPath);
    add("component-lock", "ok", `stack-lock.json pins ${components.map((component) => `${component.name} ${shortSha(component.commit)}`).join(", ")}`);
  } catch (error) {
    // Replay never reads the lock; it only informs the revision comparison.
    add("component-lock", mode === "demo" ? "blocked" : "warning", error.message, "Restore stack-lock.json from the repository");
  }
  if (mode === "demo") {
    let depsUsable = true;
    try {
      assertDependencyDirectory(depsDir);
    } catch (error) {
      depsUsable = false;
      add("deps-directory", "blocked", error.message, "remove deps and run npm run bootstrap");
    }
    if (depsUsable && components !== null) {
      for (const component of components) {
        const classified = classifyDependency(join(depsDir, component.name), {
          ...component,
          expected_entrypoints: [...component.expected_entrypoints, ...(component.post_build_entrypoints ?? [])],
        }, command === undefined ? {} : { command });
        const [status, detail, remedy] = doctorDependencyCheck(classified);
        add(`dependency:${component.name}`, status, detail, remedy);
      }
    }
  } else {
    for (const [name, entrypoint] of VERIFIER_ENTRYPOINTS) {
      const present = existsSync(join(depsDir, name, entrypoint));
      add(`verifier:${name}`, present ? "ok" : "blocked", `deps/${name}/${entrypoint} ${present ? "is present" : "is missing"}`, present ? null : "npm run bootstrap");
      const checkout = readCheckoutCommit(join(depsDir, name));
      const locked = components?.find((component) => component.name === name)?.commit ?? null;
      if (checkout === null) {
        add(`verifier-revision:${name}`, "warning", "revision unknown: no readable detached .git/HEAD (an offline copy, for example); replay does not need it");
      } else if (locked === null) {
        add(`verifier-revision:${name}`, "warning", `${checkout}; the lock is unreadable, so it cannot be compared`);
      } else if (checkout === locked) {
        add(`verifier-revision:${name}`, "ok", `${checkout}, at the locked commit`);
      } else {
        add(`verifier-revision:${name}`, "warning", `${checkout} differs from the lock's ${locked}; cases recorded under other pins still replay`, "npm run bootstrap:update");
      }
    }
  }
  return {
    schema_version: "agent-action-stack.doctor/v1",
    ok: checks.every((check) => check.status !== "blocked"),
    for: mode,
    checks,
  };
}

function parseDoctorArgs(args) {
  let mode = "demo";
  let seenFor = false;
  let seenJson = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--json" && !seenJson) {
      seenJson = true;
    } else if (token === "--for" && !seenFor) {
      seenFor = true;
      const value = args[index + 1];
      if (value === undefined || !DOCTOR_MODES.has(value)) throw new UsageError(`--for must be demo or replay. ${DOCTOR_USAGE}`);
      mode = value;
      index += 1;
    } else {
      throw new UsageError(`Unsupported doctor argument: ${token}. ${DOCTOR_USAGE}`);
    }
  }
  return mode;
}

function printDoctor(result) {
  const lines = [`doctor: ${result.ok ? "ready" : "not ready"} for ${result.for}`];
  for (const check of result.checks) {
    lines.push(`${check.status.padEnd(10)} ${check.name}: ${check.detail}`);
    if (check.remedy) lines.push(`${" ".repeat(11)}remedy: ${check.remedy}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

const VERIFY_ALL_USAGE = "Usage: aas verify --all [--root output-dir] [--before run-id] [--limit 1..50] [--pages 1..10] [--require-verified] [--json]"
  + " or aas verify --select run-id [--select run-id ...] [--root output-dir] [--require-verified] [--json]";

/**
 * `aas verify --all`: re-verify a window of saved cases. Exits 1 when any case
 * is conflicting, unsupported, unreadable, or could not be verified; an
 * unavailable case fails only if the caller requires verified proof.
 */
async function runVerifyAllCommand(args, { asJson, outputRoot, nodeVersion, verifyOptions = {} } = {}) {
  let before = null;
  let limit;
  let pages = 1;
  const selected = [];
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (seen.has(token)) throw new UsageError(`Duplicate verify option: ${token}. ${VERIFY_ALL_USAGE}`);
    if (token === "--select") {
      const id = args[++index];
      if (!isValidRunId(id) || id.length > 255 || selected.includes(id) || selected.length >= 50) {
        throw new UsageError(`Select 1 to 50 distinct run ids. ${VERIFY_ALL_USAGE}`);
      }
      selected.push(id);
    } else if (token === "--all" || token === "--json" || token === "--require-verified") {
      seen.add(token);
    } else if (token === "--before" || token === "--limit" || token === "--pages") {
      seen.add(token);
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) throw new UsageError(`Missing value for verify option: ${token}. ${VERIFY_ALL_USAGE}`);
      index += 1;
      if (token === "--limit") {
        if (!/^[1-9][0-9]?$/.test(value) || Number(value) > 50) throw new UsageError(`--limit must be an integer from 1 to 50. ${VERIFY_ALL_USAGE}`);
        limit = Number(value);
      } else if (token === "--pages") {
        if (!/^(?:[1-9]|10)$/.test(value)) throw new UsageError(`--pages must be an integer from 1 to 10. ${VERIFY_ALL_USAGE}`);
        pages = Number(value);
      } else {
        if (!isValidRunId(value) || value.length > 255) throw new UsageError(`Invalid --before run id. ${VERIFY_ALL_USAGE}`);
        before = value;
      }
    } else {
      throw new UsageError(`verify --all takes no run id or other option: ${token}. ${VERIFY_ALL_USAGE}`);
    }
  }
  if (selected.length && ["--all", "--before", "--limit", "--pages"].some(flag => seen.has(flag))) {
    throw new UsageError(`Cannot paginate an explicit selection. ${VERIFY_ALL_USAGE}`);
  }
  assertFullStackNodeVersion(nodeVersion === undefined ? {} : { version: nodeVersion });
  const { verifyCasePage, VERIFY_FAILING_STATUSES } = await import("./case-review.mjs");
  const page = verifyCasePage({ outputRoot, before, ...(limit === undefined ? {} : { limit }), ...verifyOptions,
    selected: selected.length ? selected : null }, pages);
  const required = seen.has("--require-verified");
  if (required) page.require_verified = true;
  const ok = required ? page.scanned > 0 && page.counts.verified === page.scanned
    : VERIFY_FAILING_STATUSES.every((status) => page.counts[status] === 0);
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok, ...page }, null, 2)}\n`);
  } else {
    const lines = page.verifier.map((entry) => `verifier ${entry.name}: ${entry.checkout_commit ?? "revision unknown"} (lock ${entry.locked_commit ?? "unreadable"})`
      + (entry.matches_lock === false ? " differs from lock" : ""));
    if (page.results.length === 0) lines.push("no cases in this page");
    for (const entry of page.results) {
      const differ = Array.isArray(entry.pins_differ) && entry.pins_differ.length > 0 ? ` (recorded under other pins: ${entry.pins_differ.join(", ")})` : "";
      // Replay reasons already start with their class ("unavailable: ...").
      const text = entry.reason ? clipChildStderr(entry.reason, 300).replace(/\s+/g, " ") : "";
      const reason = text.startsWith(`${entry.status}: `) ? text.slice(entry.status.length + 2) : text;
      lines.push(`${entry.run_id} ${entry.status}${reason ? `: ${reason}` : ""}${differ}`);
    }
    lines.push(`counts: ${Object.entries(page.counts).map(([status, count]) => `${status}=${count}`).join(" ")}`);
    if (required) lines.push(`required verification: ${ok ? "passed" : "failed"}`);
    lines.push(`scanned: ${page.scanned}`);
    lines.push(`next_cursor: ${page.next_cursor ?? "none"}`);
    if (page.next_cursor) lines.push(`Continue with --before ${page.next_cursor} and the same root and page options.`);
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  process.exitCode = ok ? 0 : 1;
}

function parseRootArgs(args) {
  const remaining = [];
  let outputRoot = DEFAULT_PATHS.outputRoot, seen = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "--root") { remaining.push(args[index]); continue; }
    if (seen || !args[index + 1]?.trim() || args[index + 1].startsWith("--")) throw new UsageError("--root requires one output directory path");
    seen = true;
    outputRoot = args[++index];
  }
  return { args: remaining, outputRoot };
}

function unknownCommand(command) {
  const near = suggestCommand(command);
  return new UsageError(`Unknown command: ${command}${near === null ? "" : `. Did you mean ${near}?`}`);
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const command = argv[0] ?? "help";
  const asJson = has(argv, "--json");
  if (isHelpToken(command)) {
    const [topic, ...rest] = argv.slice(1).filter((token) => token !== "--json" && !isHelpFlag(token));
    try {
      if (rest.length > 0) throw new UsageError("Usage: aas help [command | --all]");
      if (topic === undefined) process.stdout.write(overviewText());
      else if (topic === "--all") process.stdout.write(helpText());
      else if (topic === "desk") process.stdout.write(`${(await import("./operator-desk.mjs")).deskHelp()}\n`);
      else if (helpCommands().includes(topic)) process.stdout.write(commandHelp(topic));
      else throw unknownCommand(topic);
      process.exitCode = 0;
    } catch (error) {
      writeCliError(error, { asJson, usage: true });
      process.exitCode = 2;
    }
    return;
  }
  // `aas <command> --help` works for every command. Only demo reads the flag
  // after other options, because it knows which of its options take a value.
  if (helpCommands().includes(command)
    && (isHelpFlag(argv[1]) || (command === "demo" && demoRequestsHelp(argv.slice(1))))) {
    process.stdout.write(commandHelp(command));
    process.exitCode = 0;
    return;
  }
  if (command === "--version" || command === "version") {
    try {
      const rest = argv.slice(1);
      if (rest.length > 1 || rest.some((token) => token !== "--json")) throw new UsageError("Usage: aas --version [--json]");
      const version = stackVersion();
      if (version === null) throw new Error("Orchestrator version unavailable: package.json is missing or unreadable.");
      process.stdout.write(asJson
        ? `${JSON.stringify({ ok: true, name: "agent-action-stack", version })}\n`
        : `agent-action-stack ${version}\n`);
      process.exitCode = 0;
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, { asJson, usage });
      process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command === "latest") {
    try {
      const { args, outputRoot } = parseRootArgs(argv.slice(1));
      if (args.length > 1 || args.some(token => token !== "--json")) throw new UsageError("Usage: aas latest [--root output-dir] [--json]");
      const runId = readLatestRunId(outputRoot);
      if (runId === null) throw new Error("Latest case pointer is missing or invalid");
      exportRunBundle(runId, {outputRoot});
      process.stdout.write(asJson ? JSON.stringify({ok:true,run_id:runId}) + "\n" : runId + "\n");
      process.exitCode = 0;
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, {asJson,usage}); process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command === "verify") {
    try {
      const { args, outputRoot } = parseRootArgs(argv.slice(1));
      if (args.includes("--all") || args.includes("--select")) {
        await runVerifyAllCommand(args, { asJson, outputRoot, nodeVersion: options.nodeVersion, verifyOptions: options.verifyOptions });
        return;
      }
      if (args.includes("--before") || args.includes("--limit") || args.includes("--pages")) throw new UsageError(`--before, --limit and --pages need --all. ${VERIFY_ALL_USAGE}`);
      const ids = args.filter(token => token !== "--json");
      if (ids.length !== 1 || !isValidRunId(ids[0]) || args.filter(token => token === "--json").length > 1) throw new UsageError("Usage: aas verify <run-id> [--root output-dir] [--json]");
      assertFullStackNodeVersion(options.nodeVersion === undefined ? {} : {version:options.nodeVersion});
      const result = replayBundle(exportRunBundle(ids[0], {outputRoot}));
      printReplayReport(result, asJson);
      process.exitCode = result.ok ? 0 : 1;
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, {asJson, usage}); process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command === "doctor") {
    try {
      const mode = parseDoctorArgs(argv.slice(1));
      const result = runDoctor({ mode, nodeVersion: options.nodeVersion, ...(options.doctorOptions ?? {}) });
      if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else printDoctor(result);
      process.exitCode = result.ok ? 0 : 1;
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, { asJson, usage });
      process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command === "inspect") {
    try {
      const { parseInspectArgs, inspectCase, inspectBundle, renderCaseMarkdown, markdownText } = await import("./case-review.mjs");
      const { runId, outputRoot, format, bundle, selected, requireReady } = parseInspectArgs(argv.slice(1));
      const meetsRequirement = review => !requireReady || review.verification_readiness.state === "ready";
      if (selected) {
        const reviews = [];
        const unavailable = [];
        for (const id of selected) {
          try {
            reviews.push(inspectCase(id, { outputRoot }));
          } catch {
            unavailable.push(id);
          }
        }
        const ok = unavailable.length === 0 && reviews.every(meetsRequirement);
        if (format === "json") {
          process.stdout.write(JSON.stringify({ ok, reviews, unavailable }, null, 2) + "\n");
        } else {
          for (const review of reviews) process.stdout.write(renderCaseMarkdown(review) + "\n");
          for (const id of unavailable) process.stdout.write("Unavailable case: " + markdownText(id) + "\n");
        }
        process.exitCode = ok ? 0 : 1;
        return;
      }
      const review = bundle ? inspectBundle(await readPortableBundle(bundle, options.stdin)) : inspectCase(runId, { outputRoot });
      if (bundle && review.verification_readiness.state === "ready") {
        review.verification_readiness.next_step = "Run aas replay on the original export to verify the evidence.";
      }
      const ok = meetsRequirement(review);
      process.stdout.write(format === "json" ? JSON.stringify({ ok, ...review }, null, 2) + "\n" : renderCaseMarkdown(review));
      process.exitCode = ok ? 0 : 1;
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, { asJson, usage }); process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command === "desk") {
    try {
      const { runDesk, deskHelp } = await import("./operator-desk.mjs");
      const { args, outputRoot } = parseRootArgs(argv.slice(1));
      if (args.length === 1 && ["help", "--help", "-h"].includes(args[0])) {
        process.stdout.write(deskHelp() + "\n");
      } else {
        const result = runDesk(args, outputRoot);
        process.stdout.write(JSON.stringify(result) + "\n");
        process.exitCode = result.eligible === false ? 1 : 0;
        return;
      }
      process.exitCode = 0;
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, { asJson: true, usage });
      process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command === "runs" || command === "cases" || command === "insights" || command === "compare" || command === "prune") {
    try {
      if (command === "compare" && argv.includes("--bundles") && argv.includes("--root")) {
        throw new UsageError("Use --bundles without --root.");
      }
      const { args, outputRoot } = parseRootArgs(argv.slice(1));
      if (command === "runs") runRunsCommand(args, { asJson, outputRoot });
      else if (command === "insights") process.exitCode = (await import("./case-insights.mjs")).runInsights(args, outputRoot);
      else if (command === "cases") await runCasesCommand(args, { asJson, outputRoot });
      else if (command === "compare") await runCompareCommand(args, { asJson, outputRoot });
      else runPruneCommand(args, { asJson, outputRoot });
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, { asJson, usage });
      process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command === "export" || command === "replay") {
    try {
      if (command === "export") {
        const { args, outputRoot } = parseRootArgs(argv.slice(1));
        runExportCommand(args, { asJson, outputRoot });
      }
      else {
        await runReplayCommand(argv.slice(1), {
          asJson,
          nodeVersion: options.nodeVersion,
          stdin: options.stdin,
        });
      }
    } catch (error) {
      const usage = error instanceof UsageError;
      writeCliError(error, { asJson, usage });
      process.exitCode = usage ? 2 : 1;
    }
    return;
  }
  if (command !== "demo") {
    writeCliError(unknownCommand(command), { asJson, usage: true });
    process.exitCode = 2;
    return;
  }
  try {
    const demoOptions = parseDemoOptions(argv.slice(1));
    // A refused input file is a usage error even on a broken runtime, and
    // costs no interpreter probe. runDemo reads and digests it again for use.
    if (demoOptions.responseFile !== null) readResponseFile(demoOptions.responseFile);
    if (demoOptions.policyFile !== null) readResponseFile(demoOptions.policyFile, "--policy-file");
    assertFullStackNodeVersion(
      options.nodeVersion === undefined ? {} : { version: options.nodeVersion },
    );
    const python = selectPython();
    const result = await runDemo(argv.slice(1), { ...(python ? { python } : {}) });
    if (asJson) process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
    else printHuman(result.report, result.bundleDir);
    const denied = demoOptions.requirePass && result.report.stages.decide.status !== "passed";
    process.exitCode = result.exitCode || (denied ? 1 : 0);
  } catch (error) {
    const usage = error instanceof UsageError;
    writeCliError(error, { asJson, usage });
    process.exitCode = usage ? 2 : 1;
  }
}

if (isEntrypoint(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ error: { message: error.message } })}\n`);
    process.exitCode = 1;
  });
}
