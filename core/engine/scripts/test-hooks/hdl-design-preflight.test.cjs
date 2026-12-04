'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { checkDesignPreflight, checkFieldSources } = require('../hdl-design-preflight.cjs');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const kinds = ['probe', 'vector', 'oracle', 'instance', 'port', 'slices', 'service'];
function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hdl-design-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function profile(root, checks) {
  fs.writeFileSync(path.join(root, 'scope.json'), '{"clock_hz":320000000}');
  return { checks: [{ id: 'active clock', kind: 'scope', file: 'scope.json',
    assertions: [{ path: ['clock_hz'], equals: 320000000 }] }, ...checks],
    notApplicable: Object.fromEntries(kinds.filter(k => !checks.some(c => c.kind === k)).map(k => [k, 'Outside this isolated probe'])) };
}

function designGateFixture(t, checks) {
  const root = temp(t);
  const signed = profile(root, checks);
  signed.workload = {rateUnit:'frames/cycle',peakRate:1,sustainedRate:{notApplicable:'finite frame train'},
    maxBurst:{count:6,unit:'frame'},latency:{startEvent:'in',endEvent:'out'}};
  signed.notApplicable.fieldSources = 'single isolated interface';
  function write(file, value) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    const bytes = typeof value==='string' ? value : JSON.stringify(value);
    fs.writeFileSync(target,bytes);
    return sha(bytes);
  }
  write('06_doc/simulation-profile.json',{simulation:{dutTop:'counter',topSource:'rtl/counter.sv',
    sourceManifest:'rtl.f',parameters:{frames:6},metrics:[{name:'compared',kind:'count',min:1}],roms:[],successMarker:'FRAME_PASS'}});
  write('var/workflow/p3-plan.json',{systemEvidence:{frames:'six frames'}});
  function run() {
    write('06_doc/hdl-design-profile.json',signed);
    return require('../lib/hdl-system-evidence.cjs').checkSystemPhase(root,'design');
  }
  return {root,signed,write,run};
}

test('#35 distinguish ordinary limits and validate every native resource even without a ledger marker',t=>{
  const row={kind:'probe',id:'camera',file:'probe.txt',assertions:[{path:['timing','limits','maxLatencyCycles'],equals:100}]};
  const {write,run}=designGateFixture(t,[row]);
  write(row.file,{timing:{limits:{maxLatencyCycles:100}}});
  assert.equal(run().ok,true);
  row.capacityLedger=true;
  const mixed={timing:{limits:{maxLatencyCycles:100}},resources:{used:{tiles:1},limits:{tiles:2},remaining:{tiles:1}}};
  write(row.file,mixed);
  assert.equal(run().ok,true,'the explicit resource ledger does not turn unrelated limits into allocations');
  write(row.file,{...mixed,other:{limits:{BRAM:8}}});
  assert.match(run().failures.join(),/incomplete capacity/);
  delete row.capacityLedger;
  write(row.file,{timing:{limits:{maxLatencyCycles:100}},components:{a:{used:{tiles:9},limits:{tiles:8},remaining:{tiles:-1}}}});
  assert.match(run().failures.join(),/tiles: used 9 exceeds 8/);
  row.assertions=[{path:['used','tiles'],min:0}];
  write(row.file,{used:{tiles:1}});
  assert.equal(run().ok,false);
  row.summaryPrefix='SUMMARY';
  row.assertions=[{path:['cycles'],equals:12}];
  write(row.file,'SUMMARY cycles=12 limit.maxLatencyCycles=100 status=good');
  assert.equal(run().ok,true);
  for(const explicit of [false,true]) {
    if(explicit) row.capacityLedger=true;
    const check=fields=>{write(row.file,'SUMMARY cycles=12 used.LUT=1 limit.LUT=2 remaining.LUT=1 '+fields);return run();};
    const ok=check('used.BRAM=+.5e+0 limit.BRAM=2E0 remaining.BRAM=1.5');
    assert.equal(ok.ok,true,ok.failures.join());
    assert.equal(ok.budgetEvidence[0].basis,'arithmetic-only');
    const over=check('used.BRAM=9e0 limit.BRAM=8e0 remaining.BRAM=-1e0');
    assert.match(over.failures.join(),/BRAM: used 9 exceeds 8/);
    assert.notEqual(ok.scopeSha256,over.scopeSha256);
    for(const fields of ['used.BRAM=1','limit.BRAM=oops','used.BRAM=NaN','used.BRAM=1e309',
      'used.BRAM=1e','used.BRAM=','used.BRAM=1,000','used.LUT=bad','used.BRAM = 2',
      'used.BRAM[0]=1','used.BRAM']) {
      assert.equal(check(fields).ok,false,fields);
    }
  }
  delete row.capacityLedger;
  write(row.file,'SUMMARY cycles=12 used.BRAM=1');
  assert.equal(run().ok,false);
});

test('#37 a declared resource estimate or historical measurement needs the matching source, including subcomponents', t=>{
  const row={kind:'probe',id:'cache',file:'budget.json',assertions:[{path:['used','BRAM'],min:0}]};
  const {signed,write,run}=designGateFixture(t,[row]);
  const ledger={basis:'estimate',used:{BRAM:0.5},limits:{BRAM:4},remaining:{BRAM:3.5}};
  const check=()=>{write(row.file,ledger);return run();};
  assert.match(check().failures.join(),/assumptions/);
  ledger.assumptions='One read, packed into half a block.';
  ledger.source={file:'packing.txt',sha256:write('packing.txt','one 18k block')};
  const estimate=check();assert.equal(estimate.ok,true,estimate.failures.join());
  write('packing.txt','two copies');
  const stale=check();assert.match(stale.failures.join(),/stale packing/);
  assert.notEqual(stale.scopeSha256,estimate.scopeSha256);
  delete ledger.source;delete ledger.assumptions;delete ledger.basis;
  const shape={instances:1,kind:'storage',depth:256,width:8,copies:1,readPorts:1,primitive:'RAMB18'};
  const baseline={file:'old.json',path:[],sha256:write('old.json',shape)};
  signed.budgetReuse=[{id:'line',baseline,target:{file:'current.json',path:[]}}];
  write('current.json',shape);
  ledger.components={line:{basis:'reuse'}};
  assert.match(check().failures.join(),/missing historical utilization/);
  const report='| Design : previous\n| Device : xc7a100tcsg324-2\n| Design State : Synthesized\n'+
    '| Instance | Module | Total LUTs | FFs | SRLs | RAMB36 | RAMB18 | DSP Blocks |\n'+
    '| previous | (top) | 3 | 2 | 0 | 1 | 1 | 0 |\n| line | buffer | 0 | 0 | 0 | 0 | 1 | 0 |\n';
  baseline.report={file:'old.rpt',sha256:write('old.rpt',report),top:'previous',part:'xc7a100tcsg324-2',instance:'line'};
  assert.match(check().failures.join(),/host baseline/);
  const approve=require('./fixtures/hdl-resource-review.cjs')(t);
  approve(baseline,' ');
  assert.match(check().failures.join(),/invalid host baseline review/);
  approve(baseline);
  const good=check();assert.equal(good.ok,true,good.failures.join());
  assert.equal(good.budgetEvidence[1].provenance[0],'host-review');
  const changed={...shape,depth:65536};
  baseline.sha256=write('old.json',changed);write('current.json',changed);
  assert.match(check().failures.join(),/host baseline/);
  baseline.sha256=write('old.json',shape);write('current.json',{...shape,name:'renamed'});
  assert.equal(check().ok,true);
  const single={...ledger,basis:'reuse',reuseId:'line',components:undefined};
  write(row.file,{a:single,b:{used:ledger.used,limits:ledger.limits,remaining:ledger.remaining}});
  row.assertions=[{path:['a','used','BRAM'],min:0}];
  const mixed=run();assert.equal(mixed.ok,true,mixed.failures.join());
  assert.deepEqual(mixed.budgetEvidence.map(e=>[e.path,e.basis]),[[['a'],'reuse'],[['b'],'arithmetic-only']]);
  row.reuseId='missing';
  assert.equal(run().ok,false);
  delete row.reuseId;
  row.assertions=[{path:['used','BRAM'],min:0}];
  const one=doc=>{write(row.file,doc);return run().failures.join();};
  row.basis='estimate';row.source={file:'cost.txt',sha256:write('cost.txt','packed')};row.assumptions='packed';
  assert.match(one(single),/conflicting/);
  delete row.basis;delete row.source;delete row.assumptions;
  assert.match(one({...single,reuseIds:['line']}),/conflicting/);
  signed.budgetReuse.push({...signed.budgetReuse[0],id:'alias'});
  const twice={used:{BRAM:1},limits:ledger.limits,remaining:{BRAM:3}};
  assert.match(one({...twice,basis:'reuse',reuseIds:['line','alias']}),/duplicate/);
  const child={basis:'reuse',used:ledger.used};
  assert.match(one({...twice,components:{line:child,alias:child}}),/duplicate/);
  signed.budgetReuse.pop();
  ledger.components.line.used={bram:0.5};
  for(const capacityLedger of [false,true]) {
    row.capacityLedger=capacityLedger;
    for(const path of [['used','BRAM'],['components','line','used','bram']]) {
      row.assertions=[{path,min:0}];
      ledger.used.BRAM=0;ledger.limits.BRAM=0.25;ledger.remaining.BRAM=0.25;
      assert.match(check().failures.join(),/component total 0.5 exceeds parent usage 0/);
      ledger.used.BRAM=1;ledger.limits.BRAM=4;ledger.remaining.BRAM=3;
      const valid=check();assert.equal(valid.ok,true,valid.failures.join());
    }
  }
  delete row.capacityLedger;row.assertions=[{path:['used','BRAM'],min:0}];
  delete ledger.components.line.used;ledger.used.BRAM=0.5;ledger.remaining.BRAM=3.5;
  delete baseline.report.instance;
  assert.match(check().failures.join(),/host baseline/);
  approve(baseline);
  assert.match(check().failures.join(),/native utilization 1.5/);
  baseline.report.instance='line';approve(baseline);
  baseline.report.part='xc7a100tcsg324-1';
  assert.match(check().failures.join(),/wrong native utilization/);
  baseline.report.part='xc7a100tcsg324-2';write('old.rpt',report+'\n');
  const modified=check();assert.match(modified.failures.join(),/stale old.rpt/);
  assert.notEqual(modified.scopeSha256,good.scopeSha256);
});

