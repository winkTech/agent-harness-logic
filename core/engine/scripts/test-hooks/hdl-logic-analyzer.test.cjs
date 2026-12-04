'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {analyzeFile} = require('../hdl-lint/logic-analyzer.cjs');
const {spawnSync} = require('node:child_process');
const {prepareModule} = require('./fixtures/hdl-p3-contract.cjs');

test('wide arithmetic requires physical evidence even with one operator; small products remain eligible',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-width-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=path.join(dir,'rot.sv');
  const measure=(a,b,opts={})=>{
    fs.writeFileSync(f,`module rot(input logic clk,input logic signed [${a-1}:0] ci,cq,input logic signed [${b-1}:0] wi,wq,output logic signed [${a+b}:0] q); always_ff @(posedge clk) q<=ci*wi-cq*wq; endmodule`);
    return analyzeFile(f,opts);
  };
  assert.equal(measure(4,4).violations.length,0);
  assert.match(measure(56,26).violations.map(v=>v.detail).join(' '),/56\s*[x×]\s*26/);
  assert.match(measure(128,128).violations.map(v=>v.detail).join(' '),/128\s*[x×]\s*128/);
});

test('hierarchical timing follows individual port connections through nested instances and stops at clocked outputs', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-hierarchy-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const top=path.join(root,'top.sv'), child=path.join(root,'stage.v'), wrapper=path.join(root,'cell.sv');
  const stages=Array.from({length:12},(_,i)=>
    'wire [31:0] s'+(i+1)+'; wrapper w'+i+'(s'+i+',b,c,s'+(i+1)+');');
  fs.writeFileSync(top,'module top(input [31:0] a,b,input c,output [31:0] z); wire [31:0] s0=a;\n'+
    stages.join('\n')+'\nassign z=s12; endmodule');
  fs.writeFileSync(wrapper,'module wrapper(input [31:0] x,b,input c,output [31:0] y); stage #(.W(32)) u(.y(y),.c,.b(b),.x(x)); endmodule');
  const writeBody=body=>fs.writeFileSync(child,'module stage(x,b,c,y); parameter W=32; input [W-1:0] x,b; input c; output reg [W-1:0] y; '+body+' endmodule');
  const inspect=()=>analyzeFile(top,{periodNs:3.125,packageFiles:[top,child,wrapper]});
  for (const body of ['assign y=(x+b)^(x>>3);','always @(*) y=(x+b)^(x>>3);']) {
    writeBody(body);
    assert.equal(inspect().metrics.maxLogicLevel,36,body);
  }
  for (const op of ['<=','=']) {
    writeBody('always @(posedge c) y '+op+' (x+b)^(x>>3);');
    assert.equal(inspect().metrics.maxLogicLevel,3,op);
    assert.deepEqual(inspect().violations,[]);
  }
  writeBody('assign y=b+1;');
  assert.equal(inspect().metrics.maxLogicLevel,1,'disconnected x does not accumulate a path through b');
  fs.unlinkSync(child);
  assert.ok(inspect().violations.some(v=>v.type==='未解析的实例路径' && v.detail.includes('stage')));
});

