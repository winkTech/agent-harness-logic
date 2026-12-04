'use strict';
const {isDeepStrictEqual} = require('node:util');

function need(condition, message) { if (!condition) throw Error(message); }
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const number = x => Number.isFinite(x) && x >= 0;
const count = x => Number.isSafeInteger(x) && x > 0;
const close = (a,b) => Math.abs(a-b) <= 8 * Number.EPSILON * Math.max(1,Math.abs(a),Math.abs(b));

const IDENTITY_KEYS = new Set(['name','instance','instanceName','hierPath','hierarchyPath']);

const COMPLEX_UNITS = new Set([
  'complex',
  'complex_sample',
  'complex_samples',
  'iq',
  'iq_sample',
  'iq_samples',
  'complex_iq',
  'iq_complex',
]);

const capacityFields=['used','limits','remaining'];
const hardwareUnit=/^(?:LUT|FF|DSP|BRAM|URAM|RAMB|SRL|ALM|M20K|SLICE)(?:\d+[A-Z0-9]*)?S?$/i;
const hasClaim=node=>node && ['basis','components','measurement','targetId','reuseId','reuseIds'].some(key=>node[key]!==undefined);

function looksLikeCapacity(node,explicit,context) {
  const fields=capacityFields.filter(k=>Object.hasOwn(node,k));
  // An explicit ledger can share a file with unrelated limit-only metrics.
  // Missing resource tables still fail in resource subtrees and for device units.
  return fields.length>=2 || fields.some(k=>record(node[k]) &&
    ((explicit && k!=='limits') || context || Object.keys(node[k]).some(unit=>hardwareUnit.test(unit))));
}

function nativeMetrics(line,row) {
  const metrics=Object.create(null);
  const fields=[];
  const decimal=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  for(const word of line.split(/\s+/)) {
    const split=word.indexOf('=');
    const key=split<0?word:word.slice(0,split);
    const token=split<0?'':word.slice(split+1);
    const value=decimal.test(token)?Number(token):NaN;
    if(Number.isFinite(value)) {
      need(!Object.hasOwn(metrics,key),'ambiguous summary metric '+key);
      metrics[key]=value;
    }
    const match=/^(used|limits?|remaining)(?:\.(.*))?$/.exec(key);
    if(match && (split>=0 || match[2]!==undefined)) fields.push({field:match[1]==='limit'?'limits':match[1],unit:match[2]??row.id,key,value});
  }
  if(row.kind!=='probe' || (row.capacityLedger!==true && !hasClaim(row) &&
    new Set(fields.map(f=>f.field)).size<2 && !fields.some(f=>hardwareUnit.test(f.unit) ||
      f.field!=='limits' && row.assertions?.some(rule=>rule.path?.[0]===f.key && f.key.includes('.'))))) return {metrics};
  const ledger={used:Object.create(null),limits:Object.create(null),remaining:Object.create(null)};
  for(const {field,unit,key,value} of fields) {
    need(unit && Number.isFinite(value),'invalid capacity metric '+key);
    need(!Object.hasOwn(ledger[field],unit),'ambiguous capacity metric '+key);
    ledger[field][unit]=value;
  }
  return {metrics,ledger};
}

function walkCapacityTree(data, assertions = [], explicitLedger = false) {
  const out=[];
  const attributed=new Set();
  function markComponents(owner) {
    if(!record(owner.components)) return;
    for(const child of Object.values(owner.components)) if(record(child)) {
      attributed.add(child);
      markComponents(child);
    }
  }
  function walk(node,path,owners) {
    if(!node || typeof node!=='object') return;
    const context=path.some(key=>/^(?:resources?|budgets?|capacity)$/i.test(key)) ||
      assertions.some(rule=>Array.isArray(rule?.path) && rule.path.length>path.length+1 &&
        ['used','remaining'].includes(rule.path[path.length]) && path.every((key,i)=>String(key)===String(rule.path[i])));
    const ledger=looksLikeCapacity(node,explicitLedger,context);
    const sources=hasClaim(node)?[...owners,node]:owners;
    if(ledger) {
      out.push({node,path,sources});
      for(const owner of sources) markComponents(owner);
    }
    for(const [key,value] of Object.entries(node)) {
      if(!value || typeof value!=='object') continue;
      walk(value,[...path,Array.isArray(node)?Number(key):key],ledger || key==='components'?[]:sources);
    }
  }
  walk(data,[],[]);
  // Direct allocations are validated against the parent, including any local limits.
  // Independent tables nested elsewhere still need complete arithmetic and attribution.
  const ledgers=out.filter(entry=>!attributed.has(entry.node));
  if(explicitLedger && !ledgers.length) ledgers.push({node:data,path:[],sources:[]});
  return ledgers;
}

