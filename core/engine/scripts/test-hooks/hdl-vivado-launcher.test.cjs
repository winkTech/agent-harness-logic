'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {buildAutoHostConfig,renderHostModuleSource} = require('../hdl-host-autogen.cjs');

const repo = path.resolve(__dirname,'../../../..');
const flow = ['packs/fpga/skills','skills'].map(base=>path.join(repo,base,'vivado-flow/scripts/vivado_flow.tcl')).find(f=>fs.existsSync(f));
function generatedProfile(options, executable) {
  // Load the generated host with deterministic EDA discovery, running the real profile builder.
  const host = {exports:{}};
  const dependency = () => ({buildAutoHostConfig(opts) {
    return buildAutoHostConfig({...opts,toolchain:{vivado:{executable,tcl:flow,version:'test'}}});
  }});
  Function('require','module',renderHostModuleSource(options))(dependency,host);
  return host.exports.profiles.vivado;
}
function workspace(t, native=false) {
  const retain = native && process.env.HDL_VIVADO_TEST_OUTPUT;
  const parent = retain || path.join(process.cwd(),'var');
  fs.mkdirSync(parent,{recursive:true});
  const dir = fs.mkdtempSync(path.join(parent,'vivado launcher '));
  if (retain) t.diagnostic('native reports: '+dir);
  else t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  return dir;
}
function launch(dir, executable, source, xdc, part, {stage='rtlcheck',top='result_commit_bridge',scope='board',generics=[],reports,exit=0,noSummary=false,profile}={}) {
  const evidence = path.join(dir,'evidence.json');
  assert.ok(flow,'Vivado workflow Tcl entry missing from source or plugin');
  const env = {...process.env,HARNESS_WORKFLOW_EVIDENCE:evidence};
  for (const name of Object.keys(env)) {
    if (/^(?:RDI_|HDI_|XILINX_VIVADO$|TCL_LIBRARY$|PROCESSOR_ARCHITECTURE$)/i.test(name)) delete env[name];
  }
  const args = profile?.args || [path.join(repo,'core/engine/scripts/hdl-host-autogen.cjs'),
    '--exec-vivado','--vivado',executable,'--tcl',flow,
    '--sources',source,'--xdc',xdc,'--part',part,'--stage',stage,'--top',top,'--scope',scope,
    ...generics.flatMap(g => ['--generic',g]),...(reports ? ['--synth-reports',reports] : [])];
  const p = spawnSync(process.execPath,args,
    {env,cwd:dir,encoding:'utf8',timeout:240000,maxBuffer:4*1024*1024,windowsHide:true});
  const details=[p.error?.message,p.stderr,p.stdout?.slice(-2500)].join('\n');
  if (process.env.HDL_VIVADO_TEST_OUTPUT) fs.writeFileSync(path.join(dir,'console.log'),[p.stdout,p.stderr].join('\n'));
  assert.equal(p.status,exit,details);
  if (noSummary) {
    assert.equal(fs.existsSync(evidence),false,'failed run reused a previous summary');
    return;
  }
  assert.ok(fs.existsSync(evidence),'wrapper produced no evidence\n'+details);
  return JSON.parse(fs.readFileSync(evidence,'utf8'));
}
test('autogen Windows launcher preserves spaced paths and restores the AMD loader architecture', {skip:process.platform!=='win32' || process.arch!=='x64'}, t=>{
  const dir=workspace(t);
  const batch=path.join(dir,'test vivado.cmd');
  fs.mkdirSync(path.join(dir,'vivado_out','rpt'),{recursive:true});
  fs.writeFileSync(batch,'@echo off\r\nif not "%PROCESSOR_ARCHITECTURE%"=="AMD64" exit /b 1\r\n'+
    'if not "%~1"=="-mode" exit /b 2\r\n>vivado_out\\rpt\\flow_summary.json echo {"ok":true}\r\nexit /b 0\r\n');
  assert.equal(launch(dir,batch,'src.v','core.xdc','example').ok,true);
  fs.writeFileSync(batch,'@echo off\r\nexit /b 1\r\n');
  launch(dir,batch,'src.v','core.xdc','example',{exit:1,noSummary:true});
});