test('Codex post-edit and the P4 CLI use the same current P3 budget and track included RTL headers', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-post-edit-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file='rtl/dut.sv', header='rtl/math.svh', unrelated='rtl/unused.svh';
  fs.mkdirSync(path.join(root,'rtl'));
  fs.mkdirSync(path.join(root,'02_sim/check_results'),{recursive:true});
  const write=(rel,data)=>fs.writeFileSync(path.join(root,rel),data);
  write(file,'module dut(input logic c,input [15:0] a,b,output logic [31:0] y);\n'+String.fromCharCode(96)+'include "math.svh"\nendmodule');
  write(header,'always_ff @(posedge c) y<=a*b;');
  write(unrelated,'// independent header');
  function receipt(periodNs, extra={}) {
    prepareModule(root,'dut',{leafTiming:{dut:{required:false,reason:'signed clock',inputs:[file,header],periodNs,...extra}}});
    write('02_sim/check_results/dut.json',JSON.stringify({status:'PASS',compared_points:1}));
  }
  const env={...process.env,HARNESS_NO_PERSIST:'1',HARNESS_STATE_DIR:path.join(root,'var')};
  function notify(edited) {
    const event={cwd:root,tool_name:'apply_patch',hook_event_name:'PostToolUse',tool_response:{exit_code:0},
      tool_input:{command:['*** Begin Patch','*** Update File: '+edited,'@@','+// updated','*** End Patch'].join('\n')}};
    const p=spawnSync(process.execPath,[require.resolve('../../../../hosts/codex/patch-hook.cjs'),'verify'],
      {cwd:root,env,input:JSON.stringify(event),encoding:'utf8'});
    assert.equal(p.status,0,p.stderr);
    return p.stdout;
  }
  function gate(expected,reason) {
    const p=spawnSync(process.execPath,[require.resolve('../hdl-evidence-gate.cjs'),'--project-root',root,'--modules','dut'],{env,encoding:'utf8'});
    assert.equal(p.status,expected,p.stdout+p.stderr);
    if (reason) assert.match(p.stdout,reason);
  }
  function lint(input, status, pattern) {
    const p=spawnSync(process.execPath,[require.resolve('../hdl-lint/logic-analyzer.cjs'),path.join(root,input)],
      {cwd:os.tmpdir(),env,encoding:'utf8'});
    assert.equal(p.status,status,p.stdout+p.stderr);
    assert.match(p.stdout+p.stderr,pattern);
  }
  receipt(100);
  lint(file,0,/P3.*100 ns/);
  lint(header,0,/\/ 200\b/);
  assert.equal(notify(header),''); gate(0);
  receipt(100,{additionalClocks:{fast:2}});
  lint(file,2,/16×16.*超过 4/);
  assert.match(notify(header),/16×16.*超过 4/);
  gate(1);
  receipt(100,{maxLogicLevels:7,maxFanout:24});
  lint(file,2,/16×16.*超过 7/);
  lint(file,2,/\/ 24\b/);
  gate(1);
  receipt(100,{maxLogicLevels:'unknown'});
  lint(file,2,/maxLogicLevels/);
  gate(1);
  receipt(2);
  for (const edited of [file,header]) assert.match(notify(edited),/16×16.*超过 4/);
  gate(1);
  assert.equal(notify(unrelated),'');
  // Stale plans cannot silence a warning by relaxing the clock after P3 preparation.
  write('var/workflow/p3-plan.json',JSON.stringify({leafTiming:{dut:{inputs:[file,header],periodNs:100}}}));
  assert.match(notify(header),/16×16.*超过 8/);
  lint(file,2,/16×16.*超过 8/);
  lint('rtl/missing.sv',2,/missing.sv/);

  // Exercise the actual CLI, post-edit hook and P4 exemption with the same plan.
  write(file,'module dut(input clk,en,input [1023:0] a,output logic [1023:0] q);\n'+
    String.fromCharCode(96)+'include "math.svh"\nendmodule');
  for (const [body,high] of [['if(en) q<=a;',true],['q<=en?a:q;',true],['q<=a;',false]]) {
    write(header,'always_ff @(posedge clk) '+body);
    receipt(5,{maxFanout:64});
    lint(file,high?2:0,high?/1024 \/ 64/:/1 \/ 64/);
    if (high) assert.match(notify(header),/en.*1024.*64.*OOC/);
    else assert.equal(notify(header),'');
    gate(high?1:0);
  }
  write(file,'module dut(input clk,en,input [1023:0] a,output logic [31:0][31:0] q);\n'+
    String.fromCharCode(96)+'include "math.svh"\nendmodule');
  write(header,'always_ff @(posedge clk) if(en) q<=a;');
  receipt(5,{maxFanout:64});
  assert.match(notify(header),/1024.*64.*OOC/);
  gate(1,/1024.*64.*OOC/);
  write(header,'always_ff @(posedge clk) if(en) q[1:0]<=a[63:0];');
  receipt(5,{maxFanout:64});
  assert.equal(notify(header),'');
  gate(0);
  write(file,'module dut(input clk,en,input [1023:0] a,output logic [$bits(a)-1:0] q); always_ff @(posedge clk) if(en) q<=a; endmodule');
  receipt(5,{maxFanout:64});
  assert.match(notify(file),/unverified.*OOC/);
  gate(1,/unverified.*OOC/);
  const result=spawnSync(process.execPath,[require.resolve('../hdl-evidence-gate.cjs'),'--project-root',root,'--modules','dut','--allow-unverified-timing'],{env,encoding:'utf8'});
  assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout.split(/\r?\nRESULT:/)[0]).timingStatus,'unverified');
});

