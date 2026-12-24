import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {analyzePage} from '../bin/case-insights.mjs';
import {runDemo} from '../bin/aas.mjs';

const cli=fileURLToPath(new URL('../bin/aas.mjs',import.meta.url));

function writeCase(root, id, overrides = {}) {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/v0.3.0-pins-disputed-review.json', import.meta.url)));
  const dir = join(root, 'runs', id);
  mkdirSync(join(dir, 'stages'), {recursive:true});
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({...fixture.manifest, run_id:id, ...overrides}));
  writeFileSync(join(dir, fixture.manifest.report), JSON.stringify({...fixture.report, run_id:id}));
  for (const [stage, record] of Object.entries(fixture.manifest.stages)) {
    if (record.artifact) writeFileSync(join(dir, record.artifact), JSON.stringify(fixture.stages[stage]));
  }
}

test('pool UTC periods and check one revision without changing the scan', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-periods-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const pin = 'b'.repeat(40);
  for (let i = 0; i < 12; i++) {
    const id = 'run-' + String(i).padStart(2, '0');
    const day = i === 0 ? 1 : i < 10 ? 2 : i - 7;
    writeCase(root, id, {exit_code:Number(i === 0 || i === 10), created_at:'2026-02-0'+day+'T03:00:00.000Z'});
    const file = join(root, 'runs', id, 'report.json');
    const report = JSON.parse(readFileSync(file));
    report.component_provenance = [{name:'mandatebound',commit:i === 10 ? pin : 'a'.repeat(40)}];
    writeFileSync(file, JSON.stringify(report));
  }
  const run = (...args) => spawnSync(process.execPath,
    [cli, 'insights', '--root', root, '--json', ...args], {encoding:'utf8'});
  const cap = ['--max-rate','nonzero_exit','50'];
  const ranges = ['--compare-periods','2026-02-01','2026-02-02','2026-02-03','2026-02-04'];
  const pooled = run(...ranges, ...cap, '--by-domain');
  assert.equal(pooled.status, 0);
  const data = JSON.parse(pooled.stdout);
  assert.equal(data.day_comparison.earlier.measures.nonzero_exit.percent, 10);
  assert.equal(data.day_comparison.change_points.nonzero_exit, 40);
  assert.equal(data.max_rate.observed.denominator, 2);
  const selected = run(...ranges, ...cap, '--rate-revision', 'mandatebound', pin.toUpperCase());
  assert.equal(selected.status, 1);
  const scoped = JSON.parse(selected.stdout);
  assert.deepEqual(scoped.max_rate.counted_run_ids, ['run-10']);
  assert.equal(scoped.max_rate.observed.denominator, 1);
  assert.deepEqual(scoped.coverage, data.coverage);
  const absent = run(...cap, '--rate-revision','mandatebound','f'.repeat(40));
  assert.equal(absent.status, 1);
  assert.equal(JSON.parse(absent.stdout).max_rate.decision, 'no-data');
  assert.equal(run('--rate-revision','mandatebound',pin).status, 2);
  assert.equal(run(...ranges,'--compare-days',...ranges.slice(1,3)).status, 2);
  assert.equal(run(...ranges.slice(0,3), '2026-02-02', '2026-02-05').status, 2);
});

test('apply a rate ceiling to a single domain within the selected window and day', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-rate-domain-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (let i = 0; i < 10; i++) {
    const id = 'run-' + i;
    writeCase(root, id, {exit_code: Number(i === 9),
      created_at: i === 9 ? '2026-01-01T12:00:00.000Z' : '2026-01-02T12:00:00.000Z'});
    const dir = join(root, 'runs', id);
    const file = join(dir, JSON.parse(readFileSync(join(dir, 'manifest.json'))).report);
    writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), domain:i === 9 ? 'refund' : 'inventory'}));
  }
  const run = (...args) => spawnSync(process.execPath, [cli, 'insights', '--root', root, '--json',
    '--limit', '5', '--pages', '2', ...args], {encoding:'utf8'});
  const cap = ['--max-rate', 'nonzero_exit', '10'];
  const scoped = [...cap, '--rate-domain', 'refund'];
  assert.equal(run(...cap).status, 0);
  const result = run(...scoped);
  assert.equal(result.status, 1);
  const data = JSON.parse(result.stdout);
  assert.equal(data.measures.nonzero_exit.denominator, 10);
  assert.deepEqual(data.max_rate.observed, {numerator:1, denominator:1, percent:100});
  assert.equal(data.max_rate.domain, 'refund');
  assert.equal(run(...cap, '--rate-domain', 'inventory').status, 0);
  const later = run(...scoped, '--compare-days', '2026-01-01', '2026-01-02');
  assert.equal(later.status, 1);
  assert.equal(JSON.parse(later.stdout).max_rate.decision, 'no-data');
  assert.equal(run('--rate-domain', 'refund').status, 2);
  assert.equal(run(...cap, '--rate-domain', 'other').status, 2);
});