test('#37 summing one report requires disjoint hierarchy rows, even for distinct targets',t=>{
  const row={kind:'probe',id:'banks',file:'budget.json',assertions:[{path:['used','BRAM'],min:0}]};
  const {signed,write,run}=designGateFixture(t,[row]);
  const approve=require('./fixtures/hdl-resource-review.cjs')(t);
  const shape={instances:1,kind:'storage',depth:256,width:8,copies:1,readPorts:1,primitive:'RAMB18'};
  const sha256=write('old.json',shape);
  const check=(instances,flat=false)=>{
    const text=['| Design : previous','| Device : xc7a100tcsg324-2','| Design State : Synthesized',
      '| Instance | Module | Total LUTs | FFs | SRLs | RAMB36 | RAMB18 | DSP Blocks |',
      '| previous | (top) | 0 | 0 | 0 | 0 | 2 | 0 |',
      '|   bank | wrapper | 0 | 0 | 0 | 0 | 1 | 0 |',
      '|     leaf | memory | 0 | 0 | 0 | 0 | 1 | 0 |',
      '|   peer | memory | 0 | 0 | 0 | 0 | 1 | 0 |'].join('\n');
    const digest=write('old.rpt',flat?text.replace(/^\| +/gm,'| '):text);
    signed.budgetReuse=instances.map((instance,i)=>{
      const baseline={file:'old.json',path:[],sha256,report:{file:'old.rpt',sha256:digest,
        top:'previous',part:'xc7a100tcsg324-2',instance}};
      approve(baseline);
      const file='target'+i+'.json';
      write(file,shape);
      return {id:'target'+i,baseline,target:{file,path:[]}};
    });
    const amount=instances.length/2;
    write(row.file,{basis:'reuse',reuseIds:signed.budgetReuse.map(r=>r.id),
      used:{BRAM:amount},limits:{BRAM:2},remaining:{BRAM:2-amount}});
    return run().failures.join();
  };
  for(const pair of [['bank','leaf'],['leaf','bank'],['leaf','leaf'],['previous','leaf']])
    assert.match(check(pair),/duplicate or overlapping/);
  assert.equal(check(['bank','peer']),'');
  assert.equal(check(['leaf','peer']),'');
  assert.match(check(['bank','peer'],true),/duplicate or overlapping/);
  assert.equal(check(['leaf'],true),'');
});

test('#37 component allocations fit each intermediate total, nested limits and independent tables remain binding',t=>{
  const row={kind:'probe',id:'camera',file:'budget.json',assertions:[{path:['used','LUT'],min:0}]};
  const {write,run}=designGateFixture(t,[row]);
  const estimate={basis:'estimate',source:{file:'cost.txt',sha256:write('cost.txt','pixel costs')},assumptions:'packed rows'};
  const line={...estimate,used:{lut:3},limits:{lut:6},remaining:{lut:3}};
  const frame={...estimate,used:{LUT:6},components:{line,tag:{...estimate,used:{Lut:2}}}};
  const ledger={used:{LUT:9},limits:{LUT:10},remaining:{LUT:1},components:{frame,ctrl:{...estimate,used:{lut:2}}}};
  const check=()=>{write(row.file,ledger);return run();};
  for(const capacityLedger of [false,true]) {
    row.capacityLedger=capacityLedger;
    const good=check();assert.equal(good.ok,true,good.failures.join());
    assert.deepEqual(good.budgetEvidence.map(e=>e.id),['camera','frame','line','tag','ctrl']);
    ledger.components.ctrl.used.lut=4;
    assert.match(check().failures.join(),/component total 10 exceeds parent usage 9/);
    ledger.components.ctrl.used.lut=2;frame.used.LUT=4;
    assert.match(check().failures.join(),/component total 5 exceeds parent usage 4/);
    frame.used.LUT=6;line.used={lut:3,FF:1};line.limits.FF=2;line.remaining.FF=1;
    assert.match(check().failures.join(),/FF: missing parent usage/);
    delete line.used.FF;delete line.limits.FF;delete line.remaining.FF;
    frame.used.lut=1;
    assert.match(check().failures.join(),/duplicate resource/i);
    delete frame.used.lut;line.remaining.lut=4;
    assert.match(check().failures.join(),/calculated 3/);
    delete line.remaining;
    assert.match(check().failures.join(),/incomplete capacity/);
    line.remaining={lut:3};
    ledger.independent={used:{lut:1}};
    if(!capacityLedger) row.assertions.push({path:['independent','used','lut'],min:0});
    assert.match(check().failures.join(),/incomplete capacity/);
    row.assertions.length=1;delete ledger.independent;
  }
});

