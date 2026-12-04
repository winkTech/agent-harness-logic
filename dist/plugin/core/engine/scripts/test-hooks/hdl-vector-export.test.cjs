'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {createHdlWorkflowBindings} = require('../hdl-workflow-host.cjs');
const {prepareModule} = require('./fixtures/hdl-p3-contract.cjs');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('one verified export with 21 consumers: only three changed vectors invalidate module evidence', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'hdl-vector-fanout-'));
  t.after(() => fs.rmSync(tmp,{force:true,recursive:true,maxRetries:3,retryDelay:100}));
  const root = path.join(tmp,'project');
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),typeof data === 'string' ? data : JSON.stringify(data));
  };
  const hashFile = name => sha(fs.readFileSync(path.join(root,name)));
  const mods = Array.from({length:21},(_,i) => 'm'+i);
  const leafTiming = Object.fromEntries(mods.map(mod => [mod, {
    required:false, reason:'This vector consumer checks a pair of integers and has no RTL arithmetic path.',
  }]));
  for (const mod of mods) prepareModule(root,mod,{leafTiming});
  const vector = mod => '02_sim/tv/' + mod + '_tv.txt';
  const planFile = '06_doc/vector-export-plan.json', receipt = 'var/workflow/vector-export.json';
  const plan = {entry:'gen.cjs',inputs:['gen.cjs','cases.json'],outputs:mods.map(vector)};
  write(planFile,plan);
  write('gen.cjs',[
    "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');",
    "const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');",
    "const plan=JSON.parse(fs.readFileSync(process.argv[2])),cases=JSON.parse(fs.readFileSync('cases.json'));",
    "const inputs=Object.fromEntries(plan.inputs.map(p=>[p,hash(p)])),outputs={};",
    "for (let j=0;j<plan.outputs.length;j++) {const p=plan.outputs[j];fs.mkdirSync(path.dirname(p),{recursive:true});",
    " const n=cases[j];fs.writeFileSync(p,n+' '+(n+1));outputs[p]=hash(p);}",
    "console.log('HARNESS_VECTOR_EXPORT '+JSON.stringify({planSha256:hash(process.argv[2]),inputs,outputs}));",
  ].join('\n'));
  const emit = () => {
    const run = spawnSync(process.execPath,['gen.cjs',planFile],{cwd:root,encoding:'utf8',windowsHide:true});
    assert.equal(run.status,0,run.stderr);
    write('var/workflow/export.log',run.stdout);
    write('var/workflow/export.exit',String(run.status));
    write(receipt,{plan:planFile,log:'var/workflow/export.log',exit:'var/workflow/export.exit',logSha256:sha(run.stdout)});
  };
  const binding = mod => ({receipt,entry:plan.entry,outputs:[vector(mod)]});
  const cases = mods.map((_,i) => i);
  write('cases.json',cases);
  emit();
  const checker = '02_sim/shared.py';
  write(checker,'def valid(x,y): return x+1 == y\n');
  write('job.cjs',[
    "const fs=require('node:fs'),mod=process.argv[2];",
    "const [x,y]=fs.readFileSync('02_sim/tv/'+mod+'_tv.txt','utf8').split(' ').map(Number);",
    "fs.writeFileSync(process.env.HARNESS_WORKFLOW_EVIDENCE,JSON.stringify({module:mod,status:x+1===y?'PASS':'FAIL',compared_points:1,mismatches:Number(x+1!==y)}));",
  ].join('\n'));
  const profiles = {simulate:{}};
  for (const mod of mods) {
    const rtl = '01_src/00_hdl/' + mod + '/' + mod + '.sv';
    const tb = '02_sim/' + mod + '/tb_' + mod + '.sv', check = '02_sim/check_' + mod + '.py';
    write(rtl,'module ' + mod + '; endmodule');
    write(tb,'module tb_' + mod + '; endmodule');
    write(check,'import shared\n');
    const vec = vector(mod);
    const [input,expected] = fs.readFileSync(path.join(root,vec),'utf8').split(' ').map(Number);
    assert.equal(input+1,expected);
    const hashes = Object.fromEntries([rtl,tb,check,checker,vec,planFile].map(p => [p,hashFile(p)]));
    write('02_sim/check_results/'+mod+'.json',{module:mod,status:'PASS',compared_points:1,mismatches:0,vectorExport:binding(mod),hashes});
    profiles.simulate[mod]={executable:process.execPath,args:['job.cjs',mod],version:'1',top:mod,
      inputs:['job.cjs',rtl,tb,check,vec],vectorExport:binding(mod),tools:[{executable:process.execPath,versionArgs:['--version'],expectedVersion:process.version}]};
  }
  const gate = () => {
    const script=path.join(__dirname,'../hdl-evidence-gate.cjs');
    const run=spawnSync(process.execPath,[script,'--project-root',root,'--modules',mods.join(',')],
      {encoding:'utf8',windowsHide:true,env:{...process.env,HARNESS_NO_PERSIST:'1'}});
    assert.ok([0,1].includes(run.status),run.stderr);
    const report=JSON.parse(run.stdout.slice(0,run.stdout.lastIndexOf('\nRESULT:')).trim());
    return report.modules.filter(m=>!m.pass).map(m=>m.module);
  };
  const hostConfig={projectRoot:root,stateDir:path.join(tmp,'state'),runId:'selective',profiles};
  const action=mod=>createHdlWorkflowBindings(hostConfig).workflowAction({projectRoot:root,kind:'simulate',module:mod});
  const accepted=mod=>createHdlWorkflowBindings(hostConfig).workflowAction({projectRoot:root,kind:'evidence',argv:['--modules',mod]});
  assert.deepEqual(gate(),[]);
  const old0=await action('m0'), old4=await action('m4');
  assert.equal(old0.verified,true,JSON.stringify(old0)); assert.equal(old4.verified,true);
  assert.equal((await accepted('m4')).ok,true);
  cases.splice(0,3,90,91,92);
  write('cases.json',cases);
  assert.deepEqual(gate(),mods); // stale producer proof blocks even untouched consumers
  emit(); // all 21 are regenerated; only the first three now differ in value
  assert.deepEqual(gate(),['m0','m1','m2']);
  const new0=await action('m0'), same4=await action('m4');
  assert.equal(new0.verified,true); assert.notEqual(new0.jobId,old0.jobId);
  assert.equal(same4.disposition,'reused'); assert.equal(same4.jobId,old4.jobId);
  assert.equal((await accepted('m4')).ok,true);
  assert.equal((await accepted('m0')).ok,true);
  assert.deepEqual(gate(),['m1','m2']);
  write(checker,'def valid(x,y): return x == y\n');
  await assert.rejects(accepted('m4'),/STALE evidence/);
  assert.deepEqual(gate(),mods); // common runtime helper invalidates all consumers
});
