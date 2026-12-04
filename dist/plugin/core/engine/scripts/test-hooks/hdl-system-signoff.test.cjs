'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {checkSystemPhase,checkSystemRegression,checkRegressionRegistry,systemCases,readReleaseTarget,checkStrictRelease,checkBoardCompileScope} = require('../lib/hdl-system-evidence.cjs');
const {simulationFingerprint} = require('../hdl-simulation-preflight.cjs');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const load = {rateUnit:'samples/cycle',peakRate:8,sustainedRate:{value:2,window:'four-frame calendar including intergroup idle'},
  maxBurst:{count:4,unit:'frames'},latency:{startEvent:'first preamble sample',endEvent:'result queue commit',maxCycles:1280000}};

test('P1a first review rejects incomplete workload and binds units, burst, calendar and timing events', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'system-load-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'06_doc'));
  fs.writeFileSync(path.join(root,'scope.txt'),'one packet');
  const checks = [{id:'load',kind:'scope',file:'scope.txt',assertions:[{contains:'one packet'}]}];
  const scheduleContract = {cases:{daily:{expect:'onTime',frames:1934,periodCycles:160}}};
  const gate = (workload, contract=workload?.latency?.maxCycles ? scheduleContract : undefined) => {
    fs.writeFileSync(path.join(root,'06_doc/hdl-design-profile.json'),JSON.stringify({checks,workload,scheduleContract:contract}));
    return checkSystemPhase(root,'load');
  };
  const valid = gate(load);
  assert.equal(valid.ok,true,valid.failures.join());
  assert.notEqual(gate(load,{cases:{daily:{...scheduleContract.cases.daily,periodCycles:161}}}).loadScopeSha256,valid.loadScopeSha256);
  assert.equal(gate(load,{cases:{daily:{expect:'onTime',frames:1934}}}).ok,false);
  assert.equal(gate(load,{cases:{daily:{...scheduleContract.cases.daily,expect:'late'}}}).ok,false);
  // The initial scope commits the required load before any model or receipt exists.
  assert.equal(gate(load,{}).ok,false);
  assert.equal(gate(load,{cases:{daily:'onTime'}}).ok,false);
  const shorter=gate(load,{cases:{daily:{expect:'onTime',frames:1}}});
  assert.equal(shorter.ok,true);
  assert.notEqual(shorter.loadScopeSha256,valid.loadScopeSha256);
  const implemented=gate(load,{...scheduleContract,inputs:['future-model.cjs']});
  assert.equal(implemented.loadScopeSha256,valid.loadScopeSha256);
  const otherIds=ids=>gate(load,{cases:{daily:{expect:'onTime',frameIds:ids,arrivalCycles:[3,4]}}}).loadScopeSha256;
  assert.notEqual(otherIds(['x','y']),otherIds(['x','z']));
  assert.match(gate(undefined).failures.join(),/structured workload/);
  for (const key of ['rateUnit','peakRate','sustainedRate','maxBurst','latency']) {
    const partial = {...load}; delete partial[key];
    assert.match(gate(partial).failures.join(),new RegExp('workload.'+key),key);
  }
  for (const partial of [{rateUnit:'samples'},{peakRate:0},{sustainedRate:{value:9,window:'calendar'}},
    {sustainedRate:{value:2}},{maxBurst:{count:0,unit:'frames'}},{maxBurst:{count:4}},
    {latency:{endEvent:'commit'}},{latency:{startEvent:'first sample'}},{latency:{startEvent:'sop',endEvent:'sop'}},
    {latency:{startEvent:'sop',endEvent:'commit',maxCycles:0}},{peakRate:{notApplicable:'TBD'}},
    {peakRate:{notApplicable:'no sampled input',value:1}}]) assert.equal(gate({...load,...partial}).ok,false,JSON.stringify(partial));
  for (const revision of [{peakRate:9},{sustainedRate:{value:2,window:'one active frame only'}},{maxBurst:{count:5,unit:'frames'}},
    {latency:{...load.latency,endEvent:'host consumes result'}},{rateUnit:'samples/s'}]) {
    const updated = gate({...load,...revision});
    assert.equal(updated.ok,true,updated.failures.join());
    assert.notEqual(updated.loadScopeSha256,valid.loadScopeSha256);
  }
  const skip = {notApplicable:'The diagnostic counter runs once at startup.'};
  const oneshot = {peakRate:skip,sustainedRate:skip,maxBurst:{count:1,unit:'packet'},latency:skip};
  assert.equal(gate(oneshot).ok,true);
  assert.equal(gate({...oneshot,maxBurst:skip}).ok,false);
  fs.appendFileSync(path.join(root,'scope.txt'),'\neach frame requires an initial reconstruction');
  const revised = gate(load);
  assert.ok(revised.ok);
  assert.notEqual(revised.loadScopeSha256,valid.loadScopeSha256);
});

