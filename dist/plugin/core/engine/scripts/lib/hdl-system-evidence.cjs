'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {projectFile} = require('./hdl-phase-readiness.cjs');

const designFile = '06_doc/hdl-design-profile.json';
const simulationFile = '06_doc/simulation-profile.json';
const coverageFile = 'var/workflow/p3-plan.json';
const registryFile = 'var/workflow/system-regression.json';
const regressionFile = 'var/workflow/p6/regression.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function artifact(root, name) {
  const file = projectFile(root, name);
  if (!file) throw new Error('Missing or empty project artifact: ' + name);
  return fs.readFileSync(file);
}

function artifactDigest(root, relative) {
  const file = projectFile(root,relative);
  if (!file) throw new Error('Missing measured artifact: '+relative);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file,'r');
  try {
    let size;
    while ((size = fs.readSync(fd,buffer,0,buffer.length,null)) > 0) {
      hash.update(buffer.subarray(0,size));
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function json(bytes) {
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

function systemCases(plan) {
  const cases = plan?.systemEvidence;
  if (!cases || typeof cases !== 'object' || Array.isArray(cases) || !Object.keys(cases).length ||
      Object.keys(cases).some(id => !/^[\w./-]+$/.test(id))) throw new Error('P3 plan lacks named mandatory system scenarios');
  return Object.keys(cases).sort();
}

function workloadDigest(profile, scope) {
  const work = profile?.workload;
  require('./hdl-design-contracts.cjs').checkRates(work?.sampleInterfaces);
  if (!work || typeof work !== 'object' || Array.isArray(work))
    throw new Error('P1a requires a structured workload with peakRate, sustainedRate, maxBurst and latency');
  const described = value => typeof value === 'string' && /[\p{L}\p{N}]/u.test(value) &&
    !/^(?:tbd|todo|none|n\/?a|unknown|unspecified|pending|待定|不适用|无)$/i.test(value.trim());
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const waived = key => {
    const item = work[key];
    if (!record(item) || !Object.hasOwn(item,'notApplicable')) return false;
    if (Object.keys(item).length !== 1 || !described(item.notApplicable))
      throw new Error('P1a workload.'+key+' needs a specific notApplicable reason');
    return true;
  };
  const peak = !waived('peakRate'), sustained = !waived('sustainedRate');
  const burst = !waived('maxBurst'), timed = !waived('latency');
  if (!peak && !sustained && !burst && !timed) throw new Error('P1a workload cannot waive every boundary');
  if ((peak || sustained) && (typeof work.rateUnit !== 'string' || !/^[\p{L}][\p{L}\p{N}_-]*\/(?:s|ms|us|µs|ns|cycles?|clocks?)$/u.test(work.rateUnit)))
    throw new Error('P1a workload.rateUnit needs a count per time or cycle');
  if (peak && (!Number.isFinite(work.peakRate) || work.peakRate <= 0))
    throw new Error('P1a workload.peakRate must be positive');
  if (sustained && (!Number.isFinite(work.sustainedRate?.value) || work.sustainedRate.value < 0 ||
      !described(work.sustainedRate.window))) throw new Error('P1a workload.sustainedRate needs value and averaging window');
  if (peak && sustained && work.sustainedRate.value > work.peakRate)
    throw new Error('P1a workload.sustainedRate exceeds peakRate');
  if (burst && (!Number.isSafeInteger(work.maxBurst?.count) || work.maxBurst.count <= 0 ||
      !described(work.maxBurst.unit))) throw new Error('P1a workload.maxBurst needs a positive count and unit');
  if (timed && (!described(work.latency?.startEvent) || !described(work.latency?.endEvent) ||
      work.latency.startEvent.trim() === work.latency.endEvent.trim() ||
      (Object.hasOwn(work.latency,'maxCycles') && (!Number.isSafeInteger(work.latency.maxCycles) || work.latency.maxCycles <= 0))))
    throw new Error('P1a workload.latency needs distinct startEvent and endEvent and a positive maxCycles if specified');
  return sha(JSON.stringify([scope,work]));
}

function readReleaseTarget(profile) {
  if (!Object.hasOwn(profile, 'releaseTarget')) return null;
  const target = profile.releaseTarget;
  if (!['board','ooc'].includes(target?.scope) || typeof target.top !== 'string' || !/^[A-Za-z_][\w$]*$/.test(target.top) ||
      typeof target.part !== 'string' || !target.part.trim() || typeof target.strictReceipt !== 'string' ||
      !target.strictReceipt.trim()) throw new Error('Physical release requires signed scope, top, part and strictReceipt');
  if (target.busSkewContract !== undefined && (typeof target.busSkewContract !== 'string' || !target.busSkewContract.trim()))
    throw new Error('Physical bus skew signoff requires a project contract path');
  return {scope:target.scope,top:target.top,part:target.part,strictReceipt:target.strictReceipt,
    ...(target.busSkewContract ? {busSkewContract:target.busSkewContract} : {})};
}

// P4 can approve integration while retaining strict coding or implementation debt.
// A product request must instead present the reviewed, current-source strict receipt.
function checkStrictRelease(root, target, simulation) {
  const bytes = artifact(root,target.strictReceipt);
  const strict = json(bytes);
  if (strict.strict_release_eligible !== true || strict.receipt?.release_eligible === false ||
      strict.receipt?.hdl_redlines?.passed === false) throw new Error('P4 strict release denied by signed receipt');
  if (strict.top !== target.top || strict.part !== target.part) throw new Error('P4 strict release top or part differs from signed target');
  if (target.scope === 'ooc' && (strict.scope !== 'ooc' || target.top !== simulation.dutTop) ||
      strict.scope !== undefined && strict.scope !== target.scope) throw new Error('P4 strict release scope or system DUT differs from signed target');
  const topSource = strict.topSource || (target.top === simulation.dutTop && simulation.topSource);
  if (target.scope === 'ooc' && topSource !== simulation.topSource) throw new Error('OOC receipt must use the signed system DUT source');
  const declarations = topSource && artifact(root,topSource).toString('utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,'')
    .matchAll(/\bmodule\s+(?:(?:automatic|static)\s+)?([A-Za-z_][\w$]*)/g);
  if (!declarations || !Array.from(declarations,m=>m[1]).includes(target.top))
    throw new Error('P4 strict release missing current top declaration');
  const plan = json(artifact(root,'var/workflow/simulation-preflight.json'));
  const inputs = require('../hdl-simulation-preflight.cjs').compiledInputs(root,simulation,plan.testbench);
  const bound = new Set([...inputs.filter(f => f !== plan.testbench), topSource, ...Object.keys(strict.source_hashes || {})]);
  for (const name of bound) {
    if (strict.source_hashes?.[name] !== sha(artifact(root,name))) throw new Error('P4 strict release source changed or unbound: '+name);
  }
  return sha(bytes);
}

function checkRegressionRegistry(root, cases) {
  const registry = json(artifact(root, registryFile));
  // The registry names test entrypoints. Project-controlled paths are never executed by the gate.
  const inputs = Object.create(null);
  const deps = registry.dependencies === undefined ? {} : registry.dependencies;
  if (!deps || typeof deps !== 'object' || Array.isArray(deps) ||
      Object.keys(deps).some(id => !Object.hasOwn(registry.cases || {},id)))
    throw new Error('Regression dependencies must map registered scenario IDs to project files');
  for (const id of cases) {
    const entry = registry.cases?.[id];
    if (!projectFile(root, entry) || !/(?:\.(?:sv|v|vhd|vhdl|py|m|tcl|do|sh|cmd|bat|ps1|c?js|mjs|mk)|(?:^|[/\\])(?:GNUmakefile|Makefile))$/i.test(entry))
      throw new Error('No runnable regression entry registered for ' + id);
    inputs[entry] ??= sha(artifact(root, entry));
    if (Object.hasOwn(deps,id)) {
      if (!Array.isArray(deps[id]) || deps[id].some(file => typeof file !== 'string' || !file.trim()))
        throw new Error('Regression dependencies must be a list of input files for '+id);
      for (const file of deps[id]) inputs[file] ??= sha(artifact(root,file));
    }
  }
  return sha(JSON.stringify([cases.map(id => Object.hasOwn(deps,id)
    ? [id, registry.cases[id],deps[id]] : [id, registry.cases[id]]), inputs]));
}

// A case writer can put its measured result immediately before its coverage marker.
// Only that result's direct evidence list belongs to the named case in a shared log.
function loggedEvidence(lines) {
  const byMarker = new Map();
  for (let i=1; i<lines.length; i++) {
    if (!lines[i].startsWith('SYSTEM_COVERAGE ') || !lines[i-1].startsWith('{')) continue;
    const match = /^SYSTEM_COVERAGE ([\w./-]+) (\d+)$/.exec(lines[i]);
    if (!match) continue;
    let row;
    try { row=JSON.parse(lines[i-1]); } catch { continue; }
    if (!/^PASS(?:_|$)/.test(row.status) || row.hits!==Number(match[2]) || !Array.isArray(row.evidence)) continue;
    if (!byMarker.has(lines[i])) byMarker.set(lines[i],[]);
    for (const ref of row.evidence) byMarker.get(lines[i]).push(ref);
  }
  return byMarker;
}

function checkSystemRegression(root, receipt, cases, p5Digest, registryDigest) {
  const failures = [];
  if (!/^[a-f0-9]{64}$/.test(p5Digest || '') || receipt?.integration_sha256 !== p5Digest)
    failures.push('P6 is missing the current P5 evidence digest');
  if (receipt?.registry_sha256 !== registryDigest || !registryDigest) failures.push('P6 regression entrypoints changed or unbound');
  if (receipt?.status !== 'PASS' || receipt.mismatches !== 0 || !Number.isSafeInteger(receipt.compared_points) ||
      receipt.compared_points <= 0) failures.push('P6 has no passing comparisons');
  const logs = new Set();
  const readLogs = new Map();
  const digests = new Map();
  for (const id of cases) {
    const run = receipt?.system_runs?.[id];
    if (!run || run.exitCode !== 0 || !Number.isSafeInteger(run.hits) || run.hits <= 0 ||
        typeof run.log !== 'string') { failures.push('Missing actual system run: ' + id); continue; }
    try {
      if (!readLogs.has(run.log)) {
        const bytes = artifact(root, run.log);
        const {decode,nativeFailures} = require('../hdl-simulation-preflight.cjs');
        const text = decode(bytes);
        const lines=text.split(/\r?\n/).map(line=>line.trim().replace(/^#\s+/, '')).filter(Boolean);
        readLogs.set(run.log, {hash:sha(bytes),lines:new Set(lines),evidence:loggedEvidence(lines),
          failed:nativeFailures(text,'0').length > 0});
      }
      const log = readLogs.get(run.log);
      const marker = 'SYSTEM_COVERAGE ' + id + ' ' + run.hits;
      if (log.failed || log.hash !== run.sha256 || !log.lines.has('P5_EVIDENCE ' + p5Digest) ||
          !log.lines.has(marker)) throw new Error('log does not confirm this run');
      const reported=new Map();
      if (Object.hasOwn(run,'artifacts')) {
        if (!Array.isArray(run.artifacts)) throw new Error('Invalid system run artifacts');
        for (const ref of run.artifacts) {
          if (typeof ref?.path !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256 || '')) throw new Error('Invalid measured artifact reference');
          if (!digests.has(ref.path)) digests.set(ref.path,artifactDigest(root,ref.path));
          if (digests.get(ref.path) !== ref.sha256) throw new Error('Changed measured artifact: '+ref.path);
          reported.set(ref.path,ref.sha256);
        }
      }
      for (const ref of log.evidence.get(marker) || []) {
        if (typeof ref?.path!=='string' || !/^[a-f0-9]{64}$/.test(ref.sha256 || ''))
          throw new Error('Invalid measured artifact reference in system log');
        if (reported.get(ref.path)!==ref.sha256) throw new Error('Measured artifact from system log missing or different: '+ref.path);
      }
      logs.add(run.log);
    } catch (e) { failures.push(id + ': ' + e.message); }
  }
  return {ok:!failures.length, failures, cases, logs:[...logs]};
}

function checkSystemPhase(root, stage, {p5Digest, modules = []} = {}) {
  const out = {stage, failures:[]};
  try {
    const design = artifact(root, designFile);
    const profile = json(design);
    const scope = Array.isArray(profile?.checks) ? profile.checks.filter(row => row?.kind === 'scope') : [];
    const scopeSources = [...new Set(scope.map(row => row.file))].map(file => [file,sha(artifact(root,file))]);
    out.loadScopeSha256 = workloadDigest(profile,[scope,scopeSources]);
    if (stage === 'load') {
      const checked = require('../hdl-design-preflight.cjs').checkDesignPreflight(root,
        {checks:scope,notApplicable:{probe:'device probing follows in microarchitecture'}},'design');
      return {...out,scopeSha256:out.loadScopeSha256,ok:checked.ok,failures:checked.failures};
    }
    const simulation = artifact(root, simulationFile);
    const coverage = artifact(root, coverageFile);
    const budgets=(profile.checks??[]).filter(row=>row.kind==='probe' && (row.capacityLedger===true ||
      row.assertions?.some(rule=>rule.path?.[0]==='remaining'))).map(row=>row.file);
    const external=new Set([...budgets,profile.scheduleReceipt,...(profile.scheduleContract?.inputs??[]),
      ...(profile.budgetReuse??[]).flatMap(row=>[row.baseline.file,row.target.file])].filter(Boolean));
    const signed=[design,simulation,coverage].map(sha);
    for(const name of [...external].sort()) signed.push([name,artifactDigest(root,name)]);
    out.scopeSha256 = sha(JSON.stringify(signed));
    const cases = systemCases(json(coverage));
    out.cases = cases;
    const simSpec = json(simulation)?.simulation;
    require('../hdl-simulation-preflight.cjs').checkSignedSpec(simSpec);
    out.releaseTarget = readReleaseTarget(profile);
    if (['design','vectors','integration'].includes(stage)) {
      const {checkDesignPreflight,checkFieldSources} = require('../hdl-design-preflight.cjs');
      const checked = checkDesignPreflight(root, profile, stage);
      out.failures.push(...checked.failures);
      if (!checked.ok && !checked.failures.length) out.failures.push('Design preflight rejected ' + stage);
      out.failures.push(...checkFieldSources(root,profile).failures);
    }
    if (stage !== 'design') out.registrySha256 = checkRegressionRegistry(root, cases);
    if (stage === 'physical') {
      const name = '04_prj/rpt/flow_summary.json';
      const summary = json(artifact(root,name));
      const stageName = summary.stages_run?.includes('route') ? 'route' : 'synth';
      const scope = summary.mode === 'ooc' ? 'ooc' : 'board';
      const checked = require('../hdl-physical-preflight.cjs').checkPhysicalReports(path.dirname(projectFile(root,name)),{
        stage:stageName,scope,part:summary.part,top:summary.top,minWns:0,minWhs:0,requireCdc:true});
      out.failures.push(...checked.failures);
      if (!summary.ok || !['default','ooc'].includes(summary.mode) || !summary.top || !summary.part ||
          checked.metrics.wns !== summary[stageName]?.wns || checked.metrics.whs !== summary[stageName]?.whs)
        out.failures.push('Physical summary differs from native timing or scope');
      if (['LUT','DSP','BRAM','URAM'].some(k=> checked.metrics.resources?.[k] !== summary[stageName]?.[k.toLowerCase()]))
        out.failures.push('Physical summary differs from native utilization');
      out.physical = {scope,stage:stageName,top:summary.top,part:summary.part,wns:checked.metrics.wns,whs:checked.metrics.whs};
    }
    if (stage === 'integration') {
      const scan = require('../hdl-evidence-gate.cjs').checkRedlines(root);
      if (!scan.available || !scan.filesScanned) out.failures.push('Missing design-wide HDL redline scan');
      out.redlines = {files:scan.filesScanned,errors:scan.errorCount,warnings:scan.warningCount};
      for (const row of scan.findings.filter(f => f.severity === 'error'))
        out.failures.push(row.file+':'+row.line+' '+row.rule+' '+row.message);
    }
    if (stage === 'integration' || stage === 'result' || stage === 'regression') {
      const {checkSimulationPreflight, checkSimulationResult} = require('../hdl-simulation-preflight.cjs');
      const sim = stage === 'integration' ? checkSimulationPreflight(root) : checkSimulationResult(root);
      out.failures.push(...sim.failures);
      if (!sim.ok && !sim.failures.length) out.failures.push('System simulation evidence rejected');
      if (sim.profileSha256 !== sha(simulation)) out.failures.push('Simulation profile differs from design review');
      if (stage !== 'integration') {
        out.evidenceSha256 = sim.evidenceSha256;
        out.evidencePath = sim.evidencePath;
        if (!/^[a-f0-9]{64}$/.test(out.evidenceSha256 || '')) out.failures.push('Missing P5 execution digest');
      }
    }
    if (stage === 'regression') {
      if (!p5Digest || p5Digest !== out.evidenceSha256) out.failures.push('P5 changed since execution');
      const bytes = artifact(root, regressionFile);
      const receipt = json(bytes);
      if (!Array.isArray(receipt?.modules) || modules.some(mod => !receipt.modules.includes(mod))) out.failures.push('P6 module scope incomplete');
      const planned = json(coverage).modules || {};
      for (const mod of modules) {
        for (const bin of planned[mod] || []) {
          const id = mod+'/'+bin;
          const measured = receipt.cases?.[id];
          if (measured?.status !== 'PASS' || !Number.isSafeInteger(measured.compared_points) || measured.compared_points <= 0)
            out.failures.push('P6 module coverage missing: '+id);
        }
      }
      out.failures.push(...checkSystemRegression(root, receipt, cases, p5Digest, out.registrySha256).failures);
      out.regressionSha256 = sha(bytes);
    }
    if (out.releaseTarget && ['integration','result','regression'].includes(stage)) {
      out.strictReleaseSha256 = checkStrictRelease(root,out.releaseTarget,simSpec);
    }
  } catch (e) { out.failures.push(e.message); }
  return {...out, ok:!out.failures.length};
}

module.exports = {checkSystemPhase, checkSystemRegression, checkRegressionRegistry, systemCases, readReleaseTarget, checkStrictRelease};
