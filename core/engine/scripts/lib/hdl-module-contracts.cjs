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
    const limit=tap.maxErrorLsb??0;
    requireValue(Number.isSafeInteger(limit) && limit>=0,label+': invalid LSB tolerance');
    const ranged=tap.minLatencyCycles!==undefined || tap.maxLatencyCycles!==undefined;
    if(ranged) requireValue(tap.mode==='transaction' && Number.isSafeInteger(tap.minLatencyCycles) &&
      Number.isSafeInteger(tap.maxLatencyCycles) && tap.minLatencyCycles>=0 && tap.maxLatencyCycles>=tap.minLatencyCycles,label+': invalid latency interval');
    requireValue(Array.isArray(tap.lanes) && tap.lanes.length && tap.lanes.every(nonempty) && new Set(tap.lanes).size===tap.lanes.length,label+': invalid lane order');
    const file=bound(root,tap.reference,label);
    const ref=JSON.parse(fs.readFileSync(file,'utf8'));
    requireValue(ref.stage===tap.stage && isDeepStrictEqual(ref.lanes,tap.lanes) && Array.isArray(ref.samples) && ref.samples.length,label+': reference stage, lanes or samples differ');
    if (!result) continue;
    const raw=bound(root,result.observations?.[port],label);
    requireValue(raw!==file,label+': observed and reference share an artifact');
    const obs=JSON.parse(fs.readFileSync(raw,'utf8'));
    requireValue(obs.port===port && isDeepStrictEqual(obs.lanes,tap.lanes),label+': port or lane order differs');
    requireValue(Array.isArray(obs.samples) && obs.samples.length===ref.samples.length,label+': sample count differs');
    const ids=new Set();
    for (const [i,a] of ref.samples.entries()){
      const b=obs.samples[i];
      requireValue((Number.isSafeInteger(a.id)||nonempty(a.id)) && !ids.has(a.id) && b?.id===a.id,label+': transaction id at sample '+i);
      ids.add(a.id);
      requireValue(Array.isArray(a.values) && Array.isArray(b.values) && a.values.length===tap.lanes.length && b.values.length===a.values.length,label+': lane count at sample '+i);
      for(const [lane,v] of a.values.entries()){
        const actual=b.values[lane], message=label+': sample '+i+' lane '+tap.lanes[lane]+' expected '+v+' got '+actual;
        requireValue(exactWord(v) && exactWord(actual),message);
        const delta=BigInt(v)-BigInt(actual);
        requireValue(delta<=BigInt(limit) && -delta<=BigInt(limit),message);
      }
      if(tap.mode==='fixed' || ranged){
        const latency=b.cycle-a.cycle;
        requireValue(Number.isSafeInteger(a.cycle) && Number.isSafeInteger(b.cycle) &&
          (ranged ? latency>=tap.minLatencyCycles && latency<=tap.maxLatencyCycles : latency===tap.latencyCycles),label+': latency differs at sample '+i);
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
    return timing;
  }
  const {readTiming,field,devicePackage}=require('../hdl-physical-preflight.cjs');
  requireValue(field(report,'Design')===spec.top && devicePackage(field(report,'Device')??'')===devicePackage(spec.part) &&
    /^(?:Synthesized|Fully Routed|Routed|Physopt postRoute)$/i.test(field(report,'Design State')??''),label+': wrong native design, device or stage');
  const speedGrade=/-([0-9]+)/.exec(spec.part)?.[1];
  if(speedGrade) requireValue(/^-(\d+)/.exec(field(report,'Speed File')??'')?.[1]===speedGrade,label+': wrong or unverified speed grade');
  return readTiming(report);
}
function leafTiming(root,mod,spec,result,runtimeInputs){
  const label=mod+' leaf timing';
  const rtl=runtimeInputs.filter(f=>/^(?:01_src\/00_hdl|rtl)\//i.test(f) && /\.(?:svh?|vh?)$/i.test(f));
  requireValue(spec && typeof spec.required==='boolean',label+': P3 risk decision missing');
  if(!spec.required){
    requireValue(nonempty(spec.reason),label+': missing low-risk rationale');
    if(result){
      const files=[...rtl,...(spec.inputs??[]),`01_src/00_hdl/${mod}/${mod}.sv`,`01_src/00_hdl/${mod}.sv`,`rtl/${mod}.sv`,
        `01_src/00_hdl/${mod}/${mod}.v`,`01_src/00_hdl/${mod}.v`,`rtl/${mod}.v`];
      const sources=[...new Set(files.filter(f=>/\.(?:svh?|vh?)$/i.test(f)).map(f=>projectFile(root,f)).filter(Boolean))];
      for(const file of sources.filter(f=>/\.(?:sv|v)$/i.test(f))){
        const {metrics,violations}=require('../hdl-lint/logic-analyzer.cjs').analyzeFile(file,{packageFiles:sources,maxLogicLevels:spec.maxLogicLevels,maxFanout:spec.maxFanout});
        const risk=violations.find(v=>['宽乘法风险','未解析的包'].includes(v.type));
        requireValue(!risk && metrics.multiplyChain<2 &&
          !(spec.maxLogicLevels!==undefined && metrics.maxLogicLevel>spec.maxLogicLevels) &&
          !(spec.maxFanout!==undefined && metrics.maxFanout>spec.maxFanout),
          label+': '+file+' '+(risk?.detail??'arithmetic chain or control exceeds reviewed assumptions')+'; qualify target OOC');
      }
    }
    return;
  }
  requireValue(nonempty(spec.top) && nonempty(spec.part) && nonempty(spec.clock) && Number.isFinite(spec.periodNs) && spec.periodNs>0 && Array.isArray(spec.inputs) && spec.inputs.length,label+': incomplete OOC target');
  if(!result)return;
  const receipt=result.leafTiming;
  requireValue(receipt && receipt.part===spec.part && receipt.top===spec.top,label+': unverified OOC target');
  for(const f of new Set([...spec.inputs,...rtl]))bound(root,{file:f,sha256:receipt.inputs?.[f]},label);
  const report=fs.readFileSync(bound(root,receipt.report,label),'utf8');
  const t=readLeafReport(report,spec,label);
  for(const [clock,period] of [[spec.clock,spec.periodNs],...Object.entries(spec.additionalClocks??{})]){
    requireValue(Number.isFinite(period) && period>0 && t.clocks?.[clock]===period,label+': unverified clock '+clock+' at '+period+' ns');
  }
  const meetsTiming=[t.setupTotal,t.holdTotal].every(x=>Number.isSafeInteger(x) && x>0) &&
    [t.wns,t.whs].every(x=>Number.isFinite(x) && x>=0) && t.failingSetup===0 && t.failingHold===0 &&
    t.checks.no_clock===0 && t.checks.unconstrained_internal_endpoints===0;
  if(!meetsTiming){
    let reason=label+': coverage or native slack failed for '+spec.clock+' WNS='+t.wns+' WHS='+t.whs;
    if(receipt.methodology){
      const text=fs.readFileSync(bound(root,receipt.methodology,label),'utf8');
      const ids=[...new Set(text.match(/\b(?:DPIP|DPOP)-\d+\b|\bSynth 8-\d+\b/gi)??[])];
      if(ids.length)reason+='; see '+receipt.methodology.file+' ('+ids.join(', ')+')';
    }
    throw Error(reason);
  }
}
function checkModuleContract(root,mod,plan,result,runtimeInputs=[]){
  const managed=Object.hasOwn(plan.modules??{},mod);
  if(managed || plan.observations) observations(root,mod,plan.observations?.[mod],result);
  if(managed || plan.leafTiming) leafTiming(root,mod,plan.leafTiming?.[mod],result,runtimeInputs);
}
module.exports={checkModuleContract};