test('P6 binds the declared model or vector and keeps the entry-only registry format', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hdl-registry-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'var/workflow'),{recursive:true});
  const put=(file,text)=>fs.writeFileSync(path.join(root,file),text);
  const registry=dependencies=>put('var/workflow/system-regression.json',
    JSON.stringify({cases:{fec:'check_fec.py'},dependencies}));
  put('check_fec.py','print(12)');
  put('model.json','[12]');
  registry();
  const digest=()=>checkRegressionRegistry(root,['fec']);
  assert.equal(digest(),sha(JSON.stringify([[['fec','check_fec.py']],{'check_fec.py':sha('print(12)')}])));
  registry({fec:['model.json']});
  const first=digest();
  put('model.json','[48]');
  assert.notEqual(first,digest());
  registry({fec:['absent.bin']});
  assert.throws(digest,/absent.bin/);
  registry({fce:['model.json']});
  assert.throws(digest,/registered scenario/);
});

test('review through P6 uses the same artifacts, short probe, real log and registered scenario', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'system-signoff-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const write = (name,value) => {
    const file = path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,typeof value === 'string' ? value : JSON.stringify(value));
  };
  write('scope.md','one packet');
  write('06_doc/hdl-design-profile.json',{workload:{rateUnit:'packets/cycle',peakRate:1,
    sustainedRate:{notApplicable:'One packet is supplied per independent counter test.'},maxBurst:{count:1,unit:'packet'},
    latency:{startEvent:'packet accepted',endEvent:'counter result observed'}},
    checks:[{id:'load',kind:'scope',file:'scope.md',assertions:[{contains:'one packet'}]}],
    notApplicable:Object.fromEntries(['probe','oracle','vector','service','instance','port','slices','fieldSources'].map(k=>[k,'single counter fixture']))});
  const sim = {dutTop:'counter',topSource:'rtl/counter.sv',sourceManifest:'rtl.f',parameters:{frames:1},
    metrics:[{name:'compared',kind:'count',min:1}],roms:[],successMarker:'FRAME_PASS'};
  write('06_doc/simulation-profile.json',{simulation:sim});
  write('var/workflow/p3-plan.json',{systemEvidence:{frame:'one frame'},modules:{counter:['burst']}});
  const gate = stage => checkSystemPhase(root,stage);
  const profileName = '06_doc/hdl-design-profile.json';
  const profile = JSON.parse(fs.readFileSync(path.join(root,profileName)));
  const incomplete = structuredClone(profile);
  delete incomplete.notApplicable.fieldSources;
  write(profileName,incomplete);
  assert.match(gate('design').failures.join(),/missing critical interface field sources/);
  write(profileName,profile);
  const signed = gate('design');
  assert.equal(signed.ok,true,signed.failures.join());
  assert.equal(gate('vectors').ok,false);
  const tb = '02_sim/tb_frame.sv', rtl = 'rtl/counter.sv';
  write(tb,'module tb_frame; endmodule'); write(rtl,'module counter; endmodule'); write('rtl.f',rtl+'\n');
  write('var/workflow/system-regression.json',{cases:{frame:tb}});
  const vectors = gate('vectors');
  assert.equal(vectors.ok,true,vectors.failures.join());
  write('var/workflow/simulation-preflight.json',{parameters:sim.parameters,roms:[],inputs:[rtl,tb],workDir:'02_sim',testbench:tb,
    smoke:{log:'smoke.log',exit:'smoke.exit'},run:{log:'frame.log',exit:'frame.exit'}});
  const fingerprint = simulationFingerprint(root);
  assert.ok(fingerprint.ok,fingerprint.failures.join());
  const header = 'HARNESS_INPUTS '+fingerprint.inputSha256+'\nHARNESS_PROFILE {"frames":1}\n';
  write('smoke.log',header+'HARNESS_DIAGNOSTIC {"compared":0}\nHARNESS_SMOKE_PASS');
  write('smoke.exit','0'); write('frame.exit','0');
  const before = gate('integration');
  assert.ok(before.ok,before.failures.join());
  assert.equal(before.scopeSha256,signed.scopeSha256);
  write('frame.log',header+'Fatal: B4 completion or actual overlap missing');
  assert.equal(gate('result').ok,false);
  write('frame.log',header+'HARNESS_METRICS {"compared":8}\nFRAME_PASS');
  const result = gate('result');
  assert.ok(result.ok,result.failures.join());
  const p5Digest = result.evidenceSha256;
  const p6 = () => checkSystemPhase(root,'regression',{p5Digest,modules:['counter']});
  const log = 'P5_EVIDENCE '+p5Digest+'\nSYSTEM_COVERAGE frame 8\n';
  write('p6.log',log);
  const receipt = {status:'PASS',modules:['counter'],mismatches:0,compared_points:8,integration_sha256:p5Digest,
    registry_sha256:before.registrySha256,system_runs:{frame:{hits:8,log:'p6.log',sha256:sha(log),exitCode:0}}};
  write('var/workflow/p6/regression.json',receipt);
  assert.match(p6().failures.join(),/P6 module coverage missing: counter\/burst/);
  receipt.cases = {'counter/burst':{status:'PASS',compared_points:8}};
  write('var/workflow/p6/regression.json',receipt);
  assert.ok(p6().ok,p6().failures.join());
  // A resumed or standalone consumer must re-open the evidence behind the label.
  const cost={kind:'probe',id:'cost',file:'cost.json',assertions:[{path:['used','BRAM'],min:0}]};
  write(profileName,{...profile,checks:[...profile.checks,cost]});
  const ledger={used:{BRAM:0.5},limits:{BRAM:2},remaining:{BRAM:1.5}};
  write(cost.file,{...ledger,basis:'whole'});
  for (const current of [gate('result'),p6()]) {
    assert.equal(current.ok,false);
    assert.match(current.failures.join(),/measurement|budget target/);
  }
  write(profileName,profile);
  assert.equal(p6().ok,true);
  receipt.cases['counter/burst'].mismatches = 1;
  write('var/workflow/p6/regression.json',receipt);
  assert.match(checkSystemPhase(root,'regression',{p5Digest}).failures.join(), /contradictory.*counter\/burst/);
  receipt.cases['counter/burst'].mismatches = 0;
  write('var/workflow/p6/regression.json',receipt);
  const currentCalendar = '{"frames":858,"late":414}';
  write('measured.json',currentCalendar);
  receipt.system_runs.frame.artifacts = [{path:'measured.json',sha256:sha(currentCalendar)}];
  write('var/workflow/p6/regression.json',receipt);
  assert.ok(p6().ok,p6().failures.join());
  write('measured.json','{"frames":858,"late":641}');
  assert.match(p6().failures.join(),/changed.*measured\.json/i);
  write('measured.json',currentCalendar);
  write('p6.log',log+'Fatal: late failure'); assert.equal(p6().ok,false);
  write('p6.log',log); write('frame.log',header+'HARNESS_METRICS {"compared":9}\nFRAME_PASS');
  assert.match(p6().failures.join(),/P5 changed/);
});