test('compare UTC rates before rounding and apply a cap to the later day', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-days-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const days = ['2024-02-29', '2024-03-01'];
  for (const [i, exit_code] of [1,0,0,0,0,0,1,0,0,null].entries()) {
    writeCase(root, 'run-' + i, {exit_code, created_at: days[Number(i >= 6)] + 'T00:00:00.000Z'});
  }
  const run = (...args) => spawnSync(process.execPath, [cli,'insights','--root',root,'--limit','5',
    '--pages','2','--json',...args], {encoding:'utf8'});
  const compare = ['--compare-days', ...days];
  const cap = ['--max-rate','nonzero_exit'];
  const result = run(...compare,...cap,'33.33');
  assert.equal(result.status, 1);
  const data = JSON.parse(result.stdout);
  assert.equal(data.day_comparison.change_points.nonzero_exit, 16.67);
  assert.equal(data.day_comparison.later.readable, 4);
  assert.equal(data.max_rate.decision, 'exceeded');
  assert.equal(run(...compare,...cap,'33.34').status, 0);
  assert.equal(run(...cap,'33.33').status, 0);
  const empty = JSON.parse(run('--compare-days',days[0],'2024-04-01',...cap,'100').stdout);
  assert.equal(empty.day_comparison.change_points.nonzero_exit, null);
  assert.equal(empty.max_rate.decision, 'no-data');
  assert.equal(empty.ok, false);
  for (const args of [[...compare,...compare], [...cap,'0',...cap,'1'], [...cap,'100.01'],
    [...cap,'1.001'], ['--compare-days',days[1],days[0]], ['--max-rate','fake','1']]) {
    assert.equal(run(...args).status, 2);
  }
});

test('exact action history and cross-page review distinguish divergent, missing and consistent outcomes', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-outcomes-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id,action,outcome] of [['a','x','settled'],['b','X','compensated'],['c','x1','settled'],
    ['d','x','disputed'],['e','X','compensated'],['f','x1',null],['g',null,null]]) {
    writeCase(root, id);
    const file = join(root, 'runs', id, 'report.json');
    const report = JSON.parse(readFileSync(file));
    report.stages.act.action_id = action;
    report.stages.act.outcome = outcome;
    writeFileSync(file, JSON.stringify(report));
  }
  const run = (cmd,...args) => spawnSync(process.execPath,
    [cli,cmd,'--root',root,'--limit','2','--pages','4','--json',...args], {encoding:'utf8'});
  const insights = JSON.parse(run('insights','--action-outcomes').stdout);
  assert.deepEqual(insights.action_outcomes.map(g => [g.reference,g.status]),
    [['f','incomplete'],['e','consistent'],['d','divergent']]);
  assert.deepEqual(insights.action_outcomes[0].unknown,['f']);
  assert.deepEqual(insights.action_outcomes[2].outcomes,{disputed:['d'], settled:['a']});
  const page = JSON.parse(run('cases','--same-action-as','d','--before','d').stdout);
  assert.deepEqual(page.cases.map(row=>row.run_id),['a']);
  assert.equal(page.scanned,3);
  assert.equal(run('cases','--same-action-as','g').status,1);
  assert.equal(run('cases','--same-action-as','unknown').status,1);
  assert.equal(run('cases','--same-action-as','a','--same-action-as','b').status,2);
});

test('compare revision rates and recover their case lists from the same window', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-pins-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const a = 'a'.repeat(40), b = 'b'.repeat(40), component = 'mandatebound';
  for (const [id, code, pins] of [['a',1,[b]], ['b',0,[a,b]], ['c',null,['bad']], ['d',1,[]],
                                  ['e',0,[a,a.toUpperCase()]], ['f',1,[b]], ['g',1,[a.toUpperCase()]]]) {
    writeCase(root, id, {exit_code:code});
    const file = join(root, 'runs', id, 'report.json');
    const report = JSON.parse(readFileSync(file));
    report.component_provenance = pins.map(commit => ({name:component, commit}));
    writeFileSync(file, JSON.stringify(report));
  }
  mkdirSync(join(root,'runs','h'));
  const run = (cmd,...args) => spawnSync(process.execPath,
    [cli,cmd,'--root',root,'--limit','1','--pages','7','--json',...args], {encoding:'utf8'});
  const result = run('insights','--by-revision',component,'--require-readable');
  assert.equal(result.status,1);
  const {measures_by_revision, ...rest} = JSON.parse(result.stdout);
  assert.deepEqual(rest,JSON.parse(run('insights','--require-readable').stdout));
  const groups = measures_by_revision[component];
  assert.deepEqual(groups[a].measures.nonzero_exit,{numerator:1,denominator:2,percent:50});
  assert.equal(groups[b].cases,1);
  assert.equal(groups.invalid.measures.nonzero_exit.percent,null);
  for (const [pin,ids] of [[a.toUpperCase(),['g','e']], [b,['f']], ['invalid',['c']], ['missing',['d']], ['conflicting',['b']]]) {
    const page = JSON.parse(run('cases','--revision',component,pin).stdout);
    assert.deepEqual(page.cases.map(row=>row.run_id),ids);
    assert.deepEqual([page.scanned,page.next_cursor,page.unavailable],[7,'b',['h']]);
  }
  for (const args of [[],[component],['other',a],[component,a.slice(0,8)],[component,a,'--revision',component,b]]) {
    assert.equal(run('cases','--revision',...args).status,2);
  }
  assert.equal(run('insights','--by-revision','other').status,2);
});

