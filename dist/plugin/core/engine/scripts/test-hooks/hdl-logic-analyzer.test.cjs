'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {analyzeFile} = require('../hdl-lint/logic-analyzer.cjs');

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

test('a package function with dependent local assignments preserves the multiplication chain',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-fn-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'math.sv'),'package math; function automatic logic [5:0] mix(input logic [5:0] a,b); logic [5:0] tmp; tmp=a*b; return tmp*b; endfunction endpackage');
  const f=path.join(dir,'dut.sv');
  fs.writeFileSync(f,'module dut(input clk,input [5:0] a,b,output reg [5:0] q); import math::*; always_ff @(posedge clk) q<=mix(a,b); endmodule');
  assert.equal(analyzeFile(f).metrics.multiplyChain,2);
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
