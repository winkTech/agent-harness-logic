'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {checkPhysicalReports,setupInventory} = require('../hdl-physical-preflight.cjs');
const cli = require.resolve('../hdl-physical-preflight.cjs');

// Minimal report rows from the archived P6b top. Keep the global and per-clock
// WHS distinct so selecting the first plausible slack cannot silently pass.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdl-physical-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const header = '| Design : top\n| Device : xcvp1802-lsvc4072\n| Design State : Synthesized\n';
  const timing = `checking no_input_delay (507)
checking no_output_delay (597)
checking no_clock (0)
checking unconstrained_internal_endpoints (0)
WNS(ns) TNS(ns) TNS Failing Endpoints TNS Total Endpoints WHS(ns) THS(ns) THS Failing Endpoints THS Total Endpoints
------ ------ ---- ---- ----- ----- ----- -----
-19.819 -357501.188 236391 3233483 -0.313 -256032.938 1994992 3233425
core_320m -19.819 -357501.188 236391 3232228 -0.293 -255939.062 1994243 3232228
core_320m {0.000 1.563} 3.125 320.000
Slack (VIOLATED) : -19.819ns
  Source: g_lane[0].r_i_reg[0]/DSP58C<0>_INST/DSP_OUTPUT58_INST/CLK
  Destination: r_i_beat_reg/DSP58C<0>_INST/DSP_OUTPUT58_INST/ALU_OUT[19]
  Path Type: Setup (Max at Slow Process Corner)
  Requirement: 3.125ns
  Data Path Delay: 22.443ns (logic 16.799ns (74.852%) route 5.644ns (25.148%))
  Logic Levels: 63 (DSP_A_B_DATA58=1 DSP_ALUADD=16 DSP_ALUMUX=16 DSP_C_DATA58=15 DSP_OUTPUT58=15)
`;
  function write(name, data) { fs.writeFileSync(path.join(dir, 'synth_' + name + '.rpt'), header + data); }
  write('timing_summary', timing);
  write('drc', 'Violations found: 1\n| IOCNT-2 | Error | Number of HP/HR/HD IOs | 1 |\nThe design contains 1138 unplaced XP-only I/O ports while the target device, xcvp1802, has 702 remaining available XP I/O pins.');
  write('utilization', '| Instance | Module | Total LUTs | FFs | SRLs | RAMB36 | RAMB18 | URAM | DSP Blocks |\n| top | (top) | 1126128 | 727869 | 73214 | 4436 | 593 | 639 | 4407 |\n| u_ltf | ltf | 71000 | 1032 | 10 | 55 | 70 | 8 | 58 |');
  return {dir, write, timing};
}

test('pre-implementation replay catches board limits and logic-only delay, native root counters keep their units', t => {
  const {dir} = fixture(t);
  const r = checkPhysicalReports(dir, {scope:'board',top:'top',limits:{BRAM:4732,DSP:4407}});
  assert.equal(r.pass, false);
  assert.deepEqual(r.metrics.packagePins, {requested:1138, available:702});
  assert.equal(r.metrics.whs, -0.313);
  assert.equal(r.metrics.failingHold, 1994992);
  assert.equal(r.metrics.resources.BRAM, 4732.5);
  assert.equal(r.criticalPath.levels, 63);
  for (const issue of ['no_input_delay=507', 'no_output_delay=597', 'logic delay 16.799', 'IOCNT-2', 'BRAM=4732.5 exceeds']) {
    assert.ok(r.failures.some(s => s.includes(issue)), issue);
  }
  const native = spawnSync(process.execPath, [cli, '--tcl-resources', path.join(dir, 'synth_utilization.rpt')], {encoding:'utf8'});
  assert.equal(native.status, 0);
  assert.match(native.stdout, /dsp 4407 bram 4732\.5/);
});