function findCapacityLedgers(data, assertions = [], explicitLedger = false) {
  return walkCapacityTree(data, assertions, explicitLedger).map(entry=>entry.node);
}

function checkCapacityMath(doc) {
  need(record(doc),'incomplete capacity ledger');
  const {limits,used,remaining}=doc;
  need(record(limits) && record(used) && record(remaining),'incomplete capacity ledger');
  resourceAmounts(used,'capacity');
  const names=new Set([...Object.keys(limits),...Object.keys(used),...Object.keys(remaining)]);
  need(names.size,'empty capacity ledger');
  for (const name of names) {
    const cap=limits[name], actual=used[name], left=remaining[name];
    need(number(cap) && number(actual) && Number.isFinite(left),name+': unverified capacity, usage or remaining quantity');
    need(actual<=cap,name+': used '+actual+' exceeds '+cap+' by '+(actual-cap));
    need(close(left,cap-actual),name+': reported remaining '+left+', calculated '+(cap-actual));
  }
}

function checkCapacity(doc, reuse = [], ledgerId = null, read, profile={budgetReuse:reuse}, claims=[]) {
  checkCapacityMath(doc);
  checkBudgetClaim(doc,ledgerId,doc.used,read,profile,claims);
}

function resourceAmounts(used,id) {
  need(record(used) && Object.keys(used).length,id+': missing attributable resource quantities');
  const amounts=new Map();
  for(const [name,value] of Object.entries(used)) {
    const unit=name.trim().toUpperCase();
    need(unit && number(value),id+': invalid usage for '+name);
    need(!amounts.has(unit),id+': duplicate resource '+unit);
    amounts.set(unit,value);
  }
  return amounts;
}

function boundBudgetFile(read, ref, label) {
  need(typeof ref?.file==='string' && ref.file && typeof ref.sha256==='string',label+': missing hashed source');
  const doc=read(ref.file);
  need(doc.hash()===ref.sha256,label+': stale '+ref.file);
  return doc.text;
}

function measuredResources(read, report, expected, label) {
  const text=boundBudgetFile(read,report,label);
  const {field,devicePackage,readUtilizationSelection}=require('../hdl-physical-preflight.cjs');
  const device=field(text,'Device')??'';
  const grade=/-([0-9][A-Za-z0-9]*)/.exec(expected.part)?.[1];
  const speed=field(text,'Speed File')?.split(/\s+/)[0];
  const sameDevice=device.toLowerCase()===expected.part?.toLowerCase() ||
    (!/-\d/.test(device) && grade && speed?.toLowerCase()==='-'+grade.toLowerCase() && devicePackage(device)===devicePackage(expected.part));
  const sameGrade=!speed || !grade || speed.toLowerCase()==='-'+grade.toLowerCase();
  need(expected.top && expected.part && field(text,'Design')===expected.top && sameDevice && sameGrade &&
    /^(?:Synthesized|Routed|Fully Routed|Physopt postRoute)$/i.test(field(text,'Design State')??''),
    label+': wrong native utilization design, part or stage');
  return readUtilizationSelection(text,expected.instance,expected.top);
}