test('P6 binds each measured evidence list to its own coverage row in a shared log',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'p6-measured-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  function original(name) {
    fs.writeFileSync(path.join(root,name),name);
    return {path:name,sha256:sha(name)};
  }
  const current=original('current.json'),other=original('other.json'),past=original('past.json');
  const debug={path:'non-deliverable-debug.json',sha256:'0'.repeat(64)};
  const p5='a'.repeat(64),registry='b'.repeat(64);
  const first={scene:'first',status:'PASS_CONTROL',hits:8,evidence:[current],diagnostics:{evidence:[debug]}};
  const second={status:'PASS_CONTROL',hits:8,evidence:[other]};
  const body=['P5_EVIDENCE '+p5,JSON.stringify(first),'SYSTEM_COVERAGE first 8',
    '# '+JSON.stringify(second),'# SYSTEM_COVERAGE second 8',JSON.stringify({debug:{evidence:[debug]}}),'SYSTEM_COVERAGE legacy 8'].join('\r\n');
  fs.writeFileSync(path.join(root,'shared.log'),body);
  const row={hits:8,exitCode:0,log:'shared.log',sha256:sha(body)};
  const receipt={status:'PASS',registry_sha256:registry,integration_sha256:p5,compared_points:16,mismatches:0,
    system_runs:{first:{...row,artifacts:[current]},second:{...row,artifacts:[other]},legacy:row}};
  const check=()=>checkSystemRegression(root,receipt,['first','second','legacy'],p5,registry);
  assert.ok(check().ok,JSON.stringify(check()));
  for (const refs of [[past],[other],[],undefined]) {
    if (refs) receipt.system_runs.first.artifacts=refs; else delete receipt.system_runs.first.artifacts;
    assert.match(check().failures.join(),/first: .*current\.json/);
  }
  receipt.system_runs.first.artifacts = [current];
  for (const [label, text] of Object.entries({
    failed:body.replace('PASS_CONTROL','FAIL'),
    wrongScene:body.replace('"scene":"first"','"scene":"second"'),
    stale:'P5_EVIDENCE '+ 'c'.repeat(64)+'\n'+body,
    lateIdentity:body.replace('P5_EVIDENCE '+p5,'')+'\nP5_EVIDENCE '+p5,
    inconsistent:body.replace('"hits":8','"hits":7'),
  })) {
    fs.writeFileSync(path.join(root,'shared.log'),text);
    for (const run of Object.values(receipt.system_runs)) run.sha256=sha(text);
    assert.equal(check().ok,false,label);
  }
  fs.writeFileSync(path.join(root,'shared.log'),body);
  for (const run of Object.values(receipt.system_runs)) run.sha256=sha(body);
  receipt.system_runs.first.mismatches=1;
  assert.equal(check().ok,false);
});