test('mild estimated violation can proceed in OOC; required reports and expected design/phase must match', t => {
  const {dir, timing, write} = fixture(t);
  write('timing_summary', timing.replaceAll('-19.819', '-0.12').replace('logic 16.799ns', 'logic 1.799ns'));
  write('drc', 'Violations found: 1\n| UCIO-1 | Critical Warning | Unconstrained logical port | 1 |');
  const good = checkPhysicalReports(dir, {scope:'ooc'});
  assert.deepEqual(good.failures, []);
  assert.ok(checkPhysicalReports(dir, {scope:'board'}).failures.some(f => f.includes('UCIO-1')));
  assert.equal(checkPhysicalReports(dir, {scope:'ooc', minWns:0}).pass, false);
  assert.equal(checkPhysicalReports(dir, {scope:'ooc', top:'different'}).pass, false);
  assert.equal(checkPhysicalReports(dir, {scope:'ooc', stage:'route'}).pass, false);
  write('drc', 'Violations found: 2\n| UCIO-1 | Critical Warning | Unconstrained | 1 |');
  assert.ok(checkPhysicalReports(dir, {scope:'ooc'}).failures.includes('incomplete DRC summary rows'));
  write('utilization', '');
  assert.ok(checkPhysicalReports(dir, {scope:'ooc'}).failures.some(f => f.includes('utilization')));
});

test('unchanged family and no timing improvement stop a repeated strategy, an improving candidate remains eligible', t => {
  const a = fixture(t), b = fixture(t);
  function exportOne(f,slack) {
    f.write('timing_summary', f.timing.replaceAll('-19.819', String(slack)).replaceAll('236391','1').replace('-357501.188',String(slack)));
    f.write('drc', 'Violations found: 0');
    const {source:src,destination:dst}=checkPhysicalReports(f.dir,{scope:'ooc'}).criticalPath;
    fs.writeFileSync(path.join(f.dir,'synth_setup_endpoints.tsv'),
      'group\tsource\tdestination\tslack_ns\tmodule\torigin\tfile\tline\n'+
      ['clk',src,dst,slack,'leaf','original','-',0].join('\t')+'\n');
    fs.writeFileSync(path.join(f.dir,'synth_setup_families.tsv'),
      'module\tendpoints\tworst_setup_ns\tlogic_percent\troute_percent\tsource\tdestination\torigin\n'+
      ['leaf',1,slack,70,30,src,dst,'original'].join('\t')+'\n');
    assert.equal(spawnSync(process.execPath,[cli,'--seal-setup',f.dir,'synth']).status,0);
  }
  for (const f of [a,b]) exportOne(f,-1.5);
  const family = checkPhysicalReports(a.dir, {scope:'ooc'}).families[0];
  const args = [cli, '--reports', b.dir, '--scope','ooc','--previous-reports', a.dir, '--retry-family', family];
  const run = () => spawnSync(process.execPath, args, {encoding:'utf8'});
  assert.match(run().stdout, /retry did not improve/);
  exportOne(b,-1.1);
  assert.equal(run().status, 0);
  fs.unlinkSync(path.join(b.dir,'synth_setup_coverage.json'));
  assert.equal(run().status,1);
});