test('a package function with dependent local assignments preserves the multiplication chain',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-fn-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'math.sv'),'package math; function automatic logic [5:0] mix(input logic [5:0] a,b); logic [5:0] tmp; tmp=a*b; return tmp*b; endfunction endpackage');
  const f=path.join(dir,'dut.sv');
  fs.writeFileSync(f,'module dut(input clk,input [5:0] a,b,output reg [5:0] q); import math::*; always_ff @(posedge clk) q<=mix(a,b); endmodule');
  assert.equal(analyzeFile(f).metrics.multiplyChain,2);
  assert.ok(analyzeFile(f).violations.some(v=>v.type==='连续乘法链'));
});

test('timing risk follows assign/function chains to register inputs and stops at registers',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-path-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=path.join(dir,'dut.sv');
  function measure(mid,end) {
    fs.writeFileSync(f,'module dut(input clk, input [63:0] a,b, output reg [63:0] q);\n'+
      'function automatic [63:0] mul(input [63:0] v); mul=v*b; endfunction\n'+mid+
      '\nalways_ff @(posedge clk) q <= '+end+'; endmodule');
    return analyzeFile(f).metrics;
  }
  assert.equal(measure('wire [63:0] v=mul(a); wire [63:0] w=v*b;','w*b').multiplyChain,3);
  assert.equal(measure('logic [63:0] v; always_ff @(posedge clk) v<=a*b;','v*b').multiplyChain,1);
  assert.equal(measure('','a*b + b*a').multiplyChain,1);
});

test('parallel enables keep the same control depth with single statements or blocks', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hdl-depth-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'dut.sv');
  function measure(body) {
    fs.writeFileSync(file,'module dut(input logic clk, input logic [5:0] en,d, output logic [5:0] q);\n'+
      'always_ff @(posedge clk) begin\n'+body+'\nend\nendmodule\n');
    return analyzeFile(file);
  }
  for (const block of [false,true]) {
    const statements=Array.from({length:6},(_,i)=>'if (en['+i+']) '+
      (block?'begin\n':'')+'q['+i+'] <= d['+i+'];'+(block?'\nend':''));
    for (const separator of ['\n',' ']) {
      const report=measure(statements.join(separator));
      assert.equal(report.metrics.maxNesting,1);
      assert.ok(!report.violations.some(v=>v.type==='嵌套深度超标'));
    }
  }
  const deep=measure('if (en[0]) for (int j=0; j<2; j++) begin : g\n'+
    'unique case (d[0]) 1: if (d[1]) if (en[1]) q<=d; else q<=en; default: q<=0; endcase end : g');
  assert.equal(deep.metrics.maxNesting,5);
  assert.ok(deep.violations.some(v=>v.type==='嵌套深度超标'));
  const comments=measure('/* if (a) begin case */ $display("while (foo) if (end)");\n'+
    'if ((en & d) != 0) @(posedge clk) begin if (en[1]) q<=d; end else q<=en;\n'+
    'if (d[0]) q<=en; // end end if');
  assert.equal(comments.metrics.maxNesting,2);
  for (const header of ['always_comb','always @*','always @(*)']) {
    fs.writeFileSync(file,'module dut(input logic [3:0] a,b,c,d,e, output logic [3:0] q);\n'+
      header+' begin\n  if (a[0]) begin\n    q=b;\n  end else begin\n    q=a+b+c+d+e;\n  end\nend\nendmodule');
    const {metrics}=analyzeFile(file);
    assert.equal(metrics.alwaysCombCount,1,header);
    assert.equal(metrics.maxLogicLevel,4,header);
  }
});

