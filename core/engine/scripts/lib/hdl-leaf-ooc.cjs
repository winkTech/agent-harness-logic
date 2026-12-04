'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash,randomUUID} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {isDeepStrictEqual} = require('node:util');
const {projectFile,expandLocalSources} = require('./hdl-phase-readiness.cjs');

const sha = data => createHash('sha256').update(data).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const inside = (root,file) => { const rel=path.relative(root,file); return rel!== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel); };
function check(ok, reason) { if (!ok) throw Error('OOC provenance: '+reason); }
function privateStore(root, create) {
  const dir = process.env.HDL_LEAF_RUN_STORE || path.join(os.homedir(),'.agent-harness','leaf-ooc');
  check(path.isAbsolute(dir) && !inside(root,dir),'host run store must be outside the project');
  if (create) fs.mkdirSync(dir,{recursive:true,mode:0o700});
  check(fs.existsSync(dir),'missing host run store; produce a leaf OOC run');
  const real=fs.realpathSync(dir);
  check(!inside(root,real) && !inside(real,root),'overlapping host store and project');
  return real;
}
function target(spec) {
  return {top:spec.top,part:spec.part,clock:spec.clock,periodNs:spec.periodNs,
    additionalClocks:spec.additionalClocks??{},nativeJson:spec.nativeJson??null};
}
function safeRelative(file) {
  return typeof file==='string' && !!file && !path.isAbsolute(file) && !file.includes('\\') && !/[:\0]/.test(file) &&
    file.split('/').every(component=>component && component!=='.' && component!=='..');
}
function runLeaf(project,mod,profilePath) {
  return runTool(project,mod,profilePath,false);
}
function resourceTarget(spec) {
  check(['slice','whole'].includes(spec?.scope) && typeof spec.top==='string' && spec.top.trim() &&
    typeof spec.part==='string' && spec.part.trim() && Array.isArray(spec.inputs) &&
    spec.inputs.some(file=>/\.(?:sv|v|vhdl?)$/i.test(file)),'missing resource scope, top, part or design inputs');
  const constraints=spec.constraints??spec.inputs.filter(file=>/\.(?:xdc|sdc)$/i.test(file));
  check(Array.isArray(constraints) && constraints.length && constraints.every(file=>spec.inputs.includes(file)),
    'resource measurement needs its constraint files in inputs (declare constraints for tool scripts)');
  return {...spec,purpose:'utilization'};
}
function runTool(project,mod,profilePath,resource) {
  const root=fs.realpathSync(project), store=privateStore(root,true);
  check(resource ? typeof mod==='string' && mod.trim() : /^[A-Za-z_][A-Za-z0-9_$]*$/.test(mod),'invalid measurement id');
  const planPath=projectFile(root,resource?'06_doc/hdl-design-profile.json':'var/workflow/p3-plan.json');
  const plan=planPath && json(planPath);
  const spec=resource ? plan?.budgetTargets?.[mod] : plan?.leafTiming?.[mod];
  if(resource) resourceTarget(spec);
  else check(spec?.required===true && Array.isArray(spec.inputs) && spec.inputs.length>0,'missing required P3 OOC target or inputs');
  let selection;
  const {bytes,inputs,profileSha256,reportName}=runApproved(root,store,profilePath,spec.inputs,profile=>{
    if(resource){
      check(profile.scope===spec.scope && profile.top===spec.top && profile.part===spec.part,'unapproved resource scope, top or device');
      for(const file of spec.constraints??[]) check(profile.controlInputs?.[file],'unapproved constraint input '+file);
      if(profile.baseline!==undefined) {
        selection=profile.baseline;
        check(safeRelative(selection?.file) && spec.inputs.includes(selection.file) && Array.isArray(selection.path) &&
          (selection.instance===undefined || typeof selection.instance==='string' && selection.instance.trim()),
          'invalid approved historical configuration selector');
        for(const file of expandLocalSources(root,spec.inputs))
          check(profile.controlInputs?.[file],'historical baseline requires approved input '+file);
      }
    }
  });
  const runId=randomUUID(), reportSha256=sha(bytes);
  const file='var/workflow/leaf-ooc/'+runId+path.extname(reportName);
  let parent=root;
  for(const name of path.dirname(file).split(/[\\/]/)){
    parent=path.join(parent,name);
    if(!fs.existsSync(parent)) fs.mkdirSync(parent);
    check(inside(root,fs.realpathSync(parent)),'invalid report destination');
  }
  fs.writeFileSync(path.join(root,file),bytes,{flag:'wx'});
  const record={version:1,module:mod,target:resource?resourceTarget(spec):target(spec),inputs,reportSha256,profileSha256};
  const receipt={runId,top:spec.top,part:spec.part,inputs,report:{file,sha256:reportSha256}};
  if(selection) {
    const report={...receipt.report,top:spec.top,part:spec.part};
    if(selection.instance!==undefined) report.instance=selection.instance;
    receipt.baseline={file:selection.file,path:selection.path,sha256:inputs[selection.file],report,runId};
    record.baseline=baselineBinding(receipt.baseline);
  }
  fs.writeFileSync(path.join(store,runId+'.json'),JSON.stringify(record),{flag:'wx',mode:0o600});
  return receipt;
}