test('setup attribution binds every endpoint to the current report and retries compare the requested module', t => {
  const make=(second=-0.8,owner='leaf_b',origin='original')=>{
    const f=fixture(t);
    f.write('timing_summary',f.timing.replaceAll('-19.819','-1.5').replaceAll('236391','2').replace('-357501.188',String(second-1.5))
      .replace(/Source: .+/,'Source: a/s/Q').replace(/Destination: .+/,'Destination: a/d/D'));
    f.write('drc','Violations found: 0');
    const detail='group\tsource\tdestination\tslack_ns\tmodule\torigin\tfile\tline\n'+
      'clk\ta/s/Q\ta/d/D\t-1.5\tleaf_a\toriginal\t-\t0\n'+
      ['clk','b/s/Q','b/d/D',second,owner,origin,'-',0].join('\t')+'\n';
    const rows='module\tendpoints\tworst_setup_ns\tlogic_percent\troute_percent\tsource\tdestination\torigin\n'+
      'leaf_a\t1\t-1.5\t70\t30\ta/s/Q\ta/d/D\toriginal\n'+
      [owner,1,second,50,50,'b/s/Q','b/d/D',origin].join('\t')+'\n';
    fs.writeFileSync(path.join(f.dir,'synth_setup_endpoints.tsv'),detail);
    fs.writeFileSync(path.join(f.dir,'synth_setup_families.tsv'),rows);
    const seal=()=>spawnSync(process.execPath,[cli,'--seal-setup',f.dir,'synth'],{encoding:'utf8'});
    const checked=seal();
    assert.equal(checked.status,0,checked.stderr);
    return {...f,seal};
  };
  const a=make(), b=make(), improved=make(-0.3), lost=make(-0.8,'unknown','unresolved');
  const read=f=>checkPhysicalReports(f.dir,{scope:'ooc',requireSetupInventory:true});
  assert.equal(read(a).attribution.status,'complete');
  assert.equal(read(a).pass,true);
  assert.equal(checkPhysicalReports(a.dir,{scope:'ooc',stageSummary:{attribution_status:'complete',setup_expected:1,
    setup_enumerated:1,setup_attributed:1}}).pass,false,'summary cannot contradict the underlying report');
  assert.equal(read(a).attribution.attributed,2);
  assert.ok(read(a).families.includes('module:leaf_b'));
  assert.equal(read(lost).attribution.status,'partial');
  assert.equal(read(lost).attribution.attributed,1);
  assert.equal(read(lost).pass,false);
  const retry=f=>spawnSync(process.execPath,[cli,'--retry-only','--reports',f.dir,'--scope','ooc',
    '--previous-reports',a.dir,'--retry-family','module:leaf_b'],{encoding:'utf8'});
  assert.equal(retry(b).status,1);
  assert.equal(retry(improved).status,0,'leaf B improves even while global WNS stays on A');
  assert.equal(retry(lost).status,1,'lost attribution cannot prove a family disappeared');
  fs.appendFileSync(path.join(improved.dir,'synth_timing_summary.rpt'),'\nchanged report\n');
  assert.equal(retry(improved).status,1);
  const detail=path.join(b.dir,'synth_setup_endpoints.tsv');
  const lines=fs.readFileSync(detail,'utf8').trimEnd().split('\n');
  const table=path.join(b.dir,'synth_setup_families.tsv');
  fs.writeFileSync(detail,lines.slice(0,2).join('\n')+'\n');
  fs.writeFileSync(table,fs.readFileSync(table,'utf8').split('\n').slice(0,2).join('\n')+'\n');
  assert.match(b.seal().stdout,/partial setup_expected 2 setup_enumerated 1 setup_attributed 1/);
  assert.equal(retry(b).status,1);
  for (const rows of [[lines[0],lines[1],lines[1]],[...lines,lines[2]]]) {
    fs.writeFileSync(detail,rows.join('\n')+'\n');
    assert.notEqual(b.seal().status,0);
    assert.equal(read(b).pass,false);
  }
});

test('sealing and reading check the claimed source line, unique module and delay split', t => {
  const f=fixture(t), source=path.join(f.dir,'owners.sv');
  f.write('timing_summary',f.timing.replaceAll('-19.819','-1').replaceAll('236391','1').replace('-357501.188','-1'));
  fs.writeFileSync(source,[
    '`timescale 1ns/1ps','/* module fake; endmodule */ module automatic leaf;',
    'string s="endmodule `ifdef"; // module ignored','endmodule',
    'module other; endmodule','module a; endmodule module b; endmodule'
  ].join('\r\n'));
  const seal=(name='leaf',line=3,logic='33.333',route='66.666')=>{
    fs.writeFileSync(path.join(f.dir,'synth_setup_endpoints.tsv'),
      'group\tsource\tdestination\tslack_ns\tmodule\torigin\tfile\tline\n'+
      ['clk','start/C','end/D',-1,name,'source',source,line].join('\t')+'\n');
    fs.writeFileSync(path.join(f.dir,'synth_setup_families.tsv'),
      'module\tendpoints\tworst_setup_ns\tlogic_percent\troute_percent\tsource\tdestination\torigin\n'+
      [name,1,-1,logic,route,'start/C','end/D','source'].join('\t')+'\n');
    return setupInventory(f.dir,'synth',{seal:true});
  };
  const read=()=>setupInventory(f.dir,'synth');
  assert.equal(seal().status,'complete');
  assert.equal(read().status,'complete');
  fs.appendFileSync(source,'\n// changed');
  assert.throws(read,/stale/);
  for (const pair of [['stranger',3],['leaf',999],['leaf',5],['a',6]]) {
    assert.throws(()=>seal(...pair),/source provenance/);
  }
  assert.equal(seal('other',5,0,100).status,'complete');
  for (const split of [[95,95],[20,20],[-1,101],['0x28',60],['NA','NA']]) {
    assert.equal(seal('leaf',3,...split).status,'partial');
    assert.equal(read().missingDelay,1);
  }
  fs.writeFileSync(source,'`ifdef USE_A\nmodule active_a;\n`else\nmodule inactive_b;\n`endif\nreg q;\nendmodule\n');
  assert.throws(()=>seal('inactive_b',6),/source provenance/);
});