test('rendered host retains explicit top, scope and repeated generics through the executable profile', t => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root,'rtl'));
  fs.mkdirSync(path.join(root,'03_xdc'));
  fs.writeFileSync(path.join(root,'rtl','chosen.v'),'module chosen; endmodule\n');
  fs.writeFileSync(path.join(root,'03_xdc','clocks.xdc'),'# fixture\n');
  const options={projectRoot:root,modules:['other_top'],top:'chosen',part:'xc7a100tcsg324-2',scope:'ooc',
    generics:{P_WIDTH:170,P_LABEL:'a b'}};
  const profile=generatedProfile(options,'test-vivado');
  assert.equal(profile.top,'chosen');
  assert.equal(profile.scope,'ooc');
  assert.deepEqual(profile.generics,['P_WIDTH=170','P_LABEL=a b']);
  assert.equal(profile.args[profile.args.indexOf('--top')+1],'chosen');
  assert.equal(profile.args[profile.args.indexOf('--scope')+1],'ooc');
  assert.deepEqual(profile.args.filter((_,i,a)=>a[i-1]==='--generic'),profile.generics);
  assert.throws(()=>generatedProfile({...options,generics:['P_WIDTH=8','P_WIDTH=170']},'test-vivado'),/repeated Vivado generic/);
  assert.throws(()=>generatedProfile({...options,scope:'unrecognized'},'test-vivado'),/scope must be/);
  const defaults=generatedProfile({...options,top:undefined,scope:undefined,generics:undefined},'test-vivado');
  assert.equal(defaults.top,'other_top');
  assert.equal(defaults.scope,'board');
  assert.deepEqual(defaults.generics,[]);
});

test('generated route host forwards the bus skew file as a signed input and a native Tcl argument', t => {
  const root=workspace(t);
  fs.mkdirSync(path.join(root,'rtl'));
  fs.mkdirSync(path.join(root,'03_xdc'));
  fs.writeFileSync(path.join(root,'rtl/top.v'),'module top; endmodule\n');
  fs.writeFileSync(path.join(root,'03_xdc/core.xdc'),'# fixture\n');
  const relative='03_xdc/skew groups.json';
  fs.writeFileSync(path.join(root,relative),'[{"endpoint":"fifo/gray","endpoints":4,"requirement_ns":3.125}]');
  const native = path.join(root,process.platform==='win32' ? 'fixture.cmd' : 'fixture');
  const script = process.platform==='win32' ? '@echo off\r\n>args.txt echo %*\r\nif not exist vivado_out\\rpt mkdir vivado_out\\rpt\r\n>vivado_out\\rpt\\flow_summary.json echo {"ok":true}\r\nexit /b 0\r\n' :
    '#!/bin/sh\nprintf "%s\\n" "$@" > args.txt\nmkdir -p vivado_out/rpt\nprintf \'{"ok":true}\\n\' > vivado_out/rpt/flow_summary.json\n';
  fs.writeFileSync(native,script,{mode:0o755});
  const opts={projectRoot:root,modules:['top'],top:'top',part:'xc7a35t',scope:'ooc',stage:'route',busSkewContract:relative};
  const profile=generatedProfile(opts,native);
  assert.equal(profile.busSkewContract,relative);
  assert.ok(profile.inputs.includes(relative));
  launch(root,native,'rtl/top.v','03_xdc/core.xdc',opts.part,{profile});
  const args=fs.readFileSync(path.join(root,'args.txt'),'utf8').replaceAll('\\','/');
  assert.ok(args.includes('-bus-skew-contract') && args.includes(path.join(root,relative).replaceAll('\\','/')),args);
  const synth=generatedProfile({...opts,stage:'synth'},native);
  assert.ok(!synth.args.includes('--bus-skew-contract') && !synth.inputs.includes(relative));
  assert.throws(()=>generatedProfile({...opts,busSkewContract:'missing.json'},native),/bus skew contract/);
});

