/** Descriptive statistics over one bounded page. Never invokes a verifier or executes a case. */
import {caseAttention, COMPONENTS, revisionOf, CASE_MEASURES, STAGE_STATUSES, domainOf, listCasePage, utcDay} from './case-review.mjs';
import {UsageError, isValidRunId} from './aas.mjs';

const STAGES = ['decide','act','prove'];
const bucket = (s, labels) => labels.includes(s) ? s : 'unknown';
const count = (obj, k) => { obj[k] = (obj[k] ?? 0) + 1; };
const rate = (numerator, denominator) => ({numerator, denominator,
  percent: denominator ? Math.round(numerator * 10000 / denominator) / 100 : null});

function measures(rows) {
  return Object.fromEntries(Object.entries(CASE_MEASURES).map(([name, classify]) => {
    const values = rows.map(classify);
    return [name, rate(values.filter(value => value === true).length, values.filter(value => value !== null).length)];
  }));
}

export function analyzePage(page, {includeActions = false} = {}) {
  const outcomes={}, domains={}, stages=Object.fromEntries(STAGES.map(s=>[s,{}])), modes={}, days={};
  const pins=new Map(COMPONENTS.map(c=>[c,new Set()]));
  const actions=new Map(), cohort={}, triage=[];
  let badArtifacts=0, dated=0;
  for(const row of page.cases){
    const d=domainOf(row);
    const o=row.outcome===null?'none':bucket(row.outcome,['settled','compensated','disputed']);
    count(domains,d); count(outcomes,o); count(modes,row.prove_mode===null?'none':bucket(row.prove_mode,['rail-review','simulate']));
    cohort[d]??={}; count(cohort[d],o);
    for(const s of STAGES) count(stages[s],bucket(row.stages[s],STAGE_STATUSES));
    const flags = caseAttention(row);
    if (row.artifacts_unreadable.length) badArtifacts++;
    if(flags.length) {
      const item = {run_id:row.run_id, reasons:flags};
      if(row.artifacts_unreadable.length) item.unreadable_stages = [...row.artifacts_unreadable];
      triage.push(item);
    }
    const day = utcDay(row.created_at);
    if(day !== 'undated'){
      count(days,day); dated++;
    }
    if(typeof row.action_id==='string' && row.action_id.trim()) {
      if(!actions.has(row.action_id))actions.set(row.action_id,[]);
      actions.get(row.action_id).push(row.run_id);
    }
    for(const c of row.components){
      if(pins.has(c.name) && typeof c.commit==='string' && /^[a-fA-F0-9]{40}$/.test(c.commit)) pins.get(c.name).add(c.commit.toLowerCase());
    }
  }
  const missing=page.unavailable.map(run_id=>({run_id,reasons:['unreadable-case']}));
  const readable=page.cases.length;
  return {schema:'agent-action-stack.insights/v1', scanned:page.scanned, readable, next_cursor:page.next_cursor,
    coverage:rate(readable,page.scanned), readable_cases_with_unreadable_stage:badArtifacts,
    results:{outcomes,domains,by_domain:cohort,stage_statuses:stages,prove_modes:modes},
    measures:measures(page.cases),
    days_utc:Object.fromEntries(Object.entries(days).sort()), missing_canonical_timestamp:readable-dated,
    recorded_component_revision_counts:Object.fromEntries([...pins].map(([n,s])=>[n,s.size])),
    ...(includeActions ? actionOutcomes(page, [...actions.values()]) : {}),
    repeated_action_id_groups:[...actions.values()].filter(g=>g.length>1),
    attention:[...missing,...triage], unreadable:page.unavailable,
    limitations:'One page of recorded metadata, not unique transactions, risk forecasts, authorization or independent receipt verification.'};
}