test('CDC requires native summary rows, counts instances rather than rule classes', t => {
  const {dir, write} = fixture(t);
  const run = () => checkPhysicalReports(dir, {scope:'ooc', requireCdc:true});
  assert.ok(run().failures.some(s => s.includes('synth_cdc.rpt')));
  write('cdc', 'CDC Report\n');
  assert.ok(run().failures.some(s => s.includes('missing CDC severity')));
  write('cdc', 'CDC Report\nCDC-1   Critical   4  Unknown CDC logic\nCDC-6  Warning   8  Multi-bit synchronized\n');
  assert.deepEqual(run().metrics.cdc, {critical:4,warning:8});
  assert.ok(run().failures.includes('CDC critical=4'));
  write('cdc', 'CDC Report\nAll paths are Safely Timed.\n');
  assert.deepEqual(run().metrics.cdc, {critical:0,warning:0});
});

// Supply the original experiment checkout to run the full-sized native reports.
// Native report format from a routed Gray pointer crossing, including both clocks and pin identities.
function skewGroup(id, leaf, bits, actual='0.392', slack='2.733') {
  return `Id: ${id}
set_bus_skew -from [get_cells launch] -to [get_pins ${leaf}*] 3.125
Requirement: 3.125ns
Endpoints: ${bits}

From Clock  To Clock  Endpoint Pin  Reference Pin  Corner  Actual(ns)  Slack(ns)
----------  --------  ------------  -------------  ------  ----------  ---------
host_tb_212m core_320m ${leaf}[0][2]/D ${leaf}[0][1]/D Slow ${actual} ${slack}

Slack (MET) : ${slack}ns
`;
}