// Archive filenames may move. The selected object, bytes, and hierarchy row must stay bound.
function baselineBinding(baseline) {
  const {sha256,top,part,instance}=baseline.report;
  const report={sha256,top,part};
  if(instance!==undefined) report.instance=instance;
  return {sha256:baseline.sha256,path:baseline.path,report};
}
function verifyBaseline(project,baseline) {
  const {runId,reviewSha256}=baseline;
  const fromRun=runId!==undefined;
  check(fromRun ? reviewSha256===undefined && typeof runId==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(runId)
    : typeof reviewSha256==='string' && /^[a-f0-9]{64}$/.test(reviewSha256),'missing or conflicting host baseline binding');
  const store=privateStore(fs.realpathSync(project),false);
  const file=projectFile(store,fromRun?runId+'.json':'profiles/resource-baselines/'+reviewSha256+'.json');
  check(file,'missing host baseline record');
  const bytes=fs.readFileSync(file);
  const record=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  check(isDeepStrictEqual(record.baseline,baselineBinding(baseline)),'host baseline configuration or report differs');
  if(fromRun) {
    check(record.version===1 && record.target?.purpose==='utilization' && record.reportSha256===baseline.report.sha256,
      'invalid host baseline run');
    return 'host-run';
  }
  check(sha(bytes)===reviewSha256 && [record.reviewedBy,record.rationale].every(v=>typeof v==='string' && v.trim()),
    'invalid host baseline review');
  return 'host-review';
}
function runApproved(root,store,profilePath,inputFiles,validateProfile) {
  const trustedProfiles=path.join(store,'profiles');
  check(path.isAbsolute(profilePath) && inside(trustedProfiles,fs.realpathSync(profilePath)),'use a host-approved profile under '+trustedProfiles);
  const profileBytes=fs.readFileSync(profilePath);
  const profile=JSON.parse(profileBytes.toString('utf8').replace(/^\uFEFF/,''));
  check(path.isAbsolute(profile.executable) && !inside(root,fs.realpathSync(profile.executable)) &&
    Array.isArray(profile.args) && profile.args.every(a=>typeof a==='string') && safeRelative(profile.report),'invalid approved tool or report path');
  validateProfile(profile);
  const inputs={};
  const controls=profile.controlInputs??{};
  check(controls && typeof controls==='object' && !Array.isArray(controls),'invalid approved control inputs');
  const work=fs.mkdtempSync(path.join(store,'work-'));
  try {
    for (const rel of expandLocalSources(root,inputFiles)) {
      const file=projectFile(root,rel);
      check(safeRelative(rel) && file && rel!==profile.report,'invalid or missing input '+rel);
      const buf=fs.readFileSync(file), dest=path.join(work,rel);
      const actual=sha(buf);
      // The tool may execute Tcl/XDC, Python, shell scripts or other project
      // control files. Only HDL and inert vector data can vary without approval.
      const isHdlOrData=/\.(?:svh?|vh?|vhdl?|hex|mem|coe|mif|bin)$/i.test(rel);
      if (!isHdlOrData || Object.hasOwn(controls,rel)) check(controls[rel]===actual,'unapproved control input '+rel);
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      fs.writeFileSync(dest,buf,{flag:'wx'}); inputs[rel]=actual;
    }
    for(const rel of Object.keys(controls)) check(Object.hasOwn(inputs,rel),'approved control input missing: '+rel);
    const native=path.join(work,profile.report);
    fs.mkdirSync(path.dirname(native),{recursive:true});
    const child=spawnSync(profile.executable,profile.args,{cwd:work,stdio:'inherit',windowsHide:true,shell:false});
    check(child.status===0 && !child.error,child.error?.message || 'tool exited '+child.status);
    for (const [rel,expected] of Object.entries(inputs)) check(sha(fs.readFileSync(path.join(work,rel)))===expected,'tool modified '+rel);
    const generated=projectFile(work,profile.report);
    check(generated,'tool did not generate its native report');
    return {bytes:fs.readFileSync(generated),inputs,profileSha256:sha(profileBytes),reportName:profile.report};
  } finally {
    fs.rmSync(work,{recursive:true,force:true,maxRetries:3});
  }
}
function verifyLeafRun(project,mod,spec,receipt) {
  verifyRun(project,mod,target(spec),receipt);
}
function verifyResourceRun(project,id,spec,receipt) {
  verifyRun(project,id,resourceTarget(spec),receipt);
  const files=expandLocalSources(project,spec.inputs);
  check(files.every(file=>Object.hasOwn(receipt.inputs,file)),'the current compile dependencies differ from the measured run');
}
function verifyRun(project,mod,expectedTarget,receipt) {
  const id=receipt.runId;
  check(typeof id==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id),'missing or invalid host run ID');
  const store=privateStore(fs.realpathSync(project),false), file=projectFile(store,id+'.json');
  check(file,'no matching trusted run');
  const record=json(file);
  check(record.version===1 && record.module===mod && isDeepStrictEqual(record.target,expectedTarget) &&
    isDeepStrictEqual(record.inputs,receipt.inputs) && record.reportSha256===receipt.report?.sha256,'report and inputs do not match the same host run');
  for (const [rel,expected] of Object.entries(record.inputs)) {
    const current=projectFile(project,rel);
    check(current && sha(fs.readFileSync(current))===expected,'run input changed: '+rel);
  }
}
module.exports={runLeaf,verifyLeafRun,verifyResourceRun,verifyBaseline,privateStore,safeRelative,runApproved};
if (require.main===module) {
  try {
    const [action,project,mod,profile]=process.argv.slice(2);
    check(['run','run-resource'].includes(action) && project && mod && profile,'usage: run|run-resource <project> <id> <approved-profile.json>');
    console.log(JSON.stringify(runTool(project,mod,profile,action==='run-resource')));
  } catch(error) { console.error(error.message); process.exitCode=1; }
}