test('Tcl invokes skew signoff for a fresh route and resumed routed checkpoint, and skips unsigned and earlier stages', t=>{
  const source=fs.readFileSync(flow,'utf8');
  const procs=['physical_gate','preflight_resumed','do_route'].map(name=>{
    const match=source.match(new RegExp('^proc '+name+' [\\s\\S]*?^\\}', 'm'));
    assert.ok(match,'missing '+name);
    return match[0];
  }).join('\n');
  const driver=String.raw`
array set CFG {top top part target mode ooc impl_directive {} phys_opt 0 min_synth_wns {} min_synth_whs {} bus_skew_contract {skew groups.json}}
set physical_checker preflight
set DCP dcp
set RPT rpt
set IO_WAIVE {}
set reports {}
file mkdir rpt/resume_route
proc required_report {name command} {uplevel #0 $command}
proc native_cdc {file} {return {critical 0 warning 0}}
proc native_resources {file} {return {}}
proc count_viols {args} {return {Critical 0 Error 0 items {} waived {}}}
proc get_slack {type} {return 0.4}
proc die {message args} {error $message}
proc note_fail {stage message} {error $message}
foreach name {route_design write_checkpoint report_timing_summary report_utilization report_drc report_route_status report_methodology safe_report report_power check_board_ports} {proc $name args {}}
proc report_bus_skew {flag file} {
    if {$flag ne "-file" || [file exists $file]} {error "stale report reused or bad arguments"}
    set writer [open $file w];puts $writer "fresh skew";close $writer
    lappend ::reports $file
}
proc exec args {
    set stage [lindex $args [expr {[lsearch -exact $args --stage]+1}]]
    set i [lsearch -exact $args --bus-skew-contract]
    if {$stage eq "route" && $::CFG(bus_skew_contract) ne ""} {
        if {$i<0 || [lindex $args [expr {$i+1}]] ne $::CFG(bus_skew_contract)} {error "missing skew contract"}
        set dir [lindex $args [expr {[lsearch -exact $args --reports]+1}]]
        if {![file exists [file join $dir route_bus_skew.rpt]]} {error "missing skew measurement"}
    } elseif {$i>=0} {error "unexpected skew gate"}
    return {{"pass":true}}
}
foreach file {rpt/route_bus_skew.rpt rpt/resume_route/route_bus_skew.rpt} {close [open $file w]}
do_route
if {$RESULT(route_preflight) ne {{"pass":true}}} {error "missing native route proof"}
unset RESULT(route_preflight)
preflight_resumed bitstream
if {$RESULT(route_preflight) ne {{"pass":true}}} {error "resumed DCP bypassed native check"}
preflight_resumed opt
set CFG(bus_skew_contract) {}
do_route
if {$reports ne {rpt/route_bus_skew.rpt rpt/resume_route/route_bus_skew.rpt}} {error "unexpected reports: $reports"}
puts TCL_BUS_SKEW_PASS
`;
  const root=workspace(t), script=path.join(root,'route fixture.tcl');
  fs.writeFileSync(script,procs+'\n'+driver);
  let run=spawnSync('tclsh',[script],{encoding:'utf8',cwd:root});
  if(run.error?.code==='ENOENT'){
    const python=process.platform==='win32'?'python':'python3';
    const probe=spawnSync(python,['-c','from tkinter import Tcl; Tcl()'],{encoding:'utf8'});
    if(probe.status!==0) return t.skip('Tcl interpreter unavailable');
    run=spawnSync(python,['-c','from tkinter import Tcl; import sys; Tcl().call("source",sys.argv[1])',script],{encoding:'utf8',cwd:root});
  }
  assert.equal(run.status,0,run.stderr||run.error?.message);
  assert.match(run.stdout,/TCL_BUS_SKEW_PASS/);
});

test('workflow auto-host forwards its hardware selection to the same profile builder', async t => {
  const projectRoot=workspace(t);
  const stateDir=workspace(t);
  const options={modules:['other_top'],top:'chosen',scope:'ooc',generics:{P_WIDTH:170},
    part:'xc7a100tcsg324-2',stage:'route',busSkewContract:'03_xdc/skew groups.json'};
  const reached = Error('captured physical profile options');
  t.mock.method(require('../hdl-host-autogen.cjs'),'buildAutoHostConfig',(opts)=>{
    for (const [key,value] of Object.entries(options)) assert.deepEqual(opts[key],value,key);
    throw reached;
  });
  await assert.rejects(require('../run-hdl-workflow.cjs').runHdlWorkflow({projectRoot,stateDir,runId:'scope-handoff',
    args:options,autoHost:true,agent:()=>assert.fail('unexpected dispatch')}),e=>e===reached);
});