function checkMeasuredClaim(read,profile,id,doc) {
  const spec=profile.budgetTargets?.[doc.targetId];
  const receipt=doc.measurement;
  need(spec && spec.scope===doc.basis && receipt?.top===spec.top && receipt.part===spec.part,
    id+': missing measurement or incompatible signed budget target');
  need(!profile.releaseTarget || profile.releaseTarget.part===spec.part,id+': wrong release device');
  require('./hdl-leaf-ooc.cjs').verifyResourceRun(read.root,doc.targetId,spec,receipt);
  if(spec.scope==='whole') {
    const sim=read('06_doc/simulation-profile.json').json().simulation;
    const board=profile.releaseTarget?.scope==='board';
    need((board || sim?.dutTop===spec.top) && (!profile.releaseTarget || profile.releaseTarget.top===spec.top),
      id+': a slice cannot qualify the whole design');
    const manifest=profile.releaseTarget?.sourceManifest??sim.sourceManifest;
    const files=board
      ? require('./hdl-system-evidence.cjs').checkBoardCompileScope(read.root,profile.releaseTarget,sim,Object.keys(receipt.inputs))
      : require('../hdl-simulation-preflight.cjs').manifestInputs(read.root,manifest,true);
    need(files.includes(sim.topSource),id+': top absent from reviewed compile list');
    for(const file of files) need(Object.hasOwn(receipt.inputs,file),id+': incomplete whole-design measurement: '+file);
  }
  return measuredResources(read,receipt.report,{top:spec.top,part:spec.part},id);
}

function checkBudgetClaim(doc,id,used,read,profile,claims,accounted=new Map()) {
  const provenance=[];
  function account(report,lineage) {
    const paths=accounted.get(report.sha256)??[];
    need(paths.every(other=>lineage && other && !lineage.includes(other.at(-1)) && !other.includes(lineage.at(-1))),
      id+': duplicate or overlapping native utilization');
    paths.push(lineage);
    accounted.set(report.sha256,paths);
  }
  if(doc.basis!==undefined) need(['estimate','slice','whole','reuse'].includes(doc.basis),id+': unidentified budget basis');
  if(doc.basis===undefined) {
    need(doc.measurement===undefined && doc.targetId===undefined && doc.reuseId===undefined && doc.reuseIds===undefined,
      id+': missing budget basis');
  } else if(doc.basis==='estimate') {
    need(doc.measurement===undefined && doc.targetId===undefined && doc.reuseId===undefined && doc.reuseIds===undefined &&
      typeof doc.assumptions==='string' && doc.assumptions.trim(),
      id+': estimate requires assumptions and an independent source');
    boundBudgetFile(read,doc.source,id);
  } else {
    let measured;
    if(doc.basis==='reuse') {
      need(doc.measurement===undefined && doc.targetId===undefined && doc.source===undefined &&
        doc.assumptions===undefined && !(doc.reuseId!==undefined && doc.reuseIds!==undefined),id+': conflicting budget evidence');
      const ids=doc.reuseIds??[doc.reuseId??doc.id??id];
      need(Array.isArray(ids) && ids.length && ids.every(key=>typeof key==='string' && key.trim()),id+': invalid reuseIds');
      need(new Set(ids).size===ids.length,id+': duplicate reuse id');
      measured=ids.map(key=>{
        const review=profile.budgetReuse?.find(r=>r.id===key);
        need(review,key+': missing baseline-to-target review');
        const historical=review.baseline?.report;
        need(historical,key+': missing historical utilization report');
        const evidence=(read.reuseEvidence??checkReuse(read,[review])).get(key);
        need(!profile.releaseTarget || profile.releaseTarget.part===historical.part,key+': wrong release device');
        const target=JSON.stringify([read(review.target.file).file,...review.target.path.map(String)]);
        need(!accounted.has(target),key+': duplicate target utilization');
        accounted.set(target,true);
        account(historical,evidence.lineage);
        provenance.push(evidence.provenance);
        return evidence.amounts;
      });
    } else {
      need(doc.reuseIds===undefined && doc.reuseId===undefined && doc.source===undefined && doc.assumptions===undefined,
        id+': conflicting budget evidence');
      const selection=checkMeasuredClaim(read,profile,id,doc);
      measured=[selection.amounts];
      account(doc.measurement.report,selection.lineage);
    }
    need(record(used) && Object.keys(used).length,id+': missing attributable resource quantities');
    for(const [name,amount] of Object.entries(used)) {
      const native=measured.reduce((total,row)=>total+row[name.toUpperCase()],0);
      need(number(amount) && Number.isFinite(native) && close(native,amount),
        id+': '+name+' claims '+amount+', native utilization '+native);
    }
  }
  if(doc.basis!==undefined) claims.push({id,basis:doc.basis,...(provenance.length?{provenance}:{})});
  if(doc.components!==undefined) {
    need(record(doc.components) && Object.keys(doc.components).length,'invalid budget component inventory');
    const children=Object.entries(doc.components);
    const parent=resourceAmounts(used,id), totals=new Map();
    for(const [key,child] of children) {
      need(child?.basis!==undefined,key+': unidentified budget basis');
      if(child.basis==='reuse') need((child.reuseId??child.id??key)===key && child.reuseIds===undefined,key+': conflicting component reuse id');
      if('limits' in child || 'remaining' in child) checkCapacityMath(child);
      const allocated=child.used===undefined && children.length===1 ? used : child.used;
      checkBudgetClaim(child,key,allocated,read,profile,claims,accounted);
      for(const [unit,amount] of resourceAmounts(allocated,key)) {
        need(parent.has(unit),id+': '+unit+': missing parent usage');
        const total=(totals.get(unit)??0)+amount, available=parent.get(unit);
        need(number(total) && (total<=available || close(total,available)),
          id+': '+unit+' component total '+total+' exceeds parent usage '+available);
        totals.set(unit,total);
      }
    }
  }
}

