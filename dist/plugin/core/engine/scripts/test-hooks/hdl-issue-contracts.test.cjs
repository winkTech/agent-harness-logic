'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {checkDesignPreflight} = require('../hdl-design-preflight.cjs');
const {checkModule} = require('../hdl-evidence-gate.cjs');
const {prepareModule,captureFixtureRun} = require('./fixtures/hdl-p3-contract.cjs');
const {spawnSync} = require('node:child_process');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'hdl-contract-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  function write(file, value) {
    const bytes = typeof value==='string' ? value : JSON.stringify(value);
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),bytes);
    return createHash('sha256').update(bytes).digest('hex');
  }
  write('scope.txt','signed');
  const p={checks:[{id:'scope',kind:'scope',file:'scope.txt',assertions:[{contains:'signed'}]}],notApplicable:{probe:'no device probe required'}};
  return {root,write,p,design:()=>checkDesignPreflight(root,p,'design').failures.join('\n')};
}
test('#35: capacity arithmetic including half units and project-specific resources',t=>{
  const {write,p,design}=fixture(t);
  const d={used:{tiles:2.5},limits:{tiles:3},remaining:{tiles:0.5}};
  p.checks.push({id:'budget',kind:'probe',file:'budget.json',assertions:[{path:['remaining','tiles'],min:0}]});
  for(const [used,remaining,expected] of [[2.5,.5,''],[3,0,''],[4,1,/tiles.*1/],[2,0,/tiles/]]) {
    d.used.tiles=used; d.remaining.tiles=remaining; write('budget.json',d);
    if(expected) assert.match(design(),expected); else assert.equal(design(),'');
  }
  d.limits.tiles=4941; d.used.tiles=6000; d.remaining.tiles=2427;
  write('budget.json',d); assert.match(design(),/tiles.*6000.*4941.*1059/);
  delete d.limits.tiles; write('budget.json',d); assert.match(design(),/tiles.*unverified/);
});
test('#38: interface units, peak, periodic and backpressured throughput',t=>{
  const {p,design}=fixture(t);
  const port={clockHz:100,complexSamplesPerCycle:8,samplesPerSecond:800};
  p.workload={sampleInterfaces:{rx:port}};
  assert.equal(design(),''); port.samplesPerSecond=100; assert.match(design(),/rx/);
  p.workload.sampleInterfaces={shaped:{clockHz:320e6,complexSamplesPerCycle:8,samplesPerSecond:2.56e9},
    decimated:{clockHz:320e6,complexSamplesPerCycle:1,samplesPerSecond:320e6},
    commands:{transactionOnly:true,reason:'accepted requests have no fixed cadence'}};
  assert.equal(design(),''); p.workload.sampleInterfaces.decimated.complexSamplesPerCycle=8;
  assert.match(design(),/decimated.*2560000000/);
  p.workload.sampleInterfaces={pixels:{clockHz:20,unitsPerBeat:3,unit:'pixel',samplesPerSecond:60,validEveryCycles:4,sustainedPerSecond:15}};
  assert.equal(design(),''); p.workload.sampleInterfaces.pixels.sustainedPerSecond=60; assert.match(design(),/pixels/);
  p.workload.sampleInterfaces={bus:{clockHz:50,unitsPerBeat:4,unit:'byte',unitsPerSecond:200,backpressured:true}};
  assert.equal(design(),''); p.workload.sampleInterfaces.bus.sustainedPerSecond=201; assert.match(design(),/bus/);
});
test('#36 freezes arrivals, verifies observed cadence by ID and resolves deadlines per case',t=>{
  const {root,write,p,design}=fixture(t);
  const host=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(host.close);
  p.workload={latency:{maxCycles:12}};
  p.scheduleReceipt='receipt.json';
  const a={expect:'onTime',kind:'periodic',frames:2,periodCycles:160,deadlineCycles:10};
  const b={expect:'onTime',kind:'burst',frames:2,arrivalCycles:[4,4]};
  p.scheduleContract={inputs:['queue.sv'],cases:{a,b}};
  const obs=(id,startCycle,latency)=>({id,startCycle,endCycle:startCycle+latency});
  const r={basis:'rtl',inputs:{'queue.sv':write('queue.sv','module queue; endmodule')},rows:[
    {scene:'a',kind:'periodic',frames:2,deadlineCycles:10,late:0,max_cycles:10,observations:[obs(1,160,10),obs(0,0,10)]},
    {scene:'b',kind:'burst',frames:2,deadlineCycles:12,late:0,max_cycles:12,observations:[obs(0,4,12),obs(1,4,12)]}]};
  const reviewed=()=>{host.approve(root,p,r);return design()};
  assert.equal(reviewed(),'');
  delete a.kind;
  delete a.periodCycles;
  a.arrivalCycles=[0,160];
  assert.equal(reviewed(),'','a periodic trace can use an explicit signed calendar');
  a.arrivalCycles=[0,0];
  assert.match(reviewed(),/periodic/);
  delete a.arrivalCycles;
  Object.assign(a,{kind:'periodic',periodCycles:160});
  r.rows[0].observations[0]=obs(1,1921,10);
  assert.match(reviewed(),/arrival.*160.*1921/);
  r.rows[0].observations[0]=obs(1,0,10);
  assert.match(reviewed(),/arrival/);
  r.rows[0].observations[0]=obs(1,160,10);
  r.rows[1].observations[1]=obs(1,5,12);
  assert.match(reviewed(),/arrival/);
  Object.assign(r.rows[1].observations[1],{arrivalCycle:4});
  assert.match(reviewed(),/startCycle/);
  b.separateStart=true;
  r.rows[1].observations[0].arrivalCycle=4;
  p.workload.latency.startEvent='arrival';
  assert.match(reviewed(),/separateStart/);
  p.workload.latency.startEvent='accepted';
  assert.equal(reviewed(),'');
  r.rows[1].observations[1].arrivalCycle=6;
  assert.match(reviewed(),/arrival/);
  r.rows[1].observations[1].arrivalCycle=4;
  r.rows[0].observations[0]={id:1,latencyCycles:10};
  assert.match(reviewed(),/arrival/);
  delete a.periodCycles;
  assert.match(design(),/periodCycles/);
  a.periodCycles=160;
  a.expect=b.expect='late';
  assert.match(design(),/onTime/);
  p.workload.latency={notApplicable:'no timing targets'};
  assert.match(design(),/notApplicable/);
});

test('#36 archived reports must independently agree with the receipt, even with review metadata',t=>{
  const {root,write,p,design}=fixture(t);
  const host=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(host.close);
  p.workload={latency:{maxCycles:5}};
  p.scheduleReceipt='receipt.json';
  p.scheduleContract={inputs:['queue.sv'],cases:{one:{expect:'onTime',frames:1}}};
  const row={scene:'one',frames:1,late:0,max_cycles:4,observations:[{id:0,latencyCycles:4}]};
  const r={basis:'rtl',deadlineCycles:5,inputs:{'queue.sv':write('queue.sv','module queue; endmodule')},rows:[row]};
  const replay=raw=>{
    r.inputs['raw.log']=write('raw.log',raw);
    host.approve(root,p,r,'raw.log');
    return design();
  };
  assert.equal(replay({basis:'rtl',deadlineCycles:5,rows:[row]}),'');
  for (const bad of [
    {basis:'rtl',deadlineCycles:5,rows:[{...row,late:1,max_cycles:9,observations:[{id:0,latencyCycles:9}]}]},
    {basis:'rtl',deadlineCycles:5,rows:[{...row,observations:[{id:0,latencyCycles:3}]}]},
    {basis:'model',deadlineCycles:5,rows:[row]},
    {basis:'rtl',deadlineCycles:5,rows:[]},'PASS',
  ]) assert.match(replay(bad),/archive/);
});

