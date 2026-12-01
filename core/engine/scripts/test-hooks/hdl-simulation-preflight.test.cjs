'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {checkSimulationPreflight, checkSimulationResult, simulationFingerprint, nativeFailures,
  silentMetricAssertions, checkRoms, compiledInputs, decode} = require('../hdl-simulation-preflight.cjs');

function fixture(t, buildStages = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hdl-preflight-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const write = (name, value) => {
    const file = path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const profile = {simulation:{
    sourceManifest:'sources.f',topSource:'src/top.sv',dutTop:'top',
    parameters:{tail_idle:40},roms:[{source:'src/coeff.mem',staged:'rom/coeff.mem'}],successMarker:'B4_PASS',probes:['tag_parity'],
    metrics:[{name:'reader_overlap',kind:'transfer',min:1,handshakes:[{valid:'v0',ready:'r0'},{valid:'v1',ready:'r1'}]},
      {name:'mismatches',kind:'count',max:0}],
  }};
  const plan = {parameters:{tail_idle:40},workDir:'sim',inputs:['tb.sv','src/top.sv','launch.tcl'],testbench:'tb.sv',
    roms:[{source:'src/coeff.mem',staged:'rom/coeff.mem'}],smoke:{log:'smoke.log',exit:'smoke.exit'},
    run:{log:'run.log',exit:'run.exit'},...buildStages};
  write('06_doc/simulation-profile.json',profile);
  write('var/workflow/simulation-preflight.json',plan);
  write('tb.sv','module testbench; endmodule');
  write('src/top.sv','module top; endmodule');
  write('sources.f','src/top.sv\n');
  write('launch.tcl','run all');
  write('src/coeff.mem','a0');
  write('sim/rom/coeff.mem','a0');
  write('smoke.exit','0\n');
  write('run.exit','0\n');
  const stamp = simulationFingerprint(root);
  assert.equal(stamp.ok,true,JSON.stringify(stamp));
  const header = ['HARNESS_INPUTS ' + stamp.inputSha256,'HARNESS_PROFILE {"tail_idle":40}'];
  const sample = (r0,r1,after) => 'HARNESS_SAMPLE ' + JSON.stringify({metric:'reader_overlap',before:0,after,signals:{v0:1,r0,v1:1,r1}});
  const smoke = [...header,'HARNESS_DIAGNOSTIC {"reader_overlap":0,"mismatches":0}',sample(0,1,0),
    sample(1,0,0),sample(1,1,1),'HARNESS_PROBE_PASS tag_parity','HARNESS_SMOKE_PASS'].join('\n');
  const run = [...header,'HARNESS_METRICS {"reader_overlap":2,"mismatches":0}','B4_PASS frames=4'].join('\n');
  write('smoke.log',smoke);
  write('run.log',run);
  return {root,write,plan,profile,stamp,smoke,run};
}

test('short evidence admits a long run; native evidence hash changes with transcript content', t => {
  const f = fixture(t);
  assert.equal(checkSimulationPreflight(f.root).ok,true);
  const first = checkSimulationResult(f.root);
  assert.equal(first.ok,true,JSON.stringify(first));
  assert.equal(first.evidencePath,'run.log');
  assert.equal(first.profileSha256,f.stamp.profileSha256);
  assert.match(first.evidenceSha256,/^[0-9a-f]{64}$/);
  f.write('run.log',f.run + '\nINFO: second run');
  const second = checkSimulationResult(f.root);
  assert.equal(second.ok,true);
  assert.notEqual(second.evidenceSha256,first.evidenceSha256);
  f.write('src/top.sv','module top; wire changed; endmodule');
  assert.match(checkSimulationResult(f.root).failures.join('\n'),/does not bind current inputs/);
});

test('a TB-only manifest fails before launch and an unlisted plan input cannot hide a changed RTL dependency', t => {
  const f=fixture(t);
  f.write('sources.f','tb.sv');
  assert.match(checkSimulationPreflight(f.root).failures.join('\n'),/does not contain the signed product top/);
  f.write('src/leaf.sv','module leaf; endmodule');
  f.write('sources.f','src/top.sv\nsrc/leaf.sv');
  f.plan.inputs=['tb.sv'];
  f.write('var/workflow/simulation-preflight.json',f.plan);
  const first=simulationFingerprint(f.root);
  assert.equal(first.ok,true,JSON.stringify(first));
  f.write('src/leaf.sv','module leaf; wire new_wire; endmodule');
  assert.notEqual(simulationFingerprint(f.root).inputSha256,first.inputSha256);
  f.write('src/top.sv','// module top is absent\nmodule other; endmodule');
  assert.match(checkSimulationPreflight(f.root).failures.join('\n'),/signed product module top missing/);
});

test('early checks independently reject unsigned gap, missing or wrong ROM and silent aggregate assertion', t => {
  const f = fixture(t);
  f.plan.parameters.tail_idle = 100000;
  f.write('var/workflow/simulation-preflight.json',f.plan);
  f.write('sim/rom/coeff.mem','ff');
  f.write('tb.sv','if (n!=4 || reader_overlap==0 || mismatches!=0) $fatal(1,"B4 completion or actual overlap missing");');
  const report = checkSimulationPreflight(f.root);
  assert.equal(report.profileSha256,f.stamp.profileSha256);
  assert.match(report.failures.join('\n'),/launch parameters differ/);
  assert.match(report.failures.join('\n'),/staged ROM missing or differs/);
  assert.match(report.failures.join('\n'),/compound \$fatal omits values for reader_overlap, mismatches/);
  f.plan.roms = [];
  f.write('var/workflow/simulation-preflight.json',f.plan);
  assert.match(checkSimulationPreflight(f.root).failures.join('\n'),/differs from signed inventory/);
});

test('short probe distinguishes occupied channels from two physical transfers, enforces actual parameters and samples', t => {
  const f = fixture(t);
  f.write('smoke.log',f.smoke.replace('{"tail_idle":40}','{"tail_idle":100000}').replace('"after":0','"after":1')
    .split('\n').filter(line => !line.includes('tag_parity') && !line.includes('"r0":1,"v1":1,"r1":0')).join('\n'));
  const issues = checkSimulationPreflight(f.root).failures.join('\n');
  assert.match(issues,/executed parameters differ/);
  assert.match(issues,/counter differs from actual/);
  assert.match(issues,/missing short accept\/backpressure comparisons/);
  assert.match(issues,/missing directed probe/);
});

test('native Fatal plus exit 0, nonzero tool exit, missing comparison or success all block independently', t => {
  const f = fixture(t);
  f.write('run.log',Buffer.from('\uFEFF' + f.run + '\r\nFatal: B4 completion or actual overlap missing','utf16le'));
  assert.match(checkSimulationResult(f.root).failures.join('\n'),/native diagnostic: Fatal: B4/);
  f.write('run.log',f.run.replace('B4_PASS','PASS').replace('"mismatches":0','"mismatches":1'));
  f.write('run.exit','-1073741819');
  const r = checkSimulationResult(f.root);
  assert.match(r.failures.join('\n'),/native tool exit -1073741819/);
  assert.match(r.failures.join('\n'),/mismatches: observed 1/);
  assert.match(r.failures.join('\n'),/missing native completion/);
  assert.equal(r.evidenceSha256,undefined);
  assert.deepEqual(nativeFailures('WARNING: \u0024readmemh: Unable to open ROM file alpha for reading.', '0').length,1);
  const missing = '%Warning: /mnt/c/experiment/clean-plan.hex:0: $readmem file not found';
  assert.deepEqual(nativeFailures(missing, '0'), ['native diagnostic: '+missing]);
  assert.deepEqual(nativeFailures('# puts {'+missing+'}\n%Warning-WIDTH: short input', '0'), []);
});

const buildStages = {compile:{log:'xvlog.log',exit:'xvlog.exit'},elaborate:{log:'xelab.log',exit:'xelab.exit'}};

test('one native transcript cannot bind two different simulation plans', t => {
  const f = fixture(t);
  const other = 'HARNESS_INPUTS ' + 'a'.repeat(64);
  f.write('smoke.log',other+'\n'+f.smoke);
  assert.equal(checkSimulationPreflight(f.root).ok,false);
  f.write('smoke.log',f.smoke);
  f.write('run.log',f.run+'\n# '+other);
  const rejected = checkSimulationResult(f.root);
  assert.equal(rejected.ok,false);
  assert.equal(rejected.evidenceSha256,undefined);
  f.write('run.log',f.run);
  assert.equal(checkSimulationResult(f.root).ok,true);
});
const implicit = "WARNING: [VRFC 10-2938] 'w_work_selected' is already implicitly declared on line 452 [rtl/phy_feedback_chain.sv:915]";
const ordinary = "WARNING: [VRFC 10-3380] identifier 'w_y_open' is used before its declaration [rtl/phy_feedback_chain.sv:554]";

test('XSim build reports locate implicit nets before a long run and bind completed evidence', t => {
  const f = fixture(t, buildStages);
  f.write('xvlog.log', ordinary); f.write('xvlog.exit','0');
  f.write('xelab.log','Built simulation snapshot b4'); f.write('xelab.exit','0');
  assert.equal(checkSimulationPreflight(f.root).ok,true);
  const baseline = checkSimulationResult(f.root);
  assert.equal(baseline.ok,true);
  f.write('xvlog.log','INFO: retry\n' + ordinary);
  assert.notEqual(checkSimulationResult(f.root).evidenceSha256,baseline.evidenceSha256);
  for (const stage of ['compile','elaborate']) {
    const name = buildStages[stage].log;
    f.write(name,Buffer.from('\uFEFF'+[ordinary,implicit,implicit].join('\r\n'),'utf16le'));
    const report = checkSimulationPreflight(f.root);
    assert.equal(report.ok,false);
    assert.equal(report.failures.filter(s=>s.includes('10-2938')).length,1);
    assert.ok(report.failures.some(s=>s.includes(stage) && s.includes(implicit)));
    assert.equal(checkSimulationResult(f.root).evidenceSha256,undefined);
    f.write(name,'INFO: completed');
  }
  assert.deepEqual(nativeFailures('puts {'+implicit+'}\n# '+implicit+'\n# puts {%Fatal: sample}\n'+ordinary,'0'),[]);
  f.write('xelab.exit','1');
  assert.match(checkSimulationPreflight(f.root).failures.join('\n'),/elaborate.*native tool exit 1/);
  fs.unlinkSync(path.join(f.root,'xvlog.log'));
  assert.match(checkSimulationPreflight(f.root).failures.join('\n'),/compile.*xvlog.log/);
});

test('a timestamped native %Fatal blocks short and final runs even with a success marker and exit zero', t => {
  const f=fixture(t);
  const fatal='[1331731000000] %Fatal: tb_top_b4.sv:456: Assertion failed in tb_top_b4: active context overlap=0';
  f.write('smoke.log',f.smoke+'\n'+fatal);
  assert.ok(checkSimulationPreflight(f.root).failures.includes('native diagnostic: '+fatal));
  f.write('smoke.log',f.smoke); f.write('run.log',f.run+'\n%Fatal: assertion');
  assert.ok(checkSimulationResult(f.root).failures.includes('native diagnostic: %Fatal: assertion'));
  assert.deepEqual(nativeFailures('INFO: disabled %Fatal checks\n# puts "%Fatal: sample"\n%Warning-WIDTH: short input','0'),[]);
});

if (process.env.HARNESS_WIFI_W_HANDOFF_PROJECT) {
  test('native 207, single-declaration and d18 XSim reports diagnose only the remaining implicit declarations', t => {
    const project=process.env.HARNESS_WIFI_W_HANDOFF_PROJECT;
    const single=path.join(project,'var/workflow/p6/rebuild-split/w-handoff/207-selected-declaration-only');
    const causal=JSON.parse(fs.readFileSync(path.join(single,'result.json'),'utf8'));
    const fixtureRoot=fixture(t,buildStages);
    for (const [dir,symbols] of [
      [path.dirname(path.join(project,causal.baseline.path)),['r_soft_handle','w_work_selected']],
      [single,['r_soft_handle']],
      [path.dirname(path.join(project,causal.fixed.path)),[]],
    ]) {
      for(const [stage,field] of Object.entries(buildStages)) {
        fixtureRoot.write(field.log,fs.readFileSync(path.join(dir,stage+'.log')));
        fixtureRoot.write(field.exit,fs.readFileSync(path.join(dir,stage+'.exit')));
      }
      const cli=require('node:child_process').spawnSync(process.execPath,
        [path.resolve(__dirname,'../hdl-simulation-preflight.cjs'),'--project-root',fixtureRoot.root],{encoding:'utf8',windowsHide:true});
      assert.equal(cli.status,symbols.length ? 1 : 0,cli.stderr || cli.stdout);
      const report=JSON.parse(cli.stdout);
      assert.equal(report.ok,!symbols.length,JSON.stringify(report));
      assert.equal(report.failures.length,symbols.length,JSON.stringify(report));
      for(const symbol of symbols) assert.ok(report.failures.some(s=>s.includes('10-2938') && s.includes("'"+symbol+"'") && /phy_feedback_chain\.sv:\d+\]/.test(s)));
    }
  });
}