function checkCapacityDocument(data, { assertions = [], explicitLedger = false, reuse = [], ledgerId = null, read, profile={budgetReuse:reuse},owner } = {}) {
  const ledgers=walkCapacityTree(data,assertions,explicitLedger);
  if(hasClaim(owner) || ['estimate','reuse','slice','whole'].includes(data?.basis))
    need(ledgers.length,ledgerId+': missing capacity ledger');
  const assigned=new Set();
  return ledgers.flatMap(({node,path,sources})=>{
    checkCapacityMath(node);
    if(hasClaim(owner)) sources.push(owner);
    need(sources.length<=1,ledgerId+': conflicting budget evidence across probe, wrapper or ledger');
    const source=sources[0]??node;
    need(!assigned.has(source),ledgerId+': ambiguous evidence shared across ledgers');
    assigned.add(source);
    const claims=source.basis===undefined?[{id:ledgerId,basis:'arithmetic-only'}]:[];
    checkBudgetClaim(source,ledgerId,node.used,read,profile,claims);
    return ledgers.length===1 && !path.length?claims:claims.map(claim=>({...claim,path}));
  });
}

function checkRates(interfaces) {
  if (interfaces === undefined) return;
  need(record(interfaces) && Object.keys(interfaces).length,'empty sampleInterfaces');
  for (const [name,p] of Object.entries(interfaces)) {
    need(record(p),name+': invalid interface');
    const transactionOnly=p.transactionOnly===true;
    if (transactionOnly) {
      need(typeof p.reason==='string' && p.reason.trim() && !['samplesPerSecond','unitsPerSecond','sustainedPerSecond','validEveryCycles'].some(k=>k in p),
        name+': transaction-only interface needs a reason and no fixed rate');
      if (!['unitsPerBeat','complexSamplesPerCycle','scalarComponentsPerBeat'].some(k=>k in p)) continue;
    }
    const generic=p.unitsPerBeat!==undefined;
    const lanes=generic?p.unitsPerBeat:p.complexSamplesPerCycle;
    const rawUnit=p.unit===undefined?'':String(p.unit).trim();
    const normUnit=rawUnit.toLowerCase().replace(/[\s-]+/g,'_');
    const isComplexUnit=COMPLEX_UNITS.has(normUnit);
    need(!generic ? (p.unit===undefined || isComplexUnit) : (p.complexSamplesPerCycle===undefined && typeof p.unit==='string' && Boolean(rawUnit)),name+': ambiguous units');
    if (generic && !isComplexUnit && /(?:complex|\biq\b|i\/q|i_q)/i.test(rawUnit)) {
      throw Error(name+': unsupported complex unit spelling '+JSON.stringify(p.unit));
    }
    const isComplex=!generic || isComplexUnit;
    if ('scalarComponentsPerBeat' in p) {
      need(count(p.scalarComponentsPerBeat) && (isComplex ? p.scalarComponentsPerBeat===2*lanes : p.scalarComponentsPerBeat===lanes),
        name+': I/Q scalarComponentsPerBeat must equal '+(isComplex ? '2 * complexSamplesPerCycle' : 'unitsPerBeat'));
    }
    need(count(lanes),name+': invalid units per beat');
    if (transactionOnly) continue;
    need(Number.isFinite(p.clockHz) && p.clockHz>0,name+': invalid clock');
    const peak=p.clockHz*lanes;
    const declared=p.unitsPerSecond??p.samplesPerSecond;
    need(!('unitsPerSecond' in p && 'samplesPerSecond' in p) && number(declared) && Number.isFinite(peak) && close(declared,peak),name+': peak rate expected '+peak);
    if ('backpressured' in p) need(typeof p.backpressured==='boolean',name+': invalid backpressure declaration');
    if ('validEveryCycles' in p) need(count(p.validEveryCycles),name+': invalid valid interval');
    if ((p.validEveryCycles??1)>1 && p.backpressured!==true) {
      need('sustainedPerSecond' in p,name+': periodic validEveryCycles='+p.validEveryCycles+' requires sustainedPerSecond');
    }
    if ('sustainedPerSecond' in p) {
      const max=peak/(p.validEveryCycles??1);
      need(number(p.sustainedPerSecond) && (p.backpressured===true ? p.sustainedPerSecond<=max : close(p.sustainedPerSecond,max)),name+': sustained rate contradicts valid cadence');
    }
  }
}