test('#36: hard deadlines require current model or RTL measurements, including negative controls',t=>{
  const {root,write,p,design}=fixture(t);
  const host=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(host.close);
  const digest=write('schedule.cfg','scheduler A');
  p.workload={latency:{maxCycles:100}};
  assert.match(design(),/schedule/i);
  p.scheduleReceipt='receipt.json';
  const arrivalCycles=Array(20).fill(0);
  p.scheduleContract={inputs:['schedule.cfg'],implementationInputs:['schedule.cfg'],frames:{burst:20,overload:20},
    cases:{burst:{expect:'onTime',arrivalCycles},overload:{expect:'late',arrivalCycles}}};
  const burst=Array.from({length:20},(_,id)=>({id,arrivalCycle:0,latencyCycles:99}));
  const overload=burst.map(({id})=>({id,arrivalCycle:0,latencyCycles:id<4 ? 107 : 99}));
  const r={basis:'model',inputs:{'schedule.cfg':digest},deadlineCycles:100,rows:[
    {scene:'burst',frames:20,late:0,max_cycles:99,observations:burst},
    {scene:'overload',frames:20,late:4,max_cycles:107,observations:overload}]};
  host.approve(root,p,r); assert.equal(design(),'');
  r.rows[0].late=1; write('receipt.json',r); assert.match(design(),/burst/);
  r.rows.shift();write('receipt.json',r);assert.match(design(),/burst/);
  write('schedule.cfg','scheduler B');assert.match(design(),/schedule.cfg/);
  r.inputs['schedule.cfg']=write('schedule.cfg','periodic scheduler, 80 MHz');
  p.scheduleContract.cases={periodic:{expect:'onTime',frames:1934,periodCycles:160}}; p.workload.latency.maxCycles=r.deadlineCycles=160;
  r.rows=[{scene:'periodic',frames:1,late:0,max_cycles:160,observations:[{id:0,latencyCycles:160}]}];
  write('receipt.json',r);assert.match(design(),/expected 1934 frames, reported 1/);
  const observations=Array.from({length:1934},(_,id)=>({id,arrivalCycle:id*160,latencyCycles:160}));
  Object.assign(r.rows[0],{frames:1934,observations});host.approve(root,p,r);assert.equal(design(),'');
  for(const sample of observations.slice(0,1742)) sample.latencyCycles++;
  write('receipt.json',r);assert.match(design(),/1742\/1934 late.*summary differs/);
  Object.assign(r.rows[0],{late:1742,max_cycles:161});write('receipt.json',r);assert.match(design(),/1742\/1934 late/);
});

test('#36 requires exact signed frame coverage and recalculates latency from measured observations',t=>{
  const {root,write,p,design}=fixture(t);
  const host=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(host.close);
  const spec={expect:'onTime',kind:'burst',deadlineCycles:10,frameIds:['a','b'],arrivalCycles:[0,3]};
  p.workload={latency:{hardDeadline:true}};
  p.scheduleContract={inputs:['calendar.json','queue.sv'],cases:{jobs:spec}};
  p.scheduleReceipt='receipt.json';
  const inputs={'calendar.json':write('calendar.json',['a','b']),'queue.sv':write('queue.sv','module queue; endmodule')};
  const samples=[{id:'b',startCycle:3,endCycle:13},{id:'a',arrivalCycle:0,latencyCycles:4}];
  const row={scene:'jobs',kind:'burst',frames:2,late:0,max_cycles:10,observations:samples};
  const receipt={basis:'rtl',inputs,rows:[row]};
  const check=()=>{write(p.scheduleReceipt,receipt);return design()};
  assert.match(check(),/no host run or reviewed archive/);
  host.approve(root,p,receipt);
  assert.equal(check(),'');
  receipt.deadlineCycles=100;
  host.approve(root,p,receipt);
  assert.match(check(),/deadline/i,'a reviewed report cannot relax the signed case deadline');
  receipt.deadlineCycles=10;
  host.approve(root,p,receipt);
  assert.equal(check(),'');
  delete receipt.deadlineCycles;
  delete spec.frameIds;assert.match(check(),/signed frames/);
  spec.frameIds=['a','a'];assert.match(check(),/duplicate signed/);
  spec.frameIds=['a','b'];
  row.frames=3;assert.match(check(),/expected 2 frames, reported 3/);
  row.frames=2;
  for(const [bad,reason] of [
    [undefined,/expected 2 frame observations/],[[samples[0]],/expected 2 frame observations/],
    [[...samples,samples[1]],/expected 2 frame observations/],[[samples[0],samples[0]],/duplicate frame/],
    [[samples[0],{id:'x',latencyCycles:4}],/unexpected frame/],
    [[samples[0],{id:'a',startCycle:9,endCycle:8}],/invalid start/],
    [[samples[0],{id:'a',startCycle:0,endCycle:12,latencyCycles:4}],/inconsistent latency/],
    [[samples[0],{id:'a',arrivalCycle:0,latencyCycles:11}],/summary differs/],
  ]) {
    row.observations=bad;
    assert.match(check(),reason);
  }
  row.observations=samples;
  row.max_cycles=9;assert.match(check(),/summary differs/);row.max_cycles=10;
  receipt.rows=[row,row];assert.match(check(),/duplicate or invalid scenario/);
  receipt.rows=[];assert.match(check(),/missing or invalid jobs/);
  receipt.rows=[row,{...row,scene:'unplanned'}];assert.match(check(),/unsigned scenario/);
  receipt.rows=[row];
  row.observations={file:'trace.json'};
  const trace={scene:'jobs',observations:samples};
  const digest=write('trace.json',trace);
  assert.match(check(),/unbound observation file/);
  inputs['trace.json']=digest;
  host.approve(root,p,receipt);
  assert.equal(check(),'');
  inputs['trace.json']=write('trace.json',{scene:'jobs',observations:[samples[0],{id:'a',arrivalCycle:0,latencyCycles:5}]});
  assert.match(check(),/no host run or reviewed archive/);
  const changed=write('trace.json',{...trace,scene:'different'});
  assert.match(check(),/stale input trace/);
  inputs['trace.json']=changed;assert.match(check(),/wrong observation scene/);
});
function historicalReport(write) {
  const report='| Design : old_unit\n| Device : xc7a100tcsg324-2\n| Design State : Synthesized\n'+
    '| Instance | Module | Total LUTs | FFs | SRLs | RAMB36 | RAMB18 | DSP Blocks |\n'+
    '| old_unit | (top) | 1 | 2 | 0 | 1 | 0 | 0 |\n';
  return {file:'old.rpt',sha256:write('old.rpt',report),top:'old_unit',part:'xc7a100tcsg324-2'};
}

