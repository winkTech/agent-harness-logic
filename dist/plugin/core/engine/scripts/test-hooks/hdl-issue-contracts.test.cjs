'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {checkDesignPreflight} = require('../hdl-design-preflight.cjs');
const {checkModule} = require('../hdl-evidence-gate.cjs');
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
test('#36: hard deadlines require current model or RTL measurements, including negative controls',t=>{
  const {write,p,design}=fixture(t);
  const digest=write('schedule.cfg','scheduler A');
  p.workload={latency:{maxCycles:100}};
  assert.match(design(),/schedule/i);
  p.scheduleReceipt='receipt.json';
  p.scheduleContract={inputs:['schedule.cfg'],cases:{burst:'onTime',overload:'late'}};
  const r={basis:'model',inputs:{'schedule.cfg':digest},deadlineCycles:100,rows:[
    {scene:'burst',frames:20,late:0,max_cycles:99},{scene:'overload',frames:20,late:4,max_cycles:107}]};
  write('receipt.json',r); assert.equal(design(),'');
  r.rows[0].late=1; write('receipt.json',r); assert.match(design(),/burst/);
  r.rows.shift();write('receipt.json',r);assert.match(design(),/burst/);
  write('schedule.cfg','scheduler B');assert.match(design(),/schedule.cfg/);
  r.inputs['schedule.cfg']=write('schedule.cfg','periodic scheduler, 80 MHz');
  p.scheduleContract.cases={periodic:'onTime'}; p.workload.latency.maxCycles=r.deadlineCycles=160;
  r.rows=[{scene:'periodic',frames:1934,late:0,max_cycles:160}];write('receipt.json',r);assert.equal(design(),'');
  Object.assign(r.rows[0],{late:1742,max_cycles:161});write('receipt.json',r);assert.match(design(),/1742\/1934 late/);
});
test('#37: baseline reuse compares signed physical shape independently of instance names',t=>{
  const {write,p,design}=fixture(t);
  const shape={instances:1,depth:32,width:24,readPorts:1,copies:1,primitive:'ram'};
  p.budgetReuse=[{id:'history',baseline:{file:'old.json',path:['oldUnit']},target:{file:'new.json',path:['renamedUnit']}}];
  p.budgetReuse[0].baseline.sha256=write('old.json',{oldUnit:shape});
  write('new.json',{renamedUnit:shape}); assert.equal(design(),'');
  write('ledger.json',{components:{history:{basis:'reuse'}},limits:{ff:10},used:{ff:2},remaining:{ff:8}});
  p.checks.push({id:'capacity',kind:'probe',file:'ledger.json',assertions:[{path:['remaining','ff'],min:0}]});
  const reviews=p.budgetReuse; delete p.budgetReuse; assert.match(design(),/history.*missing/);
  p.budgetReuse=reviews;assert.equal(design(),'');
  for(const [attr,value] of Object.entries({instances:8,depth:64,width:18,readPorts:2,copies:2,primitive:'ff'})){
    write('new.json',{renamedUnit:{...shape,[attr]:value}});assert.match(design(),new RegExp('history.*'+attr));
  }
  const pixels={instances:3,width:12,primitive:'DSP',pipeline:2};
  p.budgetReuse[0].baseline.sha256=write('old.json',{oldUnit:pixels});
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
    write('var/workflow/p3-plan.json',plan);
    const pass=()=>checkModule(root,'dut');
    function publish(){const h=write('obs.json',observed);write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2,observations:{out:{file:'obs.json',sha256:h}}});}
    publish(); assert.equal(pass().pass,true,pass().reason);
    const other={file:'other-stage.json',sha256:write('other-stage.json',{...reference,stage:'unfiltered'})};
    write('var/workflow/p3-plan.json',{observations:{dut:[{...tap,reference:other}]}});
    assert.match(pass().reason,/out.*reference stage/);
    plan.observations.dut[0].stage='unfiltered';write('var/workflow/p3-plan.json',plan);assert.match(pass().reason,/out.*unfiltered/);
    write('var/workflow/p3-plan.json',{observations:{dut:[{...tap,reference:{file:'ref.json',sha256}}]}});
    observed.lanes.reverse();publish();assert.match(pass().reason,/out.*lane/);
    observed.lanes.reverse();observed.samples[1].cycle+=8;publish();assert.match(pass().reason,/latency/);
    observed.samples[1].cycle-=8;observed.samples[1].values=[10,9];publish();assert.match(pass().reason,/out.*1/);
  }
});
test('#33: risk-qualified module cannot use functional PASS as physical signoff',t=>{
  const {root,write}=fixture(t);
  const gate=()=>checkModule(root,'dut');
  write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2});
  write('var/workflow/p3-plan.json',{leafTiming:{dut:{required:false,reason:'single registered constant'}}});
  assert.equal(gate().pass,true);
  write('var/workflow/p3-plan.json',{leafTiming:{dut:{required:true,top:'dut',part:'partX',clock:'clk',periodNs:5,inputs:['rtl/dut.sv']}}});
  assert.match(gate().reason,/timing/i);
  const report=require('./fixtures/hdl-benchmark-capture.json').reports['synth_timing_summary.rpt'];
  const f='rtl/dut.sv', hash=write(f,'module bench_top; endmodule');
  const spec={required:true,top:'bench_top',part:'xc7a100tcsg324-2',clock:'i_clk',periodNs:10,inputs:[f]};
  write('var/workflow/p3-plan.json',{leafTiming:{dut:spec}});
  function publish(text,methodology){
    const ref={file:'native.rpt',sha256:write('native.rpt',text)};
    write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2,
      leafTiming:{top:spec.top,part:spec.part,inputs:{[f]:hash},report:ref,methodology}});
  }
  publish(report);assert.equal(gate().pass,true,gate().reason);
  publish(report.replace(/(\| Speed File\s*:\s*)-2/, '$1-1'));assert.match(gate().reason,/grade/);
  const advice={file:'method.rpt',sha256:write('method.rpt','WARNING: [DPOP-1] Unregistered output at u_filter/mul')};
  publish(report,advice);assert.equal(gate().pass,true);
  publish(report.replace('7.919        0.000','-1.234       -1.234'),advice);assert.match(gate().reason,/slack.*DPOP-1/);
  publish(report);write(f,'module bench_top; wire changed; endmodule');assert.match(gate().reason,/stale/);
  write('var/workflow/p3-plan.json',{leafTiming:{dut:{required:false,reason:'expected independent adds',inputs:[f]}}});
  write(f,'module dut(input clk,input [31:0] a,b,c,output reg [63:0] q); wire [63:0] s=a*b; always_ff @(posedge clk) q<=s*c; endmodule');
  write('02_sim/check_results/dut.json',{status:'PASS',compared_points:2});
  assert.match(gate().reason,/qualify target OOC/);
  write('var/workflow/p3-plan.json',{leafTiming:{dut:{required:false,reason:'simple datapath',inputs:[]}}});
  assert.match(gate().reason,/qualify target OOC/);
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
    write('var/workflow/p3-plan.json',{observations:{tx:taps}});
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
  write('var/workflow/p3-plan.json',{leafTiming:{queue:spec}});
  const native={design:'queue',part:spec.part,stage:'post-fit',periods:{fast:4,slow:16},
    setup:{slack:0.1,count:20,violations:0},hold:{slack:0,count:20,violations:0},coverage:{noClock:0,unconstrained:0}};
  function run(){
    const file='timing.json',sha256=write(file,native);
    write('02_sim/check_results/queue.json',{status:'PASS',compared_points:1,leafTiming:{
      top:'queue',part:spec.part,inputs:{[f]:inputHash},report:{file,sha256}}});
    return checkModule(root,'queue');
  }
  assert.equal(run().pass,true);
  native.periods.slow=20;assert.match(run().reason,/slow/);
  native.periods.slow=16;delete native.coverage.unconstrained;assert.match(run().reason,/unconstrained/);
});

test('#33: nested datapath and native Codex multi-file postflight expose the same timing risk',async t=>{
  const {root,write}=fixture(t);
  const leaf='01_src/00_hdl/rotator/rot_math.sv', small='01_src/00_hdl/rotator/control.sv';
  write('var/workflow/p3-plan.json',{leafTiming:{rotator:{required:false,reason:'control wrapper'}}});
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

test('#33 archived arithmetic cones require target timing evidence',{skip:!process.env.HDL_WIFI_AUDIT},()=>{
  const dir=path.join(process.env.HDL_WIFI_AUDIT,'project/01_src/00_hdl');
  const {analyzeFile}=require('../hdl-lint/logic-analyzer.cjs');
  for(const [module,operand] of [['channel_equalizer/ceq_fit_parallel.sv','128×128'],['symbol_sync/sync_fine_finish.sv','56×26']]){
    const result=analyzeFile(path.join(dir,module));
    assert.ok(result.violations.some(v=>v.type==='宽乘法风险' && v.detail.includes(operand)),module);
  }
});

