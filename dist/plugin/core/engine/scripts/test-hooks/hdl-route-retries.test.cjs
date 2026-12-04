'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHdlWorkflowBindings} = require('../hdl-workflow-host.cjs');

function replayReports() {
  const fs = require('node:fs'), path = require('node:path');
  const [source,top,part,wns,scope,version] = process.argv.slice(2);
  const evidence = process.env.HARNESS_WORKFLOW_EVIDENCE;
  const output = path.join(path.dirname(evidence),'rpt');
  fs.mkdirSync(output);
  for (const name of ['route_timing_summary.rpt','route_status.rpt','route_setup_endpoints.tsv','route_setup_families.tsv','route_setup_coverage.json']) {
    if (fs.existsSync(path.join(source,name))) fs.copyFileSync(path.join(source,name),path.join(output,name));
  }
  fs.appendFileSync('launches','1');
  fs.writeFileSync(evidence,JSON.stringify({tool:'vivado_flow',vivado_version:version,top,part,mode:scope,report_dir:'rpt',
    stages_run:['rtlcheck','synth','opt','place','route'],route:{wns:Number(wns),whs:0.01},ok:false,blocking:['setup timing failed']}));
  process.exitCode = 1;
}

function harness(t,top = 'rx_clip_cancel_physical') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hdl-route-retry-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const root = path.join(dir,'project'), state = path.join(dir,'private');
  fs.mkdirSync(root);
  const write = (file,data) => fs.writeFileSync(path.join(root,file),data);
  write('top.sv','module '+top+'(); endmodule');
  write('clock.xdc','create_clock -period 3.125 [get_ports clk]');
  write('replay.cjs','('+replayReports.toString()+')();');
  const part = 'xcvp1802-lsvc4072-2MHP-i-S';
  function reports(name,{wns=-0.184,tns=-78.824,endpoints=1276,family='worker',clock='3.125',complete=true,version='2023.1.1',hidden=false}={}) {
    const out = path.join(dir,name);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out,'route_timing_summary.rpt'),[
      '| Tool Version : Vivado v.'+version+' (win64) Build 3900603','| Design : '+top,'| Device : xcvp1802-lsvc4072','| Design State : Physopt postRoute',
      'WNS(ns) TNS(ns) Endpoints Total WHS(ns) THS(ns) Endpoints Total','------',
      [wns,tns,endpoints,2000,0.01,0,0,2000].join(' '),'core {0.000 1.563} '+clock+' 320.000',
      'Slack (VIOLATED) : '+wns+'ns',' Source: '+family+'[0]/C',' Destination: select[1]/CE',' Path Type: Setup',
    ].join('\n'));
    if (complete) fs.writeFileSync(path.join(out,'route_status.rpt'),
      '# of routable nets..... : 219 :\n# of fully routed nets..... : 219 :\n# of nets with routing errors..... : 0 :\n');
    const rows=['group\tsource\tdestination\tslack_ns\tmodule\torigin\tfile\tline'];
    for (let i=0;i<endpoints;i++) {
      const source=(hidden && i>0 ? 'worker' : family)+'['+i+']/C';
      rows.push(['core',source,'select['+(i+1)+']/CE',i ? (tns-wns)/(endpoints-1) : wns,'leaf','original','-',0].join('\t'));
    }
    fs.writeFileSync(path.join(out,'route_setup_endpoints.tsv'),rows.join('\n')+'\n');
    fs.writeFileSync(path.join(out,'route_setup_families.tsv'),
      'module\tendpoints\tworst_setup_ns\tlogic_percent\troute_percent\tsource\tdestination\torigin\n'+
      ['leaf',endpoints,wns,50,50,family+'[0]/C','select[1]/CE','original'].join('\t')+'\n');
    require('../hdl-physical-preflight.cjs').setupInventory(out,'route',{seal:true});
    return out;
  }
  function run(runId,src,options={}) {
    const scope = options.scope || 'ooc', version = options.version || '2023.1.1';
    const vivado = {top,part,scope,stage:'route',version:process.version,vivadoVersion:version,executable:process.execPath,
      args:['replay.cjs',src,top,part,String(options.wns ?? -0.184),scope === 'ooc' ? 'ooc' : 'default',version],
      inputs:['top.sv','replay.cjs'],constraints:['clock.xdc']};
    const config = {projectRoot:root,stateDir:state,profiles:{vivado},runId};
    const req = {kind:'vivado',projectRoot:root,attempt:options.attempt ?? 1};
    if (options.separateHost) {
      const launch = require('node:util').promisify(require('node:child_process').execFile);
      const script = 'require(process.argv[1]).createHdlWorkflowBindings(JSON.parse(process.argv[2]))'+
        '.workflowAction(JSON.parse(process.argv[3])).then(r=>console.log(JSON.stringify(r)))';
      return launch(process.execPath,['-e',script,require.resolve('../hdl-workflow-host.cjs'),JSON.stringify(config),JSON.stringify(req)])
        .then(({stdout})=>JSON.parse(stdout));
    }
    return createHdlWorkflowBindings(config).workflowAction(req);
  }
  return {root,run,reports,write,count:() => fs.readFileSync(path.join(root,'launches'),'utf8').length};
}