function scheduleInputFiles(contract, receipt) {
  need(record(receipt?.inputs),'schedule: missing receipt input hashes');
  const implementations = contract.implementationInputs ?? [];
  need(Array.isArray(implementations) && (contract.implementationInputs === undefined || implementations.length > 0),
    'schedule: implementationInputs must list project files');
  const paths = new Set([...contract.inputs,...implementations,...Object.keys(receipt.inputs)]);
  for (const file of paths) need(typeof file==='string' && file.trim(),'schedule: invalid input path');
  if (!implementations.length) {
    const rtlSource=/\.(?:sv|v|vhd|vhdl|fir|firrtl)$/i;
    const modelSource=/\.(?:py|m|mlx|slx|jl|[cm]?js|ts|cpp|cc|cxx|c|rs|java|scala)$/i;
    const measured=[...paths].some(file=>rtlSource.test(file) || (receipt.basis==='model' && modelSource.test(file)));
    need(measured,'schedule: missing measured '+receipt.basis+' implementation; declare implementationInputs for a project-specific model or netlist');
  }
  return paths;
}

function signedFrameCount(contract, name, spec) {
  const label='schedule '+name+': ';
  const ids=spec.frameIds;
  if (ids!==undefined) {
    const validId=id=>Number.isSafeInteger(id) || (typeof id==='string' && id.trim().length>0);
    need(Array.isArray(ids) && ids.length>0 && ids.every(validId),label+'invalid signed frameIds');
    need(new Set(ids).size===ids.length,label+'duplicate signed frame ID');
  }
  const shared=contract.frames?.[name];
  const expected=spec.frames ?? shared ?? ids?.length;
  need(count(expected) && (spec.frames===undefined || spec.frames===expected) &&
    (shared===undefined || shared===expected) && (!ids || ids.length===expected),
    label+'missing or inconsistent signed frames or frameIds');
  return expected;
}

const cycle=value=>Number.isSafeInteger(value) && value>=0;
function periodicCalendar(times) {
  if(times.length<2) return true;
  const step=times[1]-times[0];
  return step>0 && times.every((c,i)=>c===times[0]+i*step);
}

// Commit the offered traffic before implementation. A periodic calendar stays
// compact even for large runs. Bursts can offer several jobs on the same edge.
function signedArrivals(spec,frames,label) {
  const {periodCycles,firstCycle,arrivalCycles,separateStart=false}=spec;
  need(typeof separateStart==='boolean',label+'separateStart must be boolean');
  if(periodCycles!==undefined) {
    const first=firstCycle===undefined ? 0 : firstCycle;
    need(spec.kind!=='burst' && arrivalCycles===undefined && count(periodCycles) && cycle(first) &&
      cycle(first+(frames-1)*periodCycles),label+'invalid periodic calendar or conflicting arrivalCycles');
    return {periodCycles,firstCycle:first,separateStart};
  }
  need(firstCycle===undefined,label+'firstCycle requires periodCycles');
  if(frames===1 && arrivalCycles===undefined && !separateStart) return {};
  need(Array.isArray(arrivalCycles) && arrivalCycles.length===frames && arrivalCycles.every(cycle),
    label+'sign periodCycles or one arrivalCycles entry per frame');
  if(spec.kind==='periodic') need(periodicCalendar(arrivalCycles),label+'non-periodic arrivalCycles');
  return {arrivalCycles,separateStart};
}