test('#37 approved run binds the selected historical configuration to the generated report',t=>{
  const row={kind:'probe',id:'line',file:'cost.json',assertions:[{path:['used','BRAM'],min:0}]};
  const {root,signed,write,run}=designGateFixture(t,[row]);
  require('./fixtures/hdl-resource-review.cjs')(t);
  const approved=path.join(process.env.HDL_LEAF_RUN_STORE,'profiles','run.json');
  const shape={instances:1,width:8};
  const controls={'old.json':write('old.json',[shape,{...shape,width:16}]),'clock.xdc':write('clock.xdc','clock'),
    'line.sv':write('line.sv','module line; endmodule')};
  const spec={scope:'slice',top:'line',part:'xc7a100tcsg324-2',inputs:Object.keys(controls)};
  signed.budgetTargets={line:spec};
  write('06_doc/hdl-design-profile.json',signed);
  const report='| Design : line\n| Device : xc7a100tcsg324-2\n| Design State : Synthesized\n'+
    '| Instance | Module | Total LUTs | FFs | SRLs | RAMB36 | RAMB18 | DSP Blocks |\n| line | (top) | 0 | 0 | 0 | 0 | 1 | 0 |\n';
  const config={...spec,baseline:{file:'old.json',path:[0]},controlInputs:controls,executable:process.execPath,
    report:'util.rpt',args:['-e',"require('node:fs').writeFileSync('util.rpt',"+JSON.stringify(report)+")"]};
  const measure=()=>{
    fs.writeFileSync(approved,JSON.stringify(config));
    return spawnSync(process.execPath,[require.resolve('../lib/hdl-leaf-ooc.cjs'),'run-resource',root,'line',approved],{encoding:'utf8'});
  };
  const child=measure();
  assert.equal(child.status,0,child.stderr);
  const {baseline}=JSON.parse(child.stdout);
  assert.ok(baseline);
  signed.budgetReuse=[{id:'line',baseline,target:{file:'target.json',path:[]}}];
  write('target.json',{...shape,name:'renamed'});
  write(row.file,{basis:'reuse',used:{BRAM:0.5},limits:{BRAM:2},remaining:{BRAM:1.5}});
  const ok=run();assert.equal(ok.ok,true,ok.failures.join());
  assert.deepEqual(ok.budgetEvidence[0].provenance,['host-run']);
  baseline.path=[1];write('target.json',{instances:1,width:16});
  assert.match(run().failures.join(),/host baseline/);
  baseline.path=[0];baseline.sha256=write('old.json',[{instances:1,width:16}]);
  assert.match(run().failures.join(),/host baseline/);
  write(row.file,{used:{BRAM:0.5},limits:{BRAM:2},remaining:{BRAM:1.5}});
  assert.match(run().failures.join(),/host baseline/);
  delete controls['line.sv'];
  controls['old.json']=baseline.sha256;
  assert.notEqual(measure().status,0);
});