test('early timing evidence separates completed synthesis, negative hold and unavailable timing', t => {
  const dir = workspace(t);
  const report = path.join(dir,'synth_timing_summary.rpt');
  const dcp = path.join(dir,'post_synth.dcp');
  const output = path.join(dir,'synth_timing.json');
  fs.writeFileSync(dcp,'fixture checkpoint for the report reader');
  const header = '| Design : probe\n| Design State : Synthesized\n| Device : xc7a100t\n' +
    ' WNS(ns) TNS(ns) TNS Failing Endpoints TNS Total Endpoints WHS(ns) THS(ns) THS Failing Endpoints THS Total Endpoints\n' +
    ' ------- ------- --------------------- ------------------- ------- ------- --------------------- -------------------\n';
  for (const [row, expected] of [[' 0.451 0 0 4 -0.120 -0.432 3 4',false], [' N/A N/A 0 0 N/A N/A 0 0',null]]) {
    fs.writeFileSync(report,header+row+'\n');
    const p=spawnSync(process.execPath,[path.join(repo,'core/engine/scripts/hdl-physical-preflight.cjs'),
      '--tcl-synth-timing',report,dcp,output],{encoding:'utf8'});
    assert.equal(p.status,0,p.stderr);
    const value=JSON.parse(fs.readFileSync(output));
    assert.equal(value.synth_design_completed,true);
    assert.equal(value.timing_met,expected);
    assert.equal(value.failing_hold_endpoints,expected===null ? null : 3);
    assert.equal(value.wns,expected===null ? null : 0.451);
  }
});

test('synthesis publishes DCP and exact setup/hold results ahead of optional reports', {
  skip: !process.env.HDL_VIVADO_BIN || process.env.HDL_VIVADO_SYNTH_TEST !== '1'
}, t => {
  for (const [reports, period, met] of [['quick', 0.5, false], [undefined, 30, true]]) {
    const dir = workspace(t,true);
    fs.mkdirSync(path.join(dir,'rtl'));
    fs.mkdirSync(path.join(dir,'03_xdc'));
    const source = path.join(dir,'rtl','accum.v');
    const xdc = path.join(dir,'03_xdc','clk.xdc');
    fs.writeFileSync(source, 'module accum #(parameter P_WIDTH=48,parameter P_PAD=0)(input clk,input en,output q);\n' +
      'reg [P_WIDTH+P_PAD-1:0] acc=1; always @(posedge clk) if(en) acc<=acc+1; assign q=acc[P_WIDTH+P_PAD-1]; endmodule\n');
    fs.writeFileSync(xdc, 'create_clock -name core -period '+period+' [get_ports clk]\n');
    const part = 'xc7a100tcsg324-2';
    const profile = generatedProfile({projectRoot:dir,modules:['other_top'],top:'accum',part,stage:'synth',
      scope:met ? undefined : 'ooc',generics:met ? undefined : {P_WIDTH:170,P_PAD:2},synthReports:reports},process.env.HDL_VIVADO_BIN);
    const result = launch(dir,process.env.HDL_VIVADO_BIN,source,xdc,part,{profile,exit:met ? 0 : 1});
    assert.equal(result.mode,met ? 'default' : 'ooc');
    assert.deepEqual(result.generics,profile.generics);
    assert.equal(result.synth.ff,met ? 48 : 172);
    const rpt = path.join(dir,result.report_dir);
    const earlyFile = path.join(rpt,'synth_timing.json');
    const early = JSON.parse(fs.readFileSync(earlyFile));
    assert.equal(early.synth_design_completed,true);
    assert.equal(early.timing_met,met);
    assert.equal(early.top,'accum');
    assert.equal(fs.statSync(early.checkpoint).size,early.checkpoint_bytes);
    assert.ok(early.checkpoint_bytes>0);
    const timing = fs.readFileSync(path.join(rpt,'synth_timing_summary.rpt'),'utf8');
    const row = timing.match(/^\s*WNS\(ns\)[^\n]*WHS\(ns\)[^\n]*\n[^\n]*\n\s*([^\r\n]+)/m)[1].trim().split(/\s+/).map(Number);
    assert.deepEqual([early.wns,early.tns,early.failing_setup_endpoints,early.whs,early.ths,early.failing_hold_endpoints],
      [row[0],row[1],row[2],row[4],row[5],row[6]]);
    assert.ok(early.worst_setup?.source && early.worst_setup?.destination && early.worst_hold?.destination);
    assert.equal(result.ok,met);
    assert.equal(result.synth.report_mode,reports || 'full');
    assert.equal(result.synth.timing_met,met);
    assert.equal(result.synth.synth_design_completed,true);
    assert.equal(result.synth.failing_setup_endpoints,early.failing_setup_endpoints);
    const families=fs.readFileSync(path.join(rpt,'synth_setup_families.tsv'),'utf8').trim().split(/\r?\n/);
    assert.match(families.shift(),/module\tendpoints.*logic_percent\troute_percent/);
    assert.equal(families.reduce((count,row)=>count+Number(row.split('\t')[1]),0),early.failing_setup_endpoints);
    assert.equal(families.length===0,met);
    assert.equal(fs.existsSync(path.join(rpt,'synth_qor_suggestions.rpt')),met);
    for (const name of ['utilization','drc','methodology','cdc']) {
      assert.ok(fs.statSync(path.join(rpt,'synth_'+name+'.rpt')).mtimeMs >= fs.statSync(earlyFile).mtimeMs);
    }
    t.diagnostic(JSON.stringify({mode:result.synth.report_mode, ...early}));
  }
});