test('cases traces UTC days and undated insights across a bounded history window', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-utc-days-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const dates = {
    a:'2024-02-29T12:00:00.000Z', b:null, c:'2024-03-01T00:00:00.000Z',
    d:'2024-02-29T23:59:59.999Z', e:'2024-02-30T01:00:00.000Z',
    f:'2024-02-29T00:00:00.000Z', g:'2024-02-29T12:00:00+00:00',
  };
  for (const [id, created_at] of Object.entries(dates)) writeCase(root, id, {created_at, exit_code:id === 'd' ? 1 : 0});
  mkdirSync(join(root, 'runs', 'h'));
  const run = (command, ...args) => spawnSync(process.execPath,
    [cli, command, '--root', root, '--limit', '2', '--pages', '3', '--json', ...args], {encoding:'utf8'});
  const insights = JSON.parse(run('insights').stdout);
  assert.deepEqual(insights.days_utc, {'2024-02-29':2, '2024-03-01':1});
  assert.equal(insights.missing_canonical_timestamp, 2);
  const ids = (...args) => {
    const result = run('cases', '--day', ...args);
    assert.equal(result.status, 0, result.stderr);
    const page = JSON.parse(result.stdout);
    assert.equal(page.next_cursor, insights.next_cursor);
    assert.equal(page.scanned, 6);
    assert.deepEqual(page.unavailable, ['h']);
    return page.cases.map(row => row.run_id);
  };
  assert.deepEqual(ids('2024-02-29'), ['f', 'd']);
  assert.deepEqual(ids('2024-02-29', '--measure', 'nonzero_exit'), ['d']);
  assert.deepEqual(ids('2024-03-01'), ['c']);
  assert.deepEqual(ids('undated'), ['g', 'e']);
  const older = run('cases', '--day', 'undated', '--before', insights.next_cursor);
  assert.deepEqual(JSON.parse(older.stdout).cases.map(row => row.run_id), ['b']);
  for (const args of [[], ['2023-02-29'], ['2024-04-31'], ['2024-1-2'], ['undated', '--day', 'undated']]) {
    assert.equal(run('cases', '--day', ...args).status, 2);
  }
});

test('cases filters by unreadable stage without moving the page boundary', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-stage-filter-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  writeCase(root, 'a');
  writeCase(root, 'b');
  mkdirSync(join(root, 'runs', 'c'));
  const dir = join(root, 'runs', 'a');
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')));
  const path = join(dir, manifest.stages.decide.artifact);
  const original = readFileSync(path);
  rmSync(path);
  const run = (...args) => spawnSync(process.execPath,
    [cli, 'cases', '--root', root, '--json', '--unreadable-stage', ...args], {encoding:'utf8'});
  const page = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = page('any', '--limit', '2');
  assert.deepEqual(first, {ok:true, cases:[], scanned:2, unavailable:['c'], next_cursor:'b'});
  const next = page('decide', '--before', first.next_cursor, '--outcome', 'disputed');
  assert.deepEqual(next.cases.map(row => row.run_id), ['a']);
  assert.deepEqual(page('act').cases, []);
  assert.deepEqual(page('any', '--search', 'no-match').cases, []);
  assert.equal(run('missing').status, 2);
  assert.equal(run('act', '--unreadable-stage', 'prove').status, 2);
  writeFileSync(path, original);
  assert.deepEqual(page('any').cases, []);
});

test('cases scans a bounded window before filtering and resumes after its last candidate', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-case-window-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const id of ['a', 'b', 'c-match', 'd']) writeCase(root, id);
  mkdirSync(join(root, 'runs', 'e'));
  const run = (...args) => spawnSync(process.execPath,
    [cli, 'cases', '--root', root, '--limit', '2', '--search', 'c-match', '--json', ...args], {encoding:'utf8'});
  const read = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(read(), read('--pages', '1'));
  const page = read('--pages', '2');
  assert.deepEqual(read().cases, []);
  assert.deepEqual(page.cases.map(row => row.run_id), ['c-match']);
  assert.equal(page.scanned, 4);
  assert.deepEqual(page.unavailable, ['e']);
  assert.equal(page.next_cursor, 'b');
  assert.equal(read('--pages', '2', '--before', page.next_cursor).scanned, 1);
  for (const invalid of [[], ['0'], ['1.5'], ['11'], ['2', '--pages', '3']]) {
    assert.equal(run('--pages', ...invalid).status, 2);
  }
});

test('CLI readability gate checks every declared stage in both pages', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-stage-reads-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  writeCase(root, 'a');
  writeCase(root, 'b');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--root', root, '--json'], {encoding:'utf8'});
  const gate = () => run('insights', '--limit', '1', '--pages', '2', '--require-readable');
  assert.equal(gate().status, 0);
  const dir = join(root, 'runs', 'a');
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')));
  rmSync(join(dir, manifest.stages.decide.artifact));
  writeFileSync(join(dir, manifest.stages.act.artifact), '{');
  const broken = gate();
  assert.equal(broken.status, 1, broken.stderr);
  const report = JSON.parse(broken.stdout);
  assert.equal(report.readable_cases_with_unreadable_stage, 1);
  assert.deepEqual(report.attention.find(r => r.run_id === 'a').unreadable_stages, ['decide', 'act']);
  assert.ok(report.attention.every(r => r.run_id === 'a' || !Object.hasOwn(r, 'unreadable_stages')));
  const text = spawnSync(process.execPath, [cli, 'insights', '--root', root, '--limit', '1', '--pages', '2'],
    {encoding:'utf8'});
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Review a: .*unreadable stages: decide, act/);
  const cases = JSON.parse(run('cases').stdout).cases;
  assert.deepEqual(cases.find(r => r.run_id === 'a').artifacts_unreadable, ['decide', 'act']);
  assert.deepEqual(cases.find(r => r.run_id === 'b').artifacts_unreadable, []);
  const listing = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'cases', '--root', root, '--limit', '1', ...args],
      {encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.doesNotMatch(listing(), /unreadable_stages=/);
  assert.match(listing('--before', 'b', '--search', 'a'), /^a .* unreadable_stages=decide,act$/m);
  assert.doesNotMatch(listing('--before', 'b', '--search', 'unmatched'), /unreadable_stages=/);
  const compared = JSON.parse(run('compare', 'a', 'b').stdout);
  assert.equal(compared.classification, 'not-comparable');
  assert.ok(compared.errors.some(message => message.includes('decide artifact')));
  assert.ok(compared.errors.some(message => message.includes('act artifact')));
});