test('#37: baseline reuse compares signed physical shape independently of instance names',t=>{
  const {write,p,design}=fixture(t);
  const shape={instances:1,depth:32,width:24,readPorts:1,copies:1,primitive:'ram'};
  p.budgetReuse=[{id:'history',baseline:{file:'old.json',path:['oldUnit']},target:{file:'new.json',path:['renamedUnit']}}];
  p.budgetReuse[0].baseline.sha256=write('old.json',{oldUnit:shape});
  write('new.json',{renamedUnit:shape}); assert.equal(design(),'');
  write('ledger.json',{components:{history:{basis:'reuse'}},limits:{ff:10},used:{ff:2},remaining:{ff:8}});
  p.checks.push({id:'capacity',kind:'probe',file:'ledger.json',assertions:[{path:['remaining','ff'],min:0}]});
  const reviews=p.budgetReuse; delete p.budgetReuse; assert.match(design(),/history.*missing/);
  p.budgetReuse=reviews;assert.match(design(),/missing historical utilization/);
  reviews[0].baseline.report=historicalReport(write);
  const approve=require('./fixtures/hdl-resource-review.cjs')(t);
  approve(reviews[0].baseline);
  assert.equal(design(),'');
  for(const [attr,value] of Object.entries({instances:8,depth:64,width:18,readPorts:2,copies:2,primitive:'ff'})){
    write('new.json',{renamedUnit:{...shape,[attr]:value}});assert.match(design(),new RegExp('history.*'+attr));
  }
  const pixels={instances:3,width:12,primitive:'DSP',pipeline:2};
  p.budgetReuse[0].baseline.sha256=write('old.json',{oldUnit:pixels});
  approve(reviews[0].baseline);
  write('new.json',{renamedUnit:pixels});assert.equal(design(),'');
  write('new.json',{renamedUnit:{...pixels,width:16}});assert.match(design(),/history.*width/);
});
test('#34: identical-width taps cannot exchange stage or lane order; transaction and fixed-cycle evidence',t=>{
  const {root,write}=fixture(t);
  for(const mode of ['transaction','fixed']){
    const tap={port:'out',stage:'filtered',lanes:['I','Q'],mode,...(mode==='fixed'?{latencyCycles:3}:{minLatencyCycles:3,maxLatencyCycles:7})};
    const samples=[{id:0,cycle:0,values:[2,3]},{id:1,cycle:1,values:[9,10]}];
    const reference={stage:'filtered',lanes:['I','Q'],samples};
    const observed={port:'out',lanes:['I','Q'],samples:samples.map((s,i)=>({...s,cycle:i+(mode==='fixed'?3:5)}))};
    const sha256=write('ref.json',reference);
    const plan={observations:{dut:[{...tap,reference:{file:'ref.json',sha256}}]}};
    prepareModule(root,'dut',plan);
    const pass=()=>checkModule(root,'dut');
    function publish(){const h=write('obs.json',observed);write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2,observations:{out:{file:'obs.json',sha256:h}}});}
    publish(); assert.equal(pass().pass,true,pass().reason);
    const other={file:'other-stage.json',sha256:write('other-stage.json',{...reference,stage:'unfiltered'})};
    prepareModule(root,'dut',{observations:{dut:[{...tap,reference:other}]}});
    assert.match(pass().reason,/out.*reference stage/);
    plan.observations.dut[0].stage='unfiltered';prepareModule(root,'dut',plan);assert.match(pass().reason,/out.*unfiltered/);
    prepareModule(root,'dut',{observations:{dut:[{...tap,reference:{file:'ref.json',sha256}}]}});
    observed.lanes.reverse();publish();assert.match(pass().reason,/out.*lane/);
    observed.lanes.reverse();observed.samples[1].cycle+=8;publish();assert.match(pass().reason,/latency/);
    observed.samples[1].cycle-=8;observed.samples[1].values=[10,9];publish();assert.match(pass().reason,/out.*1/);
  }
});
test('standalone P4 requires a current P3 decision before accepting timing evidence', t => {
  const {root,write} = fixture(t);
  const planFile = 'var/workflow/p3-plan.json';
  const preparation = 'var/workflow/p3/dut.json';
  const plan = {leafTiming:{dut:{required:false, reason:'registered control'}}};
  write('02_sim/check_results/dut.json',{status:'PASS',compared_points:8});
  function gate(expected, reason) {
    const proc = spawnSync(process.execPath,[require.resolve('../hdl-evidence-gate.cjs'),'--project-root',root,'--modules','dut'],{
      encoding:'utf8',env:{...process.env,HARNESS_NO_PERSIST:'1'},
    });
    const report = JSON.parse(proc.stdout.split(/\r?\nRESULT:/)[0]);
    assert.equal(proc.status, expected ? 0 : 1, proc.stdout);
    assert.equal(report.modules[0].pass, expected);
    if (reason) assert.match(report.modules[0].reason, reason);
  }
  gate(false,/P3.*plan/i);
  write(planFile,plan);
  gate(false,/P3.*(record|preparation)/i);
  prepareModule(root,'dut',plan);
  gate(true);
  const goodPrep = JSON.parse(fs.readFileSync(path.join(root,preparation),'utf8'));
  write(preparation,{module:'dut',hashes:goodPrep.hashes});
  gate(false,/missing or reused P3 probe/);
  prepareModule(root,'dut',plan);
  const fault = JSON.parse(fs.readFileSync(path.join(root,preparation),'utf8')).probes.checker.fault;
  fs.appendFileSync(path.join(root,fault),' ');
  gate(false,/artifact changed/);
  fs.unlinkSync(path.join(root,fault));
  gate(false,/missing or empty/);
  write(preparation,{module:'other',hashes:{[planFile]:write(planFile,plan)}});
  gate(false,/P3.*(module|preparation)/i);
  prepareModule(root,'dut',plan);
  write(planFile,{...plan,revision:2});
  gate(false,/stale P3/i);
  prepareModule(root,'dut',{leafTiming:{}});
  gate(false,/risk decision missing/i);
  prepareModule(root,'dut',{modules:{other:['basic']}});
  gate(false,/module absent from P3 plan/i);
  write(preparation,{module:'dut',hashes:{[planFile]:write(planFile,{})}});
  gate(false,/risk decision missing/i);
  write(preparation,{module:'dut',hashes:{[planFile]:write(planFile,'null')}});
  gate(false,/invalid P3 plan/i);
  const rtl = 'rtl/dut.sv';
  const inputs = {[rtl]:write(rtl,'module bench_top; endmodule')};
  const spec = {required:true,top:'bench_top',part:'xc7a100tcsg324-2',clock:'i_clk',periodNs:10,inputs:[rtl]};
  prepareModule(root,'dut',{leafTiming:{dut:spec}});
  const functional = {status:'PASS',compared_points:8,hashes:inputs};
  write('02_sim/check_results/dut.json',functional);
  gate(false,/unverified OOC target/);
  const reportFile = 'synth_timing_summary.rpt';
  const reportHash = write(reportFile,require('./fixtures/hdl-benchmark-capture.json').reports[reportFile]);
  write('02_sim/check_results/dut.json',{...functional,leafTiming:{
    top:spec.top,part:spec.part,inputs,report:{file:reportFile,sha256:reportHash},
  }});
  gate(false,/OOC provenance/);
  const run=captureFixtureRun(root,'dut',fs.readFileSync(path.join(root,reportFile),'utf8'));
  write('02_sim/check_results/dut.json',{...functional,leafTiming:{...run,report:{file:reportFile,sha256:reportHash}}});
  gate(true);
  const newInputs={[rtl]:write(rtl,'module bench_top(input x,output y); assign y=~x; endmodule')};
  write('02_sim/check_results/dut.json',{...functional,hashes:newInputs,leafTiming:{...run,inputs:newInputs}});
  gate(false,/same host run/);
  write(rtl,'module bench_top; endmodule');
  write('02_sim/check_results/dut.json',{...functional,leafTiming:{...run,report:{file:reportFile,sha256:reportHash}}});
  write(reportFile,'changed after timing signoff');
  gate(false,/missing or stale/);
});

