/** Descriptive statistics over one bounded page. Never invokes a verifier or executes a case. */
import {listCasePage} from './case-review.mjs';
import {UsageError, isValidRunId} from './aas.mjs';

const COMPONENTS = ['constitutional-agent-testbench','consequence-rail','mandatebound'];
const STAGES = ['decide','act','prove'];
const STAGE_STATUSES = ['passed','failed','error','skipped'];
const bucket = (s, labels) => labels.includes(s) ? s : 'unknown';
const count = (obj, k) => { obj[k] = (obj[k] ?? 0) + 1; };
const rate = (numerator, denominator) => ({numerator, denominator,
  percent: denominator ? Math.round(numerator * 10000 / denominator) / 100 : null});

const domainOf = row => bucket(row.domain, ['refund','inventory']);

function measures(rows) {
  const exits = rows.filter(row => Number.isSafeInteger(row.exit_code));
  const decisions = exits.filter(({stages}) =>
    STAGE_STATUSES.includes(stages.decide) && STAGE_STATUSES.includes(stages.act));
  const stops = decisions.filter(({exit_code, stages}) =>
    exit_code === 0 && stages.decide === 'failed' && stages.act === 'skipped');
  const active = rows.filter(row => ['settled','compensated','disputed'].includes(row.outcome));
  return {
    policy_stop:rate(stops.length, decisions.length),
    nonzero_exit:rate(exits.filter(row => row.exit_code !== 0).length, exits.length),
    compensation_among_recorded_outcomes:rate(active.filter(row => row.outcome === 'compensated').length, active.length)
  };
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
    if(typeof row.created_at==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.created_at) &&
       Number.isFinite(Date.parse(row.created_at)) && new Date(row.created_at).toISOString()===row.created_at){
      count(days,row.created_at.slice(0,10)); dated++;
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

export function runInsights(args, outputRoot) {
  const opt={}, seen=new Set();
  let clean=false;
  let pages=1;
  for(let i=0;i<args.length;i++){
    const k=args[i];
    if(seen.has(k))throw new UsageError('Repeated insights option');
    seen.add(k);
    if(k==='--json' || k==='--by-domain') continue;
    if(k==='--require-readable'){clean=true;continue;}
    if(!['--before','--limit','--pages'].includes(k) || i+1===args.length) throw new UsageError('Usage: aas insights [--before id] [--limit 1..50] [--pages 1..10] [--by-domain] [--require-readable] [--json]');
    const v=args[++i];
    if(k==='--before'){ if(!isValidRunId(v)||v.length>255)throw new UsageError('Invalid cursor'); opt.before=v;}
    if(k==='--limit'){ if(!/^[1-9]\d?$/.test(v)||Number(v)>50)throw new UsageError('Invalid limit'); opt.limit=Number(v);}
    if(k==='--pages'){
      if(!/^(?:[1-9]|10)$/.test(v)) throw new UsageError('Pages must be an integer from 1 to 10.');
      pages=Number(v);
    }
  }
  const page=listCasePage({outputRoot,...opt}, pages);
  const report=analyzePage(page);
  if(seen.has('--by-domain')) {
    report.measures_by_domain=Object.fromEntries(Object.keys(report.results.domains).map(domain =>
      [domain, measures(page.cases.filter(row => domainOf(row) === domain))]));
  }
  if(pages > 1) report.limitations='Rates use the recorded inputs for each measure. Repeated IDs are grouped across the selected window.';
  const passed=!clean || (report.scanned>0 && report.coverage.numerator===report.scanned && !report.readable_cases_with_unreadable_stage);
  if(seen.has('--json')) console.log(JSON.stringify({ok:passed, ...report},null,2));
  else {
    const scope = pages > 1 ? 'up to '+pages+' pages' : 'one page';
    console.log('Case insights: '+report.readable+'/'+report.scanned+' readable ('+scope+')');
    for(const [name,value] of Object.entries(report.measures))console.log(name+': '+value.numerator+'/'+value.denominator);
    for(const [domain,stats] of Object.entries(report.measures_by_domain ?? {})) {
      for(const [name,value] of Object.entries(stats)) console.log(domain+' '+name+': '+value.numerator+'/'+value.denominator);
    }
    for(const [name,value] of Object.entries(report.results))console.log(name+': '+JSON.stringify(value));
    console.log('UTC days: '+JSON.stringify(report.days_utc)+'; undated: '+report.missing_canonical_timestamp);
    console.log('Recorded component revision counts: '+JSON.stringify(report.recorded_component_revision_counts));
    console.log('Repeated action ID groups: '+JSON.stringify(report.repeated_action_id_groups));
    for(const item of report.attention) {
      const stages = item.unreadable_stages ? ' (unreadable stages: '+item.unreadable_stages.join(', ')+')' : '';
      console.log('Review '+item.run_id+': '+item.reasons.join(', ')+stages);
    }
    console.log('Next cursor: '+(report.next_cursor??'none'));
    console.log(report.limitations);
  }
  return passed ? 0 : 1;
}