test('domain rates separate mixed exits without hiding unreadable entries or moving the cursor', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-domains-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id, domain, exit_code] of [['a','refund',0], ['b',null,null], ['c','inventory',0], ['d','refund',1]]) {
    writeCase(root, id, {exit_code});
    const dir = join(root, 'runs', id);
    const file = join(dir, JSON.parse(readFileSync(join(dir, 'manifest.json'))).report);
    writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), domain}));
  }
  mkdirSync(join(root, 'runs', 'e'));
  const run = (...args) => spawnSync(process.execPath, [cli, 'insights', '--root', root, '--limit', '2',
    '--pages', '2', '--require-readable', ...args], {encoding:'utf8'});
  const result = run('--by-domain', '--json');
  assert.equal(result.status, 1);
  const {measures_by_domain:rates, ...overall} = JSON.parse(result.stdout);
  assert.deepEqual(overall, JSON.parse(run('--json').stdout));
  assert.equal(overall.next_cursor, 'b');
  assert.deepEqual(overall.unreadable, ['e']);
  assert.equal(overall.measures.nonzero_exit.percent, 50);
  assert.equal(rates.refund.nonzero_exit.percent, 100);
  assert.equal(rates.inventory.nonzero_exit.percent, 0);
  assert.equal(rates.unknown.nonzero_exit.percent, null);
  for (const [name, total] of Object.entries(overall.measures)) {
    for (const key of ['numerator', 'denominator']) {
      assert.equal(Object.values(rates).reduce((sum, stats) => sum + stats[name][key], 0), total[key]);
    }
  }
  assert.match(run('--by-domain').stdout, /refund nonzero_exit: 1\/1/);
  assert.equal(run('--by-domain', '--by-domain').status, 2);
});

test('cases traces insights numerators, denominators and exclusions over the same window', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-measure-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id, code] of [['a', 2], ['b', 1], ['c', 'unknown'], ['d', 0]]) {
    writeCase(root, id, {exit_code:code});
  }
  mkdirSync(join(root, 'runs', 'e'));
  const edit = (id, file, mutate) => {
    const path = join(root, 'runs', id, file);
    const data = JSON.parse(readFileSync(path));
    mutate(data);
    writeFileSync(path, JSON.stringify(data));
  };
  edit('d', 'manifest.json', m => {
    m.stages.decide.status = 'failed';
    m.stages.act.status = 'skipped';
    edit('d', m.report, r => { r.stages.act.outcome = null; });
  });
  edit('b', 'manifest.json', m => edit('b', m.report, r => {
    r.stages.act.outcome = 'compensated';
    r.domain = 'inventory';
  }));
  const run = (command, ...args) => spawnSync(process.execPath, [cli, command, '--root', root,
    '--limit', '2', '--pages', '2', '--json', ...args], {encoding:'utf8'});
  const totals = JSON.parse(run('insights').stdout).measures;
  const ids = (name, ...args) => {
    const result = run('cases', '--measure', name, ...args);
    assert.equal(result.status, 0, result.stderr);
    const page = JSON.parse(result.stdout);
    assert.deepEqual([page.scanned, page.next_cursor, page.unavailable], [4, 'b', ['e']]);
    return page.cases.map(row => row.run_id);
  };
  for (const [name, counted, eligible, excluded] of [
    ['nonzero_exit', ['b'], ['d','b'], ['c']],
    ['policy_stop', ['d'], ['d','b'], ['c']],
    ['compensation_among_recorded_outcomes', ['b'], ['c','b'], ['d']],
  ]) {
    assert.deepEqual(ids(name), counted);
    assert.deepEqual(ids(name, '--sample', 'eligible'), eligible);
    assert.deepEqual(ids(name, '--sample', 'excluded'), excluded);
    assert.deepEqual([totals[name].numerator, totals[name].denominator], [counted.length, eligible.length]);
  }
  assert.deepEqual(ids('nonzero_exit', '--sample', 'counted', '--domain', 'inventory'), ['b']);
  assert.deepEqual(ids('nonzero_exit', '--domain', 'refund'), []);
  for (const args of [['--sample', 'counted'], ['--measure', 'missing'], ['--measure', 'policy_stop', '--sample', 'no']]) {
    assert.equal(run('cases', ...args).status, 2);
  }
});

test('CLI exit measures exclude unknown values from a paginated readable window', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-exits-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id, code] of [['a', undefined], ['b', 'failed'], ['c', 1], ['d', 0]]) {
    writeCase(root, id, {exit_code:code});
  }
  const run = (...args) => spawnSync(process.execPath, [cli, 'insights', '--root', root, '--limit', '1',
    '--pages', '4', '--require-readable', ...args], {encoding:'utf8'});
  const window = run('--json');
  assert.equal(window.status, 0, window.stderr);
  const report = JSON.parse(window.stdout);
  assert.equal(report.readable, 4);
  assert.deepEqual(report.measures.nonzero_exit, {numerator:1, denominator:2, percent:50});
  assert.equal(report.measures.policy_stop.denominator, 2);
  assert.deepEqual(report.attention.filter(r => r.reasons.includes('unknown-exit-code')).map(r => r.run_id), ['b','a']);
  const tail = JSON.parse(run('--before', 'c', '--json').stdout);
  assert.deepEqual(tail.measures.nonzero_exit, {numerator:0, denominator:0, percent:null});
  assert.deepEqual(tail.measures.policy_stop, {numerator:0, denominator:0, percent:null});
  assert.match(run().stdout, /nonzero_exit: 1\/2/);
});