test('ready fanout on inline ANSI ports obeys the project screening limit',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-fanout-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=path.join(dir,'arb.sv');
  fs.writeFileSync(f,'module arb(input logic ready, input logic [2:0] en, output logic [2:0] grant);\n'+
    'assign grant[0]=ready & en[0]; assign grant[1]=ready & en[1]; assign grant[2]=ready & en[2]; endmodule');
  const risks=n=>analyzeFile(f,{maxFanout:n}).violations.filter(v=>v.type==='扇出超标');
  assert.equal(risks(3).length,0);
  assert.equal(risks(2)[0]?.actual,3);
});

test('packed dimensions preserve remaining lanes across aliases, slices and unpacked indices',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-packed-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'dut.sv');
  const header='module dut #(parameter N=8)(input logic clk,en,input logic [127:0] a); '+
    'typedef logic signed [0:N-1][15:0] matrix_t; typedef matrix_t copy_t; ';
  for(const [decl,target,count] of [
    ['logic [127:0] q','q',128],
    ['logic [0:N-1][15:0] q','q',128],
    ['copy_t q','q',128],
    ['typedef enum logic [4:0] {IDLE,RUN} state_t; state_t q','q',5],
    ['matrix_t [1:0] q','q[0]',128],
    ['matrix_t q [0:3]','q[2][1]',16],
    ['matrix_t q','q[1+:4]',64],
    ['matrix_t q','q[1+:5]',80],
    ['matrix_t q','q[2][7-:4]',4],
    ['matrix_t q','q[2][0]',1],
    ['logic [$bits(a)-1:0][15:0] q','q[0]',16],
  ]){
    fs.writeFileSync(file,header+decl+'; always_ff @(posedge clk) if(en) '+target+'<=a; endmodule');
    const r=analyzeFile(file,{maxFanout:64});
    assert.equal(r.metrics.maxFanout,count,decl+' '+target);
    assert.deepEqual(r.violations.filter(v=>v.severity==='HIGH').map(v=>v.type),count>64?['扇出超标']:[]);
  }
  fs.writeFileSync(file,header+'logic [$bits(a)-1:0] q; always_ff @(posedge clk) q<=a; endmodule');
  assert.equal(analyzeFile(file).violations.some(v=>v.timingStatus==='unverified'),false);
  fs.writeFileSync(file,header+'logic [$bits(a)-1:0] q; always_ff @(posedge clk) q<=en?a:q; endmodule');
  assert.ok(analyzeFile(file).violations.some(v=>v.timingStatus==='unverified'));
  fs.writeFileSync(file,header+'matrix_t x,y; logic [255:0] q; assign q=x[2]*y[3]; endmodule');
  const product=analyzeFile(file).metrics.widestProduct;
  assert.deepEqual([product.a,product.b],[16,16]);
});