function actionOutcomes(page, groups) {
  const byRun = new Map(page.cases.map(row => [row.run_id, row.outcome]));
  const summary = {distinct_ids:groups.length, outcomes:{}, divergent:[], incomplete:[],
    missing_id:page.cases.filter(row => typeof row.action_id !== 'string' || !row.action_id.trim()).map(row => row.run_id)};
  const repeated = [];
  for (const ids of groups) {
    const outcomes = {}, unknown = [];
    for (const id of ids) {
      const outcome = byRun.get(id);
      if (['settled', 'compensated', 'disputed'].includes(outcome)) {
        (outcomes[outcome] ??= []).push(id);
      } else unknown.push(id);
    }
    const status = Object.keys(outcomes).length > 1 ? 'divergent' : unknown.length ? 'incomplete' : 'consistent';
    if (status === 'consistent') count(summary.outcomes, Object.keys(outcomes)[0]);
    else summary[status].push(ids[0]);
    if (ids.length > 1) repeated.push({reference:ids[0], status, outcomes, unknown});
  }
  return {action_outcomes:repeated, action_summary:summary};
}

function inPeriod(row, [start, end]) {
  const day = utcDay(row.created_at);
  return day !== 'undated' && day >= start && day <= end;
}

const periodLabel = period => period.day ?? period.start + '..' + period.end;

function compareDays(rows, dates) {
  const [earlier, later] = dates.map(bounds => {
    const [start, end] = bounds;
    const selected = rows.filter(row => inPeriod(row, bounds));
    const period = start === end ? {day:start} : {start, end};
    return {...period, readable: selected.length, measures: measures(selected)};
  });
  const change_points = {};
  for (const name of Object.keys(CASE_MEASURES)) {
    const a = earlier.measures[name], b = later.measures[name];
    const denominator = a.denominator * b.denominator;
    const difference = b.numerator * a.denominator - a.numerator * b.denominator;
    change_points[name] = denominator ? Math.round(difference * 10000 / denominator) / 100 : null;
  }
  return {earlier, later, change_points};
}

function rateLimit(measure, value, flag) {
  if (!Object.hasOwn(CASE_MEASURES, measure) || !/^(?:0|[1-9]\d?|100)(?:\.\d{1,2})?$/.test(value)
      || Number(value) > 100) {
    throw new UsageError('Use ' + flag + ' with a known measure and a limit from 0 to 100 (up to two decimal places).');
  }
  return {measure, limit_percent: Number(value)};
}

function ruleFailures(page) {
  const groups = new Map(), unavailable = [...page.unavailable];
  for (const row of page.cases) {
    if (row.failed_rule_ids === null) {
      unavailable.push(row.run_id);
      continue;
    }
    const policy_id = typeof row.policy_id === 'string' ? row.policy_id : null;
    for (const rule_id of row.failed_rule_ids) {
      const key = JSON.stringify([policy_id, rule_id]);
      if (!groups.has(key)) groups.set(key, {policy_id, rule_id, count: 0, run_ids: []});
      const group = groups.get(key);
      group.count++;
      group.run_ids.push(row.run_id);
    }
  }
  return {measured: page.scanned - unavailable.length, unavailable,
    groups: [...groups.values()].sort((a, b) => b.count - a.count)};
}