test('#33: risk-qualified module cannot use functional PASS as physical signoff',t=>{
  const {root,write}=fixture(t);
  const gate=()=>checkModule(root,'dut');
  write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2});
  prepareModule(root,'dut',{leafTiming:{dut:{required:false,reason:'single registered constant'}}});
  assert.equal(gate().pass,true);
  prepareModule(root,'dut',{leafTiming:{dut:{required:true,top:'dut',part:'partX',clock:'clk',periodNs:5,inputs:['rtl/dut.sv']}}});
  assert.match(gate().reason,/timing/i);
  const report=require('./fixtures/hdl-benchmark-capture.json').reports['synth_timing_summary.rpt'];
  const f='rtl/dut.sv', hash=write(f,'module bench_top; endmodule');
  const spec={required:true,top:'bench_top',part:'xc7a100tcsg324-2',clock:'i_clk',periodNs:10,inputs:[f]};
  prepareModule(root,'dut',{leafTiming:{dut:spec}});
  function publish(text,methodology){
    const ref={file:'native.rpt',sha256:write('native.rpt',text)};
    write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2,
      leafTiming:{...captureFixtureRun(root,'dut',text),inputs:{[f]:hash},report:ref,methodology}});
  }
  publish(report);assert.equal(gate().pass,true,gate().reason);
  const pulse=report.replace(/(4\.500\s+0\.000\s+)0(\s+64\b)/,(_,start,end)=>start+'1'+end);
  assert.notEqual(pulse,report);
  publish(pulse);assert.match(gate().reason,/WPWS/);
  publish(report+'\nTiming constraints are not met.\n');assert.match(gate().reason,/slack/);
  publish(report.replace(/(\| Speed File\s*:\s*)-2/, '$1-1'));assert.match(gate().reason,/grade/);
  const advice={file:'method.rpt',sha256:write('method.rpt','WARNING: [DPOP-1] Unregistered output at u_filter/mul')};
  publish(report,advice);assert.equal(gate().pass,true);
  publish(report.replace('7.919        0.000','-1.234       -1.234'),advice);assert.match(gate().reason,/slack.*DPOP-1/);
  publish(report);write(f,'module bench_top; wire changed; endmodule');assert.match(gate().reason,/stale/);
  prepareModule(root,'dut',{leafTiming:{dut:{required:false,reason:'expected independent adds',inputs:[f]}}});
  write(f,'module dut(input clk,input [31:0] a,b,c,output reg [63:0] q); wire [63:0] s=a*b; always_ff @(posedge clk) q<=s*c; endmodule');
  write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2});
  assert.match(gate().reason,/qualify target OOC/);
  prepareModule(root,'dut',{leafTiming:{dut:{required:false,reason:'simple datapath',inputs:[]}}});
  assert.match(gate().reason,/qualify target OOC/);
});

test('#33: a host OOC run requires the approved build script and a fresh native output',t=>{
  const {root,write}=fixture(t);
  const rtl='rtl/dut.sv',tcl='leaf.tcl';
  write(rtl,'module dut; endmodule');
  const approved=write(tcl,'synth_design -mode out_of_context -top dut');
  prepareModule(root,'dut',{leafTiming:{dut:{required:true,top:'dut',part:'part',clock:'clk',periodNs:10,inputs:[rtl,tcl]}}});
  assert.throws(()=>captureFixtureRun(root,'dut','capture'),/unapproved control input leaf.tcl/);
  assert.equal(captureFixtureRun(root,'dut','capture',{[tcl]:approved}).inputs[tcl],approved);
  write(tcl,'different Tcl');
  assert.throws(()=>captureFixtureRun(root,'dut','capture',{[tcl]:approved}),/unapproved control input leaf.tcl/);
  const runner=require('../lib/hdl-leaf-ooc.cjs');
  assert.throws(()=>runner.runLeaf(root,'dut',path.join(root,tcl)),/host-approved profile/);
  const profile=path.join(process.env.HDL_LEAF_RUN_STORE,'profiles','no-output.json');
  fs.writeFileSync(profile,JSON.stringify({executable:process.execPath,args:['-e','0'],controlInputs:{[tcl]:write(tcl,'different Tcl')},report:'old.rpt'}));
  write('old.rpt','from another run');
  assert.throws(()=>runner.runLeaf(root,'dut',profile),/did not generate/);
});

test('#34: Golden words, lane counts, IDs and cycles are checked before DUT capture',t=>{
  const {root,write}=fixture(t);
  const {checkModuleContract}=require('../lib/hdl-module-contracts.cjs');
  const tap={port:'out',stage:'reg',mode:'transaction',lanes:['x'],maxLatencyCycles:4,minLatencyCycles:0};
  const check=samples=>{
    tap.reference={file:'ref.json',sha256:write('ref.json',{stage:'reg',lanes:['x'],samples})};
    return checkModuleContract(root,'dut',{observations:{dut:[tap]},leafTiming:{dut:{required:false,reason:'register'}}});
  };
  const a={id:1,values:[2],cycle:4}, b={id:2,values:['0x03'],cycle:5};
  assert.doesNotThrow(()=>check([a,b]));
  for(const [broken,reason] of [[{...b,id:1},/transaction id/],[{...b,cycle:3},/non-causal/],
    [{...b,cycle:undefined},/non-causal/],[{...b,values:[]},/lane count/],[{...b,values:[0.25]},/Golden word/]]) {
    assert.throws(()=>check([a,broken]),reason);
  }
});

test('#34: shaping and decimation produce two independently verifiable legal ports',t=>{
  const {root,write}=fixture(t);
  const taps=[], observations={};
  for(const [port,stage,values] of [['wave','tx.after_shape',[1,2,3,4,5,6,7,8]],['baseband','tx.after_matched_decimate',[13]]]){
    const lanes=values.map((_,i)=>'p'+i),samples=[{id:'frame-1/sample-0',values}];
    const ref=port+'-ref.json',obs=port+'-obs.json';
    taps.push({port,stage,lanes,mode:'transaction',reference:{file:ref,sha256:write(ref,{stage,lanes,samples})}});
    observations[port]={file:obs,sha256:write(obs,{port,lanes,samples})};
  }
  function run(){
    prepareModule(root,'tx',{observations:{tx:taps}});
    write('02_sim/check_results/tx.json',{status:'PASS',compared_points:2,observations});
    return checkModule(root,'tx');
  }
  assert.equal(run().pass,true);
  [taps[0].reference,taps[1].reference]=[taps[1].reference,taps[0].reference];
  assert.match(run().reason,/wave.*after_shape/);
});

test('#33: project-mapped native JSON signs off each clock and checks native coverage',t=>{
  const {root,write}=fixture(t);
  const f='rtl/queue.v', inputHash=write(f,'module queue; endmodule');
  const spec={required:true,part:'example-device-4',top:'queue',clock:'fast',periodNs:4,
    additionalClocks:{slow:16},inputs:[f],nativeJson:{stage:'post-fit',fields:{
      top:['design'],part:['part'],stage:['stage'],clocks:['periods'],
      wns:['setup','slack'],whs:['hold','slack'],setupTotal:['setup','count'],holdTotal:['hold','count'],
      failingSetup:['setup','violations'],failingHold:['hold','violations'],noClock:['coverage','noClock'],
      unconstrained:['coverage','unconstrained']}}};
  prepareModule(root,'queue',{leafTiming:{queue:spec}});
  const native={design:'queue',part:spec.part,stage:'post-fit',periods:{fast:4,slow:16},
    setup:{slack:0.1,count:20,violations:0},hold:{slack:0,count:20,violations:0},coverage:{noClock:0,unconstrained:0}};
  function run(){
    const file='timing.json',sha256=write(file,native);
    write('02_sim/check_results/queue.json',{status:'PASS',compared_points:1,leafTiming:{
      ...captureFixtureRun(root,'queue',JSON.stringify(native)),inputs:{[f]:inputHash},report:{file,sha256}}});
    return checkModule(root,'queue');
  }
  assert.equal(run().pass,true);
  native.periods.slow=20;assert.match(run().reason,/slow/);
  native.periods.slow=16;delete native.coverage.unconstrained;assert.match(run().reason,/unconstrained/);
});