test('control fanout follows selected destination bits, alternative writes and loop lanes',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-control-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=path.join(dir,'dut.sv');
  const header='module dut #(parameter W=1024)(input clk,en,sel,input [W-1:0] a,b,mask,output logic [W-1:0] q); localparam N=W/16; ';
  for (const [body,count] of [
    ['if(en) q<=a;',1024],
    ['q<=en?a:q;',1024],
    ['if(en) begin if(sel) q[2*N-1:0]<=a; else q[2*N-1:0]<=b; end',128],
    ['if(en) begin q[0+:N]<=a; q[W-1-:N]<=b; end',128],
    ['if(en) {q[0+:N],q[W-1-:N]}<=a;',128],
    ['q<=sel ? a : (en ? b : q);',1024],
    ['q<={a[W-1:1],a[en?1:0]};',1],
    ['if(en) q[N-1:0]<=a; else q[N-1:0]<=b;',64],
    ['q[0+:N+1]<=sel ? a : (en ? b : q);',65],
    ['if(en) for(integer i=0;i<16;i++) q[i*N+:N]<=a[i*N+:N];',1024],
    ['for(integer i=0;i<16;i++) if(mask[i]) q[i*N+:N]<=a[i*N+:N];',64],
    ['if(mask[0]) q[63:0]<=a; if(mask[1]) q[127:64]<=b;',64],
    ['q<={a[W-1:N],(en?a[N-1:0]:b[N-1:0])};',64],
    ['q[0+:(1<<7)]<=en?a:b;',128],
    ['case(sel) 1:q<=a; default:q<=b; endcase',1024],
    ['q<={64{en}};',64],
    ['q<=a ^ b;',1],
    ['if(en) q[0]<=a[0];',1],
  ]) {
    fs.writeFileSync(f,header+'always_ff @(posedge clk) begin '+body+' end endmodule');
    const r=analyzeFile(f,{maxFanout:64});
    assert.equal(r.metrics.maxFanout,count,body);
    assert.equal(r.violations.some(v=>v.type==='扇出超标'),count>64,body);
  }
  fs.writeFileSync(f,header+'wire [W-1:0] d=en?a:b; always_ff @(posedge clk) q<=d; endmodule');
  assert.equal(analyzeFile(f).metrics.maxFanout,1024);

  fs.writeFileSync(f,header.replace('W=1024','W=8')+'always_ff @(posedge clk) if(en) q<=a; endmodule');
  assert.equal(analyzeFile(f).metrics.maxFanout,8);
  const top=path.join(dir,'top.sv');
  fs.writeFileSync(top,'module top(input clk,en,input [1023:0] a,output [1023:0] q); dut #(.W(1024)) u(.clk,.en,.a,.q); endmodule');
  assert.equal(analyzeFile(top).metrics.maxFanout,1024);
});

test('clock periodNs scales screening budget and flags tight single-cycle register feedback cones',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-fb-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const mul=path.join(dir,'mul12.sv');
  fs.writeFileSync(mul,'module mul12(input logic i_clk,input logic [11:0] i_a,i_b,output logic [23:0] o_p); always_ff @(posedge i_clk) o_p<=i_a*i_b; endmodule');
  assert.equal(analyzeFile(mul,{periodNs:50}).violations.length,0);
  assert.ok(analyzeFile(mul,{periodNs:3.125}).violations.some(v=>v.type==='宽乘法风险'));

  const cnt=path.join(dir,'cnt.sv');
  fs.writeFileSync(cnt,'module cnt(input logic i_clk,i_rst,output logic [15:0] o_c); logic [15:0] r_c; always_ff @(posedge i_clk) if (i_rst) r_c<=0; else r_c<=r_c+16\'d1; assign o_c=r_c; endmodule');
  assert.ok(!analyzeFile(cnt).violations.some(v=>v.type==='紧反馈环路风险'));

  const loop=path.join(dir,'loop.sv');
  fs.writeFileSync(loop,'module loop(input logic i_clk,input logic signed [31:0] i_e,i_x,output logic signed [31:0] o_w); logic signed [31:0] r_w; wire signed [63:0] p=(r_w+i_e)*i_x; always_ff @(posedge i_clk) r_w<=r_w+p[47:16]; assign o_w=r_w; endmodule');
  const report=analyzeFile(loop);
  assert.equal(report.metrics.feedbackLoop?.reg,'r_w');
  assert.ok(report.violations.some(v=>v.type==='紧反馈环路风险'));
});