function checkScheduleFrames(read, receipt, spec, row) {
  const label='schedule '+row.scene+': ';
  const expectedIds=spec.frameIds && new Map(spec.frameIds.map((id,i)=>[id,i]));
  const expected=spec.frames;
  const deadline=spec.deadlineCycles;
  need(row.frames===expected,label+'expected '+expected+' frames, reported '+row.frames);

  const shared = receipt.observations?.[row.scene];
  need(row.observations===undefined || shared===undefined,label+'ambiguous frame observations');
  let samples = row.observations ?? shared;
  if (record(samples)) {
    const file = samples.file;
    // Every receipt input has already been hashed and is part of the signed design scope.
    need(typeof file==='string' && Object.hasOwn(receipt.inputs,file),label+'unbound observation file');
    const trace = read(file).json();
    need(trace?.scene===row.scene,label+'wrong observation scene');
    samples = trace.observations;
  }
  need(Array.isArray(samples) && samples.length===expected,label+'expected '+expected+' frame observations');
  const measuredFrames=[];
  let late=0, worst=0;
  for (const sample of samples) {
    const id = sample?.id;
    need(expectedIds ? expectedIds.has(id) : cycle(id) && id<expected,label+'unexpected frame ID '+id);
    const index=expectedIds ? expectedIds.get(id) : id;
    need(!measuredFrames[index],label+'duplicate frame ID '+id);
    let elapsed = sample.latencyCycles;
    if ('startCycle' in sample || 'endCycle' in sample) {
      need(cycle(sample.startCycle) && cycle(sample.endCycle) && sample.endCycle>=sample.startCycle,
        label+'invalid start/end cycles for frame '+id);
      const measured = sample.endCycle-sample.startCycle;
      need(elapsed===undefined || elapsed===measured,label+'inconsistent latency for frame '+id);
      elapsed = measured;
    }
    need(cycle(elapsed),label+'missing or invalid latency for frame '+id);
    const expectedArrival=spec.periodCycles===undefined ? spec.arrivalCycles?.[index] : spec.firstCycle+index*spec.periodCycles;
    const arrival='arrivalCycle' in sample ? sample.arrivalCycle : sample.startCycle;
    if(expectedArrival!==undefined) {
      need(cycle(arrival) && arrival===expectedArrival,label+'frame '+id+' arrival expected '+expectedArrival+', observed '+arrival);
    }
    if('arrivalCycle' in sample || spec.separateStart) {
      need(cycle(sample.arrivalCycle) && (spec.separateStart
        ? cycle(sample.startCycle) && sample.startCycle>=arrival
        : sample.startCycle===undefined || sample.startCycle===arrival),
        label+'arrivalCycle and startCycle disagree for frame '+id);
    }
    measuredFrames[index]={id,arrival,start:sample.startCycle ?? arrival,elapsed};
    if (elapsed>deadline) late++;
    worst = Math.max(worst,elapsed);
  }
  need(late===row.late && worst===row.max_cycles,
    label+'frame observations give '+late+'/'+expected+' late, worst '+worst+'; summary differs');
  return measuredFrames;
}