test('#33: nested datapath and native Codex multi-file postflight expose the same timing risk',async t=>{
  const {root,write}=fixture(t);
  const leaf='01_src/00_hdl/rotator/rot_math.sv', small='01_src/00_hdl/rotator/control.sv';
  prepareModule(root,'rotator',{leafTiming:{rotator:{required:false,reason:'control wrapper'}}});
  write(small,'module control(input clk,d,output reg q); always @(posedge clk) q<=d; endmodule');
  const simulate=()=>write('02_sim/check_results/rotator.json',{status:'PASS',compared_points:2});
  simulate();
  const control=checkModule(root,'rotator');
  assert.equal(control.pass,true,control.reason);
  write(leaf,'module rot_math(input clk,input [55:0] a,c,input [25:0] b,d,output reg [82:0] q); always @(posedge clk) q<=a*b-c*d; endmodule');
  simulate();
  const payload={hook_event_name:'PostToolUse',tool_name:'apply_patch',cwd:root,
    tool_input:{command:['*** Begin Patch','*** Update File: '+small,'@@','+x','*** Update File: '+leaf,'@@','+y','*** End Patch'].join('\n')},
    tool_response:{metadata:{exit_code:0}}};
  const hook=require('node:child_process').spawnSync(process.execPath,[path.resolve(__dirname,'../../../../hosts/codex/patch-hook.cjs'),'verify'],{
    cwd:root,input:JSON.stringify(payload),encoding:'utf8',env:{...process.env,HARNESS_NO_PERSIST:'1',HARNESS_STATE_DIR:path.join(root,'var')}});
  assert.equal(hook.status,0,hook.stderr);
  assert.match(hook.stdout,/56×26/);
  assert.match(checkModule(root,'rotator').reason,/qualify target OOC/);
  const {route}=require('../hooks/postflight-router.cjs');
  const {patchInputs}=require('../../../../hosts/codex/patch-hook.cjs');
  const quiet={verificationGate:{evaluate:()=>({decision:'allow'})},progressWatchdog:{updateProgress:()=>({})}};
  const [good,bad]=patchInputs(payload);
  assert.doesNotMatch((await route(good,quiet)).additionalContext,/OOC/);
  assert.match((await route(bad,quiet)).additionalContext,/56×26/);
});

test('#33 archived arithmetic cones require a current P3 plan and target timing evidence',{skip:!process.env.HDL_WIFI_AUDIT},t=>{
  const project=path.join(process.env.HDL_WIFI_AUDIT,'project');
  const dir=path.join(project,'01_src/00_hdl');
  const {analyzeFile}=require('../hdl-lint/logic-analyzer.cjs');
  for(const [mod,top,operand] of [['channel_equalizer','ceq_fit_parallel','128×128'],['symbol_sync','sync_fine_finish','56×26']]){
    const {root,write}=fixture(t);
    const file='01_src/00_hdl/'+mod+'/'+top+'.sv';
    write(file,fs.readFileSync(path.join(project,file),'utf8'));
    if(mod==='channel_equalizer'){
      const pkg='01_src/00_hdl/'+mod+'/ceq_00_math.sv';
      write(pkg,fs.readFileSync(path.join(project,pkg),'utf8'));
    }
    const result=analyzeFile(path.join(dir,mod,top+'.sv'));
    assert.ok(result.violations.some(v=>v.type==='宽乘法风险' && v.detail.includes(operand)),top);
    const receipt='02_sim/check_results/'+mod+'.json';
    write(receipt,fs.readFileSync(path.join(project,receipt),'utf8'));
    const gate=()=>checkModule(root,mod);
    assert.match(gate().reason,/missing P3 plan/);
    prepareModule(root,mod,{leafTiming:{[mod]:{required:false,reason:'Review assumed a short datapath',inputs:[file]}}});
    assert.ok(gate().reason.includes(operand),top);
    prepareModule(root,mod,{leafTiming:{[mod]:{required:true,top,clock:'i_clk',periodNs:3.125,part:'xcvp1802-lsvc4072-2MHP-i-S',inputs:[file]}}});
    assert.match(gate().reason,/unverified OOC target/);
  }
});