test('insights groups repeated actions across pages and resumes at the first older case',t=>{
  const root=mkdtempSync(join(tmpdir(),'aas-window-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const id of ['a','b','d']) writeCase(root, id);
  mkdirSync(join(root,'runs','c'));
  const run=(...args)=>spawnSync(process.execPath,[cli,'insights','--root',root,'--limit','1','--json',...args],{encoding:'utf8'});
  const window=run('--pages','3','--require-readable');
  assert.equal(window.status,1,window.stderr);
  const report=JSON.parse(window.stdout);
  assert.deepEqual(report.repeated_action_id_groups,[['d','b']]);
  assert.deepEqual([report.readable,report.scanned,report.next_cursor],[2,3,'b']);
  assert.deepEqual(report.unreadable,['c']);
  const tail=JSON.parse(run('--pages','3','--before',report.next_cursor).stdout);
  assert.equal(tail.readable,1); assert.equal(tail.next_cursor,null);
  assert.deepEqual(JSON.parse(run().stdout).repeated_action_id_groups,[]);
  for (const value of ['0','11','1.5']) assert.equal(run('--pages',value).status,2);
});
const row={run_id:'z',domain:'refund',outcome:'compensated',exit_code:0,stages:{decide:'passed',act:'passed',prove:'passed'},
  action_id:'same', artifacts_unreadable:[],components:[{name:'mandatebound',commit:'a'.repeat(40)}],
  prove_mode:'rail-review',created_at:'2026-11-01T00:00:00.000Z'};

test('honest denominators, actionable triage, UTC grouping, pin diversity and reused identities',()=>{
  const r=analyzePage({cases:[row,{...row,run_id:'y',domain:'inventory',outcome:'disputed',exit_code:1,
    components:[{name:'mandatebound',commit:'b'.repeat(40)}],artifacts_unreadable:['prove'],created_at:'2026-02-30T00:00:00.000Z'},
    {...row,run_id:'x',action_id:null,outcome:null,prove_mode:null,stages:{decide:'failed',act:'skipped',prove:'skipped'}}],
    unavailable:['w'],scanned:4,next_cursor:'w'});
  assert.equal(r.coverage.percent,75);assert.equal(r.measures.compensation_among_recorded_outcomes.percent,50);
  assert.equal(r.measures.policy_stop.numerator,1);assert.equal(r.measures.nonzero_exit.denominator,3);
  assert.deepEqual(r.results.by_domain.inventory,{disputed:1});assert.equal(r.results.stage_statuses.act.skipped,1);
  assert.equal(r.results.prove_modes['rail-review'],2);assert.equal(r.missing_canonical_timestamp,1);
  assert.equal(r.days_utc['2026-11-01'],2);assert.equal(r.recorded_component_revision_counts.mandatebound,2);
  assert.deepEqual(r.repeated_action_id_groups,[['z','y']]);assert.equal(r.attention.length,2);assert.equal(r.attention[1].reasons.length,3);
});

test('CLI gate refuses incomplete and empty pages; produces and consumes bounded history cursors without mutation',async(t)=>{
  const outputRoot=mkdtempSync(join(tmpdir(),'aas-insights-'));t.after(()=>rmSync(outputRoot,{recursive:true,force:true}));
  const run=(...args)=>spawnSync(process.execPath,[cli,'insights','--root',outputRoot,'--json',...args],{encoding:'utf8'});
  assert.equal(run('--require-readable').status,1);assert.equal(JSON.parse(run().stdout).coverage.percent,null);
  await runDemo([],{paths:{outputRoot},runId:'a',componentResolver:()=>[],runDecideFn:async()=>({ok:false,raw:{passed:false},status:0})});
  assert.equal(run('--require-readable').status,0);
  mkdirSync(join(outputRoot,'runs','z'));const names=readdirSync(join(outputRoot,'runs'));
  const first=run('--require-readable','--limit','1');assert.equal(first.status,1);
  assert.equal(JSON.parse(first.stdout).next_cursor,'z');assert.equal(run('--before','z','--require-readable').status,0);
  assert.equal(run('--before','z'.repeat(220)).status,0);assert.equal(run('--before','z'.repeat(256)).status,2);
  for(const args of [['--limit','51'],['--limit','0'],['--json'],['--fake']])assert.equal(run(...args).status,2);
  assert.deepEqual(names,readdirSync(join(outputRoot,'runs')));
});

test('opposite daily domain changes and independent rate limits share a scan', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-domain-days-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const rows = [[1,'refund',0],[1,'inventory',1],[2,'inventory',0],[2,'refund',1]];
  for (const [index,[day,domain,exit_code]] of rows.entries()) {
    const id = 'run-' + index;
    writeCase(root, id, {exit_code, created_at:'2026-02-0'+day+'T00:00:00.000Z'});
    const file = join(root, 'runs', id, 'report.json');
    writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), domain}));
  }
  const run = (...args) => spawnSync(process.execPath, [cli,'insights','--root',root,
    '--limit','2','--pages','2',...args], {encoding:'utf8'});
  const days = ['--compare-days','2026-02-01','2026-02-02','--by-domain'];
  const result = JSON.parse(run(...days,'--json').stdout);
  assert.equal(result.day_comparison.change_points.nonzero_exit, 0);
  assert.equal(result.day_comparisons_by_domain.inventory.change_points.nonzero_exit, -100);
  assert.equal(result.day_comparisons_by_domain.refund.change_points.nonzero_exit, 100);
  assert.match(run(...days).stdout, /refund UTC comparison/);
  const caps = ['--max-rate','compensation_among_recorded_outcomes','0','--max-rate','nonzero_exit'];
  assert.equal(run(...caps,'50').status, 0);
  const failure = run(...caps,'49','--json');
  assert.equal(failure.status, 1);
  assert.deepEqual(JSON.parse(failure.stdout).max_rates.map(r => r.decision), ['within','exceeded']);
  const missing = run(...days,...caps,'50','--rate-domain','unknown','--json');
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout).max_rates.map(r => r.decision), ['no-data','no-data']);
  assert.match(run(...caps,'49').stdout, /maximum 49%: exceeded/);
});