// P1a freezes requested work independently of the P1b implementation and its results.
function signedScheduleCases(profile) {
  const latency=profile.workload?.latency;
  if (record(latency) && 'hardDeadline' in latency) {
    need(typeof latency.hardDeadline==='boolean','schedule: hardDeadline must be boolean');
  }
  if (record(latency) && latency.hardDeadline===false) {
    need(profile.scheduleReceipt===undefined && profile.scheduleContract===undefined,
      'schedule: hardDeadline=false conflicts with scheduleReceipt or scheduleContract');
    return;
  }
  const hardDeclared=record(latency) && latency.hardDeadline===true;
  const deadline=latency?.maxCycles;
  if (!hardDeclared && deadline===undefined && profile.scheduleReceipt===undefined && profile.scheduleContract===undefined) return;
  need(!record(latency) || !Object.hasOwn(latency,'notApplicable'),'schedule: latency.notApplicable conflicts with hard timing evidence');
  if (deadline!==undefined) need(count(deadline),'schedule: missing positive deadline in cycles');
  const contract=profile.scheduleContract;
  need(record(contract?.cases) && Object.keys(contract.cases).length,
    'schedule: mandatory scenarios required at load review; scheduleReceipt required at design review');
  const cases=Object.entries(contract.cases).map(([name,raw])=>{
    const spec=record(raw) ? raw : {expect:raw};
    const caseDeadline=spec.deadlineCycles===undefined ? deadline : spec.deadlineCycles;
    need(name.trim() && ['onTime','late'].includes(spec.expect),'schedule: invalid required scenario '+name);
    need(count(caseDeadline),'schedule: missing positive deadline in cycles for '+name);
    if(deadline!==undefined) need(caseDeadline<=deadline,'schedule '+name+': case deadline '+caseDeadline+' exceeds workload.latency.maxCycles '+deadline);
    if(spec.kind!==undefined) need(['periodic','burst'].includes(spec.kind),'schedule: invalid cadence kind for '+name);
    const frames=signedFrameCount(contract,name,spec);
    if(spec.separateStart) {
      const start=String(latency?.startEvent??'').replace(/[\s_-]/g,'').toLowerCase();
      need(start && !['arrival','arrivalcycle','arrivaltime','inputarrival','到达','输入到达','到达时刻','到达拍'].includes(start),
        'schedule '+name+': separateStart requires a distinct latency startEvent');
    }
    return {name,expect:spec.expect,kind:spec.kind,deadlineCycles:caseDeadline,frames,frameIds:spec.frameIds,
      ...signedArrivals(spec,frames,'schedule '+name+': ')};
  });
  need(cases.some(c=>c.expect==='onTime'),'schedule: require at least one onTime case beside negative controls');
  return cases;
}

function checkSchedule(read,profile) {
  const cases=signedScheduleCases(profile);
  if(!cases) return;
  const contract=profile.scheduleContract;
  need(typeof profile.scheduleReceipt==='string' && Array.isArray(contract.inputs) && contract.inputs.length,
    'schedule: signed inputs, mandatory scenarios and scheduleReceipt required');
  const r=read(profile.scheduleReceipt).json();
  for(const f of scheduleInputFiles(contract,r)) need(read(f).hash()===r.inputs[f],'schedule: stale input '+f);
  const measured=checkScheduleRows(read,profile,cases,r);
  return require('./hdl-schedule-proof.cjs').verifySchedule(read,profile,r,measured,raw=>{
    const scenes=new Set(raw.rows.map(row=>row.scene));
    return checkScheduleRows(read,profile,cases.filter(c=>scenes.has(c.name)),raw);
  });
}

function checkScheduleRows(read,profile,cases,r) {
  const contract=profile.scheduleContract;
  const deadline=profile.workload?.latency?.maxCycles;
  need(['model','rtl'].includes(r.basis) && Array.isArray(r.rows),'schedule: missing basis or rows');
  if (r.deadlineCycles!==undefined) {
    const signed=deadline===undefined ? cases.some(c=>c.deadlineCycles===r.deadlineCycles) : r.deadlineCycles===deadline;
    need(count(r.deadlineCycles) && signed,'schedule: missing or changed deadline');
  }
  const rows=new Map();
  const measured=new Map();
  for(const row of r.rows){
    need(typeof row?.scene==='string' && row.scene.trim() && !rows.has(row.scene),'schedule: duplicate or invalid scenario '+row?.scene);
    rows.set(row.scene,row);
  }
  if(r.observations!==undefined) need(record(r.observations) && Object.keys(r.observations).every(n=>rows.has(n)),
    'schedule: unsigned or invalid observation scene');
  for(const spec of cases){
    const {name,expect,deadlineCycles:caseDeadline}=spec;
    const row=rows.get(name);
    need(row && count(row.frames) && Number.isSafeInteger(row.late) && row.late>=0 && row.late<=row.frames && number(row.max_cycles),'schedule: missing or invalid '+name);
    const receiptKind=row.kind===undefined ? r.kind : row.kind;
    if(receiptKind!==undefined) need(['periodic','burst'].includes(receiptKind),'schedule '+name+': invalid receipt cadence kind '+receiptKind);
    const inferred=spec.periodCycles!==undefined ? 'periodic' : undefined;
    if(receiptKind==='periodic' && spec.arrivalCycles)
      need(periodicCalendar(spec.arrivalCycles),'schedule '+name+': non-periodic arrivalCycles');
    if(spec.kind!==undefined || (inferred && receiptKind!==undefined)) need(receiptKind===(spec.kind ?? inferred),'schedule '+name+': receipt cadence kind '+(receiptKind??'missing')+' differs from contract '+(spec.kind ?? inferred));
    const reported=row.deadlineCycles===undefined ? r.deadlineCycles : row.deadlineCycles;
    if(contract.cases[name]?.deadlineCycles===undefined) need(reported!==undefined,'schedule '+name+': missing deadline');
    if(reported!==undefined) need(reported===caseDeadline,'schedule '+name+': receipt deadline '+reported+' differs from contract '+caseDeadline);
    measured.set(name,{kind:receiptKind ?? inferred,frames:checkScheduleFrames(read,r,spec,row)});
    need(expect==='onTime' ? row.late===0 : expect==='late' && row.late>0,
      'schedule '+name+': '+row.late+'/'+row.frames+' late, worst '+row.max_cycles+', deadline '+caseDeadline);
  }
  for(const name of rows.keys()) need(Object.hasOwn(contract.cases,name),'schedule: unsigned scenario '+name);
  return measured;
}