test('#33: zero-DSP deep logic, high fanout, tight feedback, slow-clock periodNs and explicit unverified state',t=>{
  const {root,write}=fixture(t);
  const arb='01_src/00_hdl/arb_deep/arb_deep.sv';
  const chain=['module arb_deep(input logic i_clk,input logic [31:0] i_x,output logic [31:0] o_y);','logic [31:0] s0; assign s0=i_x^(i_x>>1);'];
  for(let i=1;i<=20;i++) chain.push(`logic [31:0] s${i}; assign s${i}=(s${i-1}+32'd${i})^(s${i-1}>>2);`);
  chain.push('always_ff @(posedge i_clk) o_y<=s20; endmodule');
  write(arb,chain.join('\n'));
  prepareModule(root,'arb_deep',{leafTiming:{arb_deep:{required:false,reason:'zero-DSP control arbiter'}}});
  write('02_sim/check_results/arb_deep.json',{status:'PASS',compared_points:8});
  assert.match(checkModule(root,'arb_deep').reason,/组合依赖估算.*qualify target OOC/);

  const fo='01_src/00_hdl/high_fo/high_fo.sv';
  const foLines=['module high_fo(input logic i_clk,i_en,input logic [1019:0] i_d,output logic [1019:0] o_q); always_ff @(posedge i_clk) begin'];
  for(let i=0;i<1020;i++) foLines.push(`if (i_en) o_q[${i}] <= i_d[${i}];`);
  foLines.push('end endmodule');
  write(fo,foLines.join('\n'));
  prepareModule(root,'high_fo',{leafTiming:{high_fo:{required:false,reason:'enable broadcast'}}});
  write('02_sim/check_results/high_fo.json',{status:'PASS',compared_points:8});
  assert.match(checkModule(root,'high_fo').reason,/超过筛查阈值.*qualify target OOC/);

  const fb='01_src/00_hdl/lms_loop/lms_loop.sv';
  write(fb,'module lms_loop(input logic i_clk,input logic signed [31:0] i_err,i_x,output logic signed [31:0] o_w); logic signed [31:0] w; wire signed [63:0] step=(w+i_err)*i_x; always_ff @(posedge i_clk) w<=w+step[47:16]; assign o_w=w; endmodule');
  prepareModule(root,'lms_loop',{leafTiming:{lms_loop:{required:false,reason:'adaptive loop'}}});
  write('02_sim/check_results/lms_loop.json',{status:'PASS',compared_points:8});
  assert.match(checkModule(root,'lms_loop').reason,/qualify target OOC/);

  const slow='01_src/00_hdl/mul12/mul12.sv';
  const slowSha=write(slow,'module mul12(input logic i_clk,input logic [11:0] i_a,i_b,output logic [23:0] o_p); always_ff @(posedge i_clk) o_p<=i_a*i_b; endmodule');
  prepareModule(root,'mul12',{leafTiming:{mul12:{required:false,reason:'10 MHz control multiply',periodNs:100}}});
  write('02_sim/check_results/mul12.json',{status:'PASS',compared_points:8});
  assert.equal(checkModule(root,'mul12').pass,true);

  prepareModule(root,'mul12',{leafTiming:{mul12:{required:true,top:'mul12',part:'xc7a35tcpg236-1',clock:'i_clk',periodNs:3.125,inputs:[slow]}}});
  write('02_sim/check_results/mul12.json',{status:'PASS',compared_points:8,leafTiming:{status:'unverified',reason:'Vivado not installed on CI host',inputs:{[slow]:slowSha}}});
  const strictPending=checkModule(root,'mul12');
  assert.equal(strictPending.pass,false);
  assert.equal(strictPending.timingStatus,'unverified');
  const allowedPending=checkModule(root,'mul12',{allowUnverifiedTiming:true});
  assert.equal(allowedPending.pass,false);
  assert.equal(allowedPending.functionalHandoff,true);
  assert.equal(allowedPending.timingStatus,'unverified');
  const handoff=spawnSync(process.execPath,[require.resolve('../hdl-evidence-gate.cjs'),'--project-root',root,'--modules','mul12','--allow-unverified-timing'],{
    encoding:'utf8',env:{...process.env,HARNESS_NO_PERSIST:'1'},
  });
  assert.equal(handoff.status,1,handoff.stdout);
  const decision=JSON.parse(handoff.stdout.split(/\r?\nRESULT:/)[0]);
  assert.equal(decision.ok,false);
  assert.equal(decision.modules[0].functionalHandoff,true);
  assert.equal(decision.timingStatus,'unverified');

  // #33 generate-for enable broadcast & nested-parenthesis wide product must still be intercepted
  const bcast='01_src/00_hdl/bcast/bcast.sv';
  write(bcast,'module bcast(input logic i_clk,i_en,input logic [1023:0] i_d,output logic [1023:0] o_q); for (genvar i=0;i<1024;i++) begin : G always_ff @(posedge i_clk) if (i_en) o_q[i]<=i_d[i]; end endmodule');
  prepareModule(root,'bcast',{leafTiming:{bcast:{required:false,reason:'registered enables',inputs:[bcast],maxFanout:64}}});
  write('02_sim/check_results/bcast.json',{status:'PASS',compared_points:1024});
  assert.match(checkModule(root,'bcast').reason,/1024.*qualify target OOC/);

  const nestMul='01_src/00_hdl/nest_mul/nest_mul.sv';
  write(nestMul,'module nest_mul(input logic i_clk,input logic [127:0] i_a,i_b,i_c,output logic [127:0] o_y); always_ff @(posedge i_clk) o_y<=((i_a+i_b))*i_c; endmodule');
  prepareModule(root,'nest_mul',{leafTiming:{nest_mul:{required:false,reason:'nested parens',inputs:[nestMul]}}});
  write('02_sim/check_results/nest_mul.json',{status:'PASS',compared_points:8});
  assert.match(checkModule(root,'nest_mul').reason,/128×128.*qualify target OOC/);
});