test('case triage matches insights flags and respects inclusive dates and the raw cursor', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-triage-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const days = ['2024-02-28','2024-02-29','2024-03-01','2024-03-02','2024-02-31'];
  days.forEach((day, i) => {
    writeCase(root, 'r'+i, {exit_code:[0,1,null,0,0][i], created_at:day+'T23:59:59.999Z'});
    const dir = join(root, 'runs', 'r'+i);
    const file = join(dir, JSON.parse(readFileSync(join(dir, 'manifest.json'))).report);
    const report = JSON.parse(readFileSync(file));
    if (i !== 1) report.stages.act.outcome = 'settled';
    writeFileSync(file, JSON.stringify(report));
  });
  mkdirSync(join(root,'runs','z'));
  const run = (cmd,...args) => spawnSync(process.execPath, [cli,cmd,'--root',root,'--json',...args], {encoding:'utf8'});
  const cases = (...args) => {
    const result = run('cases',...args);
    assert.equal(result.status, 0, result.stderr);
    const page = JSON.parse(result.stdout);
    assert.deepEqual(page.unavailable,['z']);
    return {...page, ids:page.cases.map(c => c.run_id)};
  };
  const range = ['--between-days','2024-02-29','2024-03-01'];
  assert.deepEqual(cases(...range).ids,['r2','r1']);
  const page = cases(...range,'--limit','4');
  assert.deepEqual([page.ids,page.scanned,page.next_cursor],[['r2'],4,'r2']);
  const reasons = JSON.parse(run('insights').stdout).attention;
  assert.deepEqual(reasons.map(r => r.run_id),['z','r2','r1']);
  assert.deepEqual(cases('--attention','any').ids,['r2','r1']);
  assert.deepEqual(cases('--attention','disputed',...range).ids,['r1']);
  assert.deepEqual(cases('--attention','unknown-exit-code').ids,['r2']);
  for (const args of [[...range,'--day','undated'],[...range,...range],['--between-days','2024-03-01'],
    ['--between-days','2024-02-30','2024-03-01'],['--between-days','2024-03-01','2024-02-29'],
    ['--attention','other'],['--attention','any','--attention','any']]) {
    assert.equal(run('cases',...args).status,2);
  }
});

test('list an ordered selection without unrelated scans and preserve unavailable IDs', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-select-cases-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const id of ['a', 'b', 'c']) writeCase(root, id);
  const run = (...args) => spawnSync(process.execPath, [cli,'cases','--root',root,'--json',...args], {encoding:'utf8'});
  const ids = ['--select','a','--select','missing','--select','c'];
  const result = run(...ids);
  assert.equal(result.status, 0, result.stderr);
  const page = JSON.parse(result.stdout);
  assert.deepEqual(page.cases.map(row => row.run_id), ['a','c']);
  assert.deepEqual([page.unavailable,page.scanned,page.next_cursor], [['missing'],3,null]);
  for (const options of [['--select','a'],['--select'],['--pages','1'],['--limit','25'],['--before','c']]) {
    assert.equal(run(...ids,...options).status, 2);
  }
});

test('exact policy filter differs from substring search on similar cohorts', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-policy-cases-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id, policy] of [['a','demo'], ['b','demo2'], ['c','Demo'], ['demo',null]]) {
    writeCase(root,id);
    const dir = join(root,'runs',id);
    const file = join(dir,JSON.parse(readFileSync(join(dir,'manifest.json'))).report);
    const report = JSON.parse(readFileSync(file));
    report.stages.decide.policy_id = policy;
    writeFileSync(file,JSON.stringify(report));
  }
  const run = (...args) => spawnSync(process.execPath, [cli,'cases','--root',root,'--json',...args], {encoding:'utf8'});
  const ids = (...args) => JSON.parse(run(...args).stdout).cases.map(row => row.run_id);
  assert.equal(ids('--search','demo').length,4);
  assert.deepEqual(ids('--policy-id','demo'),['a']);
  assert.deepEqual(ids('--select','b','--select','c','--policy-id','Demo'),['c']);
  for (const args of [[], [' '], ['demo','--policy-id','Demo']]) {
    assert.equal(run('--policy-id',...args).status,2);
  }
});