export function runInsights(args, outputRoot) {
  const opt={}, seen=new Set();
  let clean=false;
  let pages=1;
  const caps = [], increases = [];
  let minimum;
  let component, dates, domain, revision, policy;
  for(let i=0;i<args.length;i++){
    const k=args[i];
    if(seen.has(k) && !['--max-rate', '--max-increase', '--select'].includes(k))throw new UsageError('Repeated insights option');
    seen.add(k);
    if(k==='--failed-rules') { opt.includeRules = true; continue; }
    if(k==='--json' || k==='--by-domain' || k==='--action-outcomes' || k==='--require-consistent-actions') continue;
    if (k === '--compare-days' || k === '--compare-periods') {
      if (dates) throw new UsageError('Choose one UTC comparison.');
      const start = args[++i], end = k === '--compare-days' ? start : args[++i];
      const next = args[++i], last = k === '--compare-days' ? next : args[++i];
      if ([start, end, next, last].some(day => !day || day === 'undated' || utcDay(day + 'T00:00:00.000Z') !== day)
          || start > end || end >= next || next > last) {
        throw new UsageError('Use ordered, non-overlapping UTC dates (YYYY-MM-DD), earlier period first.');
      }
      dates = [[start, end], [next, last]];
      continue;
    }
    if (k === '--select') {
      (opt.selected ??= []).push(args[++i]);
      continue;
    }
    if (k === '--rate-policy') {
      policy = args[++i];
      if (!policy?.trim() || policy.startsWith('--')) throw new UsageError('Provide a recorded policy ID.');
      continue;
    }
    if (k === '--rate-revision') {
      const name = args[++i], commit = args[++i];
      if (!COMPONENTS.includes(name) || !/^[a-fA-F0-9]{40}$/.test(commit ?? '')) {
        throw new UsageError('Use --rate-revision with a known component and full commit.');
      }
      revision = {component:name, commit:commit.toLowerCase()};
      continue;
    }
    if (k === '--rate-domain') {
      domain = args[++i];
      if (!['inventory', 'refund', 'unknown'].includes(domain)) {
        throw new UsageError('Choose a rate domain of inventory, refund or unknown.');
      }
      continue;
    }
    if (k === '--min-sample') {
      const value = args[++i];
      if (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > 500) throw new UsageError('Choose 1 to 500 eligible cases.');
      minimum = Number(value);
      continue;
    }
    if (k === '--max-rate' || k === '--max-increase') {
      const cap = rateLimit(args[++i], args[++i], k);
      const group = k === '--max-rate' ? caps : increases;
      if (group.some(item => item.measure === cap.measure)) throw new UsageError('Use one limit of each kind per measure.');
      group.push(cap);
      continue;
    }
    if(k==='--by-revision'){
      component=args[++i];
      if(!COMPONENTS.includes(component)) throw new UsageError('Choose a component: '+COMPONENTS.join(', '));
      continue;
    }
    if(k==='--require-readable'){clean=true;continue;}
    if(!['--before','--limit','--pages'].includes(k) || i+1===args.length) throw new UsageError('Usage: aas insights [--select id ...] [--rate-policy ID] [--before id] [--limit 1..50] [--pages 1..10] [--compare-days earlier later | --compare-periods start end start end] [--rate-revision component sha] [--max-rate measure percent] [--max-increase measure points] [--min-sample N] [--action-outcomes] [--failed-rules] [--require-consistent-actions] [--by-domain] [--by-revision component] [--require-readable] [--json]');
    const v=args[++i];
    if(k==='--before'){ if(!isValidRunId(v)||v.length>255)throw new UsageError('Invalid cursor'); opt.before=v;}
    if(k==='--limit'){ if(!/^[1-9]\d?$/.test(v)||Number(v)>50)throw new UsageError('Invalid limit'); opt.limit=Number(v);}
    if(k==='--pages'){
      if(!/^(?:[1-9]|10)$/.test(v)) throw new UsageError('Pages must be an integer from 1 to 10.');
      pages=Number(v);
    }
  }
  if (opt.selected && ['--before', '--limit', '--pages'].some(key => seen.has(key))) {
    throw new UsageError('Cannot paginate an explicit selection.');
  }
  if (increases.length && !dates) throw new UsageError('--max-increase requires a UTC comparison.');
  if ((policy || revision || domain || minimum) && !caps.length && !increases.length) {
    throw new UsageError('Rate filters and --min-sample require --max-rate or --max-increase.');
  }
  const page=listCasePage({outputRoot,...opt}, pages);
  const requireActions = seen.has('--require-consistent-actions');
  const report=analyzePage(page, {includeActions:requireActions || seen.has('--action-outcomes')});
  if (opt.includeRules) report.failed_rules = ruleFailures(page);
  if (opt.selected) {
    report.selected = opt.selected;
    report.limitations = 'Only the selected saved cases. Unreadable IDs do not contribute to rates.';
  }
  if(seen.has('--by-domain')) {
    const groups = Object.keys(report.results.domains).map(key =>
      [key, page.cases.filter(row => domainOf(row) === key)]);
    report.measures_by_domain = Object.fromEntries(groups.map(([key, rows]) => [key, measures(rows)]));
    if (dates) {
      report.day_comparisons_by_domain = Object.fromEntries(groups.map(([key, rows]) =>
        [key, compareDays(rows, dates)]));
    }
  }
  if(component) {
    const groups = new Map();
    for (const row of page.cases) {
      const revision = revisionOf(row, component);
      if (!groups.has(revision)) groups.set(revision, []);
      groups.get(revision).push(row);
    }
    report.measures_by_revision = {[component]: Object.fromEntries(
      [...groups].map(([revision, rows]) => [revision, {cases: rows.length, measures: measures(rows)}]))};
  }
  if(pages > 1) report.limitations='Rates use the recorded inputs for each measure. Repeated IDs are grouped across the selected window.';
  if (dates) report.day_comparison = compareDays(page.cases, dates);
  const decisions = [];
  const matches = row => (!domain || domainOf(row) === domain) &&
    (!policy || row.policy_id === policy) && (!revision || revisionOf(row, revision.component) === revision.commit);
  const filters = {domain, ...(policy && {policy_id:policy}), ...(revision && {revision})};
  if (increases.length) {
    const scoped = compareDays(page.cases.filter(matches), dates);
    report.max_increases = increases.map(({measure, limit_percent:limit_points}) => {
      const earlier = scoped.earlier.measures[measure], later = scoped.later.measures[measure];
      const product = earlier.denominator * later.denominator;
      const delta = later.numerator * earlier.denominator - earlier.numerator * later.denominator;
      const shortfall = minimum && {earlier:Math.max(0, minimum - earlier.denominator),
        later:Math.max(0, minimum - later.denominator)};
      // Compare integer cross-products before rounding either rate for display.
      const decision = !product ? 'no-data' : shortfall?.earlier || shortfall?.later ? 'insufficient'
        : delta * 10000 > Math.round(limit_points * 100) * product ? 'exceeded' : 'within';
      return {measure, limit_points, ...filters, earlier, later, change_points:scoped.change_points[measure],
        ...(minimum && {min_sample:minimum, sample_shortfall:shortfall}), decision};
    });
  }
  if (caps.length) {
    const selected = report.day_comparison?.later;
    const population = page.cases.filter(row => matches(row) && (!selected || inPeriod(row, dates[1])));
    for (const cap of caps) {
      const counted_run_ids = [], excluded_run_ids = [];
      for (const row of population) {
        const value = CASE_MEASURES[cap.measure](row);
        if (value === true) counted_run_ids.push(row.run_id);
        else if (value === null) excluded_run_ids.push(row.run_id);
      }
      const observed = rate(counted_run_ids.length, population.length - excluded_run_ids.length);
      // Use the exact ceiling in basis points at this fixed denominator.
      const maximum_count = observed.denominator
        ? Math.floor(Math.round(cap.limit_percent * 100) * observed.denominator / 10000) : null;
      const excess_count = maximum_count === null ? null : Math.max(0, observed.numerator - maximum_count);
      const shortfall = minimum && Math.max(0, minimum - observed.denominator);
      const decision = excess_count === null ? 'no-data' : shortfall ? 'insufficient' : excess_count ? 'exceeded' : 'within';
      decisions.push({...cap, ...filters, ...(minimum && {min_sample:minimum, sample_shortfall:shortfall}),
        scope: selected ? periodLabel(selected) : 'window', observed, decision,
        maximum_count, excess_count, counted_run_ids, excluded_run_ids});
    }
    if (decisions.length === 1) report.max_rate = decisions[0];
    else report.max_rates = decisions;
  }
  const readable = report.scanned>0 && report.coverage.numerator===report.scanned && !report.readable_cases_with_unreadable_stage;
  if (requireActions) {
    const {divergent, incomplete, missing_id} = report.action_summary;
    report.consistent_actions = readable && !divergent.length && !incomplete.length && !missing_id.length;
  }
  const passed = (!clean || readable) && report.consistent_actions !== false &&
    [...decisions, ...(report.max_increases ?? [])].every(item => item.decision === 'within');
  if(seen.has('--json')) console.log(JSON.stringify({ok:passed, ...report},null,2));
  else {
    const scope = opt.selected ? 'selected IDs' : pages > 1 ? 'up to '+pages+' pages' : 'one page';
    console.log('Case insights: '+report.readable+'/'+report.scanned+' readable ('+scope+')');
    for(const [name,value] of Object.entries(report.measures))console.log(name+': '+value.numerator+'/'+value.denominator);
    const comparisons = report.day_comparison
      ? [['', report.day_comparison], ...Object.entries(report.day_comparisons_by_domain ?? {})] : [];
    for (const [label, {earlier, later, change_points}] of comparisons) {
      console.log((label ? label + ' ' : '') + 'UTC comparison: ' + periodLabel(earlier) + ' to ' + periodLabel(later));
      for (const [name, points] of Object.entries(change_points)) {
        const a = earlier.measures[name], b = later.measures[name];
        console.log(name + ': ' + a.numerator + '/' + a.denominator + ' to ' + b.numerator + '/' + b.denominator
          + ' (' + (points === null ? 'no comparison' : points + ' percentage points') + ')');
      }
    }
    for (const change of report.max_increases ?? []) {
      console.log('Rate increase: ' + change.measure + ' (maximum ' + change.limit_points + ' points): '
        + change.decision + ' ' + JSON.stringify(change));
    }
    for (const cap of decisions) {
      if (minimum) console.log('Minimum sample: ' + minimum + ', shortfall: ' + cap.sample_shortfall);
      const {scope, observed, decision} = cap;
      if (policy) console.log('Rate policy: ' + JSON.stringify(policy));
      if (revision) console.log('Rate revision: ' + revision.component + ' ' + revision.commit);
      console.log((domain ? domain + ' ' : '') + scope + ' ' + cap.measure + ' ' + observed.numerator + '/' + observed.denominator
        + ' maximum ' + cap.limit_percent + '%: ' + decision);
      console.log('  Excess count: '+(cap.excess_count ?? 'n/a')+' (allowed '+(cap.maximum_count ?? 'n/a')+')');
      console.log('  Counted: '+JSON.stringify(cap.counted_run_ids)+' excluded: '+JSON.stringify(cap.excluded_run_ids));
    }
    for(const [domain,stats] of Object.entries(report.measures_by_domain ?? {})) {
      for(const [name,value] of Object.entries(stats)) console.log(domain+' '+name+': '+value.numerator+'/'+value.denominator);
    }
    for(const [revision,group] of Object.entries(report.measures_by_revision?.[component] ?? {})) {
      console.log(component+' '+revision+' ('+group.cases+' cases)');
      for(const [name,value] of Object.entries(group.measures)) console.log('  '+name+': '+value.numerator+'/'+value.denominator);
    }
    for(const [name,value] of Object.entries(report.results))console.log(name+': '+JSON.stringify(value));
    console.log('UTC days: '+JSON.stringify(report.days_utc)+'; undated: '+report.missing_canonical_timestamp);
    console.log('Recorded component revision counts: '+JSON.stringify(report.recorded_component_revision_counts));
    console.log('Repeated action ID groups: '+JSON.stringify(report.repeated_action_id_groups));
    if (requireActions) console.log('Consistent actions: ' + (report.consistent_actions ? 'yes' : 'no'));
    if (report.failed_rules) {
      const {measured, unavailable, groups} = report.failed_rules;
      console.log('Cases with rule results: ' + measured + '/' + page.scanned);
      console.log('Rule results unavailable: ' + JSON.stringify(unavailable));
      for (const group of groups) console.log('Failed rule: ' + JSON.stringify(group));
    }
    if (report.action_summary) console.log('Distinct action IDs: '+JSON.stringify(report.action_summary));
    for (const group of report.action_outcomes ?? []) {
      console.log('Action from '+group.reference+' ('+group.status+'): '+JSON.stringify(group.outcomes)+' unknown='+JSON.stringify(group.unknown));
    }
    for(const item of report.attention) {
      const stages = item.unreadable_stages ? ' (unreadable stages: '+item.unreadable_stages.join(', ')+')' : '';
      console.log('Review '+item.run_id+': '+item.reasons.join(', ')+stages);
    }
    console.log('Next cursor: '+(report.next_cursor??'none'));
    console.log(report.limitations);
  }
  return passed ? 0 : 1;
}