test('archived result_commit_bridge reaches native Vivado RTL reports from a sanitized Windows shell',
  {skip:process.platform!=='win32' || !process.env.HDL_VIVADO_BIN || !process.env.HDL_WIFI_AUDIT},t=>{
    const dir=workspace(t);
    const project=path.join(process.env.HDL_WIFI_AUDIT,'project');
    const evidence=launch(dir,process.env.HDL_VIVADO_BIN,path.join(project,'01_src/00_hdl/00_com/result_commit_bridge.sv'),
      path.join(project,'02_sim/result_commit_bridge/core_ooc.xdc'),'xcvp1802-lsvc4072-2MHP-i-S');
    assert.equal(evidence.ok,true);
    assert.equal(evidence.top,'result_commit_bridge');
    assert.deepEqual(evidence.stages_run,['rtlcheck']);
    assert.deepEqual(evidence.skipped_reports,[]);
    assert.match(evidence.vivado_version,/^\d{4}\.\d+/);
    for (const report of ['rtl_drc.rpt','rtl_methodology.rpt']) {
      assert.ok(fs.statSync(path.join(dir,evidence.report_dir,report)).size>0);
    }
    t.diagnostic('Vivado '+evidence.vivado_version+' rtlcheck / '+evidence.part+' / two native reports');
  });

test('discarded top override blocks the native OFDM wrapper even when its child FIFO uses the same value', {
  skip: !process.env.HDL_VIVADO_BIN || !process.env.HDL_WIFI_AUDIT || process.env.HDL_VIVADO_SYNTH_TEST !== '1'
}, t => {
  const dir=workspace(t,true);
  const project=path.join(process.env.HDL_WIFI_AUDIT,'project');
  const sources=['tx_framer/00_framer_fields.sv','top/ofdm_async_fifo.sv','top/wifi_phy_host_ports.sv']
    .map(name=>path.join(project,'01_src/00_hdl',name));
  const evidence=launch(dir,process.env.HDL_VIVADO_BIN,sources.join(','),path.join(project,'03_xdc/top_clocks.xdc'),
    'xcvp1802-lsvc4072-2MHP-i-S',{top:'wifi_phy_host_ports',scope:'ooc',generics:['P_WIDTH=170'],exit:1});
  assert.equal(evidence.aborted,true);
  assert.equal(evidence.ok,false);
  assert.deepEqual(evidence.generics,[]);
  assert.match(evidence.blocking.join(' '),/Synth 8-3301.*P_WIDTH=170/);
});