test('#34/#35/#36/#37/#38: nested ledgers, multi-deadline contracts, inner-name reuse, periodic sustained rate and timed transactions',t=>{
  const {root,write,p,design}=fixture(t);
  const {checkSystemPhase}=require('../lib/hdl-system-evidence.cjs');
  // #35 nested resources.{used,limits,remaining} + capacityLedger:true + system scopeSha256 tracking
  write('nested-budget.json',{resources:{used:{dsp58:5000},limits:{dsp58:1968},remaining:{dsp58:1000}}});
  p.checks.push({id:'nested',kind:'probe',file:'nested-budget.json',capacityLedger:true,assertions:[{path:['resources','remaining','dsp58'],min:0}]});
  assert.match(design(),/dsp58: used 5000 exceeds 1968 by 3032/);
  write('nested-budget.json',{resources:{used:{dsp58:1},limits:{dsp58:8},remaining:{dsp58:7}}});
  p.checks[1]={id:'nested',kind:'probe',file:'nested-budget.json',capacityLedger:true,assertions:[{path:['resources','used','dsp58'],max:99}]};
  assert.equal(design(),'');
  write('06_doc/architecture.yaml','one frame');
  write('06_doc/simulation-profile.json',{simulation:{dutTop:'top',topSource:'rtl/top.sv',sourceManifest:'rtl.f',parameters:{frames:1},roms:[],metrics:[{name:'compared',kind:'count',min:1}],successMarker:'PASS'}});
  write('var/workflow/p3-plan.json',{systemEvidence:{one:'frame'}});
  write('06_doc/hdl-design-profile.json',{workload:{rateUnit:'frames/cycle',peakRate:1,sustainedRate:{notApplicable:'single frame'},maxBurst:{count:1,unit:'frame'},latency:{startEvent:'in',endEvent:'out'}},checks:[{id:'scope',kind:'scope',file:'06_doc/architecture.yaml',assertions:[{contains:'one frame'}]},p.checks[1]],notApplicable:{fieldSources:'none'}});
  const sysA=checkSystemPhase(root,'design');
  write('nested-budget.json',{resources:{used:{dsp58:4},limits:{dsp58:8},remaining:{dsp58:4}}});
  const sysB=checkSystemPhase(root,'design');
  assert.equal(sysA.ok && sysB.ok,true);
  assert.notEqual(sysA.scopeSha256,sysB.scopeSha256);
  p.checks.pop();

  // #36 explicit hardDeadline:true without maxCycles/scheduleContract/scheduleReceipt must fail, soft opt-out passes
  p.workload={latency:{startEvent:'in_vld',endEvent:'out_vld',hardDeadline:true}};
  assert.match(design(),/scheduleReceipt required/);
  p.workload={latency:{startEvent:'in_vld',endEvent:'out_vld',maxCycles:24,hardDeadline:false}};
  assert.equal(design(),'');
  const cfgSha=write('sched.cfg','dual-queue');
  const schedInputs={'sched.cfg':cfgSha,'queue.sv':write('queue.sv','module queue; endmodule')};
  p.workload={latency:{startEvent:'in_vld',endEvent:'out_vld'}};
  p.scheduleReceipt='dual-sched.json';
  p.scheduleContract={inputs:['sched.cfg'],cases:{
    periodic:{expect:'onTime',deadlineCycles:160,kind:'periodic',frames:100,periodCycles:160},
    burst:{expect:'onTime',deadlineCycles:400,kind:'burst',frames:32,arrivalCycles:Array(32).fill(0)},
    overload:{expect:'late',deadlineCycles:400,kind:'burst',frames:16,arrivalCycles:Array(16).fill(0)}
  }};
  const measured=(frames,latency,period=0)=>Array.from({length:frames},(_,id)=>({id,arrivalCycle:id*period,latencyCycles:latency(id)}));
  const periodic={scene:'periodic',kind:'periodic',frames:100,late:0,max_cycles:160,observations:measured(100,()=>160,160)};
  const burst={scene:'burst',kind:'burst',frames:32,late:0,max_cycles:380,observations:measured(32,()=>380)};
  const overload={scene:'overload',kind:'burst',frames:16,late:3,max_cycles:420,observations:measured(16,id=>id<3 ? 420 : 390)};
  const publishSchedule=()=>write('dual-sched.json',{basis:'rtl',inputs:schedInputs,rows:[periodic,burst,overload]});
  const scheduleHost=require('./fixtures/hdl-schedule-proof.cjs').scheduleFixture();
  t.after(scheduleHost.close);
  scheduleHost.approve(root,p,{basis:'rtl',inputs:schedInputs,rows:[periodic,burst,overload]});
  assert.equal(design(),'');
  periodic.kind='burst';publishSchedule();
  assert.match(design(),/schedule periodic: receipt cadence kind burst differs from contract periodic/);
  delete periodic.kind;publishSchedule();
  assert.match(design(),/schedule periodic: receipt cadence kind missing differs from contract periodic/);
  periodic.kind='periodic';
  Object.assign(burst,{late:2,max_cycles:405,observations:measured(32,id=>id<2 ? 405 : 380)});
  publishSchedule();
  assert.match(design(),/schedule burst: 2\/32 late, worst 405, deadline 400/);
  delete p.scheduleReceipt; delete p.scheduleContract; delete p.workload;

  // #37 deep child.name rename allowed; unrelated reuse review cannot satisfy fec-budget basis:"reuse"
  const baseSha=write('old-fec.json',{fec:{name:'u_viterbi_0',instances:1,primitive:'LUT',child:{name:'u1',instances:1,width:32}}});
  write('new-fec.json',{fec_rx:{name:'u_viterbi_rx',instances:1,primitive:'LUT',child:{name:'u2',instances:1,width:32}}});
  p.budgetReuse=[{id:'fec',baseline:{file:'old-fec.json',path:['fec'],sha256:baseSha},target:{file:'new-fec.json',path:['fec_rx']}}];
  assert.equal(design(),'');
  write('new-fec.json',{fec_rx:{name:'u_viterbi_rx',instances:1,primitive:'LUT',child:{name:'u2',instances:1,width:64}}});
  assert.match(design(),/fec: re-estimate child/);
  write('led-old.json',{led:{instances:1,width:1}}); write('led-new.json',{led:{instances:1,width:1}});
  write('fec-budget.json',{basis:'reuse',used:{lut:10},limits:{lut:20},remaining:{lut:10}});
  p.budgetReuse=[{id:'status-led',baseline:{file:'led-old.json',path:['led'],sha256:write('led-old.json',{led:{instances:1,width:1}})},target:{file:'led-new.json',path:['led']}}];
  p.checks.push({id:'fec-budget',kind:'probe',file:'fec-budget.json',assertions:[{path:['remaining','lut'],min:0}]});
  assert.match(design(),/fec-budget: missing baseline-to-target review/);
  p.checks.pop();
  delete p.budgetReuse;

  // #38 periodic validEveryCycles requires sustainedPerSecond & generic unit:"complex" I/Q scalar guard
  p.workload={sampleInterfaces:{
    iqBad:{clockHz:320e6,complexSamplesPerCycle:2,scalarComponentsPerBeat:2,samplesPerSecond:640e6}
  }};
  assert.match(design(),/scalarComponentsPerBeat/);
  p.workload={sampleInterfaces:{
    iqGenericBad:{clockHz:320e6,unitsPerBeat:2,unit:'complex',scalarComponentsPerBeat:2,unitsPerSecond:640e6}
  }};
  assert.match(design(),/scalarComponentsPerBeat/);
  p.workload={sampleInterfaces:{
    periodicMissing:{clockHz:320e6,complexSamplesPerCycle:1,samplesPerSecond:320e6,validEveryCycles:4}
  }};
  assert.match(design(),/requires sustainedPerSecond/);

  // #34 timed transaction observation cannot omit latency contract OR mix missing cycles in same stream
  const refSha=write('t-ref.json',{stage:'s1',lanes:['I','Q'],samples:[{id:0,cycle:0,values:[5,-5]}]});
  const obsSha=write('t-obs.json',{port:'o_iq',lanes:['I','Q'],samples:[{id:0,cycle:999999,values:[5,-5]}]});
  prepareModule(root,'m_bp',{
    observations:{m_bp:[{port:'o_iq',stage:'s1',lanes:['I','Q'],mode:'transaction',reference:{file:'t-ref.json',sha256:refSha}}]}
  });
  write('02_sim/check_results/m_bp.json',{status:'PASS',compared_points:1,observations:{o_iq:{file:'t-obs.json',sha256:obsSha}}});
  assert.match(checkModule(root,'m_bp').reason,/timed transaction observation requires/);

  const partRefSha=write('p-ref.json',{stage:'s1',lanes:['I'],samples:[{id:0,cycle:10,values:[1]},{id:1,values:[2]}]});
  const partObsSha=write('p-obs.json',{port:'o_iq',lanes:['I'],samples:[{id:0,cycle:11,values:[1]},{id:1,values:[2]}]});
  prepareModule(root,'m_part',{
    observations:{m_part:[{port:'o_iq',stage:'s1',lanes:['I'],mode:'transaction',unboundedLatencyReason:'variable backpressure',reference:{file:'p-ref.json',sha256:partRefSha}}]}
  });
  write('02_sim/check_results/m_part.json',{status:'PASS',compared_points:2,observations:{o_iq:{file:'p-obs.json',sha256:partObsSha}}});
  assert.match(checkModule(root,'m_part').reason,/missing or non-causal cycle at sample 1/);
});