test('declared routed bus skew requires current native evidence for every signed endpoint group', async t=>{
  const {dir}=fixture(t);
  const header='| Design : top\n| Device : xcvp1802-lsvc4072\n| Design State : Routed\n';
  const a='u_desc/r_w_gray_r_reg', b='u_psdu/r_r_gray_w_reg';
  const spec = [{endpoint:a,endpoints:3,requirement_ns:3.125},{endpoint:b,endpoints:14,requirement_ns:3.125}];
  const contract=path.join(dir,'skew contract.json'), report=path.join(dir,'route_bus_skew.rpt');
  fs.writeFileSync(contract,JSON.stringify(spec));
  for(const name of ['timing_summary','utilization','drc']) {
    const text=fs.readFileSync(path.join(dir,'synth_'+name+'.rpt'),'utf8').replace('Synthesized','Routed')
      .replace('-19.819 -357501.188 236391 3233483 -0.313 -256032.938 1994992 3233425','0.100 0 0 4 0.090 0 0 4');
    fs.writeFileSync(path.join(dir,'route_'+name+'.rpt'), name==='drc' ? header+'Violations found: 0\n' : text);
  }
  fs.writeFileSync(path.join(dir,'route_status.rpt'),'# of routable nets... : 4 :\n# of fully routed nets... : 4 :\n# of nets with routing errors... : 0 :\n');
  const options={scope:'ooc',stage:'route',top:'top',busSkewContract:contract};
  const check=()=>checkPhysicalReports(dir,options);
  const good=header+'Bus Skew Report\n'+skewGroup(1,a,3)+skewGroup(2,b,14);
  assert.equal(check().pass,false);
  assert.equal(checkPhysicalReports(dir,{...options,busSkewContract:undefined}).pass,true);
  assert.ok(!checkPhysicalReports(dir,{scope:'ooc',stage:'synth',busSkewContract:'missing path'}).failures.some(s=>s.includes('skew')));
  fs.writeFileSync(report,good);
  const ok=check();
  assert.deepEqual(ok.failures,[]);
  assert.deepEqual(ok.metrics.busSkew.groups.map(g=>[g.endpoint,g.endpoints,g.slack_ns]),[[a,3,2.733],[b,14,2.733]]);
  const digest=file=>require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(ok.metrics.busSkew.report_sha256,digest(report));
  assert.equal(ok.metrics.busSkew.contract_sha256,digest(contract));
  // Replay a private job, then change a passing report without changing its slack.
  // The cached job must reject the new bytes; changing the contract must start a different job.
  const privateState=fs.mkdtempSync(path.join(os.tmpdir(),'skew-receipts-'));
  t.after(()=>fs.rmSync(privateState,{recursive:true,force:true,maxRetries:3}));
  const tool=path.join(dir,'record.cjs');
  const summary={tool:'vivado_flow',vivado_version:'2023.1.1',top:'top',part:'xcvp1802-lsvc4072',mode:'ooc',ok:true,
    constrained:true,aborted:false,report_dir:'rpt',blocking:[],stages_run:['rtlcheck','synth','opt','place','route'],
    rtlcheck:{critical:0,error:0},synth:{critical:0,error:0,wns:0.1,whs:0.09,ff:727869,srl:73214},
    route:{critical:0,error:0,wns:0.1,whs:0.09},place:{},opt:{},route_preflight:ok};
  for(const [key,value] of Object.entries(ok.metrics.resources)) {
    summary.route[key.toLowerCase()]=value; summary.synth[key.toLowerCase()]=value;
  }
  fs.writeFileSync(path.join(dir,'summary.json'),JSON.stringify(summary));
  fs.writeFileSync(path.join(dir,'route_cdc.rpt'),header+'CDC Report\nAll paths are Safely Timed.\n');
  fs.writeFileSync(path.join(dir,'core.xdc'),'# fixture\n');
  fs.writeFileSync(tool, `const fs=require('node:fs'),path=require('node:path');
const result=process.env.HARNESS_WORKFLOW_EVIDENCE,dir=path.join(path.dirname(result),'rpt');
fs.mkdirSync(dir,{recursive:true});
for(const name of fs.readdirSync('.').filter(n=>n.startsWith('route_')&&n.endsWith('.rpt'))) fs.copyFileSync(name,path.join(dir,name));
fs.copyFileSync('summary.json',result);`);
  const profile={stage:'route',top:'top',part:summary.part,scope:'ooc',version:'skew-fixture-1',
    executable:process.execPath,args:[tool],inputs:['record.cjs','summary.json'],constraints:['core.xdc'],
    busSkewContract:path.basename(contract),tools:[{executable:process.execPath,versionArgs:['--version'],expectedVersion:process.version}]};
  const {createHdlWorkflowBindings}=require('../hdl-workflow-host.cjs');
  const action=createHdlWorkflowBindings({projectRoot:dir,stateDir:privateState,runId:'skew',profiles:{vivado:profile}}).workflowAction;
  const run=()=>action({kind:'vivado',projectRoot:dir,part:summary.part});
  await assert.rejects(()=>action({kind:'vivado',projectRoot:dir,part:summary.part,system:true,
    releaseTarget:{scope:'ooc',top:'top',part:summary.part,strictReceipt:'signed.json',busSkewContract:'other.json'}}),
    /approved Vivado route profile/);
  const first=await run();
  assert.equal(first.ok,true,first.reason || first.blocking_items?.join());
  assert.deepEqual(first.busSkew,ok.metrics.busSkew);
  const privateReport=path.join(path.dirname(first.evidencePath),'rpt','route_bus_skew.rpt');
  fs.appendFileSync(privateReport,'\n');
  const edited=await run();
  assert.equal(edited.jobId,first.jobId); assert.equal(edited.ok,false); assert.match(edited.reason,/bus skew report or contract/);
  fs.writeFileSync(contract,JSON.stringify(spec,null,2));
  const newContract=await run();
  assert.notEqual(newContract.jobId,first.jobId); assert.equal(newContract.ok,false);
  assert.match(newContract.reason,/bus skew report or contract/);
  fs.writeFileSync(contract,JSON.stringify(spec));
  for (const bad of [good.replace('Endpoints: 14','Endpoints: 13'),good.replace('Requirement: 3.125ns','Requirement: 4.125ns'),
    good.replace('Design State : Routed','Design State : Synthesized'),good.replace('Design : top','Design : other'),
    good.replace('0.392 2.733','3.625 -0.500'),good.replaceAll(b,a),good.replace('Id: 2','Id: 1'),
    good.slice(0,good.indexOf('Id: 2')),good.replace('0.392 2.733','0.392 0.100'),good.replace('Slow 0.392 2.733','Slow N/A N/A')]) {
    fs.writeFileSync(report,bad);
    assert.equal(check().pass,false);
  }
  fs.writeFileSync(report,good);
  fs.writeFileSync(contract,'[]');
  assert.equal(check().pass,false);
  const native = process.env.HDL_GRAY_SKEW_REPORTS;
  if (native) {
    const groups = Object.entries({desc:3,psdu:14,result:7,fault:5}).flatMap(([fifo,endpoints])=>
      ['r_gray_w','w_gray_r'].map(direction=>({endpoint:'u_'+fifo+'/r_'+direction+'_reg',endpoints,requirement_ns:3.125})));
    fs.writeFileSync(contract,JSON.stringify(groups));
    const hardware = checkPhysicalReports(native,{...options,top:'wifi_phy_host_ports'});
    assert.deepEqual(hardware.failures,[]);
    assert.equal(hardware.metrics.busSkew.groups.reduce((n,g)=>n+g.endpoints,0),58);
  }
});

