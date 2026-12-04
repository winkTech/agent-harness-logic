'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash,randomUUID} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {projectReader} = require('../hdl-design-preflight.cjs');
const {projectFile} = require('./hdl-phase-readiness.cjs');
const {privateStore,runApproved,safeRelative} = require('./hdl-leaf-ooc.cjs');
const {scheduleInputFiles,checkSchedule} = require('./hdl-design-contracts.cjs');

const designFile = '06_doc/hdl-design-profile.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const parse = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
function requireProof(condition, message) {
  if (!condition) throw Error('schedule provenance: '+message);
}
function reader(root) {
  const read = projectReader(root);
  read.root = fs.realpathSync(root);
  return read;
}
function directory(root, relative) {
  requireProof(safeRelative(relative),'invalid output path');
  let dir=root;
  for (const part of relative.split('/')) {
    dir=path.join(dir,part);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir,{mode:0o700});
    requireProof(fs.realpathSync(dir)===dir,'unexpected output directory '+dir);
  }
  return dir;
}
function publish(file,bytes) {
  const tmp=file+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(tmp,bytes,{flag:'wx',mode:0o600});
  try { fs.renameSync(tmp,file); }
  finally { fs.rmSync(tmp,{force:true}); }
}
function reviewedScope(read,profile) {
  return (profile.checks??[]).filter(row=>row.kind==='scope').map(row=>[row,read(row.file).hash()]);
}
function snapshot(read,profile,receipt,create) {
  const store=privateStore(fs.realpathSync(read.root),create);
  if (create) directory(store,'schedules');
  const inputs={};
  for (const file of [...scheduleInputFiles(profile.scheduleContract,receipt)].sort()) {
    const digest=read(file).hash();
    requireProof(digest===receipt.inputs[file],'stale input '+file);
    inputs[file]=digest;
  }
  const manifest={version:1,scope:reviewedScope(read,profile),workload:profile.workload,contract:profile.scheduleContract,
    receipt:profile.scheduleReceipt,receiptSha256:read(profile.scheduleReceipt).hash(),basis:receipt.basis,inputs};
  const id=sha(JSON.stringify(manifest));
  return {store,manifest,id,relative:'schedules/'+id+'.json'};
}
function archiveReports(manifest,files) {
  requireProof(Array.isArray(files) && files.length,'name the original measured report or trace');
  for (const file of files) {
    requireProof(typeof file==='string' && file!==manifest.receipt && Object.hasOwn(manifest.inputs,file),
      'include the original report and its digest in receipt.inputs: '+file);
  }
  return Object.fromEntries(files.map(f=>[f,manifest.inputs[f]]));
}

// Only prepare the material for review. The reviewer publishes the approved record outside the project.
function describeArchive(root,files) {
  const read=reader(root), profile=read(designFile).json();
  const {store,manifest,relative}=snapshot(read,profile,read(profile.scheduleReceipt).json(),true);
  return {destination:path.join(store,relative),record:{source:'archive',approvedBy:'',
    rawReports:archiveReports(manifest,files),manifest}};
}
function nativeReceipt(bytes,inputs) {
  const measured=parse(bytes);
  requireProof(Array.isArray(measured.rows) && measured.rows.length &&
    measured.rows.every(row=>Array.isArray(row?.observations ?? measured.observations?.[row?.scene])),
    'runner must emit its measured frames inline');
  if (measured.inputs!==undefined) requireProof(isDeepStrictEqual(measured.inputs,inputs),'runner input inventory mismatch');
  return {...measured,inputs};
}
// Approval attests the origin. Independently replay the archived observations
// and compare actual times by scenario and frame ID, including passing samples.
function compareArchive(read,files,receipt,measured,replay) {
  const seen=new Set();
  for(const file of files) {
    try {
      const raw=read(file).json();
      requireProof(raw.basis===receipt.basis && Array.isArray(raw.rows) && raw.rows.length,
        'expected a structured report with matching basis and nonempty rows');
      if(raw.inputs!==undefined) {
        requireProof(raw.inputs && typeof raw.inputs==='object' && !Array.isArray(raw.inputs),'invalid original inputs');
        for(const [name,digest] of Object.entries(raw.inputs))
          requireProof(Object.hasOwn(receipt.inputs,name) && receipt.inputs[name]===digest,'original input mismatch '+name);
      }
      for(const [name,actual] of replay({...raw,inputs:receipt.inputs})) {
        requireProof(!seen.has(name) && isDeepStrictEqual(actual,measured.get(name)),
          'duplicate or inconsistent observations for '+name);
        seen.add(name);
      }
    } catch(error) { throw Error('schedule archive '+file+': '+error.message); }
  }
  requireProof(seen.size===measured.size,'archive does not cover every signed scenario');
}
function verifySchedule(read,profile,receipt,measured,replay) {
  const {store,manifest,id,relative}=snapshot(read,profile,receipt,false);
  const file=projectFile(store,relative);
  requireProof(file,'no host run or reviewed archive matches this schedule; use hdl-schedule-proof.cjs run or describe');
  const proof=parse(fs.readFileSync(file));
  requireProof(isDeepStrictEqual(manifest,proof.manifest),'signed scope or measured bytes changed');
  if (proof.source==='archive') {
    requireProof(typeof proof.approvedBy==='string' && proof.approvedBy.trim(),'archive requires an identified host reviewer');
    const reports=archiveReports(manifest,Object.keys(proof.rawReports??{}));
    requireProof(isDeepStrictEqual(reports,proof.rawReports),'archive report digest mismatch');
    compareArchive(read,Object.keys(reports),receipt,measured,replay);
    return {id,source:'archive',basis:receipt.basis,approvedBy:proof.approvedBy,rawReports:reports};
  }
  requireProof(proof.source==='runner' && /^[a-f0-9]{64}$/.test(proof.profileSha256) &&
    /^[a-f0-9]{64}$/.test(proof.reportSha256),'invalid host runner record');
  const raw=projectFile(store,'schedules/'+proof.reportSha256+'.raw');
  const bytes=raw && fs.readFileSync(raw);
  requireProof(bytes && sha(bytes)===proof.reportSha256,'missing or changed native schedule output');
  requireProof(isDeepStrictEqual(nativeReceipt(bytes,manifest.inputs),receipt),'receipt differs from native schedule output');
  return {id,source:'runner',basis:receipt.basis,profileSha256:proof.profileSha256,reportSha256:proof.reportSha256};
}