test('blind-audit #2 regression: missing primary RTL, shift/mul/cast/unary #33, array #35, outer #37, ref order #34, complex spellings #38', t => {
  const {root,write,p,design} = fixture(t);

  // P1: primary RTL deleted after generating rtlSha256 receipt must fail P4 even without per-path hashes
  const srcPath='rtl/dut_p1.sv';
  const rtlHash=write(srcPath,'module dut_p1(input logic i_clk, i_d, output logic o_q); always_ff @(posedge i_clk) o_q<=i_d; endmodule');
  prepareModule(root,'dut_p1',{leafTiming:{dut_p1:{required:false,reason:'single flip-flop',inputs:[srcPath]}}});
  write('02_sim/check_results/dut_p1.json',{status:'PASS',compared_points:4,rtlSha256:rtlHash});
  assert.equal(checkModule(root,'dut_p1').pass,true);
  fs.unlinkSync(path.join(root,srcPath));
  assert.match(checkModule(root,'dut_p1').reason,/missing primary RTL source for rtlSha256 verification/);
  write('02_sim/check_results/dut_p1.json',{status:'PASS',compared_points:4});
  assert.match(checkModule(root,'dut_p1').reason,/missing P3 input rtl\/dut_p1\.sv/);

  // #33: 1<<10, 32*32, W'(a)*b, a*-b, unresolved EXT_N loop, and UNKNOWN_W'(a)*b must all require target OOC
  for (const [id, sv, expectRx] of [
    ['bcast_shl','module bcast_shl(input logic i_clk,i_en,input logic [1023:0] i_d,output logic [1023:0] o_q); localparam int LANES=1<<10; for (genvar i=0;i<LANES;i++) begin : G always_ff @(posedge i_clk) if (i_en) o_q[i]<=i_d[i]; end endmodule',/1024.*qualify target OOC/],
    ['bcast_mul','module bcast_mul(input logic i_clk,i_en,input logic [1023:0] i_d,output logic [1023:0] o_q); localparam int LANES=32*32; for (genvar i=0;i<LANES;i++) begin : G always_ff @(posedge i_clk) if (i_en) o_q[i]<=i_d[i]; end endmodule',/1024.*qualify target OOC/],
    ['cast_mul','module cast_mul(input logic i_clk,input logic [63:0] i_a,input logic [127:0] i_b,output logic [127:0] o_y); localparam int W=128; always_ff @(posedge i_clk) o_y<=W\'(i_a)*i_b; endmodule',/128×128.*qualify target OOC/],
    ['neg_mul','module neg_mul(input logic i_clk,input logic signed [127:0] i_a,i_b,output logic signed [127:0] o_y); always_ff @(posedge i_clk) o_y<=i_a * -i_b; endmodule',/128×128.*qualify target OOC/],
    ['dyn_loop','module dyn_loop#(parameter int EXT_N=8)(input logic i_clk,i_en,input logic [7:0] i_d,output logic [7:0] o_q); for (genvar i=0;i<BAD_N;i++) begin : G always_ff @(posedge i_clk) if (i_en) o_q[i]<=i_d[i]; end endmodule',/无法静态求值的循环边界.*qualify target OOC/],
    ['dyn_mul','module dyn_mul(input logic i_clk,input logic [63:0] i_a,input logic [127:0] i_b,output logic [127:0] o_y); always_ff @(posedge i_clk) o_y<=UNKNOWN_W\'(i_a)*i_b; endmodule',/无法静态确定位宽的动态乘法.*qualify target OOC/],
  ]) {
    const file=`01_src/00_hdl/${id}/${id}.sv`;
    write(file,sv);
    prepareModule(root,id,{leafTiming:{[id]:{required:false,reason:'edge check',inputs:[file],maxFanout:64}}});
    write(`02_sim/check_results/${id}.json`,{status:'PASS',compared_points:8});
    assert.match(checkModule(root,id).reason,expectRx,id);
  }

  // #35: array-nested capacity ledgers (`banks[0]`) cannot skip overflow or remain checks
  write('array-budget.json',{banks:[{used:{bram:9},limits:{bram:8},remaining:{bram:-1}}]});
  p.checks.push({id:'bank-used',kind:'probe',file:'array-budget.json',assertions:[{path:['banks',0,'used','bram'],max:99}]});
  assert.match(design(),/bram: used 9 exceeds 8 by 1/);
  p.checks[1]={id:'bank-rem',kind:'probe',file:'array-budget.json',assertions:[{path:['banks',0,'remaining','bram'],min:-10}]};
  assert.match(design(),/bram: used 9 exceeds 8 by 1/);
  p.checks.pop();

  // #37: root `basis:"reuse"` wrapping nested `resources` still requires matching review
  write('outer-reuse.json',{basis:'reuse',resources:{used:{bram:1},limits:{bram:8},remaining:{bram:7}}});
  p.checks.push({id:'fec-outer',kind:'probe',file:'outer-reuse.json',assertions:[{path:['resources','remaining','bram'],min:0}]});
  assert.match(design(),/fec-outer: missing baseline-to-target review/);
  const baseReuseSha=write('old-outer.json',{fec:{instances:1,width:32}});
  write('new-outer.json',{fec_rx:{instances:1,width:32}});
  p.budgetReuse=[{id:'fec-outer',baseline:{file:'old-outer.json',path:['fec'],sha256:baseReuseSha},target:{file:'new-outer.json',path:['fec_rx']}}];
  p.budgetReuse[0].baseline.report=historicalReport(write);
  require('./fixtures/hdl-resource-review.cjs')(t)(p.budgetReuse[0].baseline);
  assert.equal(design(),'');
  p.checks.pop();
  delete p.budgetReuse;

  // #34: backwards Golden reference cycle `[10, 2]` vs observed `[11, 12]` must fail P4
  const backRefSha=write('back-ref.json',{stage:'s1',lanes:['I'],samples:[{id:0,cycle:10,values:[1]},{id:1,cycle:2,values:[2]}]});
  const backObsSha=write('back-obs.json',{port:'o_iq',lanes:['I'],samples:[{id:0,cycle:11,values:[1]},{id:1,cycle:12,values:[2]}]});
  prepareModule(root,'m_back',{
    observations:{m_back:[{port:'o_iq',stage:'s1',lanes:['I'],mode:'transaction',unboundedLatencyReason:'variable backpressure',reference:{file:'back-ref.json',sha256:backRefSha}}]}
  });
  write('02_sim/check_results/m_back.json',{status:'PASS',compared_points:2,observations:{o_iq:{file:'back-obs.json',sha256:backObsSha}}});
  assert.match(checkModule(root,'m_back').reason,/missing or non-causal cycle at sample 1/);

  // #38: "complex samples" and "complex-samples" require 2 * lanes scalar components; unknown complex spellings fail explicitly
  for (const unit of ['complex samples','complex-samples']) {
    p.workload={sampleInterfaces:{badIq:{clockHz:320e6,unitsPerBeat:2,unit,scalarComponentsPerBeat:2,unitsPerSecond:640e6}}};
    assert.match(design(),/scalarComponentsPerBeat/,unit);
    p.workload={sampleInterfaces:{goodIq:{clockHz:320e6,unitsPerBeat:2,unit,scalarComponentsPerBeat:4,unitsPerSecond:640e6}}};
    assert.equal(design(),'',unit);
  }
  p.workload={sampleInterfaces:{oddIq:{clockHz:320e6,unitsPerBeat:2,unit:'complex foo',scalarComponentsPerBeat:4,unitsPerSecond:640e6}}};
  assert.match(design(),/unsupported complex unit spelling/);

  // Blind audit R3: SV `include, unpacked array, replication broadcast, per-case deadline > workload.maxCycles, ghost TB without RTL
  write('01_src/00_hdl/inc_dut/mac.svh','always_ff @(posedge c) y <= a * b;\n');
  write('01_src/00_hdl/inc_dut/inc_dut.sv','module inc_dut(input logic c,input logic [127:0] a,b,output logic [127:0] y);\n`include "mac.svh"\nendmodule\n');
  prepareModule(root,'inc_dut',{leafTiming:{inc_dut:{required:false,reason:'wrap',inputs:['01_src/00_hdl/inc_dut/inc_dut.sv']}}});
  write('02_sim/check_results/inc_dut.json',{status:'PASS',compared_points:8});
  assert.match(checkModule(root,'inc_dut').reason,/128×128.*qualify target OOC/);

  write('01_src/00_hdl/repl_dut/repl_dut.sv','module repl_dut(input logic c,e,input logic [1023:0] d,output logic [1023:0] q); always_ff @(posedge c) q<={1024{e}} & d; endmodule');
  prepareModule(root,'repl_dut',{leafTiming:{repl_dut:{required:false,reason:'repl',inputs:['01_src/00_hdl/repl_dut/repl_dut.sv'],maxFanout:64}}});
  write('02_sim/check_results/repl_dut.json',{status:'PASS',compared_points:8});
  assert.match(checkModule(root,'repl_dut').reason,/1024.*qualify target OOC/);

  write('02_sim/tb_ghost_mod.sv','module tb_ghost_mod; endmodule');
  prepareModule(root,'ghost_mod',{leafTiming:{ghost_mod:{required:false,reason:'none'}}});
  write('02_sim/check_results/ghost_mod.json',{status:'PASS',compared_points:8});
  assert.match(checkModule(root,'ghost_mod').reason,/missing RTL source.*simulation files exist without RTL/);

  const cH=write('s5f.cfg','c');
  write('s5f.json',{basis:'rtl',inputs:{'s5f.cfg':cH,'timer.v':write('timer.v','module timer; endmodule')},deadlineCycles:100,rows:[{scene:'p',kind:'periodic',deadlineCycles:200,frames:10,late:0,max_cycles:180}]});
  p.workload={latency:{maxCycles:100}}; p.scheduleReceipt='s5f.json';
  p.scheduleContract={inputs:['s5f.cfg'],cases:{p:{expect:'onTime',deadlineCycles:200,kind:'periodic'}}};
  assert.match(design(),/exceeds workload\.latency\.maxCycles 100/);
});