test('nested parentheses preserve wide product operand widths while part-selects stay narrow, and generate-for multiplies broadcast fanout',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-paren-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=path.join(dir,'expr.sv');
  const scanExpr=rhs=>{
    fs.writeFileSync(f,`module expr(input logic [127:0] a,b,c,output logic [127:0] y); assign y=${rhs}; endmodule`);
    return analyzeFile(f);
  };
  for(const rhs of ['(a+b)*c','((a+b))*c','(a+(b))*c']){
    const r=scanExpr(rhs);
    assert.deepEqual(r.metrics.widestProduct,{a:128,b:128,score:15},rhs);
    assert.ok(r.violations.some(v=>v.type==='宽乘法风险'),rhs);
  }
  const narrow=scanExpr('(a[3:0]+b[3:0])*c[3:0]');
  assert.deepEqual(narrow.metrics.widestProduct,{a:4,b:4,score:5});
  assert.ok(!narrow.violations.some(v=>v.type==='宽乘法风险'));

  const bcast=path.join(dir,'bcast.sv');
  fs.writeFileSync(bcast,'module bcast(input logic i_clk,i_en,input logic [1023:0] d,output logic [1023:0] q); for (genvar i=0; i<1024; i++) begin : G always_ff @(posedge i_clk) if (i_en) q[i]<=d[i]; end endmodule');
  const bReport=analyzeFile(bcast);
  assert.equal(bReport.metrics.maxFanout,1024);
  assert.ok(bReport.violations.some(v=>v.type==='扇出超标'));

  for (const expr of ['1 << 10','32 * 32']) {
    fs.writeFileSync(bcast,`module bcast(input logic i_clk,i_en,input logic [1023:0] d,output logic [1023:0] q); localparam int LANES = ${expr}; for (genvar i=0; i<LANES; i++) begin : G always_ff @(posedge i_clk) if (i_en) q[i]<=d[i]; end endmodule`);
    const rep=analyzeFile(bcast);
    assert.equal(rep.metrics.maxFanout,1024,expr);
    assert.ok(rep.violations.some(v=>v.type==='扇出超标'),expr);
  }

  for (const rhs of ["W'(a)*b",'a * -b','a * ~b']) {
    fs.writeFileSync(f,`module expr#(parameter int W=128)(input logic [127:0] a,b,output logic [127:0] y); assign y=${rhs}; endmodule`);
    const rep=analyzeFile(f);
    assert.deepEqual(rep.metrics.widestProduct,{a:128,b:128,score:15},rhs);
    assert.ok(rep.violations.some(v=>v.type==='宽乘法风险'),rhs);
  }

  fs.writeFileSync(f,"module expr(input logic [127:0] a,b,output logic [127:0] y); assign y=UNKNOWN_W'(a)*b; endmodule");
  assert.ok(analyzeFile(f).violations.some(v=>v.type==='未解析的乘法位宽'));

  fs.writeFileSync(bcast,'module bcast(input logic i_clk,i_en,input logic [7:0] d,output logic [7:0] q); for (genvar i=0; i<BAD_N; i++) begin : G always_ff @(posedge i_clk) if (i_en) q[i]<=d[i]; end endmodule');
  assert.ok(analyzeFile(bcast).violations.some(v=>v.type==='未解析的循环边界'));

  // Blind audit R3: unpacked vector arrays keep element width, bit-select still narrows, `{1024{e}}` multiplies fanout, `` `include `` expands
  fs.writeFileSync(f,'module uarr(input logic [127:0] a,b,output logic [127:0] y); logic [127:0] arr [0:1]; assign arr[0]=a; assign arr[1]=b; assign y=arr[0]*arr[1]; endmodule');
  const uRep=analyzeFile(f);
  assert.deepEqual(uRep.metrics.widestProduct,{a:128,b:128,score:15});
  assert.ok(uRep.violations.some(v=>v.type==='宽乘法风险'));

  fs.writeFileSync(f,'module uarr_bit(input logic [127:0] a,b,output logic [7:0] y); logic [127:0] arr [0:1]; assign arr[0]=a; assign arr[1]=b; assign y=arr[0][3:0]*arr[1][3:0]; endmodule');
  assert.deepEqual(analyzeFile(f).metrics.widestProduct,{a:4,b:4,score:5});

  fs.writeFileSync(bcast,'module repl_bcast(input logic c,e,input logic [1023:0] d,output logic [1023:0] q); always_ff @(posedge c) q <= {1024{e}} & d; endmodule');
  assert.equal(analyzeFile(bcast,{maxFanout:64}).metrics.maxFanout,1024);

  fs.writeFileSync(path.join(dir,'wide_inc.svh'),'always_ff @(posedge c) y <= a * b;\n');
  fs.writeFileSync(f,'module inc_top(input logic c,input logic [127:0] a,b,output logic [127:0] y);\n`include "wide_inc.svh"\nendmodule\n');
  assert.deepEqual(analyzeFile(f).metrics.widestProduct,{a:128,b:128,score:15});
});