test('signed active port and combinational path are checked before the first OOC route',async t => {
  const f = harness(t,'bridge'), rpt = f.reports('reports');
  fs.mkdirSync(path.join(f.root,'06_doc'));
  f.write('06_doc/hdl-design-profile.json',JSON.stringify({checks:[
    {kind:'port',id:'release boundary',file:'top.sv',owner:'bridge',arc:{from:'i_release',to:'o_ready',policy:'block'}},
    {kind:'port',id:'retire last',file:'top.sv',owner:'bridge',instance:'u_retire',port:'data',expression:'{d,last}'},
    {kind:'port',id:'other slice',file:'other.sv',owner:'other'},
  ]}));
  const rtl = 'module bridge(input clk,input i_release,input d,input tag,input last,output logic o_ready);\n';
  const correct = rtl+'always_ff @(posedge clk) o_ready <= i_release;\n mux u_retire(.data({d,last})); endmodule';
  f.write('top.sv',correct.replace('always_ff @(posedge clk) o_ready <=','assign o_ready ='));
  await assert.rejects(f.run('arc',rpt),/release boundary/);
  f.write('top.sv',correct.replace('{d,last}','{d,tag}'));
  await assert.rejects(f.run('field',rpt),/retire last/);
  assert.equal(fs.existsSync(path.join(f.root,'launches')),false);
  f.write('top.sv',correct);
  assert.equal((await f.run('fixed',rpt)).flow_ran,true);
  assert.equal(f.count(),1);
});

test('concurrent run IDs and attempts admit two physical jobs, reattach duplicates and stop the third before launch',async t => {
  const f = harness(t), rpt = f.reports('original');
  const [a,duplicate,b,c] = await Promise.all([f.run('run',rpt),f.run('run',rpt),f.run('run',rpt,{attempt:2}),f.run('new-id',rpt)]);
  assert.equal(a.jobId,duplicate.jobId);
  const blocked = [b,c].find(r => r.flow_ran === false);
  const second = [b,c].find(r => r.flow_ran === true);
  assert.equal(a.failureKind,'physical');
  assert.equal(blocked.executed,false);
  assert.deepEqual(blocked.previousJobs,[a.jobId,second.jobId]);
  assert.match(blocked.reason,/worker\[\]\/C -> select\[\]\/CE.+1276/);
  assert.equal((await f.run('run',rpt)).jobId,a.jobId);
  assert.equal(f.count(),2);
  assert.equal((await f.run('board',rpt,{scope:'board'})).flow_ran,true);
  assert.equal((await f.run('new-Vivado',f.reports('new-Vivado',{version:'2024.1'}),{version:'2024.1'})).flow_ran,true);
  f.write('top.sv','module rx_clip_cancel_physical(input clk); endmodule');
  assert.equal((await f.run('rtl-changed',rpt)).flow_ran,true);
  assert.equal((await f.run('rtl-second',rpt)).flow_ran,true);
  assert.equal((await f.run('rtl-third',rpt)).flow_ran,false);
  f.write('clock.xdc','create_clock -period 4.0 [get_ports clk]');
  assert.equal((await f.run('xdc-changed',rpt)).flow_ran,true);
  assert.equal(f.count(),7);
});

test('three independent host processes cannot queue a third run ahead of both native outcomes',async t => {
  const f = harness(t), rpt = f.reports('routed');
  const results = await Promise.all(['one','two','three'].map(id=>f.run(id,rpt,{separateHost:true})));
  const complete = results.filter(r=>r.flow_ran), stopped = results.filter(r=>!r.flow_ran);
  assert.equal(stopped.length,1);
  assert.deepEqual(stopped[0].previousJobs.sort(),complete.map(r=>r.jobId).sort());
  assert.equal(f.count(),2);
});

test('third route checks the previous target even when it drops out of the printed report',async t=>{
  const f=harness(t);
  const a=f.reports('start',{endpoints:2,wns:-0.184,tns:-0.28});
  const b=f.reports('changed',{endpoints:3,wns:-0.30,tns:-0.7,family:'new',hidden:true});
  await f.run('start',a);
  await f.run('changed',b,{wns:-0.30});
  const blocked=await f.run('third',b,{wns:-0.30});
  assert.equal(blocked.flow_ran,false);
  assert.match(blocked.reason,/retry did not improve target/);
  assert.equal(f.count(),2);
});

test('native improvement, different path family or clocks, and incomplete receipts cannot latch a stall',async t => {
  const f=harness(t);
  const cases = [{},{tns:-40},{family:'other'},{family:'other',clock:'4.000'},
    {complete:false},{},{wns:-0.15},{},{}];
  for (const [i,options] of cases.entries()) {
    const out = await f.run('run-'+i,f.reports('r'+i,options),{wns:options.wns});
    // The seventh sample improves WNS. The next sample has more negative WNS
    // and identical TNS and endpoint count. Its successor must stop.
    assert.equal(out.flow_ran,i < cases.length-1,'case '+i+': '+out.reason);
  }
  assert.equal(f.count(),cases.length-1);
});

const archived = process.env.HARNESS_FPGA_EXPERIMENT || (process.env.HDL_WIFI_AUDIT && path.join(process.env.HDL_WIFI_AUDIT,'project'));
test('v11 original and aggressive route replays block the next ordinary host submission', {skip:!archived},async t => {
  const f = harness(t), a = path.join(archived,'var/workflow/p4/rx_clip_cancel/physical-timing/nov25-feedback-v11-local-receipts/build/rpt');
  const b = path.resolve(archived,'../p4-routed-20261124/v11-receipts-aggressive/build/rpt');
  const first = await f.run('original',a), next = await f.run('aggressive',b), blocked = await f.run('one-more',a);
  assert.ok(first.flow_ran && next.flow_ran);
  assert.deepEqual(blocked.previousJobs,[first.jobId,next.jobId]);
  assert.match(blocked.reason,/-0\.184 -> -0\.184 ns.+-78\.824 -> -78\.824 ns.+1276 -> 1276/);
  assert.equal(f.count(),2);
});