test('distinct recorded action counts reconcile retries and incomplete singletons across pages', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-distinct-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id,action,outcome] of [['a','A','settled'],['b','a','compensated'],['c','A','settled'],
    ['d','x','disputed'],['e','x','settled'],['f','y',null],['g',' ',null],['h','A','settled']]) {
    writeCase(root, id);
    const file = join(root, 'runs', id, 'report.json');
    const report = JSON.parse(readFileSync(file));
    Object.assign(report.stages.act,{action_id:action,outcome});
    writeFileSync(file, JSON.stringify(report));
  }
  const args = [cli,'insights','--root',root,'--limit','2','--pages','4','--action-outcomes'];
  const report = JSON.parse(spawnSync(process.execPath,[...args,'--json']).stdout);
  assert.deepEqual(report.action_summary, {distinct_ids:4,outcomes:{settled:1,compensated:1},
    divergent:['e'],incomplete:['f'],missing_id:['g']});
  assert.equal(report.results.outcomes.settled,4);
  assert.equal(report.action_outcomes.length,2);
  assert.match(spawnSync(process.execPath,args,{encoding:'utf8'}).stdout,/Distinct action IDs/);
});

test('rate diagnostics use exact allowed counts and identify only the measured rows', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-count-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id,exit_code] of [['a',0],['b',1],['c',1],['d',null],['e',1]]) {
    writeCase(root, id, {exit_code,created_at:id === 'e' ? '2026-01-01T01:00:00.000Z' : '2026-01-02T01:00:00.000Z'});
  }
  const run = (limit,day='02') => JSON.parse(spawnSync(process.execPath, [cli,'insights','--root',root,'--json',
    '--compare-days','2026-01-01','2026-01-'+day,'--max-rate','nonzero_exit',limit]).stdout).max_rate;
  const cap = run('66.66');
  assert.deepEqual(cap.counted_run_ids,['c','b']);
  assert.deepEqual(cap.excluded_run_ids,['d']);
  assert.equal(cap.maximum_count,1);
  assert.equal(cap.excess_count,1);
  assert.equal(run('66.67').excess_count,0);
  assert.equal(run('100','03').excess_count,null);
});

test('limit a rate to a recorded policy without changing the scanned window', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-policy-limit-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (let i = 0; i < 10; i++) {
    const id = 'run-' + i;
    writeCase(root, id, {exit_code:Number(i === 9)});
    const file = join(root, 'runs', id, 'report.json');
    const report = JSON.parse(readFileSync(file));
    report.stages.decide.policy_id = i === 9 ? 'demo' : i ? 'demo2' : 'Demo';
    writeFileSync(file, JSON.stringify(report));
  }
  const run = (...args) => spawnSync(process.execPath, [cli, 'insights', '--root', root, '--json', ...args]);
  const cap = ['--max-rate', 'nonzero_exit', '10'];
  assert.equal(run(...cap).status, 0);
  const limited = run(...cap, '--rate-policy', 'demo');
  assert.equal(limited.status, 1);
  const data = JSON.parse(limited.stdout);
  assert.equal(data.max_rate.policy_id, 'demo');
  assert.deepEqual(data.max_rate.observed, {numerator:1, denominator:1, percent:100});
  assert.equal(data.scanned, 10);
  assert.equal(run(...cap, '--rate-policy', 'Demo').status, 0);
  assert.equal(JSON.parse(run(...cap, '--rate-policy', 'absent').stdout).max_rate.decision, 'no-data');
  assert.equal(run('--rate-policy', 'demo').status, 2);
  assert.equal(run(...cap, '--rate-policy', ' ').status, 2);
});

test('summarize just a named handoff and retain missing IDs in coverage', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-handoff-insights-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const id of ['a','b','c']) writeCase(root, id, {exit_code:Number(id === 'b')});
  const ids = ['--select','c','--select','missing','--select','a'];
  const run = (...args) => spawnSync(process.execPath, [cli,'insights','--root',root,'--json',...ids,...args]);
  const result = run('--require-readable');
  assert.equal(result.status, 1);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.selected, ['c','missing','a']);
  assert.deepEqual(data.unreadable, ['missing']);
  assert.deepEqual([data.scanned,data.readable,data.next_cursor], [3,2,null]);
  assert.equal(data.measures.nonzero_exit.numerator, 0);
  for (const extra of [['--select','a'],['--select'],['--limit','25'],['--pages','1'],['--before','d']]) {
    assert.equal(run(...extra).status, 2);
  }
});

test('limit exact rate growth within the same cohort on both sides of a comparison', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-growth-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (let i = 0; i < 9; i++) writeCase(root, 'run-' + i, {
    created_at:'2026-02-0' + (i < 3 ? 1 : 2) + 'T00:00:00.000Z',
    exit_code:Number(i === 0 || (i >= 3 && i < 6))});
  const run = (...args) => spawnSync(process.execPath, [cli,'insights','--root',root,'--json',...args]);
  const days = ['--compare-days','2026-02-01','2026-02-02'];
  const cap = ['--max-increase','nonzero_exit'];
  const result = run(...days,...cap,'16.66','--max-rate','nonzero_exit','50');
  assert.equal(result.status, 1);
  const data = JSON.parse(result.stdout);
  assert.equal(data.max_rate.decision, 'within');
  assert.equal(data.max_increases[0].decision, 'exceeded');
  assert.equal(data.max_increases[0].change_points, 16.67);
  assert.equal(run(...days,...cap,'16.67').status, 0);
  assert.equal(run(...days,...cap,'20','--rate-policy','absent').status, 1);
  assert.equal(run(...cap,'20').status, 2);
  assert.equal(run(...days,...cap,'10',...cap,'20').status, 2);
  const small = JSON.parse(run(...days,...cap,'20','--min-sample','4').stdout);
  assert.deepEqual(small.max_increases[0].sample_shortfall, {earlier:1,later:0});
  assert.equal(small.ok, false);
});