const archived = process.env.HARNESS_FPGA_EXPERIMENT ||
  (process.env.HDL_WIFI_AUDIT && path.join(process.env.HDL_WIFI_AUDIT, 'project'));
test('real P6b failed board and P4 released OOC reports keep distinct verdicts', {skip: !archived}, () => {
  const runs = path.join(archived, 'var/workflow');
  const failed = checkPhysicalReports(path.join(runs, 'p6b/full-top-02/rpt'), {scope:'board', top:'top'});
  assert.deepEqual(failed.metrics.packagePins, {requested:1138, available:702});
  assert.equal(failed.criticalPath.levels, 63);
  assert.ok(failed.failures.some(f => f.includes('IOCNT-2')));
  const full = checkPhysicalReports(path.join(runs, 'p6b/full-top-02/rpt'), {scope:'board', requireCdc:true});
  const archivedCdc = fs.readFileSync(path.join(runs, 'p6b/full-top-02/rpt/synth_cdc.rpt'), 'utf8');
  if (archivedCdc.trim()) {
    assert.match(archivedCdc, /^CDC-1\s+Critical\s+1\s+/m);
    assert.deepEqual(full.metrics.cdc, {critical:1, warning:229});
    assert.ok(full.failures.includes('CDC critical=1'));
  } else {
    assert.ok(full.failures.includes('empty synth_cdc.rpt'));
  }
  const pass = checkPhysicalReports(path.join(runs, 'p4/deinterleaver/physical-timing/v5-allocator/build/rpt'), {scope:'ooc', stage:'route'});
  assert.deepEqual(pass.failures, []);
  const baseline = path.join(runs, 'p4/rx_clip_cancel/physical-timing/nov25-feedback-v11-local-receipts/build/rpt');
  const candidate = path.resolve(archived, '../p4-routed-20261124/v11-receipts-aggressive/build/rpt');
  const family = checkPhysicalReports(baseline, {scope:'ooc', stage:'route'}).criticalPath.family;
  const retry = spawnSync(process.execPath, [cli, '--retry-only', '--reports', candidate, '--scope','ooc','--stage','route','--previous-reports', baseline, '--retry-family', family], {encoding:'utf8'});
  assert.equal(retry.status, 1);
  assert.match(retry.stdout, /complete setup attribution required/);
});