const archived = process.env.HDL_WIFI_AUDIT;
test('board release requires an explicit target and a current strict design receipt',t=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'strict-release-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  assert.equal(readReleaseTarget({}),null);
  assert.throws(()=>readReleaseTarget({releaseTarget:{scope:'board'}}),/requires signed/);
  const target = readReleaseTarget({releaseTarget:{scope:'board',top:'board',part:'part-1',strictReceipt:'strict.json',sourceManifest:'board.f'}});
  const sim = {dutTop:'core',topSource:'core.sv',sourceManifest:'rtl.f'};
  fs.mkdirSync(path.join(root,'var/workflow'),{recursive:true});
  const write = (name,data)=>fs.writeFileSync(path.join(root,name),data);
  write('core.sv','module core; endmodule');
  write('board.sv','module board; core processor(); board_io adapter(); endmodule');
  write('board_io.sv','module board_io; wire value=1; endmodule');
  write('board.f','core.sv\nboard.sv\nboard_io.sv\n');
  write('rtl.f','core.sv\n'); write('tb.sv','module tb; endmodule');
  write('var/workflow/simulation-preflight.json','{"testbench":"tb.sv"}');
  const source_hashes = Object.fromEntries(['board.f','board.sv','board_io.sv','core.sv','rtl.f'].map(f=>[f,sha(fs.readFileSync(path.join(root,f)))]));
  const receipt = {top:'board',topSource:'board.sv',part:'part-1',strict_release_eligible:true,source_hashes};
  write('strict.json',JSON.stringify(receipt));
  assert.equal(checkStrictRelease(root,target,sim),sha(JSON.stringify(receipt)));
  const shared={...target,top:'core',sourceManifest:'rtl.f'};
  const legacy={...receipt,top:'core',topSource:'core.sv'};
  write('strict.json',JSON.stringify(legacy));
  assert.throws(()=>checkStrictRelease(root,shared,sim),/explicit board scope/);
  write('strict.json',JSON.stringify({...legacy,scope:'board'}));
  assert.doesNotThrow(()=>checkStrictRelease(root,shared,sim));
  write('strict.json',JSON.stringify(receipt));
  assert.throws(()=>checkStrictRelease(root,{...target,sourceManifest:undefined},sim),/Board sourceManifest/);
  write('board_io.sv','module board_io; wire value=0; endmodule');
  assert.throws(()=>checkStrictRelease(root,target,sim),/board_io.sv/);
  write('board_io.sv','module board_io; wire value=1; endmodule');
  assert.doesNotThrow(()=>checkBoardCompileScope(root,target,sim,['board_io.sv','core.sv']));
  write('board.f','core.sv\nboard.sv\n');
  assert.throws(()=>checkBoardCompileScope(root,target,sim,['core.sv','board_io.sv']),/omits approved.*board_io.sv/);
  write('board.f','core.sv\nboard.sv\nboard_io.sv\n');
  const ooc=readReleaseTarget({releaseTarget:{...target,scope:'ooc',top:'core'}});
  const core={...receipt,top:'core',topSource:'core.sv',scope:'ooc'};
  write('strict.json',JSON.stringify(core));
  assert.equal(checkStrictRelease(root,ooc,sim),sha(JSON.stringify(core)));
  assert.throws(()=>checkStrictRelease(root,{...ooc,scope:'board'},sim),/scope/);
  write('strict.json',JSON.stringify({...core,scope:'board'}));
  assert.throws(()=>checkStrictRelease(root,ooc,sim),/scope/);
  write('strict.json',JSON.stringify({...receipt,scope:'ooc'}));
  assert.throws(()=>checkStrictRelease(root,{...ooc,top:'board'},sim),/system DUT/);
  write('strict.json',JSON.stringify(receipt));
  assert.throws(()=>checkStrictRelease(root,{...target,part:'part-2'},sim),/top or part/);
  write('strict.json',JSON.stringify({...receipt,receipt:{hdl_redlines:{passed:false}}}));
  assert.throws(()=>checkStrictRelease(root,target,sim),/P4 strict release denied/);
  write('strict.json',JSON.stringify(receipt));
  write('core.sv','module core; wire changed; endmodule');
  assert.throws(()=>checkStrictRelease(root,target,sim),/changed or unbound: core.sv/);
  write('strict.json','{"p5_entry_eligible":true,"strict_release_eligible":false}');
  assert.throws(()=>checkStrictRelease(root,target,sim),/P4 strict release denied/);
});
test('board strict and host check local implementation units, packages, nested headers and ROMs against the reviewed compile set', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'strict-board-inputs-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'var/workflow'),{recursive:true});
  const write=(file,bytes)=>fs.writeFileSync(path.join(root,file),bytes);
  const sim={dutTop:'core',topSource:'core.sv',sourceManifest:'rtl.f'};
  const target={scope:'board',top:'board',part:'target-1',sourceManifest:'board.f',strictReceipt:'strict.json'};
  write('core.sv','module core; endmodule');
  write('tb.sv','module tb; endmodule');
  write('rtl.f','core.sv');
  write('board.sv','module board; import pins::*; core cpu(); phy u_driver(); VendorPrimitive ext(); endmodule');
  write('defs.sv','package pins; parameter PIN=0; endpackage');
  write('glue.sv','module phy;\n'+String.fromCharCode(96)+'include "common.svh"\n initial $readmemh("image.hex",words); endmodule');
  write('common.svh',String.fromCharCode(96)+'include "ram.svh"');
  write('ram.svh','reg [7:0] words[0:1];');
  write('image.hex','0\n1');
  write('var/workflow/simulation-preflight.json',JSON.stringify({testbench:'tb.sv'}));
  const complete=['defs.sv','core.sv','glue.sv','board.sv','image.hex'];
  function sign(sources) {
    write('board.f',sources.join('\n'));
    const bound=[...sources,'rtl.f','board.f','common.svh','ram.svh'];
    const source_hashes=Object.fromEntries(bound.map(name=>[name,sha(fs.readFileSync(path.join(root,name)))]));
    write('strict.json',JSON.stringify({strict_release_eligible:true,scope:'board',top:'board',part:'target-1',topSource:'board.sv',source_hashes}));
  }
  const strict=()=>checkStrictRelease(root,target,sim);
  sign(complete);
  assert.doesNotThrow(strict);
  write('image.hex','1\n0'); assert.throws(strict,/unbound: image.hex/);
  write('image.hex','0\n1'); write('ram.svh','reg [15:0] words[0:1];'); assert.throws(strict,/unbound: ram.svh/);
  write('ram.svh','reg [7:0] words[0:1];');
  for (const [missing,reason] of [['defs.sv',/local implementation unit pins/],['glue.sv',/local implementation unit phy/],['image.hex',/omits ROM input/]]) {
    const sources=complete.filter(name=>name!==missing);
    sign(sources);
    assert.throws(strict,reason);
    assert.throws(()=>checkBoardCompileScope(root,target,sim,sources),reason);
  }
  sign(complete);
  fs.unlinkSync(path.join(root,'ram.svh'));
  assert.throws(strict,/cannot resolve implementation dependency: ram.svh/);
});

test('archived P4 entry approval cannot authorize product release',{skip:!archived},()=>{
  const name = 'native-p4-interface-release.json';
  assert.equal(JSON.parse(fs.readFileSync(path.join(archived,name))).p5_entry_eligible,true);
  assert.throws(()=>checkStrictRelease(archived,{strictReceipt:name},{}),/P4 strict release denied/);
});
test('frozen module PASS receipt cannot satisfy any of the six signed system runs',{skip:!archived},()=>{
  const root = path.join(archived,'project');
  const read = file=>JSON.parse(fs.readFileSync(path.join(root,file),'utf8'));
  const cases = systemCases(read('var/workflow/p3-plan.json'));
  const receipt = read('var/workflow/p6/regression.json');
  assert.equal(cases.length,6);
  assert.equal(receipt.compared_points,1300638);
  const checked = checkSystemRegression(root,receipt,cases,'a'.repeat(64),'b'.repeat(64));
  assert.equal(checked.ok,false);
  assert.equal(checked.failures.filter(s=>s.startsWith('Missing actual system run:')).length,6);
});
