/** Descriptive statistics over one bounded page. Never invokes a verifier or executes a case. */
import {COMPONENTS, revisionOf, CASE_MEASURES, STAGE_STATUSES, domainOf, listCasePage, utcDay} from './case-review.mjs';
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

export function analyzePage(page) {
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
    const flags=[];
    if (!Number.isSafeInteger(row.exit_code)) flags.push('unknown-exit-code');
    else if (row.exit_code !== 0) flags.push('nonzero-exit');
    if(row.artifacts_unreadable.length){badArtifacts++;flags.push('unreadable-stage-artifact');}
    if(o==='disputed')flags.push('disputed');
    if(flags.length) {
      const item = {run_id:row.run_id, reasons:flags};
      if(row.artifacts_unreadable.length) item.unreadable_stages = [...row.artifacts_unreadable];
      triage.push(item);
    }
    const day = utcDay(row.created_at);
    if(day !== 'undated'){
      count(days,day); dated++;
    }
    if(typeof row.action_id==='string' && row.action_id) {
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
    repeated_action_id_groups:[...actions.values()].filter(g=>g.length>1),
    attention:[...missing,...triage], unreadable:page.unavailable,
    limitations:'One page of recorded metadata, not unique transactions, risk forecasts, authorization or independent receipt verification.'};
}

function actionOutcomes(page, groups) {
  const byRun = new Map(page.cases.map(row => [row.run_id, row.outcome]));
  return groups.map(ids => {
    const outcomes = {}, unknown = [];
    for (const id of ids) {
      const outcome = byRun.get(id);
      if (['settled', 'compensated', 'disputed'].includes(outcome)) {
        (outcomes[outcome] ??= []).push(id);
      } else unknown.push(id);
    }
    const status = Object.keys(outcomes).length > 1 ? 'divergent' : unknown.length ? 'incomplete' : 'consistent';
    return {reference: ids[0], status, outcomes, unknown};
  });
}

function compareDays(rows, dates) {
  const [earlier, later] = dates.map(day => {
    const selected = rows.filter(row => utcDay(row.created_at) === day);
    return {day, readable: selected.length, measures: measures(selected)};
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

function rateLimit(measure, value) {
  if (!Object.hasOwn(CASE_MEASURES, measure) || !/^(?:0|[1-9]\d?|100)(?:\.\d{1,2})?$/.test(value)
      || Number(value) > 100) {
    throw new UsageError('Use --max-rate with a known measure and 0 to 100 percent (up to two decimal places).');
  }
  return {measure, limit_percent: Number(value)};
}

export function runInsights(args, outputRoot) {
  const opt={}, seen=new Set();
  let clean=false;
  let pages=1;
  const caps = [];
  let component, dates, domain;
  for(let i=0;i<args.length;i++){
    const k=args[i];
    if(seen.has(k) && k !== '--max-rate')throw new UsageError('Repeated insights option');
    seen.add(k);
    if(k==='--json' || k==='--by-domain' || k==='--action-outcomes') continue;
    if (k === '--compare-days') {
      dates = [args[++i], args[++i]];
      if (dates.some(day => !day || day === 'undated' || utcDay(day + 'T00:00:00.000Z') !== day)
          || dates[0] >= dates[1]) {
        throw new UsageError('Use --compare-days with two different UTC dates (YYYY-MM-DD), earlier first.');
      }
      continue;
    }
    if (k === '--rate-domain') {
      domain = args[++i];
      if (!['inventory', 'refund', 'unknown'].includes(domain)) {
        throw new UsageError('Choose a rate domain of inventory, refund or unknown.');
      }
      continue;
    }
    if (k === '--max-rate') {
      const cap = rateLimit(args[++i], args[++i]);
      if (caps.some(item => item.measure === cap.measure)) throw new UsageError('Use one limit per measure.');
      caps.push(cap);
      continue;
    }
    if(k==='--by-revision'){
      component=args[++i];
      if(!COMPONENTS.includes(component)) throw new UsageError('Choose a component: '+COMPONENTS.join(', '));
      continue;
    }
    if(k==='--require-readable'){clean=true;continue;}
    if(!['--before','--limit','--pages'].includes(k) || i+1===args.length) throw new UsageError('Usage: aas insights [--before id] [--limit 1..50] [--pages 1..10] [--compare-days earlier later] [--max-rate measure percent] [--action-outcomes] [--by-domain] [--by-revision component] [--require-readable] [--json]');
    const v=args[++i];
    if(k==='--before'){ if(!isValidRunId(v)||v.length>255)throw new UsageError('Invalid cursor'); opt.before=v;}
    if(k==='--limit'){ if(!/^[1-9]\d?$/.test(v)||Number(v)>50)throw new UsageError('Invalid limit'); opt.limit=Number(v);}
    if(k==='--pages'){
      if(!/^(?:[1-9]|10)$/.test(v)) throw new UsageError('Pages must be an integer from 1 to 10.');
      pages=Number(v);
    }
  }
  if (domain && !caps.length) throw new UsageError('--rate-domain requires --max-rate.');
  const page=listCasePage({outputRoot,...opt}, pages);
  const report=analyzePage(page);
  if (seen.has('--action-outcomes')) {
    report.action_outcomes = actionOutcomes(page, report.repeated_action_id_groups);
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
  if (caps.length) {
    const selected = report.day_comparison?.later;
    const population = domain
      ? measures(page.cases.filter(row => domainOf(row) === domain &&
          (!selected || utcDay(row.created_at) === selected.day)))
      : selected?.measures ?? report.measures;
    for (const cap of caps) {
      const observed = population[cap.measure];
      // Compare counts in basis points before rounding any displayed percentage.
      const exceeded = observed.numerator * 10000 > Math.round(cap.limit_percent * 100) * observed.denominator;
      const decision = !observed.denominator ? 'no-data' : exceeded ? 'exceeded' : 'within';
      decisions.push({...cap, domain, scope: selected?.day ?? 'window', observed, decision});
    }
    if (decisions.length === 1) report.max_rate = decisions[0];
    else report.max_rates = decisions;
  }
  const readable = report.scanned>0 && report.coverage.numerator===report.scanned && !report.readable_cases_with_unreadable_stage;
  const passed = (!clean || readable) && decisions.every(item => item.decision === 'within');
  if(seen.has('--json')) console.log(JSON.stringify({ok:passed, ...report},null,2));
  else {
    const scope = pages > 1 ? 'up to '+pages+' pages' : 'one page';
    console.log('Case insights: '+report.readable+'/'+report.scanned+' readable ('+scope+')');
    for(const [name,value] of Object.entries(report.measures))console.log(name+': '+value.numerator+'/'+value.denominator);
    const comparisons = report.day_comparison
      ? [['', report.day_comparison], ...Object.entries(report.day_comparisons_by_domain ?? {})] : [];
    for (const [label, {earlier, later, change_points}] of comparisons) {
      console.log((label ? label + ' ' : '') + 'UTC comparison: ' + earlier.day + ' to ' + later.day);
      for (const [name, points] of Object.entries(change_points)) {
        const a = earlier.measures[name], b = later.measures[name];
        console.log(name + ': ' + a.numerator + '/' + a.denominator + ' to ' + b.numerator + '/' + b.denominator
          + ' (' + (points === null ? 'no comparison' : points + ' percentage points') + ')');
      }
    }
    for (const cap of decisions) {
      const {scope, observed, decision} = cap;
      console.log((domain ? domain + ' ' : '') + scope + ' ' + cap.measure + ' ' + observed.numerator + '/' + observed.denominator
        + ' maximum ' + cap.limit_percent + '%: ' + decision);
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