function normalizeShape(node, rowId, root = false) {
  if (Array.isArray(node)) return node.map(item => normalizeShape(item, rowId));
  if (!record(node)) return node;
  const isStorage = node.kind==='storage' || ['readPorts','writePorts'].some(k=>k in node) ||
    ('depth' in node && ('width' in node || root));
  if (isStorage) {
    const primitive = record(node.primitive) ? node.primitive.name : node.primitive;
    need(['depth','width','copies','readPorts'].every(k=>count(node[k])) && typeof primitive==='string' && primitive.trim(),
      rowId+': incomplete storage configuration');
  }
  const out = {};
  for (const [key, val] of Object.entries(node)) {
    if (IDENTITY_KEYS.has(key) && (root || 'instances' in node || isStorage)) {
      need(typeof val === 'string' && val.trim(), rowId + ': invalid ' + key);
      continue;
    }
    out[key] = key==='primitive' ? val : normalizeShape(val, rowId);
  }
  return out;
}

function checkReuse(read,rows){
  if(rows===undefined)return;
  need(Array.isArray(rows) && rows.length,'budgetReuse requires rows');
  const ids=new Set();
  const evidence=new Map();
  for(const row of rows){
    need(typeof row.id==='string' && row.id.trim() && !ids.has(row.id),'duplicate or missing budget reuse id');
    ids.add(row.id);
    for(const ref of [row.baseline,row.target]) need(Array.isArray(ref.path) && ref.path.every(key=>typeof key==='string' || Number.isSafeInteger(key) && key>=0),row.id+': missing shape path');
    need(read(row.baseline.file).file!==read(row.target.file).file ||
      !isDeepStrictEqual(row.baseline.path.map(String),row.target.path.map(String)),row.id+': target points to baseline configuration');
    const shapes=[row.baseline,row.target].map((ref,i)=>{
      const doc=read(ref.file);
      if(!i)need(doc.hash()===ref.sha256,row.id+': stale baseline');
      let shape=doc.json();
      for(const key of ref.path){need(shape && typeof shape==='object' && Object.hasOwn(shape,key),row.id+': missing shape');shape=shape[key];}
      need(record(shape) && count(shape.instances),row.id+': missing instance count');
      return normalizeShape(shape,row.id,true);
    });
    for(const key of new Set(shapes.flatMap(Object.keys))){
      need(isDeepStrictEqual(shapes[0][key],shapes[1][key]),row.id+': re-estimate '+key);
    }
    const {report,runId,reviewSha256}=row.baseline;
    if(report!==undefined || runId!==undefined || reviewSha256!==undefined) {
      need(report,row.id+': missing historical utilization report');
      const selection=measuredResources(read,report,report,row.id);
      const provenance=require('./hdl-leaf-ooc.cjs').verifyBaseline(read.root,row.baseline);
      evidence.set(row.id,{...selection,provenance});
    }
  }
  return evidence;
}
module.exports={checkCapacity,checkCapacityDocument,checkRates,checkSchedule,checkReuse,findCapacityLedgers,nativeMetrics,scheduleInputFiles,signedScheduleCases};