test('#37 current utilization must match the approved run, input revision and whole-design compile scope',t=>{
  const row={kind:'probe',id:'buffer',file:'budget.json',assertions:[{path:['used','LUT'],min:0}]};
  const {root,signed,write,run}=designGateFixture(t,[row]);
  const store=temp(t),approved=path.join(store,'profiles','resource.json');
  fs.mkdirSync(path.dirname(approved));
  const previous=process.env.HDL_LEAF_RUN_STORE;
  process.env.HDL_LEAF_RUN_STORE=store;
  t.after(()=>{if(previous===undefined)delete process.env.HDL_LEAF_RUN_STORE;else process.env.HDL_LEAF_RUN_STORE=previous;});
  const source='rtl/counter.sv',xdc='clock.xdc',constraint='create_clock -period 10 [get_ports clk]';
  write(source,'module counter(input clk); endmodule');write('rtl.f',source+'\n');
  const controls={[xdc]:write(xdc,constraint)};
  const spec={scope:'slice',top:'counter',part:'xc7a100tcsg324-2',inputs:[source,xdc]};
  signed.budgetTargets={line:spec};
  const ledger={basis:'slice',targetId:'line',used:{LUT:8},limits:{LUT:12},remaining:{LUT:4}};
  const check=()=>{write(row.file,ledger);return run();};
  assert.match(check().failures.join(),/missing measurement/);
  const report='| Design : counter\n| Device : xc7a100tcsg324-2\n| Design State : Synthesized\n'+
    '| Instance | Module | Total LUTs | FFs | SRLs | RAMB36 | RAMB18 | DSP Blocks |\n'+
    '| counter | (top) | 8 | 2 | 0 | 1 | 0 | 0 |\n';
  function measure() {
    write('06_doc/hdl-design-profile.json',signed);
    fs.writeFileSync(approved,JSON.stringify({...spec,controlInputs:controls,executable:process.execPath,report:'util.rpt',
      args:['-e',"require('node:fs').writeFileSync('util.rpt',"+JSON.stringify(report.replaceAll('counter',spec.top))+")"]}));
    const child=spawnSync(process.execPath,[require.resolve('../lib/hdl-leaf-ooc.cjs'),'run-resource',root,'line',approved],{encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);return JSON.parse(child.stdout);
  }
  ledger.measurement=measure();const slice=check();assert.equal(slice.ok,true,slice.failures.join());
  assert.deepEqual(slice.budgetEvidence,[{id:'buffer',basis:'slice'}]);
  spec.inputs=[source];
  assert.match(check().failures.join(),/constraint files/);
  spec.inputs=[source,xdc];
  ledger.basis='whole';assert.match(check().failures.join(),/incompatible signed budget target/);
  spec.scope='whole';assert.match(check().failures.join(),/same host run/);
  ledger.measurement=measure();const whole=check();assert.equal(whole.ok,true,whole.failures.join());
  write('rtl/other.sv','module other; endmodule');write('rtl.f',source+'\nrtl/other.sv\n');
  const incomplete=check();assert.match(incomplete.failures.join(),/incomplete whole-design/);
  assert.notEqual(incomplete.scopeSha256,whole.scopeSha256);
  write('rtl.f',source+'\n');write(xdc,constraint.replace('10','20'));
  const changed=check();assert.match(changed.failures.join(),/run input changed/);
  assert.notEqual(changed.scopeSha256,whole.scopeSha256);
  write(xdc,constraint);
  ledger.used.LUT=9;ledger.remaining.LUT=3;
  assert.match(check().failures.join(),/native utilization 8/);
  ledger.used.LUT=8;ledger.remaining.LUT=4;
  write('rtl/board.sv','module board(input clk); counter u_counter(clk); endmodule');
  write('board.f',source+'\nrtl/board.sv\n');
  signed.releaseTarget={scope:'board',top:'board',part:spec.part,strictReceipt:'strict.json',sourceManifest:'board.f'};
  assert.match(check().failures.join(),/slice cannot qualify/);
  spec.top='board';spec.inputs.push('rtl/board.sv');
  ledger.measurement=measure();
  const board=check();assert.equal(board.ok,true,board.failures.join());
  assert.deepEqual(board.budgetEvidence,[{id:'buffer',basis:'whole'}]);
});

test('#35 native resource summaries bind measured bytes and check arithmetic, incomplete JSON cannot qualify', t=>{
  const row = {kind:'probe',id:'tile',file:'resource.log',capacityLedger:true,
    summaryPrefix:'DEVICE',assertions:[{path:['remaining'],min:0}]};
  const {write,run} = designGateFixture(t,[row]);
  write(row.file,'DEVICE used=6 limit=8 remaining=2');
  const good = run();
  assert.equal(good.ok,true,good.failures.join());
  assert.deepEqual(good.budgetEvidence,[{id:'tile',basis:'arithmetic-only'}]);
  write(row.file,'DEVICE used=9 limit=8 remaining=0');
  const over=run();
  assert.match(over.failures.join(),/tile: used 9 exceeds 8/);
  assert.notEqual(over.scopeSha256,good.scopeSha256);
  write(row.file,'DEVICE used=6 limit=8 remaining=0');
  assert.match(run().failures.join(),/calculated 2/);
  write(row.file,'DEVICE used.lut=2 limits.lut=6 remaining.lut=4 used.bram=1.5 limits.bram=2 remaining.bram=0.5');
  row.assertions=[{path:['remaining.bram'],equals:0.5}];
  assert.equal(run().ok,true);
  delete row.capacityLedger;
  delete row.summaryPrefix;
  row.file='resource.json';
  row.assertions=[{path:['resources','used','bram'],max:99}];
  write(row.file,{resources:{used:{bram:1.5}}});
  assert.match(run().failures.join(),/incomplete capacity/);
});

test('#36 approved queue run and reviewed archive bind actual frames, scope, and input revisions',t=>{
  const {root,signed,write,run}=designGateFixture(t,[]);
  const host=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(host.close);
  signed.workload.latency.maxCycles=10;
  signed.scheduleContract={inputs:['calendar.json','model.cjs'],cases:{flow:{expect:'onTime',frames:3,arrivalCycles:[0,2,20]}}};
  signed.scheduleReceipt='out/receipt.json';
  write('06_doc/hdl-design-profile.json',signed);
  const model=`
    const fs=require('node:fs'), arrivals=JSON.parse(fs.readFileSync('calendar.json'));
    let available=0;
    const observations=arrivals.map((startCycle,id)=>{
      available=Math.max(available,startCycle)+4;
      return {id,startCycle,endCycle:available};
    });
    const latencies=observations.map(o=>o.endCycle-o.startCycle);
    const rows=[{scene:'flow',frames:observations.length,late:latencies.filter(n=>n>10).length,
      max_cycles:Math.max(...latencies),observations}];
    if (process.argv.includes('--partial')) observations.pop();
    if (process.argv.includes('--interrupted')) {
      fs.writeFileSync('native.json','{"partial"');
      process.kill(process.pid,'SIGKILL');
    }
    if (process.argv.includes('--shifted')) {
      observations[2].startCycle+=100;
      observations[2].endCycle+=100;
    }
    fs.writeFileSync('native.json',JSON.stringify({basis:'model',deadlineCycles:10,rows}));
  `;
  const controls={'calendar.json':write('calendar.json',[0,2,20]),'model.cjs':write('model.cjs',model)};
  const profile={purpose:'schedule',basis:'model',executable:process.execPath,args:['model.cjs'],report:'native.json',controlInputs:controls};
  const approved=path.join(host.store,'profiles','queue.json');
  fs.mkdirSync(path.dirname(approved));
  fs.writeFileSync(approved,JSON.stringify(profile));
  const cli=(action,arg)=>spawnSync(process.execPath,[require.resolve('../lib/hdl-schedule-proof.cjs'),action,root,arg],{encoding:'utf8'});
  write('project.json',profile);
  assert.match(cli('run',path.join(root,'project.json')).stderr,/host-approved profile/);
  const child=cli('run',approved);
  assert.equal(child.status,0,child.stderr);
  const evidence=JSON.parse(child.stdout);
  assert.equal(evidence.source,'runner');
  const result=run();
  assert.equal(result.ok,true,result.failures.join());
  assert.deepEqual(result.scheduleEvidence,evidence);
  const scopeFile=path.join(root,signed.checks.find(row=>row.kind==='scope').file);
  const scopeBytes=fs.readFileSync(scopeFile);
  fs.writeFileSync(scopeFile,JSON.stringify({...JSON.parse(scopeBytes),extraTraffic:true}));
  assert.match(run().failures.join(),/no host run or reviewed archive/);
  fs.writeFileSync(scopeFile,scopeBytes);
  const dest=path.join(root,signed.scheduleReceipt), text=fs.readFileSync(dest,'utf8');
  const receipt=JSON.parse(text);
  assert.equal(receipt.rows[0].max_cycles,6);
  fs.writeFileSync(approved,JSON.stringify({...profile,args:['model.cjs','--partial']}));
  assert.match(cli('run',approved).stderr,/expected 3 frame observations/);
  assert.equal(fs.readFileSync(dest,'utf8'),text);
  for(const [flag,reason] of [['--shifted',/arrival expected 20/],['--interrupted',/tool exited/]]) {
    fs.writeFileSync(approved,JSON.stringify({...profile,args:['model.cjs',flag]}));
    assert.match(cli('run',approved).stderr,reason);
    assert.equal(fs.readFileSync(dest,'utf8'),text);
    assert.equal(run().ok,true);
  }
  fs.writeFileSync(approved,JSON.stringify(profile));
  assert.equal(cli('run',approved).status,0);
  const folder=path.join(host.store,'schedules'), proofFile=path.join(folder,evidence.id+'.json');
  const proof=JSON.parse(fs.readFileSync(proofFile));
  const rawFile=path.join(folder,evidence.reportSha256+'.raw');
  const raw=fs.readFileSync(rawFile);
  fs.writeFileSync(rawFile,'{}');
  assert.match(run().failures.join(),/missing or changed native/);
  fs.writeFileSync(rawFile,raw);
  const other=JSON.parse(raw); other.rows[0].observations[0].endCycle++;
  const bytes=JSON.stringify(other);
  fs.writeFileSync(path.join(folder,sha(bytes)+'.raw'),bytes);
  fs.writeFileSync(proofFile,JSON.stringify({...proof,reportSha256:sha(bytes)}));
  assert.match(run().failures.join(),/receipt differs from native/);
  fs.writeFileSync(proofFile,JSON.stringify(proof));
  signed.workload.latency.startEvent='changed';
  assert.match(run().failures.join(),/no host run or reviewed archive/);
  signed.workload.latency.startEvent='in';
  write('06_doc/hdl-design-profile.json',signed);
  receipt.inputs['original.log']=write('original.log',raw.toString());
  write(signed.scheduleReceipt,receipt);
  const review=cli('describe','original.log');
  assert.equal(review.status,0,review.stderr);
  const {destination,record}=JSON.parse(review.stdout);
  assert.equal(fs.existsSync(destination),false);
  assert.match(run().failures.join(),/no host run or reviewed archive/);
  fs.writeFileSync(destination,JSON.stringify(record));
  assert.match(run().failures.join(),/identified host reviewer/);
  fs.writeFileSync(destination,JSON.stringify({...record,approvedBy:'isolated fixture'}));
  const reviewed=run();
  assert.equal(reviewed.scheduleEvidence.source,'archive');
  fs.writeFileSync(destination,JSON.stringify({...record,approvedBy:'new independent review'}));
  assert.notEqual(run().scopeSha256,reviewed.scopeSha256);
  receipt.rows[0].observations[0].endCycle++;
  receipt.inputs['original.log']=write('original.log',bytes);
  write(signed.scheduleReceipt,receipt);
  assert.match(run().failures.join(),/no host run or reviewed archive/);
});

test('#36 a schedule receipt binds its measured model even when the shared contract lists only the calendar', t=>{
  const {root,signed,write,run}=designGateFixture(t,[]);
  const host=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(host.close);
  signed.workload.latency.maxCycles=10;
  signed.scheduleContract={inputs:['calendar.json'],frames:{traffic:3},cases:{traffic:{expect:'onTime',periodCycles:20}}};
  signed.scheduleReceipt='receipt.json';
  const inputs={'calendar.json':write('calendar.json',[0,20,40]),'model.cjs':write('model.cjs','module.exports = 4')};
  const observations=latencyCycles=>[0,1,2].map(id=>({id,arrivalCycle:id*20,latencyCycles}));
  const receipt={basis:'model',inputs,deadlineCycles:10,observations:{traffic:observations(4)},
    rows:[{scene:'traffic',frames:3,late:0,max_cycles:4}]};
  host.approve(root,signed,receipt);
  const before=run();
  assert.equal(before.ok,true,before.failures.join());
  assert.equal(before.scheduleEvidence.source,'archive');
  const changed=write('model.cjs','module.exports = 18');
  const stale=run();
  assert.match(stale.failures.join(),/stale input model.cjs/);
  assert.notEqual(stale.scopeSha256,before.scopeSha256);
  signed.scheduleContract.implementationInputs=['model.cjs'];
  delete inputs['model.cjs'];
  write(signed.scheduleReceipt,receipt);
  assert.match(run().failures.join(),/stale input model.cjs/);
  inputs['model.cjs']=changed;
  receipt.observations.traffic=observations(18);
  receipt.rows[0]={scene:'traffic',frames:3,late:3,max_cycles:18};
  write(signed.scheduleReceipt,receipt);
  assert.match(run().failures.join(),/3\/3 late/);
});

test('a camera inspection line binds the measured scheduling model, pixel rate and SRAM budget', t=>{
  const budget={id:'camera buffers',kind:'probe',file:'sram.json',assertions:[{path:['banks',0,'used','bytes'],min:0}]};
  const {root,signed,write,run}=designGateFixture(t,[budget]);
  const host=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(host.close);
  const bank={used:{bytes:24},limits:{bytes:32},remaining:{bytes:8}};
  write(budget.file,{banks:[bank]});
  const storage={kind:'storage',name:'u_old_line',instances:1,depth:24,width:8,readPorts:1,copies:1,primitive:'M10K'};
  const historical=write('old-camera.json',{lineBuffers:[storage]});
  const revised={...storage,name:'u_line_pixels'};
  write('new-camera.json',{lineBuffers:[revised]});
  signed.budgetReuse=[{id:'camera line memory',baseline:{file:'old-camera.json',sha256:historical,path:['lineBuffers',0]},
    target:{file:'new-camera.json',path:['lineBuffers',0]}}];
  const pixels={clockHz:100,unitsPerBeat:2,unit:'pixel',scalarComponentsPerBeat:2,unitsPerSecond:200};
  signed.workload.sampleInterfaces={grayscale:pixels};
  signed.workload.latency.maxCycles=6;
  const arrivals=[0,6,12];
  signed.scheduleContract={inputs:['arrivals.json'],cases:{inspection:{kind:'periodic',expect:'onTime',frames:arrivals.length,periodCycles:6}}};
  signed.scheduleReceipt='inspection.json';
  const schedule={basis:'model',deadlineCycles:6,inputs:{'arrivals.json':write('arrivals.json',arrivals)}};
  function model(service) {
    let available=0;
    const durations=arrivals.map(at=>{available=Math.max(at,available)+service;return available-at;});
    const observations=durations.map((elapsed,id)=>({id,startCycle:arrivals[id],endCycle:arrivals[id]+elapsed}));
    schedule.rows=[{scene:'inspection',kind:'periodic',frames:durations.length,late:durations.filter(n=>n>6).length,
      max_cycles:Math.max(...durations),observations}];
    write(signed.scheduleReceipt,schedule);
  }
  model(4);
  assert.match(run().failures.join(),/missing measured model implementation/);
  signed.scheduleContract.implementationInputs=['camera-model.json'];
  schedule.inputs['camera-model.json']=write('camera-model.json',{serviceCycles:4});
  model(4);
  host.approve(root,signed,schedule);
  const good=run(); assert.equal(good.ok,true,good.failures.join());
  const changed=write('camera-model.json',{serviceCycles:7});
  assert.match(run().failures.join(),/stale input camera-model/);
  schedule.inputs['camera-model.json']=changed; model(7);
  assert.match(run().failures.join(),/3\/3 late, worst 9, deadline 6/);
  schedule.inputs['camera-model.json']=write('camera-model.json',{serviceCycles:4}); model(4);
  bank.used.bytes=40; write(budget.file,{banks:[bank]});
  assert.match(run().failures.join(),/used 40 exceeds 32/);
  bank.used.bytes=24; write(budget.file,{banks:[bank]});
  pixels.scalarComponentsPerBeat=4;
  assert.match(run().failures.join(),/scalarComponentsPerBeat/);
  pixels.scalarComponentsPerBeat=2;
  write('new-camera.json',{lineBuffers:[{...revised,readPorts:2}]});
  assert.match(run().failures.join(),/camera line memory: re-estimate readPorts/);
  signed.budgetReuse[0].target={file:'old-camera.json',path:['lineBuffers','0']};
  assert.match(run().failures.join(),/target points to baseline/);
});

test('#37 nested storage needs physical configuration, and changing a primitive name requires a new estimate', t=>{
  const {signed,write,run}=designGateFixture(t,[]);
  const bank={kind:'storage',name:'u_old',instances:1,depth:1024,width:32,readPorts:1,copies:1,primitive:{vendor:'AMD',name:'RAMB36E2'}};
  const wrap=b=>({top:{instances:1,bank:b}});
  function compare(first,second) {
    signed.budgetReuse=[{id:'fifo',baseline:{file:'old.json',path:['top'],sha256:write('old.json',wrap(first))},
      target:{file:'new.json',path:['top']}}];
    write('new.json',wrap(second));
    return run();
  }
  assert.equal(compare(bank,{...bank,name:'u_new'}).ok,true);
  assert.match(compare(bank,{...bank,primitive:{vendor:'AMD',name:'RAM64X1D'}}).failures.join(),/re-estimate bank/);
  const {copies,...incomplete}=bank;
  assert.match(compare(incomplete,incomplete).failures.join(),/incomplete storage/);
});

test('#38 transaction-only interfaces still describe the composition of each accepted beat', t=>{
  const {signed,run}=designGateFixture(t,[]);
  const port={transactionOnly:true,reason:'independent valid and ready'};
  signed.workload.sampleInterfaces={mailbox:port};
  assert.equal(run().ok,true);
  Object.assign(port,{unitsPerBeat:2,unit:'complex',scalarComponentsPerBeat:4});
  assert.equal(run().ok,true);
  port.scalarComponentsPerBeat=2;
  assert.match(run().failures.join(),/scalarComponentsPerBeat/);
  port.unit='byte';
  assert.equal(run().ok,true);
  port.samplesPerSecond=8;
  assert.match(run().failures.join(),/no fixed rate/);
});

test('P1 scope, missing applicable coverage and separation of phase artifacts', t => {
  const root = temp(t);
  const signed = profile(root, [{ kind: 'probe', id: 'frequency feasibility', file: 'device.json',
    assertions: [{ path: ['ports'], min: 2 }, { path: ['dsp'], max: 16 }] },
  { kind: 'vector', id: 'not generated until P2', actual: { file: 'missing.json' } }]);
  fs.writeFileSync(path.join(root, 'device.json'), '{"ports":2,"dsp":16}');
  assert.equal(checkDesignPreflight(root, signed, 'design').ok, true);
  assert.match(checkDesignPreflight(root, signed, 'vectors').failures.join(), /not generated/);
  fs.writeFileSync(path.join(root, 'device.json'), '{"ports":1,"dsp":16}');
  assert.match(checkDesignPreflight(root, signed, 'design').failures.join(), /ports: 1 violates min 2/);
  delete signed.notApplicable.service;
  assert.match(checkDesignPreflight(root, signed).failures.join(), /missing signed design coverage: service/);
  const bypass = { checks: signed.checks.slice(1), notApplicable: { scope: 'ignore' } };
  assert.equal(checkDesignPreflight(root, bypass, 'design').ok, false);
});

test('P1b resolves every critical consumer field to reviewed payload bits, context and acceptance event', t=>{
  const root = temp(t);
  const producer = {
    handle:{field:'deframer.bank',bits:[31,21],context:['frame','generation'],availableOn:'reserve_accepted'},
    payload:{field:'deframer.byte',bits:[7,0],context:['frame','generation'],availableOn:'candidate_stored'},
    tail:{field:'decoder.tail',bits:[0,0],context:['frame'],availableOn:'last_metric_accepted'},
  };
  const consumer = {
    handle:{field:'feedback.handle',source:'deframer.bank',bits:[23,13],context:['frame','generation'],requires:'reserve_accepted',critical:true},
    payload:{field:'feedback.payload',source:'deframer.byte',bits:[15,8],context:['frame','generation'],requires:'candidate_stored',critical:true},
    tail:{field:'fec.tail',source:'decoder.tail',bits:[6,6],context:['frame'],requires:'last_metric_accepted',critical:true},
  };
  const file='interfaces.json';
  function sign(keys=Object.keys(consumer)) {
    const bytes=JSON.stringify({producer,consumer});
    fs.writeFileSync(path.join(root,file),bytes);
    const ref=(side,key)=>({file,path:[side,key],sha256:sha(bytes)});
    return {fieldSources:keys.map(k=>({field:consumer[k].field,producer:ref('producer',k),consumer:ref('consumer',k)}))};
  }
  assert.equal(checkFieldSources(root,sign()).ok,true);
  const onlyHandle=checkFieldSources(root,sign(['handle']));
  assert.match(onlyHandle.failures.join(),/missing source mapping for feedback.payload/);
  assert.match(onlyHandle.failures.join(),/missing source mapping for fec.tail/);
  const original=producer.tail;
  delete producer.tail;
  assert.match(checkFieldSources(root,sign()).failures.join(),/fec.tail.*missing JSON field/);
  producer.tail=original;
  consumer.payload.requires='handle_reserved';
  assert.match(checkFieldSources(root,sign()).failures.join(),/feedback.payload.*does not wait/);
  consumer.payload.requires='candidate_stored';
  consumer.payload.context=['frame'];
  assert.match(checkFieldSources(root,sign()).failures.join(),/incompatible context/);
  consumer.payload.context=['frame','generation'];
  const signed=sign();
  fs.appendFileSync(path.join(root,file),'\n');
  assert.match(checkFieldSources(root,signed).failures.join(),/changed field contract/);
  assert.match(checkFieldSources(root,{}).failures.join(),/critical interface field sources/);
  assert.equal(checkFieldSources(root,{notApplicable:{fieldSources:'A scalar constant with no interface handoff.'}}).ok,true);
});

test('86-bit and archived 72-bit vector errors survive JS numeric precision; a shared oracle is rejected', t => {
  const root = temp(t);
  const data = word => JSON.stringify({ rows: [{ data: word }, { data: '0x00' }] });
  // First differing RRC beat, wide-iq/rrc_rx-full-diff.json. The upper
  // eight bits of Q were omitted by the old exporter's uint64 intermediate.
  const expected = data('0xE9ABD000016542FFD3');
  fs.writeFileSync(path.join(root,'ref.json'), expected);
  fs.writeFileSync(path.join(root,'tv.json'), data('0x00ABD000016542FFD3'));
  const check = { id: 'RRC packed IQ', kind: 'vector', bits: 72,
    actual: { file: 'tv.json', path: ['rows'], field: 'data' },
    reference: { file: 'ref.json', path: ['rows'], field: 'data', sha256: sha(expected) } };
  const signed = profile(root, [check]);
  assert.match(checkDesignPreflight(root, signed).failures.join(), /1\/2 vector mismatches; beat 0/);
  fs.writeFileSync(path.join(root,'tv.json'),expected);
  assert.equal(checkDesignPreflight(root,signed).ok, true);
  check.actual.file = 'ref.json';
  assert.match(checkDesignPreflight(root,signed).failures.join(), /independently sourced/);
  check.actual.file = 'tv.json';
  const larger = data('0x3' + 'f'.repeat(21));
  fs.writeFileSync(path.join(root,'ref.json'), larger);
  fs.writeFileSync(path.join(root,'tv.json'), larger);
  check.reference.sha256 = sha(larger);
  assert.match(checkDesignPreflight(root,signed).failures.join(), /vector mismatches/);
  check.bits = 86;
  assert.equal(checkDesignPreflight(root,signed).ok, true);
});

test('truth is permitted for scoring but an extra receiver argument is detected', t => {
  const root = temp(t);
  const src = path.join(root, 'runMain.m');
  const p = profile(root, [{ kind:'oracle', id:'blind RX', file:'runMain.m', callee:'receive_capture', arguments:['iq'] }]);
  fs.writeFileSync(src, '% receive_capture(iq, truth)\npackets=receive_capture(iq);\nerrors=compare(packets,truth);');
  assert.equal(checkDesignPreflight(root,p).ok,true);
  fs.writeFileSync(src, 'packets=receive_capture(iq, truth.starts);');
  assert.match(checkDesignPreflight(root,p).failures.join(), /iq,truth.starts/);
});

test('P4 checks actual selected generate branch and named endpoint; same-width tag cannot stand in for last', t => {
  const root = temp(t);
  fs.writeFileSync(path.join(root,'mux.sv'), 'module wrapper; mux #(.W(48)) u_retire(.o_word({data,tag})); endmodule');
  fs.writeFileSync(path.join(root,'top.vvp'), ':ivl_version "12";\nS_1 .scope module, "dut" "top" 8 3;\n' +
    'S_2 .scope generate, "g_feedback" "g_feedback" 9 258, 9 258 0, S_1;\n' +
    'S_3 .scope module, "u_fec" "scalar" 64 237, 82 2 0, S_2;\n' +
    'S_4 .scope module, "loose_pool" "wide_pool" 3 1;');
  const instance = {kind:'instance', id:'signed FEC', file:'top.vvp', sources:['mux.sv'],
    instances:{'dut.g_feedback.u_fec':'wide_pool'}};
  const port = {kind:'port', id:'retire boundary', file:'mux.sv', owner:'wrapper', instance:'u_retire',
    port:'o_word', expression:'{data,last}'};
  const signed = profile(root,[instance,port]);
  assert.match(checkDesignPreflight(root,signed).failures.join(), /expected wide_pool, found scalar/);
  assert.match(checkDesignPreflight(root,signed).failures.join(), /bound to \{data,tag\}/);
  fs.writeFileSync(path.join(root,'mux.sv'), 'module wrapper; mux u_retire(.o_word({data,last})); endmodule');
  const file = path.join(root,'top.vvp');
  fs.writeFileSync(file, fs.readFileSync(file,'utf8').replace('"scalar"','"wide_pool"'));
  assert.equal(checkDesignPreflight(root,signed).ok,true);
  fs.utimesSync(file, new Date(1), new Date(1));
  assert.match(checkDesignPreflight(root,signed).failures.join(), /elaboration predates/);
});

test('P4 three signed OOC slices must all have current native files and correct routing/timing', t => {
  const root = temp(t);
  const required = ['feedback','lease','w'].map(name => ({ name, top:'top_'+name, directory:name }));
  const result = {};
  for (const slice of required) {
    fs.mkdirSync(path.join(root, slice.name,'rpt'), {recursive:true});
    const artifacts = {};
    for (const key of ['route_status','route_timing_summary','route_utilization']) {
      const name = 'rpt/'+key+'.rpt';
      const reportText = {route_status:'# of routable nets... : 8 :\n# of fully routed nets... : 8 :\n# of nets with routing errors... : 0 :',
        route_timing_summary:'| Design : '+slice.top+'\n| Design State : Routed\nAll user specified timing constraints are met.'};
      const bytes = reportText[key] ?? slice.name+' '+key;
      fs.writeFileSync(path.join(root,slice.name,name),bytes);
      artifacts[name] = sha(bytes);
    }
    result[slice.name] = {top:slice.top, ooc:true, pass:true, part:'FPGA', period_ns:3.125, artifacts,
      clock_group:{setup_failing:0, hold_failing:0},
      route_status:{'routable nets':8,'fully routed nets':8,'nets with routing errors':0}};
  }
  const save = data => fs.writeFileSync(path.join(root,'routes.json'), JSON.stringify(data));
  const signed = profile(root,[{kind:'slices', id:'release intake', file:'routes.json', path:[],
    part:'FPGA', periodNs:3.125, required }]);
  save({feedback:result.feedback, lease:result.lease});
  assert.match(checkDesignPreflight(root,signed).failures.join(), /missing JSON field.*w/);
  save(result);
  assert.equal(checkDesignPreflight(root,signed).ok,true);
  fs.appendFileSync(path.join(root,'w/rpt/route_status.rpt'),'changed');
  assert.match(checkDesignPreflight(root,signed).failures.join(), /native report digest changed/);
});

test('signed blocked arcs, reviewed ready/valid paths, clock boundaries and unresolved drivers stay separate', t=>{
  const root = temp(t);
  const f = path.join(root,'ctx.sv');
  const row = {kind:'port',id:'release/fault arc',file:'ctx.sv',owner:'ctx',
    arc:{from:'i_release',to:'o_fault_ready',policy:'block'}};
  const p=profile(root,[row]);
  const moduleText = body => 'module ctx(input wire clk, input wire i_release, output wire o_fault_ready);\n'+body+'\nendmodule';
  fs.writeFileSync(f,moduleText('wire intermediate = !i_release; assign o_fault_ready = intermediate;'));
  assert.match(checkDesignPreflight(root,p).failures.join(), /i_release -> intermediate -> o_fault_ready/);
  row.arc = {...row.arc,policy:'reviewed-allow',rationale:'Interface signoff permits this specific combinational ready arc.'};
  assert.equal(checkDesignPreflight(root,p).checks.at(-1).classification,'reviewed-allow');
  row.arc.policy = 'block';
  fs.writeFileSync(f,moduleText('logic q; always_ff @(posedge clk) begin\nq <= i_release;\nend\nassign o_fault_ready = q;'));
  assert.equal(checkDesignPreflight(root,p).checks.at(-1).classification,'no-continuous-path');
  fs.writeFileSync(f,moduleText('submodule u(.out(o_fault_ready), .in(i_release));'));
  assert.match(checkDesignPreflight(root,p).failures.join(), /unresolved driver/);
});

// Set HDL_WIFI_AUDIT to the unmodified p1b-burst-01 archive for full replay.
// The portable cases above stay active on clean installations.
const archive = process.env.HDL_WIFI_AUDIT;
test('archived WiFi RX, P3 IQ vectors, pool deadlines and actual product hierarchy', {skip: !archive}, t => {
  const scope = {kind:'scope',id:'B4 signed scope',file:'project/06_doc/system_context.md',
    assertions:['2.56 Gsample/s','原日历的 1/4','固定四帧组','首个前导 ADC 样本至 PSDU/状态提交'].map(contains=>({contains}))};
  const run = row => {
    const data = {checks:[scope,row],notApplicable:Object.fromEntries(kinds.filter(k=>k!==row.kind).map(k=>[k,'separate archive probe']))};
    return checkDesignPreflight(archive, data);
  };
  const scopeCheck = run({kind:'oracle', id:'IQ-only receiver', file:'project/07_mat/golden/runMain.m',
    callee:'receive_capture', arguments:['iq']});
  assert.equal(scopeCheck.ok, true, scopeCheck.failures.join());
  const fromAuditRoot = profile => checkDesignPreflight(path.dirname(archive), {
    checks:[{...scope,file:path.basename(archive)+'/'+scope.file}, profile],
    notApplicable:Object.fromEntries(kinds.filter(k=>k!==profile.kind).map(k=>[k,'isolated archive check']))
  });
  assert.match(fromAuditRoot({kind:'oracle', id:'historical equalizer inputs',file:'golden/entry/04_platform/runMain.m',
    callee:'equalizerOfdm',forbiddenIdentifiers:['payload','txParms']}).failures.join(), /consumes forbidden input payload/);
  assert.match(fromAuditRoot({kind:'probe', id:'a supported part meets the signed arithmetic budget',
    file:'device-capacity/capacity.json',assertions:[{path:['all_catalog','meet_individual_requirements','dsp'],min:1}]})
    .failures.join(), /dsp: 0 violates min 1/);
  const dir = 'verification-revisions/wide-iq/';
  const refFile = dir + 'regenerated/rrc_rx.json';
  const packet = JSON.parse(fs.readFileSync(path.join(archive,refFile),'utf8'));
  const idx = packet.scenarios.findIndex(s=>s.id==='wide_dual_branch_extrema');
  const ref = {file:refFile,path:['scenarios',idx,'phases',0,'outputs','rec_base'],field:'data',
    sha256:'362334939858af440c9ab78a164e40f7cfb6c0a1c0bdca390ca970ff1cc57d45'};
  const iq = {kind:'vector',id:'independently checked 36+36 bits', bits:72,reference:ref,
    actual:{...ref,file:dir+'original/02_sim/tv/rrc_rx.json'}};
  assert.match(run(iq).failures.join(), /2300\/2304 vector mismatches/);
  iq.actual.file = 'project/02_sim/tv/rrc_rx.json';
  assert.equal(run(iq).ok, true);
  const service = {kind:'service',id:'deadline and finite W slots', file:'p4-routed-20261124/fifo-v5-f10-functional-replay.json',
    assertions:['misses','W_rejected_short','W_rejected_long'].map(key=>({path:['totals',key],max:0}))};
  assert.match(run(service).failures.join(), /W_rejected_short: 69/);
  service.file = 'p4-routed-20261124/paced-functional-replay.json';
  assert.equal(run(service).ok,true);
  const short = {kind:'service',id:'first valid frequency bin',file:'lease-bin-calendar-7fab38ad2485/offset-56.log',
    summaryPrefix:'PASS',assertions:[{path:['bins'],equals:365568},{path:['offset'],equals:57},{path:['cadence'],equals:1152}]};
  assert.match(run(short).failures.join(), /MISS.*t=56.*valid=0/);
  short.file = 'lease-bin-calendar-7fab38ad2485/offset-57.log';
  assert.equal(run(short).ok,true);
  const ifftDir='project/var/workflow/p4/ifft_cp-coding/';
  const ifft = {kind:'service',id:'first CP at signed lead, continuous sink',
    file:ifftDir+'3135-cycle-version/directed.log',summaryPrefix:'15-symbol signed tone/CP/gain check gap=128',
    assertions:[{path:['first_in_to_out'],max:2152},{path:['count'],equals:17280}]};
  assert.match(run(ifft).failures.join(),/first_in_to_out: 3135 violates max 2152/);
  ifft.file=ifftDir+'directed.log';
  ifft.summaryPrefix='15 symbols gap=128 scheduled=0';
  ifft.assertions[0].path=['first_cp'];
  assert.equal(run(ifft).ok,true);
  const qamDir='project/var/workflow/p4/qam_mapper/';
  const bench=path.join(archive,qamDir,'tb_mapper_stations.sv');
  const history=JSON.parse(fs.readFileSync(path.join(archive,'qam-throughput-ab.json'),'utf8'));
  const rate={kind:'service',id:'three QAM stations, continuous source',file:'qam-throughput-ab.json',
    assertions:[{path:['first','full_rate','exit'],equals:0}]};
  assert.match(run(rate).failures.join(),/first.full_rate.exit: expected 0, got 1/);
  rate.assertions[0].path[0]='corrected';
  assert.equal(run(rate).ok,true);
  const work=temp(t);
  for (const [revision,file] of [['first',qamDir+'revision-1/qam_mapper.sv.txt'],['corrected','project/01_src/00_hdl/qam_mapper/qam_mapper.sv']]) {
    const rtl=path.join(archive,file), signed=history[revision];
    assert.equal(signed.frozen.exit,0); // Both passed the old 38,941-point comparator.
    assert.equal(sha(fs.readFileSync(bench)),signed.full_rate.tb_sha256);
    assert.equal(sha(fs.readFileSync(rtl)),signed.rtl_sha256);
    const build=spawnSync('iverilog',['-g2012','-s','tb_mapper_stations','-o','qam.vvp',rtl,bench],
      {cwd:work,encoding:'utf8',timeout:20000});
    assert.equal(build.status,0,build.stderr);
    const sim=spawnSync('vvp',['qam.vvp'],{cwd:work,encoding:'utf8',timeout:20000});
    assert.equal(sim.status,signed.full_rate.exit,sim.stdout);
    if (revision==='first') {
      assert.equal((sim.stdout.match(/bubble with continuous source at point 6/g)??[]).length,3);
    } else assert.match(sim.stdout,/258 post-reset outputs; 86 concurrent beats/);
  }
  // This is the routing change in the archived architecture, independent
  // of the new structured field-level contract exercised by the unit case.
  const ports = {kind:'scope',id:'validated DATA metadata at deinterleaver',
    file:'verification-revisions/rx-data-lease/original/project/06_doc/architecture.yaml',
    assertions:[{contains:'"frame":"validated RX DATA snapshot; reserve and confirm before dispatch"'}]};
  assert.match(run(ports).failures.join(),/missing signed scope text/);
  ports.file='project/06_doc/architecture.yaml';
  assert.equal(run(ports).ok,true);
  const packing = {kind:'service',id:'physical to dense adjacent-lane keep',
    file:'project/var/workflow/p4/channel_equalizer/repack-red.log',summaryPrefix:'PASS',assertions:[{path:['mismatches'],equals:0}]};
  assert.match(run(packing).failures.join(), /keep=8\/f/);
  packing.file='project/var/workflow/p4/channel_equalizer/packed-link/calendar-ready-compare.log';
  delete packing.summaryPrefix;
  packing.assertions=[{path:['frames',0,'first_input_keep'],equals:'1111'},{path:['exact_compacted_tones'],equals:33320}];
  assert.equal(run(packing).ok,true);
  const instancePath = 'tb_top_b4.dut.g_feedback.u_chain.u_rx.u_decode.u_deinterleaver';
  const instance = {kind:'instance',id:'active RX FEC path',file:'project/02_sim/top/runs/b4-p8-gap-schedule-v2/top.vvp',
    sources:['project/01_src/00_hdl/top/wifi_phy_rx_decode.sv'],instances:{[instancePath]:'wide_lease_rx'}};
  assert.match(run(instance).failures.join(), /expected wide_lease_rx, found deinterleaver/);
  instance.instances[instancePath] = 'deinterleaver';
  assert.equal(run(instance).ok,true);
  const port = {kind:'port', id:'retire last binding',file:'project/01_src/00_hdl/top/phy_clip_controller.sv',
    owner:'phy_clip_controller', instance:'u_retire', port:'o_word', expression:'{o_retire_data,o_retire_last}'};
  assert.match(run(port).failures.join(), /bound to \{o_retire_data,o_retire_tag\}/);
  port.instance = 'u_out_copy_req';
  port.expression = '{o_copy_req_data,o_copy_req_tag,o_copy_req_keep,o_copy_req_first,o_copy_req_last}';
  assert.equal(run(port).ok,true);
});

const routeArchive = process.env.HDL_WIFI_ROUTE_ARCHIVE;
test('frozen P4 receipt, three actual route reports per slice, two-slice and strict release counterexamples',
  {skip: !archive || !routeArchive}, t => {
    const root = temp(t);
    const report = JSON.parse(fs.readFileSync(path.join(archive,'native-p4-interface-release.json'),'utf8'));
    const releaseFile = path.join(root,'release.json');
    fs.writeFileSync(releaseFile,JSON.stringify(report));
    const candidate = JSON.parse(fs.readFileSync(path.join(routeArchive,'release/candidate-set-route-paths-combined-v1.json'),'utf8'));
    const required = Object.entries(candidate.slices).map(([name,info])=>{
      const directory = name === 'w' ? 'build' : 'native/build';
      for (const reportName of ['route_status.rpt','route_timing_summary.rpt','route_utilization.rpt']) {
        fs.mkdirSync(path.join(root,name,'rpt'),{recursive:true});
        fs.copyFileSync(path.join(routeArchive,info.root,directory,'rpt',reportName),path.join(root,name,'rpt',reportName));
      }
      return {name,top:report.receipt.routes[name].top,directory:name};
    });
    const intake = {kind:'slices', id:'all signed slice routes', file:'release.json',path:['receipt','routes'],
      required,part:'xcvp1802-lsvc4072-2MHP-i-S',periodNs:3.125};
    const signed = profile(root,[intake]);
    assert.equal(required.length,3);
    assert.equal(checkDesignPreflight(root,signed).ok,true);
    signed.checks.push({kind:'scope',id:'strict release',file:'release.json',
      assertions:[{path:['strict_release_eligible'],equals:true}]});
    assert.match(checkDesignPreflight(root,signed).failures.join(), /strict_release_eligible: expected true, got false/);
    delete report.receipt.routes.w;
    fs.writeFileSync(releaseFile,JSON.stringify(report));
    assert.match(checkDesignPreflight(root,signed).failures.join(), /missing JSON field.*w/);
    const old = 'v20-hdl-boundary-revision/ingress-pop-cut/rtl/rx_clip_physical_ctx.sv';
    const repaired = 'v20-hdl-boundary-revision/hdl-route-paths-combined/rtl/rx_clip_physical_ctx.sv';
    fs.copyFileSync(path.join(routeArchive,old),path.join(root,'old.sv'));
    fs.copyFileSync(path.join(routeArchive,repaired),path.join(root,'repaired.sv'));
    const arc = {kind:'port', id:'release does not change fault ready in cycle', file:'old.sv',
      owner:'rx_clip_physical_ctx', arc:{from:'i_release_advertised',to:'o_fault_ready',policy:'block'}};
    const policy=profile(root,[arc]);
    assert.match(checkDesignPreflight(root,policy).failures.join(), /i_release_advertised -> o_fault_ready/);
    arc.file = 'repaired.sv';
    arc.arc.from = 'i_release_due_next';
    assert.equal(checkDesignPreflight(root,policy).checks.at(-1).classification,'no-continuous-path');
    // Sensitize the reported arc within the release window on both frozen
    // modules; only internal state/window conditions are forced in this probe.
    for (const registered of [false,true]) {
      const input = registered ? 'i_release_due_next' : 'i_release_advertised';
      const state = registered ? 'force dut.w_fault_window_next=1; force dut.w_release_state_next=1; force dut.w_fault_pending_next=0;' :
        'force dut.r_state=dut.ST_RELEASE; force dut.r_fault_pending=0;';
      fs.writeFileSync(path.join(root,'probe.sv'), 'module probe; reg clk=0, advertised=0; wire ready;\n' +
        'rx_clip_physical_ctx dut(.i_clk(clk),.i_rst(1\'b0),.'+input+'(advertised),.o_fault_ready(ready));\n' +
        'initial begin '+state+' #1; clk=1; #1; clk=0; #1; if(ready!==1) $fatal(1,"precondition");\n' +
        'advertised=1; #1; if(ready!==1\'b'+(registered?'1':'0')+') $fatal(1,"mid-cycle");\n' +
        'clk=1; #1; if(ready!==0) $fatal(1,"next edge"); $display("ARC_PROBE_PASS"); $finish; end endmodule');
      const build = spawnSync('iverilog',['-g2012','-s','probe','-o','probe.vvp',registered?'repaired.sv':'old.sv','probe.sv'],
        {cwd:root,encoding:'utf8',timeout:15000});
      assert.equal(build.status,0,build.stderr || build.error?.message);
      const sim = spawnSync('vvp',['probe.vvp'],{cwd:root,encoding:'utf8',timeout:15000});
      assert.equal(sim.status,0,sim.stdout || sim.stderr || sim.error?.message);
      assert.match(sim.stdout,/ARC_PROBE_PASS/);
    }
  });