function autoHostRun(f, files, options = []) {
  const {spawnSync} = require('node:child_process');
  const report = path.join(f.root,'job','comparison.json');
  const proc = spawnSync(process.execPath,[...options,path.resolve(__dirname,'../hdl-host-autogen.cjs'),
    '--exec-sim','--iverilog','iverilog','--vvp','vvp','--module','adder','--top','tb_adder','--sources',files],
    {cwd:f.root,encoding:'utf8',timeout:20000,windowsHide:true,env:{...process.env,HARNESS_WORKFLOW_EVIDENCE:report}});
  assert.ok([0,1].includes(proc.status),proc.error?.message || proc.stderr);
  const data = JSON.parse(fs.readFileSync(report,'utf8'));
  assert.equal(proc.status === 0,data.status === 'PASS',JSON.stringify(data));
  return data;
}

test('auto-host requires real counts and fresh checker evidence, rejects failed checker even with passing simulation', t => {
  const f = fixture(t);
  const result = '02_sim/check_results/adder.json';
  const fresh = {module:'adder',status:'PASS',compared_points:3,mismatches:0};
  // Substitute only the external EDA processes; exercise the actual --exec-sim CLI and files.
  f.write('tools.cjs',[
    "const fs=require('node:fs'),cp=require('node:child_process');",
    "const run=JSON.parse(fs.readFileSync('mock.json','utf8'));",
    "cp.spawnSync=(tool,args)=>{",
    "  if (tool==='iverilog') return {status:run.compileExit||0,stderr:'',stdout:''};",
    "  if (tool==='vvp') return {status:0,stdout:run.log||'',stderr:''};",
    "  if (run.receipt) fs.writeFileSync('02_sim/check_results/adder.json',JSON.stringify(run.receipt));",
    "  return {status:run.checkExit||0,stdout:'',stderr:''};",
    "};",
  ].join('\n'));
  const run = cfg => {
    f.write('mock.json',cfg);
    return autoHostRun(f,'tb.sv',['--require',path.join(f.root,'tools.cjs')]);
  };
  assert.equal(run({log:'RESULT: PASS'}).status,'FAIL');
  assert.equal(run({log:'RESULT: PASS'}).compared_points,0);
  assert.equal(run({log:'8 vectors checked, 0 errors, RESULT: PASS'}).compared_points,8);
  assert.equal(run({log:'8 vectors checked, 1 mismatches, RESULT: PASS'}).status,'FAIL');
  f.write('02_sim/check_adder.py','pass');
  f.write(result,fresh);
  assert.match(run({log:'compared_points=8 RESULT: PASS'}).first_fail_at,/no fresh comparison/);
  assert.match(run({log:'compared_points=8 RESULT: PASS',checkExit:1}).first_fail_at,/checker: native tool exit 1/);
  assert.match(run({log:'Fatal: overlap missing',receipt:fresh}).first_fail_at,/native diagnostic/);
  assert.match(run({log:'WARNING: $readmemh: Unable to open a.hex for reading.',receipt:fresh}).first_fail_at,/native diagnostic/);
  assert.equal(run({log:'actual data',receipt:fresh}).status,'PASS');
  assert.equal(run({log:'actual data',receipt:{...fresh,mismatches:4}}).status,'FAIL');
  assert.equal(run({compileExit:1,receipt:fresh}).status,'FAIL');
});