function runSchedule(project,approvedProfile) {
  const root=fs.realpathSync(project), store=privateStore(root,true);
  const read=reader(root), profile=read(designFile).json(), contract=profile.scheduleContract;
  const output=profile.scheduleReceipt;
  requireProof(safeRelative(output) && output!==designFile && Array.isArray(contract?.inputs),'missing inputs or invalid receipt path');
  const sources=[...new Set([...contract.inputs,...(contract.implementationInputs??[])])];
  const originalScope=reviewedScope(read,profile);
  let basis;
  const run=runApproved(root,store,approvedProfile,sources,approved=>{
    requireProof(approved.purpose==='schedule' && ['model','rtl'].includes(approved.basis),'expected approved schedule runner and basis');
    basis=approved.basis;
  });
  const receipt=nativeReceipt(run.bytes,run.inputs);
  requireProof(receipt.basis===basis,'runner returned wrong basis');
  const dest=path.join(root,output);
  if (output.includes('/')) directory(root,path.posix.dirname(output));
  requireProof(!Object.keys(run.inputs).some(f=>path.resolve(root,f)===dest),'receipt would overwrite a measured input');
  const current=reader(root);
  requireProof(current(designFile).hash()===read(designFile).hash(),'design changed during measurement');
  for (const [file,digest] of Object.entries(run.inputs)) {
    requireProof(current(file).hash()===digest,'input changed during measurement: '+file);
  }
  // Check the candidate before replacing the project receipt. Bind only bytes produced by this run.
  const text=JSON.stringify(receipt,null,2)+'\n';
  const candidate=name=>name===output ? {json:()=>receipt,hash:()=>sha(text)} : current(name);
  candidate.root=root;
  const {manifest,relative,id}=snapshot(candidate,profile,receipt,true);
  requireProof(isDeepStrictEqual(originalScope,manifest.scope),'workload scope changed during measurement');
  const reportSha256=sha(run.bytes);
  publish(path.join(store,'schedules',reportSha256+'.raw'),run.bytes);
  publish(path.join(store,relative),JSON.stringify({source:'runner',profileSha256:run.profileSha256,reportSha256,manifest}));
  checkSchedule(candidate,profile);
  publish(dest,text);
  const final=reader(root);
  requireProof(final(designFile).hash()===read(designFile).hash(),'design changed during publication');
  const result=checkSchedule(final,profile);
  requireProof(result?.id===id && result.profileSha256===run.profileSha256 && result.reportSha256===reportSha256,
    'receipt changed during publication');
  return result;
}
module.exports={describeArchive,runSchedule,verifySchedule};
if (require.main===module) {
  try {
    const [action,root,...args]=process.argv.slice(2);
    requireProof(root && ((action==='run' && args.length===1) || (action==='describe' && args.length>0)),
      'usage: run <project> <approved-profile.json> | describe <project> <original-report> [...]');
    console.log(JSON.stringify(action==='run' ? runSchedule(root,args[0]) : describeArchive(root,args),null,2));
  } catch(error) { console.error(error.message); process.exitCode=1; }
}
