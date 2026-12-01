'use strict';
const {isDeepStrictEqual} = require('node:util');

function need(condition, message) { if (!condition) throw Error(message); }
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const number = x => Number.isFinite(x) && x >= 0;
const count = x => Number.isSafeInteger(x) && x > 0;
const close = (a,b) => Math.abs(a-b) <= 8 * Number.EPSILON * Math.max(1,Math.abs(a),Math.abs(b));

function checkCapacity(doc, reuse = []) {
  const {limits,used,remaining}=doc;
  need(record(limits) && record(used) && record(remaining),'incomplete capacity ledger');
  const names=new Set([...Object.keys(limits),...Object.keys(used),...Object.keys(remaining)]);
  need(names.size,'empty capacity ledger');
  if(doc.components!==undefined){
    need(record(doc.components),'invalid budget component inventory');
    const reviewed=new Set(reuse.map(row=>row.id));
    for(const [id,item] of Object.entries(doc.components)){
      need(['estimate','slice','whole','reuse'].includes(item?.basis),id+': unidentified budget basis');
      if(item.basis==='reuse')need(reviewed.has(id),id+': missing baseline-to-target review');
    }
  }
  for (const name of names) {
    const cap=limits[name], actual=used[name], left=remaining[name];
    need(number(cap) && number(actual) && Number.isFinite(left),name+': unverified capacity, usage or remaining quantity');
    need(actual<=cap,name+': used '+actual+' exceeds '+cap+' by '+(actual-cap));
    need(close(left,cap-actual),name+': reported remaining '+left+', calculated '+(cap-actual));
  }
}

function checkRates(interfaces) {
  if (interfaces === undefined) return;
  need(record(interfaces) && Object.keys(interfaces).length,'empty sampleInterfaces');
  for (const [name,p] of Object.entries(interfaces)) {
    need(record(p),name+': invalid interface');
    if (p.transactionOnly === true) {
      need(typeof p.reason==='string' && p.reason.trim() && !['samplesPerSecond','unitsPerSecond','sustainedPerSecond','validEveryCycles'].some(k=>k in p),
        name+': transaction-only interface needs a reason and no fixed rate');
      continue;
    }
    const generic=p.unitsPerBeat!==undefined;
    const lanes=generic?p.unitsPerBeat:p.complexSamplesPerCycle;
    need(!generic || (p.complexSamplesPerCycle===undefined && typeof p.unit==='string' && p.unit.trim()),name+': ambiguous units');
    need(count(lanes) && Number.isFinite(p.clockHz) && p.clockHz>0,name+': invalid clock or units per beat');
    const peak=p.clockHz*lanes;
    const declared=p.unitsPerSecond??p.samplesPerSecond;
    need(!('unitsPerSecond' in p && 'samplesPerSecond' in p) && number(declared) && Number.isFinite(peak) && close(declared,peak),name+': peak rate expected '+peak);
    if ('backpressured' in p) need(typeof p.backpressured==='boolean',name+': invalid backpressure declaration');
    if ('validEveryCycles' in p) need(count(p.validEveryCycles),name+': invalid valid interval');
    if ('sustainedPerSecond' in p) {
      const max=peak/(p.validEveryCycles??1);
      need(number(p.sustainedPerSecond) && (p.backpressured===true ? p.sustainedPerSecond<=max : close(p.sustainedPerSecond,max)),name+': sustained rate contradicts valid cadence');
    }
  }
}

function checkSchedule(read,profile) {
  const deadline=profile.workload?.latency?.maxCycles;
  if (deadline===undefined && profile.scheduleReceipt===undefined && profile.scheduleContract===undefined) return;
  need(count(deadline),'schedule: missing positive deadline in cycles');
  const contract=profile.scheduleContract;
  need(typeof profile.scheduleReceipt==='string' && record(contract) && Array.isArray(contract.inputs) && contract.inputs.length &&
    record(contract.cases) && Object.keys(contract.cases).length,'schedule: signed inputs, mandatory scenarios and scheduleReceipt required');
  const r=read(profile.scheduleReceipt).json();
  need(['model','rtl'].includes(r.basis) && r.deadlineCycles===deadline && Array.isArray(r.rows),'schedule: missing basis, rows or changed deadline');
  for(const f of contract.inputs) need(read(f).hash()===r.inputs?.[f],'schedule: stale input '+f);
  const rows=new Map();
  for(const row of r.rows){
    need(typeof row.scene==='string' && !rows.has(row.scene),'schedule: duplicate or invalid scenario '+row.scene);
    rows.set(row.scene,row);
  }
  for(const [name,expect] of Object.entries(contract.cases)){
    const r=rows.get(name);
    need(r && count(r.frames) && Number.isSafeInteger(r.late) && r.late>=0 && r.late<=r.frames && number(r.max_cycles),'schedule: missing or invalid '+name);
    need((r.max_cycles>deadline)===(r.late>0) && (expect==='onTime' ? r.late===0 : expect==='late' && r.late>0),
      'schedule '+name+': '+r.late+'/'+r.frames+' late, worst '+r.max_cycles+', deadline '+deadline);
  }
}

function checkReuse(read,rows){
  if(rows===undefined)return;
  need(Array.isArray(rows) && rows.length,'budgetReuse requires rows');
  const ids=new Set();
  for(const row of rows){
    need(typeof row.id==='string' && row.id.trim() && !ids.has(row.id),'duplicate or missing budget reuse id');
    ids.add(row.id);
    need(read(row.baseline.file).file!==read(row.target.file).file ||
      !isDeepStrictEqual(row.baseline.path,row.target.path),row.id+': target points to baseline configuration');
    const shapes=[row.baseline,row.target].map((ref,i)=>{
      const doc=read(ref.file);
      if(!i)need(doc.hash()===ref.sha256,row.id+': stale baseline');
      need(Array.isArray(ref.path),row.id+': missing shape path');
      let shape=doc.json();
      for(const key of ref.path){need(record(shape) && Object.hasOwn(shape,key),row.id+': missing shape');shape=shape[key];}
      need(record(shape) && count(shape.instances),row.id+': missing instance count');
      if (shape.kind==='storage' || ['depth','readPorts','writePorts'].some(k=>k in shape)){
        need(['depth','width','copies','readPorts'].every(k=>count(shape[k])) && typeof shape.primitive==='string' && shape.primitive.trim(),row.id+': incomplete storage configuration');
      }
      return shape;
    });
    for(const key of new Set(shapes.flatMap(Object.keys)))need(isDeepStrictEqual(shapes[0][key],shapes[1][key]),row.id+': re-estimate '+key);
  }
}
module.exports={checkCapacity,checkRates,checkSchedule,checkReuse};

