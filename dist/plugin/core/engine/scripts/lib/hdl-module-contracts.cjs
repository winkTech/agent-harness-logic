'use strict';
const fs=require('node:fs');
const {createHash}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const {projectFile}=require('./hdl-phase-readiness.cjs');

function requireValue(test,message){if(!test)throw Error(message);}
function digest(file){return createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
function bound(root,ref,context){
  const file=projectFile(root,ref?.file);
  requireValue(file && digest(file)===ref.sha256,context+': missing or stale '+(ref?.file??'artifact'));
  return file;
}
const nonempty=s=>typeof s==='string' && s.trim();
const exactWord=v=>Number.isSafeInteger(v) || typeof v==='string' && /^(?:-?\d+|0x[\da-f]+)$/i.test(v);
function observations(root,mod,taps,result){
  requireValue(Array.isArray(taps) && taps.length,mod+': P3 observation contracts missing');
  const ports=new Set();
  for(const tap of taps){
    const port=tap.port, label=mod+'/'+port+' -> '+tap.stage;
    requireValue(nonempty(port) && nonempty(tap.stage) && !ports.has(port),label+': invalid or duplicate port');
    ports.add(port);
    requireValue(['fixed','transaction'].includes(tap.mode) && (tap.mode!=='fixed' || Number.isSafeInteger(tap.latencyCycles) && tap.latencyCycles>=0),label+': invalid timing mode');
    const hasExactLatency=tap.latencyCycles!==undefined;
    if(hasExactLatency) requireValue(Number.isSafeInteger(tap.latencyCycles) && tap.latencyCycles>=0,label+': invalid latencyCycles');
    const limit=tap.maxErrorLsb??0;
    requireValue(Number.isSafeInteger(limit) && limit>=0,label+': invalid LSB tolerance');
    const ranged=tap.minLatencyCycles!==undefined || tap.maxLatencyCycles!==undefined;
    if(ranged) requireValue(tap.mode==='transaction' && !hasExactLatency && Number.isSafeInteger(tap.minLatencyCycles) &&
      Number.isSafeInteger(tap.maxLatencyCycles) && tap.minLatencyCycles>=0 && tap.maxLatencyCycles>=tap.minLatencyCycles,label+': invalid latency interval');
    const unboundedWaived=tap.unboundedLatencyReason!==undefined;
    if(unboundedWaived) requireValue(tap.mode==='transaction' && !hasExactLatency && !ranged && nonempty(tap.unboundedLatencyReason),label+': invalid unboundedLatencyReason');
    requireValue(Array.isArray(tap.lanes) && tap.lanes.length && tap.lanes.every(nonempty) && new Set(tap.lanes).size===tap.lanes.length,label+': invalid lane order');
    const file=bound(root,tap.reference,label);
    const ref=JSON.parse(fs.readFileSync(file,'utf8'));
    requireValue(ref.stage===tap.stage && isDeepStrictEqual(ref.lanes,tap.lanes) && Array.isArray(ref.samples) && ref.samples.length,label+': reference stage, lanes or samples differ');
    let obs;
    if(result){
      const raw=bound(root,result.observations?.[port],label);
      requireValue(raw!==file,label+': observed and reference share an artifact');
      obs=JSON.parse(fs.readFileSync(raw,'utf8'));
      requireValue(obs?.port===port && isDeepStrictEqual(obs.lanes,tap.lanes),label+': port or lane order differs');
      requireValue(Array.isArray(obs.samples) && obs.samples.length===ref.samples.length,label+': sample count differs');
    }
    const ids=new Set();
    const streamTimed=tap.mode==='fixed' || hasExactLatency || ranged ||
      ref.samples.some(s=>s?.cycle!==undefined) || obs?.samples.some(s=>s?.cycle!==undefined);
    if(streamTimed && tap.mode==='transaction' && !hasExactLatency && !ranged)
      requireValue(unboundedWaived,label+': timed transaction observation requires minLatencyCycles/maxLatencyCycles, latencyCycles or unboundedLatencyReason');
    for (const [i,a] of ref.samples.entries()){
      const b=obs?.samples[i];
      requireValue(a && (Number.isSafeInteger(a.id)||nonempty(a.id)) && !ids.has(a.id) && (!obs || b?.id===a.id),label+': transaction id at sample '+i);
      ids.add(a.id);
      requireValue(Array.isArray(a.values) && a.values.length===tap.lanes.length && (!obs || (Array.isArray(b.values) && b.values.length===a.values.length)),label+': lane count at sample '+i);
      for(const [lane,v] of a.values.entries()){
        requireValue(exactWord(v),label+': invalid Golden word at sample '+i+' lane '+lane);
        if(!obs) continue;
        const actual=b.values[lane], message=label+': sample '+i+' lane '+tap.lanes[lane]+' expected '+v+' got '+actual;
        requireValue(exactWord(actual),message);
        const delta=BigInt(v)-BigInt(actual);
        requireValue(delta<=BigInt(limit) && -delta<=BigInt(limit),message);
      }
      if(streamTimed){
        requireValue(Number.isSafeInteger(a.cycle) && a.cycle>=0 &&
          (i===0 || a.cycle>=ref.samples[i-1].cycle) &&
          (!obs || (Number.isSafeInteger(b.cycle) && b.cycle>=a.cycle && (i===0 || b.cycle>=obs.samples[i-1].cycle))),label+': missing or non-causal cycle at sample '+i);
        if(obs && !unboundedWaived){
          const latency=b.cycle-a.cycle;
          requireValue(ranged ? latency>=tap.minLatencyCycles && latency<=tap.maxLatencyCycles : latency===tap.latencyCycles,label+': latency differs at sample '+i);
        }
      }
    }
  }
}
// A project can bind fields of its tool's machine-readable native report at P3.
// Read only recorded fields; literals and computed expressions are not supported.
function readLeafReport(report,spec,label){
  if(spec.nativeJson){
    const raw=JSON.parse(report.replace(/^\uFEFF/,''));
    function field(key){
      const path=spec.nativeJson.fields?.[key];
      requireValue(Array.isArray(path) && path.length,label+': missing report field '+key);
      let value=raw;
      for(const part of path){
        requireValue(value && typeof value==='object' && Object.hasOwn(value,part),label+': missing native '+key);
        value=value[part];
      }
      return value;
    }
    requireValue(nonempty(spec.nativeJson.stage) && field('top')===spec.top && field('part')===spec.part &&
      field('stage')===spec.nativeJson.stage,label+': wrong native design, device or stage');
    const timing=Object.fromEntries(['wns','whs','failingSetup','failingHold','setupTotal','holdTotal','clocks'].map(k=>[k,field(k)]));
    timing.checks={no_clock:field('noClock'),unconstrained_internal_endpoints:field('unconstrained')};
    const pulseKeys=['wpws','tpws','failingPulse','pulseTotal'];
    if(pulseKeys.some(key=>Object.hasOwn(spec.nativeJson.fields,key))){
      const [wpws,tpws,failing,total]=pulseKeys.map(field);
      requireValue(Number.isFinite(wpws) && Number.isFinite(tpws) && Number.isSafeInteger(total) && total>=0 &&
        Number.isSafeInteger(failing) && failing>=0 && failing<=total,label+': invalid native pulse-width coverage');
      timing.pulseWidth={wpws,tpws,failing,total};
    }
    if(spec.nativeJson.fields.timingMet) timing.nativeFailure=field('timingMet')!==true;
    return timing;
  }
  const {readTiming,field,devicePackage}=require('../hdl-physical-preflight.cjs');
  requireValue(field(report,'Design')===spec.top && devicePackage(field(report,'Device')??'')===devicePackage(spec.part) &&
    /^(?:Synthesized|Fully Routed|Routed|Physopt postRoute)$/i.test(field(report,'Design State')??''),label+': wrong native design, device or stage');
  const speedGrade=/-([0-9]+)/.exec(spec.part)?.[1];
  if(speedGrade) requireValue(/^-(\d+)/.exec(field(report,'Speed File')??'')?.[1]===speedGrade,label+': wrong or unverified speed grade');
  const timing=readTiming(report);
  requireValue(timing.pulseWidth,label+': missing native pulse-width coverage');
  return timing;
}
function leafTiming(root,mod,spec,result,runtimeInputs,opts={}){
  const label=mod+' leaf timing';
  const rtl=runtimeInputs.filter(f=>/^(?:01_src\/00_hdl|rtl)\//i.test(f) && /\.(?:svh?|vh?)$/i.test(f));
  requireValue(spec && typeof spec.required==='boolean',label+': P3 risk decision missing');
  const analyzer=require('../hdl-lint/logic-analyzer.cjs');
  const options=analyzer.screeningOptions(spec);
  if(!spec.required){
    requireValue(nonempty(spec.reason),label+': missing low-risk rationale');
    if(spec.inputs!==undefined) requireValue(Array.isArray(spec.inputs) && spec.inputs.every(nonempty),label+': invalid P3 inputs');
    if(result){
      for(const f of spec.inputs??[]) requireValue(projectFile(root,f),label+': missing P3 input '+f);
      const sources=analyzer.moduleSources(root,mod,[...rtl,...(spec.inputs??[])]);
      for(const file of sources.filter(f=>/\.(?:sv|v)$/i.test(f))){
        const report=analyzer.analyzeFile(file,{...options,packageFiles:sources});
        requireValue(!report.error,label+': '+report.error);
        const risk=report.violations.find(v=>v.severity==='HIGH');
        if(risk) {
          const unknown=report.violations.find(v=>v.timingStatus==='unverified');
          const detail=unknown && unknown!==risk ? risk.detail+' '+unknown.detail : risk.detail;
          const error=Error(label+': '+file+' '+detail+'; qualify target OOC');
          if(unknown) error.timingStatus='unverified';
          throw error;
        }
      }
    }
    return {timingStatus:'not-required'};
  }
  requireValue(nonempty(spec.top) && nonempty(spec.part) && nonempty(spec.clock) && Number.isFinite(spec.periodNs) && spec.periodNs>0 && Array.isArray(spec.inputs) && spec.inputs.length,label+': incomplete OOC target');
  if(!result)return {timingStatus:'planned'};
  const receipt=result.leafTiming;
  if(receipt?.status==='unverified'){
    requireValue(nonempty(receipt.reason),label+': unverified leafTiming requires a tool-unavailable reason');
    for(const f of new Set([...spec.inputs,...rtl]))bound(root,{file:f,sha256:receipt.inputs?.[f]},label);
    if(opts.allowUnverifiedTiming===true) return {timingStatus:'unverified',reason:receipt.reason.trim()};
    const err=Error(label+': timingStatus=unverified ('+receipt.reason.trim()+'); physical OOC signoff remains pending');
    err.timingStatus='unverified';
    throw err;
  }
  requireValue(receipt && receipt.part===spec.part && receipt.top===spec.top,label+': unverified OOC target');
  for(const f of new Set([...spec.inputs,...rtl]))bound(root,{file:f,sha256:receipt.inputs?.[f]},label);
  const report=fs.readFileSync(bound(root,receipt.report,label),'utf8');
  const t=readLeafReport(report,spec,label);
  for(const [clock,period] of [[spec.clock,spec.periodNs],...Object.entries(spec.additionalClocks??{})]){
    requireValue(Number.isFinite(period) && period>0 && t.clocks?.[clock]===period,label+': unverified clock '+clock+' at '+period+' ns');
  }
  const meetsTiming=[t.setupTotal,t.holdTotal].every(x=>Number.isSafeInteger(x) && x>0) &&
    [t.wns,t.whs].every(x=>Number.isFinite(x) && x>=0) && t.failingSetup===0 && t.failingHold===0 &&
    t.checks.no_clock===0 && t.checks.unconstrained_internal_endpoints===0 && !t.nativeFailure &&
    !require('../hdl-physical-preflight.cjs').failedPulseWidth(t.pulseWidth);
  if(!meetsTiming){
    let reason=label+': coverage or native slack failed for '+spec.clock+' WNS='+t.wns+' WHS='+t.whs+(t.pulseWidth?' WPWS='+t.pulseWidth.wpws:'');
    if(receipt.methodology){
      const text=fs.readFileSync(bound(root,receipt.methodology,label),'utf8');
      const ids=[...new Set(text.match(/\b(?:DPIP|DPOP)-\d+\b|\bSynth 8-\d+\b/gi)??[])];
      if(ids.length)reason+='; see '+receipt.methodology.file+' ('+ids.join(', ')+')';
    }
    throw Error(reason);
  }
  require('./hdl-leaf-ooc.cjs').verifyLeafRun(root,mod,spec,receipt);
  return {timingStatus:'verified'};
}
function checkModuleContract(root,mod,plan,result,runtimeInputs=[],opts={}){
  requireValue(plan && typeof plan==='object' && !Array.isArray(plan),mod+': invalid P3 plan');
  const managed=Object.hasOwn(plan.modules??{},mod);
  requireValue(plan.modules===undefined || managed,mod+': module absent from P3 plan');
  if(managed || plan.observations) observations(root,mod,plan.observations?.[mod],result);
  return leafTiming(root,mod,plan.leafTiming?.[mod],result,runtimeInputs,opts);
}
module.exports={checkModuleContract};