// Optional full archive replay. Default CI uses the portable observations above.
// Set HARNESS_WIFI_AUDIT_PROJECT to the p1b-burst-01/project checkout for raw native evidence.
if (process.env.HARNESS_WIFI_AUDIT_PROJECT) {
  test('actual rx_clip_mux: even and odd tags must give equal lane-1 service', t => {
    const f = fixture(t);
    const project = process.env.HARNESS_WIFI_AUDIT_PROJECT;
    const archived = fs.readFileSync(path.join(project,'01_src/00_hdl/top/phy_clip_controller.sv'),'utf8');
    assert.match(archived,/P_WIDTH\(48\)\)\s+u_retire\s*\([^;]+\.o_word\(\{o_retire_data,o_retire_tag\}\)/s);
    f.write('mux.sv',fs.readFileSync(path.join(project,'01_src/00_hdl/rx_clip_cancel/rx_clip_streams.sv')));
    f.write('retire_probe.sv',fs.readFileSync(path.join(__dirname,'fixtures/hdl-retire-tag-probe.sv')));
    Object.assign(f.profile.simulation,{parameters:{},roms:[],probes:['tag_parity'],metrics:[{name:'even_accepts',min:4,kind:'count'}]});
    Object.assign(f.profile.simulation,{topSource:'mux.sv',dutTop:'rx_clip_mux'});
    f.write('sources.f','mux.sv');
    Object.assign(f.plan,{parameters:{},roms:[],inputs:['mux.sv','retire_probe.sv','compile.args'],testbench:'retire_probe.sv'});
    f.write('06_doc/simulation-profile.json',f.profile);
    f.write('var/workflow/simulation-preflight.json',f.plan);
    for (const fixed of [false,true]) {
      const compileArgs = ['-g2012','-s','retire_probe','-P','retire_probe.WITH_LAST=' + Number(fixed),
        '-o','probe.vvp','retire_probe.sv','mux.sv'];
      f.write('compile.args',JSON.stringify(compileArgs));
      const stamp = simulationFingerprint(f.root);
      assert.equal(stamp.ok,true,JSON.stringify(stamp));
      const spawn = (bin,args) => require('node:child_process').spawnSync(bin,args,{encoding:'utf8',cwd:f.root,timeout:20000,windowsHide:true});
      const compile = spawn('iverilog',compileArgs);
      assert.equal(compile.status,0,compile.stderr || String(compile.error));
      const run = spawn('vvp',['probe.vvp','+stamp='+stamp.inputSha256]);
      assert.match(run.stdout,fixed ? /LANE1 even=4 odd=4/ : /LANE1 even=0 odd=4/);
      f.write('smoke.log',run.stdout + run.stderr);
      f.write('smoke.exit',String(run.status));
      const evidence = checkSimulationPreflight(f.root);
      assert.equal(evidence.ok,fixed,JSON.stringify(evidence));
      if (!fixed) assert.match(evidence.failures.join('\n'),/tag parity controls retirement/);
    }
  });
  test('native Icarus and auto-host obtain the positive count from a working scoreboard', t => {
    const f = fixture(t);
    f.write('adder.sv',[
      'module adder(input wire [3:0] a, output wire [3:0] b); assign b=a+1; endmodule',
      'module tb_adder; reg [3:0] a; wire [3:0] b; adder add(a,b); integer i,n=0;',
      'initial begin for(i=0;i<8;i++) begin a=i; #1; if (b!=i+1) $fatal(1,"sum"); n++; end',
      '$display("compared_points=%0d 0 mismatches RESULT: PASS",n); $finish; end endmodule',
    ].join('\n'));
    const evidence = autoHostRun(f,'adder.sv');
    assert.equal(evidence.compared_points,8);
    assert.equal(evidence.status,'PASS',JSON.stringify(evidence));
  });
  test('two frozen RTL readers under backpressure: archived counter fails, handshake monitor passes', t => {
    const project = process.env.HARNESS_WIFI_AUDIT_PROJECT;
    const f = fixture(t);
    const sources = ['01_src/00_hdl/top/phy_rebuild_pair_reader.sv','01_src/00_hdl/00_com/rx_clip_stats_prefetch.sv'];
    for (const name of sources) f.write(name,fs.readFileSync(path.join(project,name)));
    f.write('reader_probe.sv',fs.readFileSync(path.join(__dirname,'fixtures/hdl-sim-reader-probe.sv')));
    const archivedTb = fs.readFileSync(path.join(project,'var/workflow/p5/xsim-b4-gap/tb_top_b4.sv'),'utf8');
    const chain = fs.readFileSync(path.join(project,'01_src/00_hdl/top/phy_feedback_chain.sv'),'utf8');
    assert.match(archivedTb,/r_re_state==2'b11\) reader_overlap<=reader_overlap\+1/);
    assert.match(chain,/r_re_state = ~w_pair_publish_ready/);
    Object.assign(f.profile.simulation,{parameters:{},roms:[],probes:[],metrics:[f.profile.simulation.metrics[0]]});
    Object.assign(f.profile.simulation,{topSource:sources[0],dutTop:'phy_rebuild_pair_reader'});
    f.write('sources.f',sources.join('\n'));
    Object.assign(f.plan,{parameters:{},roms:[],inputs:['reader_probe.sv',...sources],testbench:'reader_probe.sv'});
    f.write('06_doc/simulation-profile.json',f.profile);
    f.write('var/workflow/simulation-preflight.json',f.plan);
    const stamp = simulationFingerprint(f.root);
    assert.equal(stamp.ok,true,JSON.stringify(stamp));
    const spawn = (tool,args) => require('node:child_process').spawnSync(tool,args,
      {cwd:f.root,encoding:'utf8',timeout:20000,windowsHide:true});
    const compile = spawn('iverilog',['-g2012','-s','reader_probe','-o','probe.vvp','reader_probe.sv',...sources]);
    assert.equal(compile.status,0,compile.stderr || String(compile.error));
    for (const occupancy of [true,false]) {
      const run = spawn('vvp',['probe.vvp','+stamp='+stamp.inputSha256,...(occupancy ? ['+occupancy'] : [])]);
      assert.equal(run.status,0,run.stderr || String(run.error));
      f.write('smoke.log',run.stdout + run.stderr);
      f.write('smoke.exit',String(run.status));
      const evidence = checkSimulationPreflight(f.root);
      assert.equal(evidence.ok,!occupancy,JSON.stringify(evidence));
      if (occupancy) assert.match(evidence.failures.join('\n'),/counter differs from actual valid\/ready transfers/);
    }
  });
  test('frozen experiment: original TB and zero-exit native failure; 25 ROMs staged vs missing', t => {
    const project = process.env.HARNESS_WIFI_AUDIT_PROJECT;
    const dir = 'var/workflow/p5/xsim-b4-gap';
    const read = file => fs.readFileSync(path.join(project,dir,file));
    const sources = compiledInputs(project,{sourceManifest:dir+'/sources.f',topSource:'01_src/00_hdl/top/top.sv',dutTop:'top'},'02_sim/top/tb_top_b4.sv');
    assert.ok(sources.length >= 174 && sources.includes('01_src/00_hdl/top/phy_feedback_chain.sv'));
    const compileExit = decode(fs.readFileSync(path.join(project,'02_sim/top/compile.exit')));
    assert.deepEqual(nativeFailures('',compileExit),['native tool exit -1073741819']);
    const log = decode(read('xsim-host.log'));
    const diagnostics = silentMetricAssertions(decode(read('tb_top_b4.sv')),['rebuild_overlap','reader_overlap']);
    assert.match(diagnostics.join('\n'),/rebuild_overlap, reader_overlap: B4 completion or actual overlap missing/);
    assert.equal((log.match(/^B4_FRAME\s/gm) || []).length,4);
    assert.deepEqual(nativeFailures(log,decode(read('xsim.exit'))),['native diagnostic: Fatal: B4 completion or actual overlap missing']);
    const receipt = JSON.parse(decode(fs.readFileSync(path.join(project,'var/workflow/p5/b4-gap-run-receipt.json'))));
    assert.equal(receipt.total_bits,31344);
    const roms = Object.keys(receipt.rom_hashes).map(source => ({source,staged:source}));
    assert.equal(roms.length,25);
    const errors = [];
    checkRoms(project,dir,roms,[],errors);
    assert.deepEqual(errors,[]);
    const f = fixture(t);
    for (const {source} of roms) f.write(source,fs.readFileSync(path.join(project,source)));
    checkRoms(f.root,'sim',roms,[],errors);
    assert.equal(errors.filter(s => s.includes('staged ROM missing')).length,25);
  });
}