test('sample minimum counts only eligible rows, even in a completely readable store', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-sample-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  writeCase(root,'a',{exit_code:null});
  writeCase(root,'b',{exit_code:0});
  const run = (...args) => spawnSync(process.execPath, [cli,'insights','--root',root,'--json',...args]);
  const cap = ['--max-rate','nonzero_exit','0','--require-readable','--min-sample'];
  const result = run(...cap,'2');
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.max_rate.sample_shortfall, 1);
  assert.equal(report.max_rate.decision, 'insufficient');
  assert.deepEqual(report.max_rate.excluded_run_ids, ['a']);
  assert.equal(run(...cap,'1').status, 0);
  for (const v of ['0','501','1.5']) assert.equal(run(...cap,v).status, 2);
  assert.equal(run('--min-sample','1').status, 2);
});

test('require every compared field on a restore, including changes to components', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-identical-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const id of ['a','b','c']) writeCase(root, id);
  const file = join(root,'runs','c','report.json');
  const report = JSON.parse(readFileSync(file));
  report.component_provenance = [{name:'mandatebound', commit:'f'.repeat(40)}];
  writeFileSync(file, JSON.stringify(report));
  const run = (...args) => spawnSync(process.execPath, [cli,'compare','--root',root,'--json',...args]);
  assert.equal(run('a','c').status, 0);
  assert.equal(run('a','b','--require-identical').status, 0);
  const result = run('a','--against','c','--against','b','--require-identical');
  assert.equal(result.status, 1);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.comparisons.map(row => row.required_differences), [['components'],[]]);
  assert.equal(run('a','missing','--require-identical').status, 1);
  assert.equal(run('--pair-page','3','--against-root',root,'--require-identical').status, 0);
  for (const extra of [['--require-identical'],['--allow-change','domain'],['--require-same','outcome']]) {
    assert.equal(run('a','b','--require-identical',...extra).status, 2);
  }
});

test('reconcile recorded outcomes across pages without treating incomplete actions as agreement', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-action-check-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id,action,outcome] of [['a','x','settled'],['b','x','disputed'],['c','x','settled'],
    ['d','y',null],['e',' ','settled']]) {
    writeCase(root, id);
    const file = join(root,'runs',id,'report.json');
    const report = JSON.parse(readFileSync(file));
    Object.assign(report.stages.act, {action_id:action,outcome});
    writeFileSync(file, JSON.stringify(report));
  }
  const run = (...args) => spawnSync(process.execPath,
    [cli,'insights','--root',root,'--json','--require-consistent-actions',...args]);
  const all = run('--limit','1','--pages','5');
  assert.equal(all.status, 1);
  const {action_summary:summary,consistent_actions:consistent} = JSON.parse(all.stdout);
  assert.equal(consistent, false);
  assert.deepEqual([summary.divergent,summary.incomplete,summary.missing_id], [['c'],['d'],['e']]);
  assert.equal(run('--select','a','--select','c').status, 0);
  for (const id of ['b','d','e','missing']) assert.equal(run('--select','a','--select',id).status, 1);
  assert.equal(run('--before','a').status, 1);
});

test('failed rules separate policies, deduplicate within a case and preserve unknown results', t => {
  const root = mkdtempSync(join(tmpdir(), 'aas-rule-history-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [id, policy, ids] of [['a', 'first', ['items','items']], ['b', 'first', ['items','owner']],
                                  ['c', 'first', []], ['d', 'other', ['items']], ['e','first',null]]) {
    writeCase(root, id);
    const dir = join(root, 'runs', id), reportFile = join(dir, 'report.json');
    const report = JSON.parse(readFileSync(reportFile));
    report.stages.decide.policy_id = policy;
    writeFileSync(reportFile, JSON.stringify(report));
    writeFileSync(join(dir, 'stages/decide.json'), ids ? JSON.stringify({rule_results:[
      {rule_id:'not-failed', passed:true}, ...ids.map(rule_id => ({rule_id, passed:false}))]}) : '{');
  }
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, '--root', root, '--json'], {encoding:'utf8'});
  const cases = JSON.parse(run('cases','--policy-id','first','--failed-rule','items').stdout);
  assert.deepEqual(cases.cases.map(row => row.run_id), ['b','a']);
  assert.deepEqual(cases.rules_unavailable, ['e']);
  assert.deepEqual(JSON.parse(run('cases','--failed-rule','Items').stdout).cases, []);
  assert.equal(run('cases','--failed-rule').status, 2);
  assert.equal(run('cases','--failed-rule','items','--failed-rule','owner').status, 2);
  const result = JSON.parse(run('insights','--failed-rules').stdout).failed_rules;
  assert.deepEqual(result.unavailable, ['e']);
  assert.equal(result.measured, 4);
  assert.equal(result.groups.length, 3);
  assert.deepEqual(result.groups[0], {policy_id:'first',rule_id:'items',count:2,run_ids:['b','a']});
  assert.deepEqual(JSON.parse(run('insights','--failed-rules','--select','c').stdout).failed_rules.groups, []);
  assert.equal(JSON.parse(run('insights').stdout).failed_rules, undefined);
});
