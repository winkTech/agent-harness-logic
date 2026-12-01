// Small real two-adder pipeline used by the offline dispatch benchmark. Replay
// the frozen native tool outputs only for the exact compiled RTL, TB and XDC.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {simulationFingerprint} = require('../../hdl-simulation-preflight.cjs');
const sha = x => createHash('sha256').update(x).digest('hex');
const part = 'xc7a100tcsg324-2';
const top = '01_src/00_hdl/bench_top.sv', tb = '02_sim/tb_bench.sv';
const sources = ['01_src/00_hdl/m1/m1.sv','01_src/00_hdl/m2/m2.sv',top];
const manifest = '01_src/bench.f';
const inputs = [...sources, tb, '03_xdc/top.xdc',manifest];
const captureFile = path.join(__dirname,'hdl-benchmark-capture.json');
const topCode = `module bench_top(input logic i_clk,input logic i_rst,input logic [15:0] i_x,output logic [15:0] o_y);
  wire [15:0] mid;
  m1 u_a(.i_clk(i_clk),.i_rst(i_rst),.i_x(i_x),.o_y(mid));
  m2 u_b(.i_clk(i_clk),.i_rst(i_rst),.i_x(mid),.o_y(o_y));
endmodule
`;
const tbCode = `module tb_bench;
  logic clk=0,rst=1;
  logic [15:0] x=0,y;
  integer checked=0;
  string digest;
  always #5 clk=~clk;
  bench_top dut(.i_clk(clk),.i_rst(rst),.i_x(x),.o_y(y));
  initial begin
    if (!$value$plusargs("digest=%s",digest)) $fatal(1,"missing input digest");
    $display("HARNESS_INPUTS %s",digest);
    $display("HARNESS_PROFILE {\\"frames\\":32}");
    repeat(2) @(negedge clk);
    rst=0;
    for (int i=0;i<35;i++) begin
      x=i;
      @(negedge clk);
      if (i>=3) begin
        if (y !== i-1) $fatal(1,"input=%d got=%d expected=%d", i-3,y,i-1);
        $display("SAMPLE %0d %0d",i-3,y);
        checked++;
        if ($test$plusargs("smoke")) begin
          $display("HARNESS_DIAGNOSTIC {\\"compared\\":%0d}",checked);
          $display("HARNESS_SMOKE_PASS");
          $finish;
        end
      end
    end
    for (int k=0;k<4;k++) begin
      case(k)
        0: x=0;
        1: x=47;
        2: x=16'hfffe;
        3: x=16'hffff;
      endcase
      repeat(4) @(negedge clk);
      $display("MODULE_SAMPLE m1 %0d %0d",x,dut.mid);
      $display("MODULE_SAMPLE m2 %0d %0d",dut.mid,y);
    end
    $display("HARNESS_METRICS {\\"compared\\":%0d}",checked);
    $display("BENCH_PASS");
    $finish;
  end
endmodule
`;
function write(root, name, value) {
  const file = path.join(root,name);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,typeof value === 'string' ? value : JSON.stringify(value));
}
function prepare(root) {
  write(root,top,topCode);
  write(root,tb,tbCode);
  write(root,manifest,sources.join('\n')+'\n');
  write(root,'06_doc/simulation-profile.json',{simulation:{dutTop:'bench_top',topSource:top,sourceManifest:manifest,parameters:{frames:32},roms:[],
    metrics:[{name:'compared',kind:'count',min:32}],successMarker:'BENCH_PASS'}});
  write(root,'var/workflow/simulation-preflight.json',{inputs,testbench:tb,workDir:'02_sim',roms:[],
    parameters:{frames:32},smoke:{log:'02_sim/smoke.log',exit:'02_sim/smoke.exit'},run:{log:'02_sim/chain.log',exit:'02_sim/chain.exit'}});
  write(root,'var/workflow/system-regression.json',{cases:{full:tb}});
}
function verifiedCapture(root) {
  const captured = JSON.parse(fs.readFileSync(captureFile));
  for (const name of inputs) assert.equal(sha(fs.readFileSync(path.join(root,name))),captured.inputs[name],name+' differs from native capture');
  assert.equal(simulationFingerprint(root).inputSha256,captured.inputSha256);
  return captured;
}
function install(root) {
  prepare(root);
  const captured = verifiedCapture(root);
  write(root,'02_sim/top.scope',captured.scopes);
  write(root,'02_sim/smoke.log',captured.smoke);
  write(root,'02_sim/chain.log',captured.run);
  write(root,'02_sim/smoke.exit',String(captured.smokeExit));
  write(root,'02_sim/chain.exit',String(captured.runExit));
  write(root,'02_sim/observed.json',samples(captured.run));
  const clock = /^i_clk\s+\{[^}]+\}\s+([\d.]+)/m.exec(captured.reports['synth_timing_summary.rpt']);
  assert.ok(clock,'missing i_clk in captured timing summary');
  write(root,'02_sim/clock-probe.json',{period:Number(clock[1])});
  const expected = JSON.stringify(Array.from({length:32},(_,i)=>i+2));
  write(root,'07_mat/expected.json',expected);
  write(root,'06_doc/hdl-design-profile.json',{workload:{rateUnit:'samples/cycle',peakRate:1,
    sustainedRate:{value:1,window:'32 consecutive input cycles'},maxBurst:{count:32,unit:'samples'},
    latency:{startEvent:'bench_top input sampled',endEvent:'bench_top sum produced'}},checks:[
    {id:'scope',kind:'scope',file:'06_doc/architecture.yaml',assertions:[{contains:'modules: [m1, m2]'}]},
    {id:'clock',kind:'probe',file:'02_sim/clock-probe.json',assertions:[{path:['period'],equals:10}]},
    {id:'sum',kind:'vector',bits:16,actual:{file:'02_sim/observed.json',path:[]},reference:{file:'07_mat/expected.json',path:[],sha256:sha(expected)}},
    {id:'throughput',kind:'service',file:'02_sim/observed.json',assertions:[{path:['length'],equals:32}]},
    {id:'elab',kind:'instance',file:'02_sim/top.scope',sources,instances:{'tb_bench.dut.u_a':'m1','tb_bench.dut.u_b':'m2'}},
    {id:'connection',kind:'port',file:top,owner:'bench_top',instance:'u_b',port:'i_x',expression:'mid'}],
    notApplicable:{oracle:'Two fixed integer adders have no blind receiver or side information.',slices:'This design is synthesized as one OOC top.',
      fieldSources:'The fixed-width adder chain has no packet fields or generated metadata.'}});
}
function samples(log) {
  return [...log.matchAll(/^SAMPLE (\d+) (\d+)$/gm)].map((m,i)=>{
    assert.equal(Number(m[1]),i); assert.equal(Number(m[2]),i+2); return Number(m[2]);
  });
}
function runRegression(root, out, mods) {
  verifiedCapture(root);
  const native = fs.readFileSync(path.join(root,'02_sim/chain.log'),'utf8');
  const values = samples(native);
  assert.equal(values.length,32);
  const cases = {full:{status:'PASS',compared_points:values.length}};
  for (const [,mod,rawIn,rawOut] of native.matchAll(/^MODULE_SAMPLE (\w+) (\d+) (\d+)$/gm)) {
    const value = Number(rawIn);
    assert.ok(mods.includes(mod));
    assert.equal(Number(rawOut),(value + 1) & 0xffff);
    const bin = value === 0 || value === 65535 ? 'boundary' : 'normal';
    const item = cases[mod+'/'+bin] ??= {status:'PASS',compared_points:0,log:'02_sim/chain.log'};
    item.compared_points++;
  }
  for (const mod of mods) for (const bin of ['normal','boundary']) assert.ok(cases[mod+'/'+bin]?.compared_points);
  const p5 = process.env.HARNESS_P5_DIGEST;
  const log = 'P5_EVIDENCE '+p5+'\nSYSTEM_COVERAGE full '+values.length+'\n';
  const logPath = '02_sim/full-coverage.log';
  write(root,logPath,log);
  fs.writeFileSync(out,JSON.stringify({status:'PASS',modules:mods,compared_points:values.length,mismatches:0,
    cases,integration_sha256:p5,registry_sha256:process.env.HARNESS_REGISTRY_DIGEST,
    system_runs:{full:{hits:values.length,log:logPath,sha256:sha(log),exitCode:0}}}));
}
function replayPhysical(out) {
  const captured = verifiedCapture(process.cwd());
  for (const [name,bytes] of Object.entries(captured.reports)) write(path.dirname(out),'rpt/'+name,bytes);
  fs.writeFileSync(out,JSON.stringify({...captured.summary,report_dir:'rpt'}));
}
module.exports={install,prepare,runRegression,replayPhysical,inputs,part};