test('hierarchical timing propagates widestProduct, parameter overrides, and cross-module tight feedback to top analysis, PostToolUse, and P4', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-hier-mul-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'01_src/00_hdl/top_ov'),{recursive:true});
  fs.mkdirSync(path.join(root,'02_sim/check_results'),{recursive:true});

  // 1. Parameterized child defaults to safe W=4, overridden to W=128 at instantiation
  const subP=path.join(root,'01_src/00_hdl/top_ov/sub_p.sv');
  const topOv=path.join(root,'01_src/00_hdl/top_ov/top_ov.sv');
  fs.writeFileSync(subP,'module sub_p #(parameter int W=4) (input logic [W-1:0] a,b,output logic [W-1:0] y); assign y=a*b; endmodule\n');
  fs.writeFileSync(topOv,'module top_ov(input logic c,input logic [127:0] a,b,output logic [127:0] q); wire [127:0] w; sub_p #(.W(128)) u0(.a(a),.b(b),.y(w)); always_ff @(posedge c) q<=w; endmodule\n');
  assert.deepEqual(analyzeFile(subP).violations,[]);
  const topRep=analyzeFile(topOv);
  assert.deepEqual(topRep.metrics.widestProduct,{a:128,b:128,score:15});
  assert.ok(topRep.violations.some(v=>v.type==='宽乘法风险'));

  // Both Codex PostToolUse on top_ov.sv and P4 CLI reject top_ov when marked low-risk
  prepareModule(root,'top_ov',{leafTiming:{top_ov:{required:false,reason:'low',inputs:['01_src/00_hdl/top_ov/top_ov.sv','01_src/00_hdl/top_ov/sub_p.sv']}}});
  fs.writeFileSync(path.join(root,'02_sim/check_results/top_ov.json'),JSON.stringify({status:'PASS',compared_points:8}));
  const env={...process.env,HARNESS_NO_PERSIST:'1',HARNESS_STATE_DIR:path.join(root,'var')};
  const post=spawnSync(process.execPath,[require.resolve('../../../../hosts/codex/patch-hook.cjs'),'verify'],{
    cwd:root,env,encoding:'utf8',
    input:JSON.stringify({cwd:root,tool_name:'Edit',hook_event_name:'PostToolUse',tool_response:{exit_code:0},tool_input:{file_path:topOv}}),
  });
  assert.equal(post.status,0,post.stderr);
  assert.match(post.stdout,/128×128/);
  const gate=spawnSync(process.execPath,[require.resolve('../hdl-evidence-gate.cjs'),'--project-root',root,'--modules','top_ov'],{cwd:root,env,encoding:'utf8'});
  assert.equal(gate.status,1,gate.stdout);

  // 2. Cross-module single-cycle feedback cone (top_fb reg -> sub_fb mul -> top_fb reg)
  const subFb=path.join(root,'01_src/00_hdl/top_ov/sub_fb.sv');
  const topFb=path.join(root,'01_src/00_hdl/top_ov/top_fb.sv');
  fs.writeFileSync(subFb,'module sub_fb(input logic signed [31:0] a,b,c,output logic signed [63:0] p); assign p=(a+b)*c; endmodule\n');
  fs.writeFileSync(topFb,'module top_fb(input logic clk,input logic signed [31:0] i_e,i_x,output logic signed [31:0] o_w); logic signed [31:0] r_w; wire signed [63:0] p; sub_fb u0(.a(r_w),.b(i_e),.c(i_x),.p(p)); always_ff @(posedge clk) r_w<=r_w+p[47:16]; assign o_w=r_w; endmodule\n');
  const fbRep=analyzeFile(topFb,{packageFiles:[topFb,subFb]});
  assert.equal(fbRep.metrics.feedbackLoop?.reg,'r_w');
  assert.deepEqual(fbRep.metrics.feedbackLoop?.product,{a:32,b:32,score:11});
  assert.ok(fbRep.violations.some(v=>v.type==='紧反馈环路风险'));
});
